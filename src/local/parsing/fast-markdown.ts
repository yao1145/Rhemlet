import type { LocalNode } from '../types';

interface FastNode {
  type: string;
  position: { start: { offset: number }; end: { offset: number } };
  children?: FastNode[];
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  checked?: null;
  align?: ('left' | 'right' | 'center' | null)[];
}
interface Line { from: number; to: number; text: string }
interface Cell { from: number; to: number; left: number; right: number }
interface NodeExtra<N> {
  value?: string; depth?: number; ordered?: boolean; start?: number | null;
  checked?: null; align?: ('left' | 'right' | 'center' | null)[]; children?: N[];
}
type ScanCreate<N> = (type: string, from: number, to: number, extra: NodeExtra<N>) => N;
interface TokenBase<T extends string> { readonly type: T; readonly from: number; readonly to: number; readonly value: string }

export type InlineTextToken = TokenBase<'text'>;
export type InlineStrongToken = TokenBase<'strong'>;
export type InlineOpaqueToken = TokenBase<'opaque'>;
export type InlineToken = InlineTextToken | InlineStrongToken | InlineOpaqueToken | TokenBase<'inlineCode'>;
export type InlinePlan = readonly InlineToken[];
export type InlinePlanLookup = ReadonlyMap<string, InlinePlan | undefined>;

export interface FastMarkdownPlan {
  readonly fencedCode?: true;
  readonly shieldOnly?: boolean;
  readonly nodeCount: number;
  readonly blockCount: number;
  readonly source: string;
  readonly rows: ReadonlyMap<string, InlinePlan | undefined>;
  overflowAt(remaining: number): { start: number; end: number } | undefined;
  emit(create: (type: string, start: number, end: number, extra?: Partial<LocalNode>) => LocalNode): LocalNode[];
}

export interface FastMarkdownContext {
  readonly shield?: (text: string, offset: number) => string | undefined;
  readonly allowBraces?: boolean;
  readonly offset?: number;
  readonly placeholders?: ReadonlyMap<number, { readonly end: number; readonly marker: string }>;
}

export type CacheLookup<T> = { readonly hit: true; readonly value: T | undefined } | { readonly hit: false };

export interface FastMarkdownCache {
  readPlan(text: string): CacheLookup<FastMarkdownPlan>;
  writePlan(text: string, value: FastMarkdownPlan | undefined): void;
  readInline(text: string): CacheLookup<InlinePlan>;
  writeInline(text: string, value: InlinePlan | undefined): void;
  noteInlineReuse?(kind: 'row' | 'item'): void;
  notePlanReuse?(): void;
}

type InlineLookup = (from: number, to: number, kind?: 'row' | 'item') => InlinePlan | undefined;

