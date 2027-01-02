import { MAX_LOCAL_STRING_LENGTH } from '../../../contracts/limits';
import {
  isCurrentSyntaxVersion, LOCAL_SYNTAX_VERSION,
  type Diagnostic, type LocalNode, type LocalRecovery, type LocalVersionDeclaration, type SourceRange,
} from '../../../local/types';
import { ParseWorkBudget } from '../../../local/parsing/parse-budget';
import type { NormalizedComponent } from '../../../contracts/component-kernel';
import type { LocalParserHtmlCapability } from '../../../local/parsing/parser-capabilities';
import { MappedSource, SourceContext } from '../../../local/source/source-context';
import type { ParserWork } from './document-parser';
import {
  BLOCK_HTML_RESULTS, HTML_NAMES, LocalBudgetError, NATIVE_HTML_VOID, rangeEndAt,
  type ConvertOptions, type CreateNode, type DefinitionRange, type ParseDiagnostic,
  type ParseMarkdown, type RegionOptions, type RegionResult, type Token,
} from './document-internals';
import type { createTagScanner } from './document-tags';
import { markdownTreeFacts } from '../../../local/parsing/markdown-blocks';
import { HTML_RAW_TEXT_ELEMENTS, HTML_VOID_ELEMENTS, htmlCommentEnd } from '../../../local/html/html-policy';
import { EXTENDED_HTML_NAMES, opaqueHtmlClose } from '../../../local/parsing/author-markdown';
import { SOURCE_REVISION, SOURCE_REVISION_PREFIX } from '../../../local/parsing/source-revision';
import { isThemeTagAt, skipThemePrefix, standaloneTheme, themeNameFrom, themeTagAt } from '../../../local/parsing/theme-declaration';
import { HTML_TABLE_NAMES } from '../../../local/html/html-table-names';
import { closestName } from '../../../contracts/schema-core';

const TAG_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PROSE_RUN = /[^\\\x60~<{$\[]+/y;
const CONTAINER_HINT = /(?:^|[\r\n])(?:[ \t]{0,3}>|[ \t]*(?:[-+*]|\d{1,9}[.)])(?=[ \t]|[\r\n]|$))/;
const HTML_BLOCK = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'details', 'blockquote', 'pre', 'ul', 'ol', 'li']);
const DECLARATION_NAMES: ReadonlySet<string> = new Set(['css', 'javascript']);
const TABLE_VALUE_ATTRS = new Set(['colspan', 'rowspan', 'span', 'scope', 'align']);
const MAX_LOCAL_NAME_LENGTH = 128;
const MAX_DISPLAY_MATH_SOURCE = Math.min(50_000, MAX_LOCAL_STRING_LENGTH);
const MAX_COMPONENT_DEPTH = 100;

export interface DocumentHeaders {
  theme?: string;
  themeRange?: SourceRange;
  themeHeaders: number;
  headerCursor: number;
  versionDeclaration?: LocalVersionDeclaration;
  versionHeaders: number;
}

interface RegionScannerOptions {
  source: string;
  diagnostics: Diagnostic[];
  maxSyntaxNodes: number;
  strict: boolean;
  literalExpressions: boolean;
  budget: ParseWorkBudget;
  known: ReadonlyMap<string, NormalizedComponent>;
  externalNames: ReadonlySet<string>;
  unmountedLeafNames: ReadonlySet<string>;
  suggestionNames: string[];
  htmlSupport?: LocalParserHtmlCapability;
  nativeHtmlNames: ReadonlySet<string>;
  sourceContext: SourceContext;
  work: ParserWork;
  streaming: boolean;
  rawCloseCache?: ReadonlyMap<number, { bodyEnd: number; closeStart: number; closeEnd: number } | null>;
  ensureDepth: (text: string) => void;
  parseMarkdown: ParseMarkdown;
  node: CreateNode;
  codeRanges: SourceRange[];
  recoveryRanges: readonly SourceRange[];
  recoveries: LocalRecovery[];
  rootMathLiterals: SourceRange[];
  rootDefinitionRanges: DefinitionRange[];
  error: ParseDiagnostic;
  warning: ParseDiagnostic;
  headers: DocumentHeaders;
  scanner: ReturnType<typeof createTagScanner>;
  convert: (start: number, end: number, tokens: Token[], indent?: number, options?: ConvertOptions) => LocalNode[];
}

