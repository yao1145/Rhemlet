import type { LocalNode } from '../types';

/** One physical source line (LF, CRLF or CR terminated). */
export interface SourceLineFacts {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly blank: boolean;
  readonly indent: number;
  readonly quoteDepth: number;
  readonly fenced: boolean;
  readonly depth: number;
}

/** Shared read-only line and container scan for planning, budgets, and caching. */
export interface SourceFacts {
  readonly lines: readonly SourceLineFacts[];
  readonly maxMarkdownDepth: number;
  readonly potentialDepth: number;
  readonly fenceSpans: readonly { readonly from: number; readonly to: number }[];
}

function fenceRunAt(text: string, index: number): { readonly char: string; readonly length: number } | undefined {
  const char = text[index];
  if (char !== '`' && char !== '~') return undefined;
  let length = 0;
  while (text[index + length] === char) length++;
  return length >= 3 ? { char, length } : undefined;
}

function computeFacts(source: string): SourceFacts {
  if (!source.length) return { lines: [], maxMarkdownDepth: 0, potentialDepth: 0, fenceSpans: [] };
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\r') { if (source[i + 1] === '\n') i++; starts.push(i + 1); }
    else if (ch === '\n') starts.push(i + 1);
  }
  const lines: SourceLineFacts[] = [];
  const fenceSpans: { from: number; to: number }[] = [];
  const listColumns: number[] = [];
  let fence: { char: string; length: number } | null = null;
  let afterBlank = false;
  let maxMarkdownDepth = 0;
  let potentialDepth = 0;

  for (let i = 0; i < starts.length; i++) {
    const from = starts[i];
    let to = i + 1 < starts.length ? starts[i + 1] : source.length;
    while (to > from && (source[to - 1] === '\r' || source[to - 1] === '\n')) to--;
    const text = source.slice(from, to);
    let raw = from, potential = 0;
    while (raw < to) {
      while (source[raw] === ' ' || source[raw] === '\t') { potential += source[raw] === '\t' ? 4 : 1; raw++; }
      if (source[raw] === '>') { potential++; raw++; continue; }
      const marker = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t])/.exec(source.slice(raw, to));
      if (marker) { potential++; raw += marker[0].length; continue; }
      break;
    }
    potentialDepth = Math.max(potentialDepth, potential);
    const cursor = i === 0 && source.charCodeAt(0) === 0xfeff ? from + 1 : from;
    let indent = 0;
    while (source[cursor + indent] === ' ' || source[cursor + indent] === '\t') indent++;
    const blank = /^[ \t]*$/.test(source.slice(cursor, to));
    let probe = cursor;
    for (let spaces = 0; spaces < 3 && source[probe] === ' '; spaces++) probe++;
    const rest = source.slice(probe, to);
    const run = fenceRunAt(rest, 0);
    let fenced = false;
    if (fence) {
      if (run && run.char === fence.char && run.length >= fence.length && /^[ \t]*$/.test(rest.slice(run.length))) {
        fence = null;
        if (fenceSpans.length) fenceSpans[fenceSpans.length - 1].to = to;
      }
      fenced = true;
    } else if (run && (run.char !== '`' || rest.indexOf('`', run.length) < 0)) {
      fence = run;
      fenced = true;
      fenceSpans.push({ from, to: source.length });
    }
    let quoteDepth = 0;
    let depth = 0;
    if (!fenced && !blank) {
      let quoteCursor = cursor;
      for (;;) {
        let next = quoteCursor;
        for (let spaces = 0; spaces < 3 && source[next] === ' '; spaces++) next++;
        if (source[next] !== '>') break;
        quoteCursor = next + 1;
        if (source[quoteCursor] === ' ') quoteCursor++;
        quoteDepth++;
      }
      let markerCursor = quoteCursor;
      while (markerCursor < to && (source[markerCursor] === ' ' || source[markerCursor] === '\t')) markerCursor++;
      const marker = /^([-+*]|\d{1,9}[.)])(?=[ \t]|$)/.exec(source.slice(markerCursor, to));
      const indentAfterQuote = markerCursor - quoteCursor;
      if (marker && !(indentAfterQuote >= 4 && !listColumns.length)) {
        const column = markerCursor - cursor;
        while (listColumns.length && listColumns[listColumns.length - 1] >= column) listColumns.pop();
        listColumns.push(column);
      } else {
        while (listColumns.length && (indentAfterQuote < listColumns[listColumns.length - 1]
          || (afterBlank && indentAfterQuote <= listColumns[listColumns.length - 1]))) listColumns.pop();
      }
      depth = quoteDepth + listColumns.length;
      if (depth > maxMarkdownDepth) maxMarkdownDepth = depth;
    }
    afterBlank = !fenced && (blank || /^[ \t]*(?:>[ \t]*)*$/.test(text));
    lines.push({ from, to, text, blank, indent, quoteDepth, fenced, depth });
  }
  return { lines, maxMarkdownDepth, potentialDepth, fenceSpans };
}

export interface LexicalIndex {
  readonly lineStarts: number[];
  readonly delimiters: Uint32Array;
}

