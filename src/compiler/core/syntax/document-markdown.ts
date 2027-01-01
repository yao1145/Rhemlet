import { ParseWorkBudget } from '../../../local/parsing/parse-budget';
import { MappedSource, SourceContext } from '../../../local/source/source-context';
import type { ParserWork } from './document-parser';
import {
  BLOCK_HTML_RESULTS, LocalBudgetError, MARK_BOUNDARY, MARK_CLOSE, MARK_OPEN,
  type ConvertOptions, type CreateNode, type ParseDiagnostic, type ParseMarkdown, type Token,
} from './document-internals';
import type { FastMarkdownPlan } from '../../../local/parsing/fast-markdown';
import type { LocalNode } from '../../../local/types';
import { normalizeFootnoteIdentifier } from '../../../local/parsing/footnotes';

const MARKER_PREFIX = '![';
const MARKER_SUFFIX = '](rhm-internal:placeholder)';
const MARKDOWN_WHITESPACE = /^[ \t\r\n]*$/;
const NODE_FIELDS = ['value', 'depth', 'ordered', 'start', 'checked', 'url', 'title', 'alt', 'lang', 'align'] as const;
const MARKER_RE = new RegExp(`${MARK_BOUNDARY}?(${MARK_OPEN}[0-9]+${MARK_CLOSE})${MARK_BOUNDARY}?`, 'g');
const PLACEHOLDER_RE = new RegExp(`${MARK_BOUNDARY}?!\\[(${MARK_OPEN}[0-9]+${MARK_CLOSE})\\]\\(rhm-internal:placeholder\\)${MARK_BOUNDARY}?`, 'g');
const BLOCK_UNWRAP = new Set(['math', 'fallback', 'footnoteDefinition', 'authorCss', 'authorJavaScript', 'extendedHtmlRaw']);

interface MarkdownConverterOptions {
  source: string; maxSyntaxNodes: number; budget: ParseWorkBudget; markdownBreaks: boolean;
  isInlineName: (name: string) => boolean; sourceContext: SourceContext; work: ParserWork;
  parseMarkdown: ParseMarkdown; readNodeCount: () => number; fastPlans: Set<FastMarkdownPlan>;
  node: CreateNode; reservedMarkers: Set<string>; sourceBomOffset: number;
  rootMarkdown: any; maskedAuthorBody: boolean; error: ParseDiagnostic;
}

function unescapeTablePipes(nodes: LocalNode[]) {
  for (const child of nodes) {
    if (child.type === 'interpolation' && child.value !== undefined) child.value = child.value.replace(/\\\|/g, '|');
    if (child.children) unescapeTablePipes(child.children);
  }
}