const itemMarker = /^([-+*]|\d{1,9}[.)]) /;
const atxHeading = /^(#{1,6}) (?=[^ #])[^#]+$/;
const fenceOpen = /^(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+.#-]+)?[ \t]*(?:\r\n|\r|\n)/;
const fenceClose = /(?:\r\n|\r|\n)(`{3,}|~{3,})$/;
const emptyFenceClose = /^(`{3,}|~{3,})$/;
const noRows: ReadonlyMap<string, InlinePlan | undefined> = new Map();
const opaquePattern = /!\[(\ue000[0-9]+\ue001)\]\(rhm-internal:placeholder\)/g;
const inlineCodePattern = /(?<![`\\])`([^\s`|\0](?:[^`|\r\n\0]*[^\s`|\0])?)`(?!`)/g;

/** Plan an unindented, closed fence with a plain language name. */
export function planFencedMarkdown(source: string): FastMarkdownPlan | undefined {
  const open = fenceOpen.exec(source);
  if (!open || source.includes('\0')) return;
  const body = source.slice(open[0].length);
  const close = emptyFenceClose.exec(body) ?? fenceClose.exec(body);
  if (!close || close[1][0] !== open[1][0] || close[1].length < open[1].length) return;
  const value = body.slice(0, close.index);
  const earlierClose = open[1][0] === '`' ? /(?:^|[\r\n]) {0,3}(`+)[ \t]*(?=[\r\n]|$)/g : /(?:^|[\r\n]) {0,3}(~+)[ \t]*(?=[\r\n]|$)/g;
  for (const match of value.matchAll(earlierClose)) if (match[1].length >= open[1].length) return;
  const range = { start: 0, end: source.length };
  const extra = { value, lang: open[2] ?? null };
  return {
    source, fencedCode: true, nodeCount: 1, blockCount: 1, rows: noRows,
    overflowAt: (remaining) => (remaining === 0 ? range : undefined),
    emit: (create) => [create('code', 0, source.length, extra as Partial<LocalNode>)],
  };
}

function readLines(source: string, context?: FastMarkdownContext): Line[] | undefined {
  let checked = context?.placeholders ? source.replace(opaquePattern, (match, marker, at) => {
    const slot = context.placeholders!.get(at + (context.offset ?? 0));
    return slot && slot.marker === marker && slot.end === at + (context.offset ?? 0) + match.length ? 'x'.repeat(match.length) : match;
  }) : source;
  if (checked.includes('`')) checked = checked.replace(inlineCodePattern, (span) => 'x'.repeat(span.length));
  if (source.includes('\ufeff') || /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\\`_\[\]<>!~&$@]/.test(checked)
    || (!context?.allowBraces && /[{}]/.test(source)) || checked.includes('://') || /www\./i.test(checked)) return;
  const lines: Line[] = [];
  for (let from = 0; from < source.length;) {
    let to = from;
    while (to < source.length && source[to] !== '\r' && source[to] !== '\n') to++;
    const text = source.slice(from, to);
    if (text.startsWith(' ') || text.endsWith(' ') || (text.includes('#') && !atxHeading.test(text))) return;
    lines.push({ from, to, text });
    from = source[to] === '\r' && source[to + 1] === '\n' ? to + 2 : to + 1;
  }
  return lines;
}

function computeInlinePlan(text: string, opaque = false): InlinePlan | undefined {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  const flushText = (end: number) => {
    if (end > cursor) tokens.push({ type: 'text', from: cursor, to: end, value: text.slice(cursor, end) });
  };
  while (cursor < text.length) {
    let open = cursor;
    while (open < text.length && text[open] !== '*' && text[open] !== '`' && !(opaque && text[open] === '!')) open++;
    if (open === text.length) { flushText(text.length); break; }
    if ((opaque && text[open] === '!') || text[open] === '`') {
      const pattern = text[open] === '!' ? opaquePattern : inlineCodePattern;
      pattern.lastIndex = open;
      const match = pattern.exec(text);
      if (!match || match.index !== open) return;
      flushText(open);
      cursor = open + match[0].length;
      tokens.push({ type: text[open] === '!' ? 'opaque' : 'inlineCode', from: open, to: cursor, value: match[1] });
      continue;
    }
    if (text.slice(open, open + 2) !== '**' || (open > 0 && text[open - 1] !== ' ')) return;
    let close = open + 2;
    while (close < text.length && text[close] !== '*') close++;
    if (close + 2 > text.length || text.slice(close, close + 2) !== '**'
      || (close + 2 < text.length && !/[ .,;:?)\-]/.test(text[close + 2]))) return;
    const value = text.slice(open + 2, close);
    if (!/^[\p{L}\p{N}](?:[\p{L}\p{N} .,:;()/-]*[\p{L}\p{N}])?$/u.test(value)) return;
    flushText(open);
    tokens.push({ type: 'strong', from: open, to: close + 2, value });
    cursor = close + 2;
  }
  return tokens;
}

function scan<N>(source: string, lines: readonly Line[], build: ScanCreate<N>, inlinePlan: InlineLookup): N[] | undefined {
  const inline = (from: number, to: number, kind?: 'row' | 'item'): N[] | undefined => {
    const plan = inlinePlan(from, to, kind);
    return plan?.map((t) => t.type === 'strong'
      ? build('strong', from + t.from, from + t.to, { children: [build('text', from + t.from + 2, from + t.to - 2, { value: t.value })] })
      : build(t.type === 'opaque' ? 'rhmOpaque' : t.type, from + t.from, from + t.to, { value: t.value }));
  };
  const prose = (from: number, to: number, kind?: 'row' | 'item'): N | undefined => {
    const text = source.slice(from, to);
    if (!text || /^[ >+=-]/.test(text) || itemMarker.test(text) || /^\d{1,9}[.)]$/.test(text)
      || text.includes('|') || (!kind && text.startsWith('!['))) return;
    const children = inline(from, to, kind);
    return children && build('paragraph', from, to, { children });
  };
  const cells = (line: Line): Cell[] | undefined => {
    if (!line.text.startsWith('|') || !line.text.endsWith('|') || line.text.length < 2) return;
    const result: Cell[] = [];
    for (let left = line.from, right = left + 1; right < line.to; right++) {
      if (source[right] !== '|') continue;
      let from = left + 1, to = right;
      while (source[from] === ' ' && from < to) from++;
      while (source[to - 1] === ' ' && to > from) to--;
      result.push({ from, to, left, right });
      left = right;
    }
    return result;
  };
  const row = (line: Line, parts: Cell[]): N | undefined => {
    const children: N[] = [];
    for (let i = 0; i < parts.length; i++) {
      const cell = parts[i], content = inline(cell.from, cell.to, 'row');
      if (!content) return;
      children.push(build('tableCell', cell.left, i === parts.length - 1 ? line.to : cell.right, { children: content }));
    }
    return build('tableRow', line.from, line.to, { children });
  };

  const children: N[] = [];
  for (let i = 0; i < lines.length;) {
    const first = lines[i];
    if (!first.text) { i++; continue; }
    const heading = first.text[0] === '#' ? atxHeading.exec(first.text) : null;
    const marker = heading ? null : itemMarker.exec(first.text);
    if (heading) {
      const content = inline(first.from + heading[1].length + 1, first.to);
      if (!content) return;
      children.push(build('heading', first.from, first.to, { depth: heading[1].length, children: content }));
      i++;
    } else if (marker) {
      const items: N[] = [], ordered = marker[1].length > 1, style = ordered ? marker[1].at(-1) : marker[1];
      while (i < lines.length) {
        const line = lines[i], next = itemMarker.exec(line.text);
        if (!next || (ordered ? next[1].length === 1 || next[1].at(-1) !== style : next[1] !== style)) break;
        const paragraph = prose(line.from + next[0].length, line.to, 'item');
        if (paragraph === undefined) return;
        items.push(build('listItem', line.from, line.to, { checked: null, children: [paragraph] }));
        i++;
      }
      let following = i;
      while (following < lines.length && !lines[following].text) following++;
      if (following < lines.length && itemMarker.test(lines[following].text)) return;
      children.push(build('list', first.from, lines[i - 1].to, { ordered, start: ordered ? parseInt(marker[1], 10) : null, children: items }));
    } else if (first.text.startsWith('|')) {
      const header = cells(first), delimiter = lines[i + 1] && cells(lines[i + 1]);
      if (!header?.length || !delimiter || header.length !== delimiter.length) return;
      const align: NonNullable<FastNode['align']> = [];
      for (const cell of delimiter) {
        const text = source.slice(cell.from, cell.to);
        if (!/^:?-+:?$/.test(text)) return;
        align.push(text.startsWith(':') ? text.endsWith(':') ? 'center' : 'left' : text.endsWith(':') ? 'right' : null);
      }
      const head = row(first, header);
      if (head === undefined) return;
      const rows = [head];
      for (i += 2; i < lines.length && lines[i].text.startsWith('|'); i++) {
        const parts = cells(lines[i]);
        const next = parts && parts.length === header.length ? row(lines[i], parts) : undefined;
        if (next === undefined) return;
        rows.push(next);
      }
      children.push(build('table', first.from, lines[i - 1].to, { align, children: rows }));
    } else {
      const paragraph = prose(first.from, first.to);
      if (paragraph === undefined) return;
      children.push(paragraph);
      i++;
    }
    if (i < lines.length && lines[i].text) return;
  }
  return children;
}

function buildPlan(
  source: string,
  cache?: FastMarkdownCache,
  rowPlans?: InlinePlanLookup,
  context?: FastMarkdownContext,
  validatedLines?: Line[],
): FastMarkdownPlan | undefined {
  const lines = validatedLines ?? readLines(source, context);
  if (!lines) return;
  const local = new Map<string, InlinePlan | undefined>();
  const inlinePlan: InlineLookup = (from, to, kind) => {
    const text = source.slice(from, to);
    if (local.has(text)) return local.get(text);
    const cacheKey = context?.placeholders ? `\0opaque\0${text}` : text;
    if (rowPlans?.has(text)) {
      const plan = rowPlans.get(text);
      local.set(text, plan);
      if (kind && plan !== undefined) cache?.noteInlineReuse?.(kind);
      return plan;
    }
    const cached = cache?.readInline(cacheKey);
    if (cached?.hit) {
      if (kind && cached.value !== undefined) cache?.noteInlineReuse?.(kind);
      local.set(text, cached.value);
      return cached.value;
    }
    const plan = computeInlinePlan(text, Boolean(context?.placeholders));
    local.set(text, plan);
    cache?.writeInline(cacheKey, plan);
    return plan;
  };
  let nodeCount = 0;
  const blocks = scan<null>(source, lines, (type) => { if (type !== 'rhmOpaque') nodeCount += 1; return null; }, inlinePlan);
  if (!blocks) return;
  return {
    nodeCount, blockCount: blocks.length, source, rows: local,
    overflowAt(remaining: number): { start: number; end: number } | undefined {
      const target = remaining + 1;
      if (!Number.isSafeInteger(target) || target < 1 || target > nodeCount) return;
      let index = 0, found: { start: number; end: number } | undefined;
      const stop = {};
      try {
        scan<null>(source, lines, (type, start, end) => {
          if (type !== 'rhmOpaque' && ++index === target) { found = { start, end }; throw stop; }
          return null;
        }, inlinePlan);
      } catch (cause) { if (cause !== stop) throw cause; }
      return found;
    },
    emit(create) {
      const nodes = scan<LocalNode>(source, lines, (type, start, end, extra) =>
        create(type, start, end, extra as unknown as Partial<LocalNode>), inlinePlan);
      if (!nodes) throw new Error('Fast Markdown plan became invalid during emission.');
      return nodes;
    },
  };
}

/** Legacy offset-only scanner for inputs with a pipe or list marker. */
export function parseFastMarkdown(source: string): FastNode | undefined {
  if (!source.includes('|') && !itemMarker.test(source) && !/[\r\n](?:[-+*]|\d{1,9}[.)]) /.test(source)) return;
  const lines = readLines(source);
  if (!lines) return;
  const make = (type: string, from: number, to: number, extra: Partial<FastNode> = {}): FastNode =>
    ({ type, position: { start: { offset: from }, end: { offset: to } }, ...extra });
  const children = scan<FastNode>(source, lines, make, (from, to) => computeInlinePlan(source.slice(from, to)));
  return children && make('root', 0, source.length, { children });
}

/** Validate the input before exposing a lazy, session-cacheable fast Markdown plan. */
export function planFastMarkdown(
  source: string,
  cache?: FastMarkdownCache,
  rowPlans?: InlinePlanLookup,
  context?: FastMarkdownContext,
): FastMarkdownPlan | undefined {
  const lines = context?.placeholders ? readLines(source, context) : undefined;
  if (context?.placeholders && !lines) return;
  const key = context ? `\0${context.allowBraces ? 'braces' : ''}${context.placeholders ? 'opaque' : ''}\0${source}` : source;
  const cached = cache?.readPlan(key);
  if (cached?.hit) {
    if (cached.value !== undefined) cache?.notePlanReuse?.();
    return cached.value;
  }
  const plan = buildPlan(source, cache, rowPlans, context, lines);
  cache?.writePlan(key, plan);
  return plan;
}
