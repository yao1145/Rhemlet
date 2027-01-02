import type { NormalizedComponent } from '../../../contracts/component-kernel';
import type { LocalParserHtmlCapability } from '../../../local/parsing/parser-capabilities';
import { SourceContext } from '../../../local/source/source-context';
import {
  HTML_NAMES, decodeBasicEntities,
  type ConvertOptions, type CreateNode, type ParseDiagnostic, type RegionOptions, type RegionResult, type Token,
} from './document-internals';
import type { LocalNode } from '../../../local/types';
import {
  HTML_INLINE_NODE_TYPES, HTML_RAW_TEXT_ELEMENTS, HTML_VOID_ELEMENTS,
  htmlAlignValue, htmlCommentEnd, htmlTagEnd, isHtmlAttributeNameAllowed, isValidHtmlAttributeValue,
} from '../../../local/html/html-policy';
import { normalizeFootnoteIdentifier } from '../../../local/parsing/footnotes';
import { HTML_TABLE_NAMES } from '../../../local/html/html-table-names';
import { scanHtmlAttributes } from '../../../local/parsing/html-attributes';
import { LOCAL_HTML_ALIGN_ELEMENTS } from '../../../contracts/html-names';
import { normalizeHtmlDetailsChildren } from '../../../local/html/html-details';
import { scanInterpolationEnd } from '../../../local/parsing/lexical';

interface HtmlNodeContext { footnote: boolean; container: boolean; indent: number; stripBlockquote: boolean; depth: number }

interface TagScannerOptions {
  source: string; strict: boolean; known: ReadonlyMap<string, NormalizedComponent>;
  htmlSupport?: LocalParserHtmlCapability;
  decodeEntities: (value: string) => string; decodeAttribute: (value: string) => string;
  sourceContext: SourceContext; node: CreateNode; codeEndAt: (offset: number) => number | null;
  error: ParseDiagnostic;
  region: (start: number, end: number, parent?: string, openStart?: number, openEnd?: number, depth?: number, options?: RegionOptions) => RegionResult;
  convert: (start: number, end: number, tokens: Token[], indent?: number, options?: ConvertOptions) => LocalNode[];
}

