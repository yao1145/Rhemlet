import type { BlockOptions } from '../../core/syntax/block-parser';
import { parseInline } from './references';
import { sequenceOf } from '../../core/syntax/sequence';
import { shiftNodes, syntaxFacts, type GreenBlock, type GreenNode } from '../../core/syntax/syntax';
import { RECORD_WORDS } from './wasm';

export const enum Kind {
  Blank, TextBlock, InlineBlock, Code, Tag, Rule, Interpolation, List, Quote, Item, Table, Cell, Math, Definition, IndentedCode, Attribute, Region,
}

const ALIGNMENT = [null, 'left', 'right', 'center'] as const;

export function invalid(): never { throw new Error('Invalid compiler V3 syntax arena'); }

const unescapePipes = (node: GreenNode): GreenNode => node.children
  ? { ...node, children: node.children.map(unescapePipes) }
  : node.type === 'inlineCode' || node.type === 'interpolation' ? { ...node, value: node.value!.replace(/\\\|/g, '|') } : node;

function listMarkerMeta(source: string, marker: number) {
  const num = Number.parseInt(source.slice(marker, marker + 10), 10), ordered = Number.isFinite(num);
  return { ordered, start: ordered ? num : null };
}

export function readTable(source: string, words: Uint32Array, owner: number, base: number, options: BlockOptions, flat = false) {
  const start = words[owner + 1], end = words[owner + 2], next = words[owner + 3];
  const separator = words[owner + 4], body = words[owner + 5], columns = words[owner + 6];
  if (!columns || separator <= start || body <= separator || columns > words.length / RECORD_WORDS) invalid();
  const align: (typeof ALIGNMENT[number])[] = [], rows: GreenBlock[] = [], flatRows: GreenNode[] = [];
  let syntaxNodes = 0, lexicalRows = 0, cursor = owner + RECORD_WORDS, header: GreenNode | undefined, row = start;
  while (row < end) {
    const origin = row === start || flat ? base : row, children: GreenNode[] = [];
    let left = row;
    for (let column = 0; column < columns; column++, cursor += RECORD_WORDS) {
      const right = words[cursor + 2], from = words[cursor + 4], to = words[cursor + 5], arg = words[cursor + 6];
      if (words[cursor] !== Kind.Cell || words[cursor + 1] !== left || right <= left || right > end
        || from <= left || to < from || to > right || words[cursor + 3] !== right + Number(column < columns - 1)) invalid();
      if (row === separator) { if (arg > 3) invalid(); align.push(ALIGNMENT[arg]); }
      else {
        let content: readonly GreenNode[];
        if (arg === 6) {
          if (to - from < 4 || !source.startsWith('{{', from) || !source.startsWith('}}', to - 2)) invalid();
          content = [{ type: 'interpolation', from: from - origin, to: to - origin, value: source.slice(from + 2, to - 2).trim() }];
        } else if (arg === 4 || arg === 5) {
          const code = arg === 5;
          if (code && to - from < 3) invalid();
          content = to === from ? [] : [{ type: code ? 'inlineCode' : 'text', from: from - origin, to: to - origin, value: code ? source.slice(from + 1, to - 1) : source.slice(from, to) }];
        } else {
          if (arg) invalid();
          const value = source.slice(from, to), parsed = parseInline(value, 0, value.length, options);
          if (!parsed) return;
          content = shiftNodes(value.includes('\\|') ? parsed.map(unescapePipes) : parsed, from - origin);
        }
        children.push({ type: 'tableCell', from: left - origin, to: right - origin, children: content });
      }
      left = right;
    }
    const after = left === end ? next : left + (source.startsWith('\r\n', left) ? 2 : 1);
    if (row === separator) { if (left !== end && after !== body) invalid(); }
    else {
      const node: GreenNode = { type: 'tableRow', from: row - origin, to: left - origin, children };
      if (row === start) { if (after !== separator) invalid(); header = node; }
      else if (flat) flatRows.push(node);
      else {
        const facts = syntaxFacts(node);
        rows.push({ width: after - row, node, ...facts });
        syntaxNodes += facts.syntaxNodes;
        lexicalRows += Number(facts.hasLexical);
      }
    }
    row = after;
  }
  if (!header || row !== next || align.length !== columns) invalid();
  if (flat) return { node: { type: 'table', from: start - base, to: end - base, align, children: [header, ...flatRows] } as GreenNode, cursor };
  return {
    node: {
      type: 'table', from: start - base, to: end - base, align, children: [header],
      tableBody: { from: (rows.length ? body : next) - base, columns, rows: sequenceOf(rows, item => item.width), syntaxNodes, lexicalRows },
    } as GreenNode,
    cursor,
  };
}