export function createRegionScanner({
  source, diagnostics, maxSyntaxNodes, strict, literalExpressions, budget, known, externalNames,
  unmountedLeafNames, suggestionNames, htmlSupport, nativeHtmlNames, sourceContext,
  work, streaming, rawCloseCache, ensureDepth, parseMarkdown, node, codeRanges, recoveryRanges, recoveries,
  rootMathLiterals, rootDefinitionRanges, error, warning, headers, scanner, convert,
}: RegionScannerOptions) {
  const delimiters = sourceContext.lexical?.delimiters;
  const {
    tagAt, scanTag, htmlLiteralEnd, beginsLine, footnoteLabelAt, definitionLabelAt,
    htmlTagAt, htmlCloseEnd, selectHtmlAttributes, buildHtmlNode, protectedEnd,
    unknownTagEnd, interpolationEnd, commonIndent, rawBodyClose,
  } = scanner;
  let delimiter = 0, codeIndex = 0, scriptSeen = false, headerBlocked = false, cleanContainerEnd = 0;

  const pushFallback = (tokens: Token[], from: number, to: number, block: boolean): number => {
    tokens.push({ start: from, end: to, block, node: node('fallback', from, to, { value: source.slice(from, to) }) });
    return to;
  };
  const pushText = (tokens: Token[], from: number, to: number): number => {
    tokens.push({ start: from, end: to, block: false, node: node('text', from, to, { value: source.slice(from, to) }) });
    return to;
  };
  const pushMath = (tokens: Token[], from: number, to: number, raw: string, display: boolean): number => {
    let value = raw;
    if (value.length > MAX_DISPLAY_MATH_SOURCE) {
      error('local.budget.math', { key: 'local.budget.math', params: { limit: MAX_DISPLAY_MATH_SOURCE } }, from, to);
      value = value.slice(0, MAX_DISPLAY_MATH_SOURCE);
    }
    tokens.push({ start: from, end: to, node: node(display ? 'math' : 'inlineMath', from, to, { value }) });
    return to;
  };
  const pushRecovery = (code: string, causeStart: number, causeEnd: number, from: number, to: number, boundary: LocalRecovery['boundary']) => {
    recoveries.push({ code, causeRange: { start: causeStart, end: causeEnd }, affectedRange: { start: from, end: to }, action: 'literal-fallback', boundary });
  };
  const pushComponent = (
    tokens: Token[], from: number, to: number, name: string, attrs: Record<string, string>,
    children: LocalNode[], isHost: boolean, hostForm?: NormalizedComponent['form'],
  ): number => {
    tokens.push({
      start: from, end: to, ...(isHost && { block: beginsLine(from) }),
      node: node(isHost ? 'hostComponent' : 'component', from, to, { name, attrs, children, ...(isHost && { hostForm }) }),
    });
    return to;
  };

  function proseEnd(at: number): number {
    if (!delimiters) {
      PROSE_RUN.lastIndex = at;
      return PROSE_RUN.test(source) ? PROSE_RUN.lastIndex : at;
    }
    if (delimiter && delimiters[delimiter - 1] >= at) {
      let low = 0, high = delimiter;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (delimiters[mid] < at) low = mid + 1; else high = mid;
      }
      delimiter = low;
    }
    while (delimiter < delimiters.length && delimiters[delimiter] < at) delimiter++;
    return delimiters[delimiter] ?? source.length;
  }

  function declarationLineStart(offset: number): boolean {
    for (let i = sourceContext.lineStartAt(offset); i < offset; i++) {
      const code = source.charCodeAt(i);
      if (code !== 0xfeff && code !== 0x20 && code !== 0x09) return false;
    }
    return true;
  }

  function rawClose(from: number, name: string, limit: number): { start: number; end: number } | null {
    const match = new RegExp(`</${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`, 'i').exec(source.slice(from, limit));
    return match ? { start: from + match.index, end: from + match.index + match[0].length } : null;
  }

  function rawBodyValue(from: number, to: number): string {
    if (from >= to) return '';
    const indent = commonIndent(from, to);
    if (!indent) return source.slice(from, to);
    const mapped = new MappedSource(sourceContext);
    mapped.original(from, to, indent);
    mapped.finish(to);
    work.mappingSegments += mapped.segmentCount;
    return mapped.text();
  }

  function declarationAt(start: number, limit: number) {
    const match = /^<(css|javascript)(?=[\s/>])/.exec(source.slice(start, Math.min(limit, start + 16)));
    if (!match) return null;
    const name = match[1] as 'css' | 'javascript', scanned = scanTag(start, limit);
    if (!scanned || scanned.closing) return null;
    return {
      name, open: { end: scanned.end, self: scanned.self },
      close: scanned.self ? null : rawClose(scanned.end, name, limit),
    };
  }

  function headerSkip(from: number, to: number, skipThemes = true): number {
    let i = from;
    while (i < to) {
      const code = source.charCodeAt(i);
      if (code === 0xfeff || code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a) { i++; continue; }
      if (source.startsWith('<!--', i)) {
        const close = source.indexOf('-->', i + 4);
        if (close < 0 || close + 3 > to) return -1;
        i = close + 3;
        continue;
      }
      if (skipThemes && isThemeTagAt(source, i)) {
        const theme = themeTagAt(source, i, to);
        if (theme && !theme.closing && !theme.unclosed && standaloneTheme(source, theme)) { i = theme.end; continue; }
        return i;
      }
      const css = declarationAt(i, to);
      if (css && css.name === 'css' && css.close && !known.has('css')) { i = css.close.end; continue; }
      break;
    }
    return i;
  }

  function inHeaderPrefix(offset: number): boolean {
    if (headerBlocked) return false;
    if (headerSkip(headers.headerCursor, offset) === offset) return true;
    headerBlocked = true;
    return false;
  }

  function scanComment(tokens: Token[], i: number, end: number, footnoteMode: boolean, parent?: string): number {
    const stop = htmlCommentEnd(source, i, end), comment = source.slice(i, stop);
    if (!footnoteMode && SOURCE_REVISION_PREFIX.test(comment)) {
      if ((streaming || !strict) && !comment.endsWith('-->')) {
        warning('local.version.malformed', { key: 'local.version.malformed' }, i, stop);
        if (!strict) pushRecovery('local.version.malformed', i, stop, i, stop, 'eof');
        return pushFallback(tokens, i, stop, beginsLine(i));
      }
      headers.versionHeaders++;
      const lineStart = sourceContext.lineStartAt(i), nextLine = source.indexOf('\n', stop);
      const standalone = /^\s*$/.test(source.slice(lineStart, i))
        && /^\s*$/.test(source.slice(stop, nextLine < 0 ? source.length : nextLine));
      const match = SOURCE_REVISION.exec(comment);
      if (headers.versionHeaders > 1) {
        error('local.version.duplicate', 'Only one source syntax declaration is allowed.', i, stop);
      } else if (!match || /[\r\n]/.test(comment)) {
        error('local.version.malformed', `Use <!-- rhemlet: ${LOCAL_SYNTAX_VERSION} --> on one line.`, i, stop);
      } else {
        const feature = match[2], macros = isCurrentSyntaxVersion(match[1]) && feature === 'macros';
        headers.versionDeclaration = { version: match[1], range: { start: i, end: stop }, ...(macros && { features: ['macros'] }) };
        if (parent !== undefined || !standalone || skipThemePrefix(source, 0, i) !== i) {
          error('local.version.placement', 'The syntax declaration must be on its own line before the theme and document body.', i, stop);
        } else if (!isCurrentSyntaxVersion(match[1])) {
          error('local.version.unsupported', { key: 'local.version.unsupported', params: { declared: match[1], supported: LOCAL_SYNTAX_VERSION } }, i, stop);
        } else if (feature && !macros) {
          error('local.version.feature', { key: 'local.version.feature', params: { feature } }, i, stop);
        }
      }
    }
    tokens.push({ start: i, end: stop, node: node('comment', i, stop) });
    return stop;
  }

  function scanDollarMath(tokens: Token[], i: number, end: number): number {
    if (source[i + 1] === '$') {
      let stop = i + 2;
      for (; stop < end; stop++) {
        if (source[stop] === '\\') { stop++; continue; }
        if (source.startsWith('$$', stop)) break;
      }
      if (stop >= end || !source.startsWith('$$', stop)) {
        error('local.math.unclosed', { key: 'local.math.unclosed' }, i, undefined);
        return i + 2;
      }
      return pushMath(tokens, i, stop + 2, source.slice(i + 2, stop), true);
    }
    let close = -1;
    for (let stop = i + 1; stop < end; stop++) {
      const ch = source[stop];
      if (ch === '\\') { stop++; continue; }
      if (ch === '\n' || ch === '\r') break;
      if (ch !== '$') continue;
      const value = source.slice(i + 1, stop), after = source[stop + 1];
      if (!value.trim()
        || (/\s$/.test(value) && /^\d[\d.,]*(?:[，、；：。！？]|[.,;:!?]\s|\s+(?:and|or|to|each|per|for)\b)/i.test(value))
        || (after !== undefined && after >= '0' && after <= '9')) break;
      close = stop;
      break;
    }
    return close < 0 ? i + 1 : pushMath(tokens, i, close + 1, source.slice(i + 1, close), false);
  }

  function scanDeclaration(tokens: Token[], i: number, end: number, parent: string | undefined, depth: number): number {
    const declared = declarationAt(i, end);
    if (!declared || known.has(declared.name)) return -1;
    const parentClose = parent === undefined ? null : rawClose(i, parent, end);
    const close = declared.close && (!parentClose || declared.close.end <= parentClose.start) ? declared.close : null;
    if (!declarationLineStart(i)) {
      const inline = close !== null && !/\r?\n[\t ]*\r?\n/.test(source.slice(declared.open.end, close.start));
      const stop = inline ? close!.end : declared.open.end;
      warning('local.author.placement', { key: 'local.author.placement' }, i, stop);
      return pushFallback(tokens, i, stop, false);
    }
    const top = parent === undefined && depth === 0, header = top && !scriptSeen && inHeaderPrefix(i);
    if (declared.open.self) {
      warning('local.author.placement', { key: 'local.author.placement' }, i, declared.open.end);
      return pushFallback(tokens, i, declared.open.end, true);
    }
    if (!close) {
      const stop = htmlLiteralEnd(declared.open.end, end, parent);
      warning('local.author.unclosed', { key: 'local.author.unclosed', params: { name: declared.name } }, i, stop);
      return pushFallback(tokens, i, stop, true);
    }
    if (declared.name === 'javascript' ? !top : !header) {
      const key = declared.name === 'css' ? 'local.author.css-placement' : 'local.author.script-placement';
      warning(key, { key }, i, close.end);
      return pushFallback(tokens, i, close.end, true);
    }
    if (declared.name === 'javascript' && top) scriptSeen = true;
    tokens.push({
      start: i, end: close.end, block: true,
      node: node(declared.name === 'css' ? 'authorCss' : 'authorJavaScript', i, close.end, { value: source.slice(declared.open.end, close.start) }),
    });
    if (header) headers.headerCursor = close.end;
    return close.end;
  }

  function scanNativeTable(
    tokens: Token[], i: number, end: number, parent: string | undefined, insideContainer: boolean,
    footnoteMode: boolean, depth: number, options: RegionOptions,
  ): number {
    if (!htmlSupport) return -1;
    const diagStart = diagnostics.length;
    let invalid = false;
    let table: ReturnType<LocalParserHtmlCapability['readTable']>;
    try {
      table = htmlSupport.readTable(source, i, end, {
        shield(offset: number, limit: number) {
          if (source.startsWith('{{', offset)) {
            const finish = interpolationEnd(offset, limit);
            if (finish >= 0) return finish;
          }
          if (source[offset] === '<') {
            const tag = scanTag(offset, limit), lower = tag?.name.toLowerCase();
            if (tag && !tag.closing && !HTML_TABLE_NAMES.has(lower!) && !HTML_NAMES.has(lower!) && !known.has(lower!)) {
              const close = unknownTagEnd(tag.end, tag.name, limit, insideContainer);
              if (close) return close.end;
            }
          }
          return protectedEnd(offset, limit, insideContainer);
        },
        budget(offset: number, count: number) {
          if (count > maxSyntaxNodes * 2) throw new LocalBudgetError('local.budget', `Syntax nodes exceed the limit of ${maxSyntaxNodes}.`,
            offset, offset + 1, 'local.budget.nodes', { limit: maxSyntaxNodes }, count);
        },
        node,
        problem(kind: string, from: number, to: number, tag = 'table', name = '') {
          invalid = true;
          warning('local.html.fallback', { key: `html.table.${kind}`, params: { tag, name } }, from, to);
        },
        attributes(name: string, from: number, to: number) {
          const tag = htmlTagAt(from, to, true), selected = tag && selectHtmlAttributes(name, tag);
          if (!selected || !selected.ok) {
            invalid = true;
            const attr = selected && !selected.ok ? selected.attr : '';
            warning('local.html.fallback', { key: `html.table.${TABLE_VALUE_ATTRS.has(attr) ? 'value' : 'attribute'}`, params: { tag: name, name: attr } }, from, to);
            return {};
          }
          return selected.attrs;
        },
        content(from: number, to: number) {
          const body = region(from, to, undefined, from, from, depth + 1, { ...options, definitions: [] });
          return convert(from, to, body.tokens, commonIndent(from, to), { literalHtml: footnoteMode, stripBlockquote: options.stripBlockquote === true });
        },
      });
    } catch (cause) {
      if (cause instanceof LocalBudgetError) throw cause;
      const opening = scanTag(i, end);
      if (!opening || opening.closing || opening.name.toLowerCase() !== 'table') throw cause;
      const stop = unknownTagEnd(opening.end, opening.name, end, insideContainer, true)?.end ?? htmlLiteralEnd(opening.end, end, parent);
      diagnostics.splice(diagStart, diagnostics.length - diagStart, ...diagnostics.slice(diagStart).filter(d => d.code.startsWith('local.budget')));
      warning('local.html.fallback', { key: 'local.html.fallback' }, i, stop);
      return pushFallback(tokens, i, stop, true);
    }
    if (!table) return -1;
    if (invalid) {
      diagnostics.splice(diagStart, diagnostics.length - diagStart,
        ...diagnostics.slice(diagStart).filter(d => d.code === 'local.html.fallback' || d.code.startsWith('local.budget')));
      return pushFallback(tokens, i, table.end, true);
    }
    tokens.push({ start: i, end: table.end, block: true, node: table.node });
    return table.end;
  }

  function scanHtmlTag(
    tokens: Token[], i: number, end: number, parent: string | undefined, insideContainer: boolean,
    footnoteMode: boolean, contentIndent: number, depth: number, options: RegionOptions,
  ): number {
    const html = htmlTagAt(i, end);
    if (!html) return -1;
    if (html.closing) {
      warning('local.html.fallback', { key: 'local.html.fallback' }, i, html.end);
      return pushFallback(tokens, i, html.end, false);
    }
    const selection = selectHtmlAttributes(html.lower, html);
    if (!selection.ok) {
      const stop = html.self || HTML_VOID_ELEMENTS.has(html.lower)
        ? html.end
        : (htmlCloseEnd(html.end, html.lower, end, insideContainer)?.end ?? htmlLiteralEnd(html.end, end, parent, html.lower));
      warning('local.html.fallback', { key: 'local.html.fallback.attribute', params: { name: selection.attr } }, i, stop);
      return pushFallback(tokens, i, stop, false);
    }
    const { attrs } = selection;
    if (HTML_VOID_ELEMENTS.has(html.lower)) {
      if (html.lower === 'br') tokens.push({ start: i, end: html.end, node: node('break', i, html.end, { attrs }) });
      else if (html.lower === 'hr') tokens.push({ start: i, end: html.end, block: true, node: node('thematicBreak', i, html.end, { attrs }) });
      else {
        const width = attrs.width !== undefined ? Number(attrs.width) : undefined;
        const height = attrs.height !== undefined ? Number(attrs.height) : undefined;
        tokens.push({
          start: i, end: html.end,
          node: node('image', i, html.end, {
            url: attrs.src, alt: attrs.alt ?? '', title: attrs.title ?? null,
            ...(width !== undefined && { width }), ...(height !== undefined && { height }), attrs,
          }),
        });
      }
      return html.end;
    }
    const close = htmlCloseEnd(html.end, html.lower, end, insideContainer);
    if (!close) {
      const stop = htmlLiteralEnd(html.end, end, parent, html.lower);
      if (!strict && htmlSupport) {
        budget.charge(stop - i, i, stop);
        const repaired = htmlSupport.recoverFragment(source, i, stop, node, new Set(known.keys()));
        if (repaired) {
          recoveries.push(repaired.recovery);
          for (const child of repaired.nodes) tokens.push({
            start: child.range.start, end: child.range.end,
            block: HTML_BLOCK.has(html.lower) || BLOCK_HTML_RESULTS.has(child.type), node: child,
          });
          return stop;
        }
        pushRecovery('local.html.literal', i, html.end, i, stop, 'fragment');
        return pushFallback(tokens, i, stop, beginsLine(i));
      }
      warning('local.html.fallback', { key: 'local.html.fallback' }, i, stop);
      return pushFallback(tokens, i, stop, beginsLine(i));
    }
    const built = buildHtmlNode(html, close, attrs, {
      footnote: footnoteMode, container: insideContainer, indent: contentIndent,
      stripBlockquote: options.stripBlockquote === true, depth,
    });
    tokens.push({ start: i, end: close.end, ...(HTML_BLOCK.has(html.lower) && { block: true }), node: built });
    return close.end;
  }

  function scanThemeTag(tokens: Token[], i: number, end: number, parent?: string): number {
    const metadata = isThemeTagAt(source, i) ? themeTagAt(source, i, end) : null;
    if (!metadata) return -1;
    if (parent === undefined && !scriptSeen && inHeaderPrefix(i)) {
      headers.themeHeaders++;
      if (headers.themeHeaders === 1) headers.themeRange = { start: metadata.start, end: metadata.end };
      if (metadata.unclosed) warning('local.theme.malformed', { key: 'local.theme.malformed.unclosed' }, i, metadata.end);
      else if (metadata.closing) warning('local.theme.malformed', { key: 'local.theme.malformed.closing' }, i, metadata.end);
      else if (!standaloneTheme(source, metadata)) warning('local.theme.malformed', { key: 'local.theme.malformed.placement' }, i, metadata.end);
      else if (headers.themeHeaders > 1) warning('local.theme.duplicate', { key: 'local.theme.duplicate.declaration' }, i, metadata.end);
      else {
        const parsed = themeNameFrom(metadata.rest);
        if (parsed.code) warning(parsed.code, parsed.message ?? 'Invalid theme declaration.', i, metadata.end, {
          key: parsed.key ?? parsed.code, ...(parsed.params && { params: parsed.params }),
        });
        else headers.theme = parsed.name;
      }
      headers.headerCursor = metadata.end;
      tokens.push({ start: i, end: metadata.end, block: true, node: node('comment', i, metadata.end) });
      return metadata.end;
    }
    const code = parent === undefined ? 'local.theme.late' : 'local.theme.nested';
    warning(code, parent === undefined
      ? 'Theme declarations after document content are ignored.'
      : 'Theme declarations inside document content are ignored.', i, metadata.end, { key: code });
    return pushFallback(tokens, i, metadata.end, false);
  }

  function region(
    start: number, end: number, parent?: string, openStart = start, openEnd = start, depth = 0, options: RegionOptions = {},
  ): RegionResult {
    const tokens: Token[] = [];
    if (end > start) budget.charge(end - start, start, end);
    work.maxComponentDepth = Math.max(work.maxComponentDepth, depth);
    if (depth > MAX_COMPONENT_DEPTH) {
      throw new LocalBudgetError('local.budget', 'Component nesting exceeds the 100-level limit.',
        openStart, openEnd, 'local.budget.nesting', { limit: MAX_COMPONENT_DEPTH }, MAX_COMPONENT_DEPTH + 1);
    }
    const footnoteMode = options.footnote === true;
    const insideContainer = options.container ?? parent !== undefined;
    let contentIndent = options.indent ?? 0;
    let regionDefinitions: readonly DefinitionRange[] = options.definitions ?? rootDefinitionRanges;
    let mathLiterals: readonly SourceRange[] = rootMathLiterals;
    let containerCode: readonly SourceRange[] = [];
    const prevCleanContainerEnd = cleanContainerEnd;
    if (parent) {
      const bodyEnd = unknownTagEnd(start, parent, end, true)?.start ?? end;
      contentIndent = commonIndent(start, bodyEnd);
      const startsWithLineBreak = start < bodyEnd && (source[start] === '\n' || source[start] === '\r');
      const endsAtLineBreak = bodyEnd === start || source[bodyEnd - 1] === '\n' || source[bodyEnd - 1] === '\r';
      if (!contentIndent && startsWithLineBreak && endsAtLineBreak && bodyEnd <= cleanContainerEnd) {
        const bodyLen = bodyEnd - start;
        budget.charge(bodyLen + 1, 0, Math.max(1, bodyLen));
        mathLiterals = [];
        containerCode = [];
        regionDefinitions = [];
      } else {
        let text: string, translate: (r: SourceRange) => SourceRange;
        if (!contentIndent) {
          text = source.slice(start, bodyEnd);
          translate = (r: SourceRange): SourceRange => ({ start: r.start + start, end: r.end + start });
        } else {
          const mapped = new MappedSource(sourceContext);
          mapped.original(start, bodyEnd, contentIndent);
          mapped.finish(bodyEnd);
          work.mappingSegments += mapped.segmentCount;
          text = mapped.text();
          translate = (r: SourceRange): SourceRange => ({ start: mapped.at(r.start, bodyEnd), end: mapped.at(r.end, bodyEnd) });
        }
        let facts: { definitions: SourceRange[]; mathLiterals: SourceRange[]; codeRanges: SourceRange[] };
        if (!/[\[:@]|www\./i.test(text) && !/^[ \t>*+\-0-9.)]*(?: {4}|\t|`{3}|~{3})/m.test(text)) {
          budget.charge(text.length + 1, 0, Math.max(1, text.length));
          ensureDepth(text);
          if (!contentIndent && startsWithLineBreak && endsAtLineBreak
            && !CONTAINER_HINT.test(text) && !(text.charCodeAt(0) === 0xfeff && CONTAINER_HINT.test(text.slice(1)))) {
            cleanContainerEnd = Math.max(cleanContainerEnd, bodyEnd);
          }
          facts = { definitions: [], mathLiterals: [], codeRanges: [] };
        } else facts = markdownTreeFacts(parseMarkdown(text), false);
        mathLiterals = facts.mathLiterals.length ? facts.mathLiterals.map(translate).sort((a, b) => a.start - b.start) : [];
        containerCode = facts.codeRanges.length
          ? facts.codeRanges.map(translate).filter(r => r.end > r.start && r.start >= start && r.end <= bodyEnd).sort((a, b) => a.start - b.start)
          : [];
        regionDefinitions = facts.definitions.length
          ? facts.definitions.map(translate).filter(r => r.end > r.start && r.start >= start && r.end <= bodyEnd).sort((a, b) => a.start - b.start || b.end - a.end)
          : [];
      }
    } else if (start > 0 && options.definitions !== undefined && !footnoteMode) {
      mathLiterals = markdownTreeFacts(parseMarkdown(source.slice(start, end))).mathLiterals
        .map(r => ({ start: r.start + start, end: r.end + start })).sort((a, b) => a.start - b.start);
    }

    let definitionIndex = 0, containerCodeIndex = 0, recoveryIndex = 0;
    while (recoveryIndex < recoveryRanges.length && recoveryRanges[recoveryIndex].end <= start) recoveryIndex++;
    for (let i = start; i < end;) {
      while (recoveryIndex < recoveryRanges.length && recoveryRanges[recoveryIndex].end <= i) recoveryIndex++;
      const recovery = recoveryRanges[recoveryIndex];
      if (recovery && recovery.start <= i && i < recovery.end) {
        i = pushFallback(tokens, i, Math.min(end, recovery.end), beginsLine(i));
        continue;
      }
      let nextCode: SourceRange | undefined;
      if (!insideContainer) {
        while (codeRanges[codeIndex]?.end <= i) codeIndex++;
        nextCode = codeRanges[codeIndex];
      } else if (containerCode.length) {
        while (containerCode[containerCodeIndex]?.end <= i) containerCodeIndex++;
        nextCode = containerCode[containerCodeIndex];
      }
      if (nextCode && nextCode.start <= i) { i = nextCode.end; continue; }

      while (regionDefinitions[definitionIndex]?.end <= i) definitionIndex++;
      const definition = regionDefinitions[definitionIndex];
      if (definition && definition.start === i) {
        let labelStart = i, marker = definitionLabelAt(labelStart);
        while (!marker && labelStart - i < 4 && labelStart < definition.end && (source[labelStart] === ' ' || source[labelStart] === '\t')) {
          marker = definitionLabelAt(++labelStart);
        }
        definitionIndex++;
        if (marker && marker.bodyStart <= definition.end) {
          const prefix = source.slice(sourceContext.lineStartAt(labelStart), labelStart);
          const quotePrefix = /^(?:[ \t]{0,3}>[ \t]?)+/.exec(prefix)?.[0] ?? '';
          const definitionIndent = /^[ \t]*/.exec(prefix.slice(quotePrefix.length))![0].length;
          const bodyIndent = definitionIndent + 4, stripBlockquote = quotePrefix.length > 0;
          const body = region(marker.bodyStart, definition.end, undefined, marker.bodyStart, marker.bodyStart, depth + 1, {
            footnote: true, indent: bodyIndent, container: insideContainer || definitionIndent > 0, definitions: [], stripBlockquote,
          });
          tokens.push({
            start: definition.start, end: definition.end, block: true,
            node: node('footnoteDefinition', definition.start, definition.end, {
              identifier: marker.identifier, label: marker.label,
              children: convert(marker.bodyStart, definition.end, body.tokens, bodyIndent, { literalHtml: true, stripBlockquote }),
            }),
          });
          i = definition.end;
          continue;
        }
      }

      const prose = proseEnd(i);
      if (prose > i) {
        const defStart = regionDefinitions[definitionIndex]?.start ?? end;
        i = Math.min(prose, end, nextCode?.start ?? end, recovery?.start ?? end, defStart > i ? defStart : end);
        continue;
      }

      const escapedDisplay = source.startsWith('\\\\[', i) && /\s/.test(source[i + 3] ?? '');
      if (!footnoteMode && parent !== 'plot' && source[i] === '\\'
        && (source[i + 1] === '(' || source[i + 1] === '[' || escapedDisplay) && rangeEndAt(mathLiterals, i) === null) {
        const display = escapedDisplay || source[i + 1] === '[';
        const delimLen = escapedDisplay ? 3 : 2, closing = display ? ']' : ')';
        let stop = i + delimLen;
        while (stop < end) {
          if (source[stop] === '\\') {
            if (escapedDisplay
              ? source.startsWith('\\\\]', stop) && stop + 2 < end && /\s/.test(source[stop - 1] ?? '')
              : source[stop + 1] === closing && stop + 1 < end) break;
            stop += 2;
          } else stop++;
        }
        if (stop >= end) { error('local.math.unclosed', { key: 'local.math.unclosed' }, i, end); i = end; continue; }
        i = pushMath(tokens, i, stop + delimLen, source.slice(i + delimLen, stop), display);
        continue;
      }

      const shield = protectedEnd(i, end, insideContainer);
      if (shield !== null) { i = shield; continue; }
      if (source.startsWith('<!--', i)) { i = scanComment(tokens, i, end, footnoteMode, parent); continue; }
      if (!footnoteMode && source.startsWith('{{', i)) {
        const stop = interpolationEnd(i, end);
        if (stop < 0) {
          if (!literalExpressions) error('local.interpolation', { key: 'local.interpolation.unclosed' }, i, end);
          i += 2;
          continue;
        }
        tokens.push({ start: i, end: stop, node: node('interpolation', i, stop, { value: source.slice(i + 2, stop - 2).trim() }) });
        i = stop;
        continue;
      }
      if (!footnoteMode && source[i] === '$') { i = scanDollarMath(tokens, i, end); continue; }
      if (source[i] === '[') {
        const ref = footnoteLabelAt(i, end);
        if (ref && (source[ref.closeEnd] !== ':' || !beginsLine(i))) {
          tokens.push({ start: i, end: ref.closeEnd, node: node('footnoteReference', i, ref.closeEnd, { identifier: ref.identifier, label: ref.label }) });
          i = ref.closeEnd;
          continue;
        }
      }

      if (source[i] === '<') {
        const nextDecl = footnoteMode ? -1 : scanDeclaration(tokens, i, end, parent, depth);
        if (nextDecl >= 0) { i = nextDecl; continue; }
        const nextTable = scanNativeTable(tokens, i, end, parent, insideContainer, footnoteMode, depth, options);
        if (nextTable >= 0) { i = nextTable; continue; }
        const nextHtml = scanHtmlTag(tokens, i, end, parent, insideContainer, footnoteMode, contentIndent, depth, options);
        if (nextHtml >= 0) { i = nextHtml; continue; }
        if (footnoteMode) { i++; continue; }
        const nextTheme = scanThemeTag(tokens, i, end, parent);
        if (nextTheme >= 0) { i = nextTheme; continue; }

        const scanned = scanTag(i, end);
        if (scanned) {
          const lower = scanned.name.toLowerCase();
          if (scanned.closing && !known.has(lower) && DECLARATION_NAMES.has(lower)) {
            warning('local.author.placement', { key: 'local.author.placement' }, i, scanned.end);
            i = pushFallback(tokens, i, scanned.end, false);
            continue;
          }
          if (!scanned.closing && known.has(lower) && DECLARATION_NAMES.has(lower)) {
            warning('local.author.component-conflict', { key: 'local.author.component-conflict', params: { name: scanned.name } }, i, scanned.end);
          }
          if (!scanned.closing && EXTENDED_HTML_NAMES.has(lower) && !HTML_NAMES.has(lower)
            && !known.has(lower) && !NATIVE_HTML_VOID.has(lower) && (lower === 'iframe' || beginsLine(i))) {
            const close = scanned.self ? { start: scanned.end, end: scanned.end } : opaqueHtmlClose(source, scanned.end, lower, end);
            const parentClose = parent === undefined ? null : rawClose(i, parent, end);
            if (close && (!parentClose || close.end <= parentClose.start)) {
              tokens.push({ start: i, end: close.end, block: beginsLine(i), node: node('extendedHtmlRaw', i, close.end, { value: source.slice(i, close.end) }) });
              i = close.end;
              continue;
            }
          }
          if (!known.has(lower) && nativeHtmlNames.has(lower)) {
            const single = scanned.closing || scanned.self || NATIVE_HTML_VOID.has(lower);
            const paired = !single ? unknownTagEnd(scanned.end, scanned.name, end, insideContainer, true) : null;
            const rawFallback = !strict && !scanned.closing && !scanned.self && HTML_RAW_TEXT_ELEMENTS.has(lower) && (!paired || lower === 'plaintext');
            const stop = single ? scanned.end : rawFallback ? end : (paired?.end ?? htmlLiteralEnd(scanned.end, end, parent, scanned.name));
            if (rawFallback) pushRecovery('local.html.literal', i, scanned.end, i, stop, stop === source.length ? 'eof' : 'fragment');
            else warning('local.html.fallback', { key: 'local.html.fallback' }, i, stop);
            i = pushFallback(tokens, i, stop, beginsLine(i));
            continue;
          }
          if (!scanned.closing && TAG_NAME.test(scanned.name) && scanned.name.length <= MAX_LOCAL_NAME_LENGTH && !known.has(scanned.name)) {
            const stop = scanned.self || unmountedLeafNames.has(scanned.name)
              ? scanned.end : (unknownTagEnd(scanned.end, scanned.name, end, insideContainer)?.end ?? null);
            if (stop === null) {
              if (!beginsLine(i)) { i = pushText(tokens, i, scanned.end); continue; }
              error('local.tag.unclosed', { key: 'local.tag.unclosed.pair', params: { name: scanned.name } }, i, scanned.end);
              i = scanned.end;
              continue;
            }
            const suggestion = closestName(scanned.name, suggestionNames);
            warning('local.component.unknown', {
              key: suggestion ? 'local.component.unknown.suggestion' : 'local.component.unknown',
              params: suggestion ? { name: scanned.name, suggestion } : { name: scanned.name },
            }, i, stop);
            i = pushFallback(tokens, i, stop, beginsLine(i));
            continue;
          }
        }

        const tag = tagAt(i, end);
        if (tag) {
          const lower = tag.name.toLowerCase();
          if (tag.unclosed) {
            if (!known.has(lower) && nativeHtmlNames.has(lower)) {
              const stop = htmlLiteralEnd(tag.head, end, parent, tag.name);
              if (!strict && HTML_RAW_TEXT_ELEMENTS.has(lower)) pushRecovery('local.html.literal', i, tag.head, i, stop, stop === source.length ? 'eof' : 'fragment');
              else warning('local.html.fallback', { key: 'local.html.fallback' }, i, stop);
              i = pushFallback(tokens, i, stop, beginsLine(i));
              continue;
            }
            if (!known.has(lower) && !beginsLine(i)) { i = pushText(tokens, i, tag.head); continue; }
            error('local.tag.unclosed', { key: 'local.tag.unclosed.open', params: { name: tag.name } }, i, end);
            i = end;
            continue;
          }
          if (!TAG_NAME.test(tag.name)) {
            if (!known.has(lower)) { i = pushText(tokens, i, tag.end); continue; }
            error('local.tag.name', { key: 'local.tag.name', params: { name: tag.name } }, i, i + 1 + tag.name.length);
          }
          if (tag.closing) {
            if (tag.name === parent) {
              cleanContainerEnd = prevCleanContainerEnd;
              return { tokens, end: tag.end, contentEnd: i, indent: commonIndent(start, i) };
            }
            if (externalNames.has(tag.name) && known.get(tag.name)?.form === 'leaf') {
              error('local.host.structure', { key: 'local.host.structure.leaf', params: { component: tag.name } }, i, tag.end);
            } else {
              error('local.tag.mismatch', {
                key: parent ? 'local.tag.mismatch.parent' : 'local.tag.mismatch.root',
                params: parent ? { name: tag.name, parent } : { name: tag.name },
              }, i, tag.end);
            }
            i = tag.end;
            continue;
          }
          const schema = known.get(tag.name), isHost = externalNames.has(tag.name);
          const hostForm = isHost ? schema?.form : undefined, paired = schema ? schema.form !== 'leaf' : true;
          if (tag.self && paired) error('local.tag.shape', { key: 'local.tag.shape', params: { name: tag.name } }, i, tag.end);
          if (!paired || tag.self) { i = pushComponent(tokens, i, tag.end, tag.name, tag.attrs, [], isHost, hostForm); continue; }
          if (schema?.form === 'container' && schema.structure.rule === 'raw-body') {
            const chargeClose = (u: number, f: number, t: number) => budget.charge(u, f, t);
            const cached = rawCloseCache?.get(tag.end);
            const close = (rawCloseCache?.has(tag.end) && (cached === null || cached!.closeEnd <= end))
              ? cached! : rawBodyClose(tag.end, tag.name, end, chargeClose);
            const bodyEnd = close ? close.bodyEnd : end;
            budget.checkRawBody(bodyEnd - tag.end, tag.end, Math.max(tag.end + 1, bodyEnd), tag.name);
            const rawNode = node('rawBody', tag.end, bodyEnd, { value: rawBodyValue(tag.end, bodyEnd) });
            if (close) { i = pushComponent(tokens, i, close.closeEnd, tag.name, tag.attrs, [rawNode], isHost, hostForm); continue; }
            if (streaming || strict) {
              if (!streaming && strict) error('local.tag.unclosed', { key: 'local.tag.unclosed.pair', params: { name: tag.name } }, i, tag.end);
              i = pushComponent(tokens, i, end, tag.name, tag.attrs, [rawNode], isHost, hostForm);
              continue;
            }
            i = pushFallback(tokens, i, end, beginsLine(i));
            continue;
          }
          const nested = region(tag.end, end, tag.name, i, tag.end, depth + 1);
          const inline = schema?.form === 'inline';
          const children = convert(tag.end, nested.contentEnd, nested.tokens, inline ? 0 : nested.indent);
          const body = inline && children.length === 1 && children[0].type === 'paragraph' ? children[0].children ?? [] : children;
          i = pushComponent(tokens, i, nested.end, tag.name, tag.attrs, body, isHost, hostForm);
          continue;
        }
      }
      i++;
    }
    cleanContainerEnd = prevCleanContainerEnd;
    if (parent) error('local.tag.unclosed', { key: 'local.tag.unclosed.pair', params: { name: parent } }, openStart, Math.min(source.length, Math.max(openEnd, openStart + 1)));
    return { tokens, end, contentEnd: end, indent: parent ? commonIndent(start, end) : 0 };
  }

  return region;
}