/** Compiler-private source index. Diagnostic line semantics remain LF-based. */
export class SourceContext {
  private lineStartsValue: number[] | undefined;
  private logicalLines: number | undefined;
  private factsValue: SourceFacts | undefined;
  constructor(readonly source: string, readonly lexical?: LexicalIndex) {
    this.lineStartsValue = lexical?.lineStarts;
  }
  get lineStarts(): number[] {
    if (this.lineStartsValue) return this.lineStartsValue;
    const starts = [0];
    for (let offset = this.source.indexOf('\n'); offset >= 0; offset = this.source.indexOf('\n', offset + 1)) {
      starts.push(offset + 1);
    }
    return this.lineStartsValue = starts;
  }
  get logicalLineCount(): number {
    if (this.logicalLines !== undefined) return this.logicalLines;
    let lines = this.source.length ? this.lineStarts.length : 0;
    for (let i = this.source.indexOf('\r'); i >= 0; i = this.source.indexOf('\r', i + 1)) {
      if (this.source[i + 1] !== '\n') lines++;
    }
    return this.logicalLines = lines;
  }
  get facts(): SourceFacts { return this.factsValue ??= computeFacts(this.source); }
  lineIndexAt(offset: number): number {
    const { lineStarts } = this;
    let low = 0, high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }
  lineStartAt(offset: number): number { return this.lineStarts[this.lineIndexAt(offset)]; }
}

interface Segment { from: number; to: number; source: number; step: 0 | 1 }

/** Piecewise affine mapping, including an explicit original-region EOF. */
export class MappedSource {
  private readonly chunks: string[] = [];
  private readonly segments: Segment[] = [];
  private end = 0;
  private recent = 0;
  length = 0;
  constructor(private readonly context: SourceContext) {}
  get segmentCount(): number { return this.segments.length; }
  private append(text: string, source: number, step: 0 | 1): void {
    if (!text.length) return;
    const previous = this.segments.at(-1);
    if (previous && previous.step === step && previous.source + (previous.to - previous.from) * step === source) {
      previous.to += text.length;
    } else {
      this.segments.push({ from: this.length, to: this.length + text.length, source, step });
    }
    this.chunks.push(text);
    this.length += text.length;
  }
  generated(text: string, source: number): void { this.append(text, source, 0); }
  original(from: number, to: number, indent = 0, stripBlockquote = false, stripBom = false): void {
    const { source } = this.context;
    if (stripBom && from === 0 && source.charCodeAt(0) === 0xfeff) from++;
    if (from >= to) return;
    if (!indent) { this.append(source.slice(from, to), from, 1); return; }
    const { lineStarts } = this.context;
    let line = this.context.lineIndexAt(from);
    while (from < to) {
      const start = lineStarts[line], lineEnd = lineStarts[line + 1] ?? source.length, end = Math.min(to, lineEnd);
      let skip = stripBlockquote ? (/^(?:[ \t]{0,3}>[ \t]?)+/.exec(source.slice(start, lineEnd))?.[0].length ?? 0) : 0;
      for (let spaces = 0; spaces < indent && (source[start + skip] === ' ' || source[start + skip] === '\t'); spaces++) skip++;
      const begin = Math.min(end, Math.max(from, start + skip));
      this.append(source.slice(begin, end), begin, 1);
      from = end;
      line++;
    }
  }
  finish(end: number): void { this.end = end; }
  text(): string { return this.chunks.join(''); }
  at(offset: number, fallback: number): number {
    if (offset === this.length) return this.end;
    if (offset < 0 || offset > this.length || !Number.isInteger(offset)) return fallback;
    let segment = this.segments[this.recent];
    if (!segment || offset < segment.from || offset >= segment.to) {
      let low = 0, high = this.segments.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >>> 1;
        if (this.segments[mid].from <= offset) low = mid;
        else high = mid - 1;
      }
      this.recent = low;
      segment = this.segments[low];
    }
    return segment ? segment.source + (offset - segment.from) * segment.step : fallback;
  }
}

/** Count Unicode code points (unpaired surrogates count as one). */
export function countLocalCodePoints(value: string): number {
  if (typeof value !== 'string') return 0;
  let count = 0;
  for (const _ch of value) count++;
  return count;
}

/** Prefix of at most `end` UTF-16 code units without splitting a surrogate pair. */
export function localCodeUnitPrefix(value: string, end: number): string {
  const prefix = value.slice(0, Math.max(0, end));
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

/** Iterative ordered traversal with memory proportional to depth. */
export function* walkLocalNodes(nodes: readonly LocalNode[], postorder = false): Generator<LocalNode> {
  const stack: { nodes: readonly LocalNode[]; index: number; owner?: LocalNode }[] = [{ nodes, index: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.nodes.length) {
      stack.pop();
      if (postorder && frame.owner) yield frame.owner;
      continue;
    }
    const node = frame.nodes[frame.index++];
    if (!postorder) yield node;
    if (node.children?.length) stack.push({ nodes: node.children, index: 0, owner: node });
    else if (postorder) yield node;
  }
}

export function plainText(node: LocalNode): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'fallback') return node.value ?? '';
  if (node.type === 'interpolation') return '\u0000';
  if (node.type === 'break') return ' ';
  return (node.children ?? []).map(plainText).join('');
}