export function createMarkdownConverter({
  source, maxSyntaxNodes, budget, markdownBreaks, isInlineName, sourceContext,
  work, parseMarkdown, readNodeCount, fastPlans, node, reservedMarkers,
  sourceBomOffset, rootMarkdown, maskedAuthorBody, error,
}: MarkdownConverterOptions) {
  let markerSerial = 0;

  return function convert(start: number, end: number, tokens: Token[], indent = 0, options: ConvertOptions = {}): LocalNode[] {
    if (end > start) budget.charge(end - start, start, end);
    let masked = '', cursor = start, hasProse = false;
    const reuseRoot = start === 0 && end === source.length && tokens.length === 0
      && indent === 0 && !options.stripBlockquote && !options.literalHtml && !maskedAuthorBody
      && !rootMarkdown?.children.some((child: any) => child.plan?.shieldOnly);
    const mapped = new MappedSource(sourceContext);
    const sourceAt = (offset: number, fallback: number) => reuseRoot ? offset + sourceBomOffset : mapped.at(offset, fallback);
    const markers = new Map<number, { marker: string; end: number; node: LocalNode }>();
    const emphasisBoundaries = new Set<number>();
    const append = (text: string, from: number, linear: boolean) => {
      if (linear) { if (text.trim().length) hasProse = true; mapped.original(from, from + text.length, indent, options.stripBlockquote, true); }
      else mapped.generated(text, from);
    };
    const appendBoundary = (at: number) => { emphasisBoundaries.add(mapped.length); append(MARK_BOUNDARY, at, false); };

    let tree: any;
    if (reuseRoot) { masked = source.slice(sourceBomOffset); tree = rootMarkdown; rootMarkdown = undefined; }
    else {
      if (start === 0 && end === source.length) rootMarkdown = undefined;
      if (tokens.length && indent === 0 && !options.stripBlockquote && !reservedMarkers.size) {
        const blocks: LocalNode[] = [];
        let offset = start, length = end - start;
        for (const token of tokens) {
          const child = token.node;
          if (token.block === false || (child.type !== 'component' && child.type !== 'hostComponent')
            || isInlineName(child.name!) || !MARKDOWN_WHITESPACE.test(source.slice(offset, token.start))) break;
          blocks.push(child);
          length += 4 + MARKER_PREFIX.length + MARK_OPEN.length + String(markerSerial + blocks.length - 1).length
            + MARK_CLOSE.length + MARKER_SUFFIX.length - (token.end - token.start);
          offset = token.end;
        }
        if (blocks.length === tokens.length && MARKDOWN_WHITESPACE.test(source.slice(offset, end))) {
          budget.charge(length + 1, 0, length);
          markerSerial += blocks.length;
          return blocks;
        }
      }
      for (const token of tokens) {
        append(source.slice(cursor, token.start), cursor, true);
        let marker: string;
        do { marker = MARK_OPEN + markerSerial++ + MARK_CLOSE; } while (reservedMarkers.has(marker));
        const isComp = token.node.type === 'component' || token.node.type === 'hostComponent';
        const block = token.block ?? (token.node.type === 'math' || (isComp && !isInlineName(token.node.name!)));
        if (block) append('\n\n', token.start, false);
        const interpolation = token.node.type === 'interpolation';
        if (interpolation && /[*_]/.test(source[token.start - 1] ?? '')) appendBoundary(token.start);
        const markerStart = mapped.length;
        append(MARKER_PREFIX + marker + MARKER_SUFFIX, token.start, false);
        markers.set(markerStart, { marker, end: mapped.length, node: token.node });
        if (interpolation && /[*_]/.test(source[token.end] ?? '')) appendBoundary(token.end);
        if (block) append('\n\n', token.end, false);
        cursor = token.end;
      }
      append(source.slice(cursor, end), cursor, true);
      mapped.finish(end);
      masked = mapped.text();
      work.mappingSegments += mapped.segmentCount;
      const placeholders = new Map([...markers].filter(([, slot]) => slot.node.type === 'interpolation'));
      tree = parseMarkdown(masked, hasProse, { allowBraces: true, ...(placeholders.size && { placeholders }) });
    }

    const segmentSource = (after: number, first: string | undefined): number => {
      if (first === undefined) return after;
      let index = after;
      for (let skipped = 0; index < source.length && skipped < 32 && (source[index] === ' ' || source[index] === '\t' || source[index] === '>'); skipped++) index++;
      return index < source.length && source[index] === first ? index : after;
    };

    function textNodes(raw: any, from: number, to: number): LocalNode[] {
      const value: unknown = raw.value;
      if (typeof value !== 'string' || !value) return [];
      const rawStart = raw.position?.start?.offset, rawEnd = raw.position?.end?.offset;
      if (!markdownBreaks || !/[\r\n]/.test(value) || !Number.isInteger(rawStart) || !Number.isInteger(rawEnd)
        || rawStart < 0 || rawEnd <= rawStart || rawEnd > masked.length) return [node('text', from, to, { value })];
      const newlines: { start: number; end: number; literal?: boolean }[] = [];
      for (let i = rawStart; i < rawEnd; i++) {
        if (masked[i] === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(masked[i + 1] ?? '')) { i++; continue; }
        if (masked[i] === '&') {
          const entity = /^&(?:#(?:[xX][\da-fA-F]{1,6}|\d{1,7})|NewLine);/.exec(masked.slice(i, Math.min(rawEnd, i + 34)))?.[0];
          if (entity) {
            const decoded = entity === '&NewLine;' ? 10 : Number.parseInt(entity.slice(entity[2].toLowerCase() === 'x' ? 3 : 2, -1), entity[2].toLowerCase() === 'x' ? 16 : 10);
            if (decoded === 10 || decoded === 13) newlines.push({ start: i, end: i + entity.length, literal: true });
            i += entity.length - 1;
            continue;
          }
        }
        if (masked[i] === '\r') { const stop = i + 1 < rawEnd && masked[i + 1] === '\n' ? i + 2 : i + 1; newlines.push({ start: i, end: stop }); i = stop - 1; }
        else if (masked[i] === '\n') newlines.push({ start: i, end: i + 1 });
      }
      if (!newlines.length) return [node('text', from, to, { value })];
      const result: LocalNode[] = [];
      let segmentValue = 0, sourceStart = from, next = 0;
      for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch !== '\n' && ch !== '\r') continue;
        const lineEnding = newlines[next++];
        if (!lineEnding) break;
        const valueEnd = !lineEnding.literal && ch === '\r' && value[i + 1] === '\n' ? i + 2 : i + 1;
        if (!lineEnding.literal) {
          const breakStart = sourceAt(lineEnding.start, sourceStart), breakEnd = breakStart + (lineEnding.end - lineEnding.start);
          if (i > segmentValue) result.push(node('text', sourceStart, breakStart, { value: value.slice(segmentValue, i) }));
          result.push(node('break', breakStart, breakEnd));
          segmentValue = valueEnd;
          sourceStart = segmentSource(sourceAt(lineEnding.end, breakEnd), value[valueEnd]);
        }
        i = valueEnd - 1;
      }
      if (segmentValue < value.length) result.push(node('text', sourceStart, to, { value: value.slice(segmentValue) }));
      return result;
    }

    let markerSlots: Map<string, { node: LocalNode }> | undefined;
    /** Put the authored source back where Markdown kept a placeholder as literal text. */
    const restoreSource = (text: string, pattern: RegExp) => {
      if (text.indexOf(MARK_OPEN) < 0) return text;
      markerSlots ??= new Map([...markers.values()].map(slot => [slot.marker, slot]));
      return text.replace(pattern, (whole, marker: string) => {
        const slot = markerSlots!.get(marker);
        return slot ? source.slice(slot.node.range.start, slot.node.range.end) : whole;
      });
    };

    function transform(raw: any, children?: LocalNode[]): LocalNode[] {
      const from = sourceAt(raw.position?.start?.offset ?? 0, start), to = sourceAt(raw.position?.end?.offset ?? masked.length, end);
      if (raw.type === 'rhmFastBlock') {
        const plan = raw.plan as FastMarkdownPlan, base = raw.position.start.offset;
        fastPlans.add(plan);
        const overflow = plan.overflowAt(maxSyntaxNodes - readNodeCount());
        if (overflow) throw new LocalBudgetError('local.budget', `Syntax nodes exceed the limit of ${maxSyntaxNodes}.`,
          sourceAt(base + overflow.start, from), sourceAt(base + overflow.end, to), 'local.budget.nodes', { limit: maxSyntaxNodes }, maxSyntaxNodes + 1);
        const emitted = plan.emit((type, begin, finish, extra) => {
          if (type !== 'rhmOpaque') return node(type, sourceAt(base + begin, from), sourceAt(base + finish, to), extra);
          const slot = markers.get(base + begin);
          if (!slot || slot.node.type !== 'interpolation' || slot.end !== base + finish || slot.marker !== extra?.value) throw new Error('Invalid interpolation placeholder');
          markers.delete(base + begin);
          return slot.node;
        });
        for (const block of emitted) if (block.type === 'table' && block.children) unescapeTablePipes(block.children);
        return emitted;
      }
      if (raw.type === 'image') {
        const slot = markers.get(raw.position?.start?.offset);
        if (slot && raw.position.end.offset === slot.end && raw.url === 'rhm-internal:placeholder' && raw.alt === slot.marker) {
          markers.delete(raw.position.start.offset);
          return slot.node.type === 'comment' ? [] : [slot.node];
        }
      }
      if (raw.type === 'text') {
        let begin = raw.position.start.offset, finish = raw.position.end.offset, value = restoreSource(raw.value as string, PLACEHOLDER_RE);
        while (begin < finish && emphasisBoundaries.has(begin)) { begin++; value = value.slice(1); }
        while (finish > begin && emphasisBoundaries.has(finish - 1)) { finish--; value = value.slice(0, -1); }
        return begin !== raw.position.start.offset || finish !== raw.position.end.offset
          ? textNodes({ ...raw, value, position: { start: { offset: begin }, end: { offset: finish } } }, sourceAt(begin, from), sourceAt(finish, to))
          : textNodes(value === raw.value ? raw : { ...raw, value }, from, to);
      }
      if (raw.type === 'footnoteReference' || raw.type === 'footnoteDefinition') {
        const label = typeof raw.label === 'string' && raw.label ? raw.label : String(raw.identifier ?? '');
        const identifier = normalizeFootnoteIdentifier(String(raw.identifier ?? label));
        return [node(raw.type, from, to, raw.type === 'footnoteDefinition' ? { identifier, label, children: children ?? [] } : { identifier, label })];
      }
      if (raw.type === 'paragraph') {
        if (!children?.length) return [];
        const only = children[0];
        if (children.length === 1 && (BLOCK_UNWRAP.has(only.type) || BLOCK_HTML_RESULTS.has(only.type)
          || ((only.type === 'component' || only.type === 'hostComponent') && !isInlineName(only.name!)))) return children;
      }
      if (raw.type === 'html') {
        if (options.literalHtml) return typeof raw.value === 'string' && raw.value ? [node('text', from, to, { value: raw.value })] : [];
        error('local.html', { key: 'local.html' }, from, to);
        return [];
      }
      const result = node(raw.type, from, to);
      for (const key of NODE_FIELDS) if (raw[key] !== undefined) (result as any)[key] = raw[key];
      if (typeof result.alt === 'string') result.alt = restoreSource(result.alt, MARKER_RE);
      if (typeof result.url === 'string') result.url = restoreSource(result.url, PLACEHOLDER_RE);
      if (typeof result.title === 'string') result.title = restoreSource(result.title, PLACEHOLDER_RE);
      if (children) result.children = children;
      if (raw.type === 'table' && result.children) unescapeTablePipes(result.children);
      return [result];
    }

    /** A bare URL swallows the start of a following placeholder; end the link there and keep the token. */
    function splitAutolinks(children: any[]): any[] {
      const result: any[] = [];
      for (let i = 0; i < children.length; i++) {
        const raw = children[i], label = raw.type === 'link' && raw.children.length === 1 ? raw.children[0] : undefined;
        const cut = label?.type === 'text' && label.position ? label.value.indexOf(MARKER_PREFIX + MARK_OPEN) : -1;
        const markerEnd = cut < 0 ? -1 : label.value.indexOf(MARK_CLOSE, cut + MARKER_PREFIX.length);
        // The label is decoded Markdown text. Find the synthetic marker in
        // the source instead of adding its decoded index to a raw offset.
        const from = markerEnd < 0 ? -1 : masked.indexOf(label.value.slice(cut, markerEnd + MARK_CLOSE.length), label.position.start.offset);
        const slot = markers.get(from), next = children[i + 1];
        if (cut <= 0 || !slot || from >= raw.position.end.offset || raw.position.end.offset >= slot.end
          || next?.type !== 'text' || !next.value.startsWith(MARKER_SUFFIX)) { result.push(raw); continue; }
        const position = { start: raw.position.start, end: { offset: from } };
        result.push(
          { ...raw, url: raw.url.slice(0, raw.url.indexOf(MARKER_PREFIX + MARK_OPEN)), position, children: [{ ...label, value: label.value.slice(0, cut), position }] },
          { type: 'image', url: 'rhm-internal:placeholder', alt: slot.marker, position: { start: { offset: from }, end: { offset: slot.end } } },
        );
        const rest = next.value.slice(MARKER_SUFFIX.length);
        if (rest) result.push({ ...next, value: rest, position: { start: { offset: slot.end }, end: next.position.end } });
        i++;
      }
      return result;
    }

    const frames: { raw: any; index: number; children?: LocalNode[] }[] = [{ raw: tree, index: 0, children: [] }];
    while (frames.length) {
      const frame = frames.at(-1)!;
      if (frame.raw.children && frame.index < frame.raw.children.length) {
        let raw = frame.raw.children[frame.index++];
        if (markers.size && raw.children?.some((child: any) => child.type === 'link')) raw = { ...raw, children: splitAutolinks(raw.children) };
        frames.push({ raw, index: 0, children: raw.children ? [] : undefined });
        continue;
      }
      frames.pop();
      if (!frames.length) return frame.children ?? [];
      frames.at(-1)!.children!.push(...transform(frame.raw, frame.children));
    }
    return [];
  };
}
