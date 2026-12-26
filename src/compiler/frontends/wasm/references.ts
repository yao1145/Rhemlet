import type { BlockOptions } from '../../core/syntax/block-parser';
import { parseInline as commonInline } from '../../core/syntax/inline-parser';
import type { GreenNode } from '../../core/syntax/syntax';
import { RECORD_WORDS } from './wasm';

export type InlineOptions = BlockOptions & { isolated?: boolean; labels?: ReadonlySet<string> };

const definition = /^\[([a-z0-9-]{1,64})\]:[ \t]+([a-z0-9./:?=#%_~+-]+)(?:[ \t]+"([^"\\&<>\r\n{}$\x60\0]+)")?$/i;
const LINK_TAIL = '\\](?:\\[([a-z0-9-]{0,64})\\]|\\(([a-z0-9./:?=#%_~+-]+)(?:[ \\t]+"([^"\\\\&<>\\r\\n{}$\\x60\\0]+)")?\\))?';
const LINK_ASCII = new RegExp(`(!?)\\[([a-z0-9 .,、《》/-]{1,999})${LINK_TAIL}`, 'giu');
const LINK_UNI = new RegExp(`(!?)\\[([\\p{L}\\p{N} .,、《》/-]{1,999})${LINK_TAIL}`, 'giu');

export function editDefinition(before: string, after: string) {
  const prev = definition.exec(before), cur = definition.exec(after);
  if (prev && cur && prev[1].toLowerCase() === cur[1].toLowerCase()) return { url: cur[2], title: cur[3] ?? null };
}

export function indexDefinitions(source: string, words: Uint32Array, kind: number) {
  const nodes = new Map<number, GreenNode>(), labels = new Set<string>();
  let at = 0;
  for (const match of source.matchAll(/^[ \t>]*\[[^\r\n]+\]:[^\r\n]*/gm)) {
    while (at < words.length && words[at + 1] < match.index) at += RECORD_WORDS;
    const parsed = words[at] === kind && words[at + 1] === match.index && words[at + 2] === match.index + match[0].length && nodes.size < 128
      ? definition.exec(match[0]) : null;
    if (!parsed) return;
    labels.add(parsed[1].toLowerCase());
    nodes.set(match.index, { type: 'definition', from: 0, to: match[0].length, url: parsed[2], title: parsed[3] ?? null });
  }
  return { nodes, labels };
}

function links(text: string, start: number, end: number, options: InlineOptions) {
  const value = text.slice(start, end), nodes: GreenNode[] = [];
  let pos = 0;
  const prose = (to: number) => {
    const part = value.slice(pos, to);
    if (/[*_~\x60$\\[\]\r\n<>&\0@{}]|www\.|:\/\//i.test(part)) return false;
    if (part) nodes.push({ type: 'text', from: start + pos, to: start + to, value: part });
    return true;
  };
  for (const item of value.matchAll(/[^\x00-\x7f]/.test(value) ? LINK_UNI : LINK_ASCII)) {
    if (!prose(item.index)) return;
    const [all, image, label, identifier, url, title] = item;
    const from = start + item.index, to = from + all.length, reference = url === undefined;
    if (label !== label.trim() || /www\./i.test(label) || (text[to] === '(' && reference)
      || (reference && !options.labels?.has((identifier || label).toLowerCase()))) return;
    const target = reference ? {} : { url, title: title ?? null };
    nodes.push(image
      ? { type: reference ? 'imageReference' : 'image', from, to, alt: label, ...target }
      : { type: reference ? 'linkReference' : 'link', from, to, ...target, children: [{ type: 'text', from: from + 1, to: from + 1 + label.length, value: label }] });
    pos = to - start;
  }
  if (pos && prose(value.length)) return nodes;
}

function simpleProse(text: string, start: number, end: number): GreenNode[] | undefined {
  const value = text.slice(start, end);
  if (/[_~\x60{$\\[\]\r\n<&\0@]|www\.|:\/\//i.test(value)) return;
  if (!value.includes('*')) return value ? [{ type: 'text', from: start, to: end, value }] : [];
  const nodes: GreenNode[] = [];
  for (let at = 0; at < value.length;) {
    const from = value.indexOf('*', at);
    if (from < 0) { nodes.push({ type: 'text', from: at + start, to: end, value: value.slice(at) }); break; }
    if (value[from + 1] !== '*' || (from && value[from - 1] !== ' ')) return;
    const close = value.indexOf('*', from + 2);
    if (close < 0 || value[close + 1] !== '*' || (close + 2 < value.length && value[close + 2] !== ' ')) return;
    const word = value.slice(from + 2, close);
    if (!/^[a-zA-Z0-9\u3400-\u9fff]+$/.test(word)) return;
    if (from > at) nodes.push({ type: 'text', from: start + at, to: start + from, value: value.slice(at, from) });
    nodes.push({ type: 'strong', from: start + from, to: start + close + 2, children: [{ type: 'text', from: start + from + 2, to: start + close, value: word }] });
    at = close + 2;
  }
  return nodes;
}

export function parseInline(text: string, start: number, end: number, options: InlineOptions) {
  const simple = simpleProse(text, start, end);
  if (simple) return simple;
  if (options.labels?.size && /\[[^\[\]\r\n]+\](?!\()/.test(text.slice(start, end))) return links(text, start, end, options);
  return commonInline(text, start, end, options) ?? (text.includes('[') ? links(text, start, end, options) : undefined);
}