const TAG_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TAG_HEADER_RE = /<(\/?)([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/y;
const TICKS_RE = /`+/y;
const MAX_LOCAL_NAME_LENGTH = 128;
const MAX_FOOTNOTE_LABEL_LENGTH = 1_000;
const ROOT_FENCE_LINE = /^ {0,3}$/;
const CONTAINER_FENCE_LINE = /^[ \t]*$/;

export function createTagScanner({
  source, strict, known, htmlSupport, decodeEntities, decodeAttribute, sourceContext,
  node, codeEndAt, error, region, convert,
}: TagScannerOptions) {
  function attributes(raw: string, offset: number): Record<string, string> {
    const attrs: Record<string, string> = Object.create(null);
    let i = 0;
    while (i < raw.length) {
      while (i < raw.length && /\s/.test(raw[i])) i++;
      if (i >= raw.length || raw[i] === '/') break;
      const start = i, match = /^[A-Za-z][A-Za-z0-9_-]*/.exec(raw.slice(i));
      if (!match) {
        error('local.attribute', { key: 'local.attribute.format' }, offset + i, undefined);
        while (i < raw.length && !/\s/.test(raw[i])) i++;
        continue;
      }
      const name = match[0]; i += name.length;
      if (name.length > MAX_LOCAL_NAME_LENGTH) {
        error('local.budget.name', { key: 'local.budget.name.attribute', params: { limit: MAX_LOCAL_NAME_LENGTH } }, offset + start, offset + i);
      } else if (!TAG_NAME.test(name)) {
        error('local.attribute.name', { key: 'local.attribute.name', params: { name } }, offset + start, offset + i);
      }
      const afterName = i;
      while (i < raw.length && /\s/.test(raw[i])) i++;
      let value = 'true';
      if (raw[i] === '=') {
        i++; while (i < raw.length && /\s/.test(raw[i])) i++;
        const quote = raw[i++];
        if (quote !== '"' && quote !== "'") {
          error('local.attribute', { key: 'local.attribute.value-quoted', params: { name } }, offset + Math.max(0, i - 1), undefined);
          break;
        }
        let end = i;
        for (;;) {
          const close = raw.indexOf(quote, end), open = raw.indexOf('{{', end);
          if (open >= 0 && (close < 0 || open < close)) {
            const stop = scanInterpolationEnd(raw, open, raw.length);
            if (stop >= 0) { end = stop; continue; }
          }
          end = close;
          break;
        }
        if (end < 0) {
          error('local.attribute', { key: 'local.attribute.closing-quote', params: { name } }, offset + Math.max(0, i - 1), undefined);
          break;
        }
        value = decodeBasicEntities(raw.slice(i, end));
        i = end + 1;
      } else i = afterName;
      if (Object.hasOwn(attrs, name)) error('local.attribute.duplicate', { key: 'local.attribute.duplicate', params: { name } }, offset + start, offset + i);
      else attrs[name] = value;
      if (i < raw.length && !/\s|\//.test(raw[i])) {
        error('local.attribute', { key: 'local.attribute.separator' }, offset + i, undefined);
        break;
      }
    }
    return attrs;
  }

  const beginsLine = (offset: number) => /^[ \t]*$/.test(source.slice(sourceContext.lineStartAt(offset), offset));

  function readTagHeader(start: number, limit: number, quoteAware: boolean) {
    TAG_HEADER_RE.lastIndex = start;
    const match = TAG_HEADER_RE.exec(source);
    if (!match) return null;
    const head = start + match[0].length;
    if (head >= limit) return null;
    const boundary = source[head];
    let scanLimit = limit;
    if ((boundary === ' ' || boundary === '\t' || boundary === '\n' || boundary === '\r') && !known.has(match[2].toLowerCase()) && !beginsLine(start)) {
      const newline = source.indexOf('\n', head);
      if (newline >= 0) scanLimit = Math.min(limit, newline);
    }
    return { name: match[2], closing: !!match[1], head, scanLimit, close: htmlTagEnd(source, head, scanLimit, quoteAware) };
  }

  function tagAt(start: number, limit: number) {
    const h = readTagHeader(start, limit, true);
    if (!h) return null;
    if (h.close < 0) return { name: h.name, closing: h.closing, self: false, start, end: h.scanLimit, attrs: {}, head: h.head, unclosed: true };
    if (h.name.length > MAX_LOCAL_NAME_LENGTH) {
      error('local.budget.name', { key: 'local.budget.name.tag', params: { limit: MAX_LOCAL_NAME_LENGTH } }, start, start + 1 + h.name.length);
    }
    const rest = source.slice(h.head, h.close - 1);
    if (h.closing) {
      if (rest.trim()) error('local.tag.closing', { key: 'local.tag.closing', params: { name: h.name } }, start, h.close);
      return { name: h.name, closing: true, self: false, start, end: h.close, attrs: {}, head: h.head, unclosed: false };
    }
    return {
      name: h.name, closing: false, self: /\/\s*$/.test(rest), start, end: h.close,
      attrs: known.has(h.name.toLowerCase()) ? attributes(rest, h.head) : {}, head: h.head, unclosed: false,
    };
  }

  function scanTag(start: number, limit: number) {
    const h = readTagHeader(start, limit, false);
    if (!h || h.close < 0) return null;
    return { name: h.name, closing: h.closing, self: !h.closing && /\/\s*$/.test(source.slice(h.head, h.close - 1)), end: h.close };
  }

  function htmlLiteralEnd(start: number, limit: number, parent?: string, rawName?: string): number {
    if (!strict && rawName && HTML_RAW_TEXT_ELEMENTS.has(rawName.toLowerCase())) return limit;
    const boundary = /\r?\n[\t ]*\r?\n/.exec(source.slice(start, limit));
    let stop = boundary ? start + boundary.index : limit;
    if (parent) {
      const closing = new RegExp(`</${parent}\\s*>`, 'g');
      closing.lastIndex = start;
      const match = closing.exec(source);
      if (match && match.index < stop) stop = match.index;
    }
    return stop;
  }

  function rawBodyClose(
    from: number, name: string, limit: number, charge?: (units: number, start: number, end: number) => void,
  ): { bodyEnd: number; closeStart: number; closeEnd: number } | null {
    const stop = Math.min(limit, source.length), tag = `</${name}>`;
    for (let lineStart = from; lineStart <= stop;) {
      let lineEnd = source.indexOf('\n', lineStart);
      if (lineEnd < 0 || lineEnd > stop) lineEnd = stop;
      const contentEnd = lineEnd > lineStart && source[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
      charge?.(contentEnd - lineStart, lineStart, Math.max(lineStart + 1, contentEnd));
      let probe = lineStart;
      while (probe < contentEnd && (source[probe] === ' ' || source[probe] === '\t')) probe++;
      if (probe + tag.length <= contentEnd && source.startsWith(tag, probe)) {
        let after = probe + tag.length;
        while (after < contentEnd && (source[after] === ' ' || source[after] === '\t')) after++;
        if (after === contentEnd) return { bodyEnd: lineStart, closeStart: probe, closeEnd: contentEnd };
      }
      if (lineEnd >= stop) break;
      lineStart = lineEnd + 1;
    }
    return null;
  }

  function footnoteLabelAt(start: number, limit: number) {
    if (source[start] !== '[' || source[start + 1] !== '^') return null;
    const stop = Math.min(limit, start + 2 + MAX_FOOTNOTE_LABEL_LENGTH);
    let close = start + 2;
    for (; close < stop; close++) {
      const ch = source[close];
      if (ch === '\\' && /[!-/:-@\[\]\\^_`{|}~]/.test(source[close + 1] ?? '')) { close++; continue; }
      if (ch === ']') break;
      if (ch === '[' || ch === '\n' || ch === '\r') return null;
    }
    if (close >= stop || source[close] !== ']') return null;
    const label = source.slice(start + 2, close);
    const identifier = label.trim() ? normalizeFootnoteIdentifier(label) : '';
    return identifier ? { label, identifier, openEnd: start + 2, closeEnd: close + 1 } : null;
  }

  function definitionLabelAt(start: number) {
    const found = footnoteLabelAt(start, source.length);
    return found && source[found.closeEnd] === ':' ? { label: found.label, identifier: found.identifier, bodyStart: found.closeEnd + 1 } : null;
  }

  function htmlTagAt(start: number, limit: number, tableContext = false) {
    if (htmlSupport === undefined) return null;
    const match = /^<(\/?)([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/.exec(source.slice(start, Math.min(limit, start + 64)));
    if (!match) return null;
    const lower = match[2].toLowerCase();
    if (!HTML_NAMES.has(lower) && !(tableContext && HTML_TABLE_NAMES.has(lower))) return null;
    const head = start + match[0].length, close = htmlTagEnd(source, head, limit);
    if (close < 0) return null;
    const rest = source.slice(head, close - 1), closing = Boolean(match[1]);
    const scan = closing ? { attrs: Object.create(null), entries: [], invalid: [] } : scanHtmlAttributes(rest, head, decodeAttribute);
    return { lower, closing, self: !closing && /\/\s*$/.test(rest), rest, ...scan, start, head, end: close };
  }

  const containerCloseIndex = new Map<number, {
    scannedFrom: number;
    opens: Map<number, { name: string; close: { start: number; end: number } | null }>;
  }>();

  function indexContainerClosingTags(start: number, name: string, limit: number): { start: number; end: number } | null {
    const cached = containerCloseIndex.get(limit);
    if (cached && start >= cached.scannedFrom) {
      const entry = cached.opens.get(start);
      if (entry && entry.name === name) return entry.close;
      if (entry) return findClosingTag(start, name, limit, true, false, false);
    }
    const opens = new Map<number, { name: string; close: { start: number; end: number } | null }>();
    const stacks = new Map<string, number[]>();
    const rootEntry = { name, close: null as { start: number; end: number } | null };
    opens.set(start, rootEntry);
    stacks.set(name, [start]);
    for (let i = start; i < limit;) {
      const shield = protectedEnd(i, limit, true);
      if (shield !== null) { i = shield; continue; }
      if (source.startsWith('<!--', i)) { i = htmlCommentEnd(source, i, limit); continue; }
      if (source[i] === '<') {
        const tag = scanTag(i, limit);
        if (tag) {
          if (tag.closing) {
            const stack = stacks.get(tag.name);
            if (stack && stack.length) {
              const openAt = stack.pop()!;
              const entry = opens.get(openAt);
              if (entry) entry.close = { start: i, end: tag.end };
            }
          } else if (!tag.self) {
            let stack = stacks.get(tag.name);
            if (!stack) stacks.set(tag.name, stack = []);
            stack.push(tag.end);
            opens.set(tag.end, { name: tag.name, close: null });
          }
          i = tag.end;
          continue;
        }
      }
      i++;
    }
    if (!cached || start < cached.scannedFrom) {
      containerCloseIndex.set(limit, { scannedFrom: start, opens });
    }
    return rootEntry.close;
  }

  function findClosingTag(
    start: number, name: string, limit: number, insideContainer: boolean, htmlMode: boolean, ignoreCase = false,
  ): { start: number; end: number } | null {
    let depth = 1;
    for (let i = start; i < limit;) {
      const codeEnd = !insideContainer ? codeEndAt(i) : null;
      if (codeEnd !== null && codeEnd > i) { i = Math.min(codeEnd, limit); continue; }
      const shield = protectedEnd(i, limit, insideContainer);
      if (shield !== null) { i = shield; continue; }
      if (source.startsWith('<!--', i)) { i = htmlCommentEnd(source, i, limit); continue; }
      if (source[i] === '<') {
        const tag = htmlMode ? htmlTagAt(i, limit) : scanTag(i, limit);
        if (tag) {
          const tagName = 'lower' in tag ? tag.lower : tag.name;
          if (tagName === name || (!htmlMode && ignoreCase && tagName.toLowerCase() === name.toLowerCase())) {
            if (tag.closing) { if (--depth === 0) return { start: i, end: tag.end }; }
            else if (!tag.self && (!htmlMode || !HTML_VOID_ELEMENTS.has(name))) depth++;
          } else if (htmlMode && !tag.closing && (tagName === 'pre' || tagName === 'code') && !HTML_VOID_ELEMENTS.has(tagName)) {
            const inner = findClosingTag(tag.end, tagName, limit, insideContainer, true);
            if (inner) { i = inner.end; continue; }
          }
          i = tag.end;
          continue;
        }
      }
      i++;
    }
    return null;
  }

  function selectHtmlAttributes(lower: string, tag: ReturnType<typeof htmlTagAt> & {}): { ok: true; attrs: Record<string, string> } | { ok: false; attr: string } {
    if (!tag) return { ok: false, attr: '' };
    if (tag.invalid.length) return { ok: false, attr: tag.invalid[0].name };
    const attrs: Record<string, string> = Object.create(null);
    for (const { name, value } of tag.entries) {
      if (!isHtmlAttributeNameAllowed(lower, name)) return { ok: false, attr: name };
      const first = !Object.hasOwn(attrs, name);
      if (name === 'align' && LOCAL_HTML_ALIGN_ELEMENTS.has(lower)) {
        const align = htmlAlignValue(lower, value);
        if (!align) return { ok: false, attr: name };
        if (first) attrs.align = align;
      } else {
        if (!isValidHtmlAttributeValue(name, value)) return { ok: false, attr: name };
        if (first) attrs[name] = value;
      }
    }
    if (lower === 'details' && Object.hasOwn(attrs, 'open')) attrs.open = 'true';
    return { ok: true, attrs };
  }

  const unwrapSingleParagraph = (nodes: LocalNode[]) => nodes.length === 1 && nodes[0].type === 'paragraph' ? nodes[0].children ?? [] : nodes;
  const flattenParagraphs = (nodes: LocalNode[]) => nodes.flatMap(child => child.type === 'paragraph' ? child.children ?? [] : [child]);

  function buildHtmlNode(
    tag: { lower: string; start: number; head: number; end: number },
    close: { start: number; end: number }, attrs: Record<string, string>, context: HtmlNodeContext,
  ): LocalNode {
    const { start, lower } = tag, end = close.end;
    const bodyNodes = () => {
      const body = region(tag.end, close.start, undefined, start, tag.end, context.depth + 1, {
        footnote: context.footnote, indent: context.indent, container: context.container, definitions: [], stripBlockquote: context.stripBlockquote,
      });
      return convert(tag.end, close.start, body.tokens, context.indent, { literalHtml: context.footnote, stripBlockquote: context.stripBlockquote });
    };
    if (lower === 'code') return node('inlineCode', start, end, { value: decodeEntities(source.slice(tag.end, close.start)) });
    if (lower === 'pre') {
      const raw = source.slice(tag.end, close.start), wrapped = /^<code(?:\s[^>]*)?>([\s\S]*)<\/code>$/.exec(raw);
      return node('code', start, end, { value: decodeEntities(wrapped ? wrapped[1] : raw), attrs });
    }
    if (lower === 'ul' || lower === 'ol') {
      const ordered = lower === 'ol', startNumber = ordered && attrs.start !== undefined ? Number(attrs.start) : undefined;
      const items: LocalNode[] = [];
      for (const child of bodyNodes()) {
        if (child.type === 'list') items.push(...(child.children ?? []).filter(item => item.type === 'listItem'));
        else if (child.type === 'listItem') items.push(child);
        else if (child.type !== 'comment' && !(child.type === 'text' && !(child.value ?? '').trim())) {
          items.push(node('listItem', child.range.start, child.range.end, { children: child.type === 'paragraph' ? child.children ?? [] : [child] }));
        }
      }
      return node('list', start, end, { ordered, ...(ordered && startNumber !== undefined && Number.isFinite(startNumber) && { start: startNumber }), attrs, children: items });
    }
    if (lower === 'a' && attrs.href !== undefined) return node('link', start, end, { url: attrs.href, title: attrs.title ?? null, attrs, children: unwrapSingleParagraph(bodyNodes()) });
    if (lower === 'details') return node('details', start, end, { attrs, children: normalizeHtmlDetailsChildren(bodyNodes()) });
    if (/^h[1-6]$/.test(lower)) return node('heading', start, end, { depth: Number(lower[1]), attrs, children: flattenParagraphs(bodyNodes()) });
    if (lower === 'p') return node('paragraph', start, end, { attrs, children: flattenParagraphs(bodyNodes()) });
    if (lower === 'div' || lower === 'blockquote') return node(lower, start, end, { attrs, children: bodyNodes() });
    const type = lower === 'summary' ? 'summary' : lower === 'li' ? 'listItem' : lower === 'a' || lower === 'span' ? 'span' : HTML_INLINE_NODE_TYPES[lower] ?? lower;
    return node(type, start, end, { attrs, children: unwrapSingleParagraph(bodyNodes()) });
  }

  function protectedEnd(i: number, end: number, insideContainer: boolean): number | null {
    const ch = source[i];
    if (ch === '\\') return Math.min(end, i + 2);
    if (ch !== '`' && ch !== '~') return null;
    if ((insideContainer ? CONTAINER_FENCE_LINE : ROOT_FENCE_LINE).test(source.slice(sourceContext.lineStartAt(i), i))) {
      const lineEnd = source.indexOf('\n', i);
      const fenceLimit = lineEnd >= 0 && lineEnd < end ? lineEnd + 1 : end;
      const fence = /^(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)(?:\n|$)/.exec(source.slice(i, fenceLimit));
      if (fence) {
        const run = fence[1] ?? fence[2];
        const close = new RegExp(`^${insideContainer ? '[ \\t]*' : ' {0,3}'}${run[0]}{${run.length},}[ \\t]*\\r?$`, 'gm');
        close.lastIndex = i + fence[0].length;
        const match = close.exec(source);
        return match && match.index < end ? Math.min(end, match.index + match[0].length) : end;
      }
    }
    if (ch !== '`') return null;
    TICKS_RE.lastIndex = i;
    const ticks = TICKS_RE.exec(source)![0];
    if (i + ticks.length > end) return end;
    for (let next = source.indexOf(ticks, i + ticks.length); next >= 0 && next < end; next = source.indexOf(ticks, next + ticks.length)) {
      if (source[next - 1] !== '`' && source[next + ticks.length] !== '`') return next + ticks.length;
    }
    return i + ticks.length;
  }

  function commonIndent(start: number, end: number): number {
    let indent = Number.POSITIVE_INFINITY, fenceChar = '', fenceLength = 0;
    for (let pos = start; pos < end;) {
      const lineEnd = source.indexOf('\n', pos), stop = lineEnd < 0 || lineEnd > end ? end : lineEnd;
      if (sourceContext.lineStartAt(pos) === pos) {
        const text = source.slice(pos, stop);
        if (fenceChar) { if (new RegExp(`^[ \\t]*${fenceChar}{${fenceLength},}[ \\t]*\\r?$`).test(text)) fenceChar = ''; }
        else {
          const open = /^([ \t]*)(`{3,}(?=[^`]*$)|~{3,})/.exec(text);
          if (open) { indent = Math.min(indent, open[1].length); fenceChar = open[2][0]; fenceLength = open[2].length; }
          else if (text.trim() !== '') indent = Math.min(indent, /^[ \t]*/.exec(text)![0].length);
        }
        if (indent === 0) return 0;
      }
      if (stop >= end) break;
      pos = stop + 1;
    }
    return Number.isFinite(indent) ? indent : 0;
  }

  return {
    tagAt, scanTag, htmlLiteralEnd, beginsLine, footnoteLabelAt, definitionLabelAt,
    htmlTagAt, selectHtmlAttributes, buildHtmlNode, protectedEnd, commonIndent, rawBodyClose,
    htmlCloseEnd: (start: number, name: string, limit: number, insideContainer: boolean) => findClosingTag(start, name, limit, insideContainer, true),
    unknownTagEnd: (start: number, name: string, limit: number, insideContainer: boolean, ignoreCase = false) =>
      insideContainer && !ignoreCase
        ? indexContainerClosingTags(start, name, limit)
        : findClosingTag(start, name, limit, insideContainer, false, ignoreCase),
    interpolationEnd: (start: number, end: number) => scanInterpolationEnd(source, start, end),
  };
}