function quoteBody(source: string, words: Uint32Array, owner: number, base: number, options: BlockOptions) {
  const count = words[owner + 6], segments: { offset: number; delta: number }[] = [];
  let value = '';
  for (let i = 1; i <= count; i++) {
    const part = owner + i * RECORD_WORDS, start = words[part + 4];
    segments.push({ offset: value.length, delta: start - base - value.length });
    value += source.slice(start, words[part + (i === count ? 5 : 3)]);
  }
  const children = parseInline(value, 0, value.length, options);
  if (!children) return;
  const offset = (at: number) => {
    let low = 0, high = segments.length;
    while (low + 1 < high) { const mid = (low + high) >>> 1; if (segments[mid].offset <= at) low = mid; else high = mid; }
    return segments[low].delta;
  };
  const remap = (node: GreenNode): GreenNode => ({
    ...node, from: node.from + offset(node.from), to: node.to + offset(node.to - 1),
    ...(node.children && { children: node.children.map(remap) }),
  });
  return children.map(remap);
}

export function readGroup(
  source: string, words: Uint32Array, owner: number, base: number, options: BlockOptions, depth = 0, stopAfterNodes?: number,
): { node: GreenNode; cursor: number; earlyExit?: true } | undefined {
  if (depth > 32 || depth * 2 + 3 > options.maxMarkdownDepth) return;
  const quote = words[owner] === Kind.Quote;
  const start = words[owner + 1], end = words[owner + 2], marker = words[owner + 4], count = words[owner + 6];
  if (count === 0 || count > words.length / RECORD_WORDS) invalid();
  let cursor = owner + RECORD_WORDS, offset = start, listNodes = 1;
  const indent = marker - start, limit = cursor + count * RECORD_WORDS;
  if (limit > words.length || marker > end) invalid();
  const items: GreenNode[] = [];
  while (cursor < limit) {
    const lineEnd = words[cursor + 2], from = words[cursor + 4], to = words[cursor + 5], task = words[cursor + 6];
    let next = words[cursor + 3];
    if (words[cursor] !== Kind.Item || words[cursor + 1] !== offset + indent || lineEnd > end || next < lineEnd
      || from <= offset || to <= from || to > lineEnd
      || (quote ? task < 1 || task > 32 || task !== words[owner + RECORD_WORDS + 6] : task > 2)) invalid();
    cursor += RECORD_WORDS;
    if (!quote) {
      const value = source.slice(from, to), parsed = parseInline(value, 0, value.length, options);
      if (!parsed) return;
      const children: GreenNode[] = [{ type: 'paragraph', from: from - base, to: lineEnd - base, children: shiftNodes(parsed, from - base) }];
      if (cursor < limit && words[cursor] === Kind.List) {
        if (words[cursor + 1] !== next || words[cursor + 2] > end) invalid();
        const child = readGroup(source, words, cursor, base, options, depth + 1);
        if (!child) return;
        next = words[cursor + 3];
        children.push(child.node);
        cursor = child.cursor;
      }
      items.push({ type: 'listItem', from: offset + indent - base, to: children.at(-1)!.to, checked: task ? task === 2 : null, children });
      if (stopAfterNodes !== undefined && depth === 0 && (listNodes += 2 + parsed.length) - 1 > stopAfterNodes) {
        return { node: { type: 'list', from: marker - base, to: children.at(-1)!.to, ...listMarkerMeta(source, marker), children: items }, cursor: limit, earlyExit: true };
      }
    }
    offset = next;
  }
  if (cursor !== limit || offset !== words[owner + 3]) invalid();
  const from = marker - base, to = end - base;
  if (!quote) return { node: { type: 'list', from, to, ...listMarkerMeta(source, marker), children: items }, cursor };
  const children = quoteBody(source, words, owner, base, options);
  if (!children) return;
  const quoteDepth = words[owner + RECORD_WORDS + 6], prefixes: number[] = [];
  let at = start;
  for (let i = 0; i < quoteDepth; i++) {
    if (source[at] !== '>') invalid();
    prefixes.push(at++ - base);
    if (source[at] === ' ' || source[at] === '\t') at++;
  }
  if (at !== words[owner + RECORD_WORDS + 4]) invalid();
  let node: GreenNode = { type: 'paragraph', from: at - base, to, children };
  for (let i = quoteDepth - 1; i >= 0; i--) node = { type: 'blockquote', from: prefixes[i], to, children: [node] };
  return { node, cursor };
}
