import { GFM, parser as lezerParser } from '@lezer/markdown';
import type { Candidate, MarkdownStructure } from './markdown-blocks';

const INLINE_PARSERS = [
  'Escape', 'Entity', 'InlineCode', 'HTMLTag', 'Emphasis', 'Strikethrough',
  'HardBreak', 'Link', 'Image', 'Autolink', 'LinkEnd',
];
const CONTAINERS = new Set(['Blockquote', 'BulletList', 'OrderedList']);
const lezer = lezerParser.configure([GFM, { remove: INLINE_PARSERS }]);

function lfView(source: string): { text: string; restore(offset: number): number } {
  if (!source.includes('\r')) return { text: source, restore: (offset) => offset };
  const dropped: number[] = [];
  const text = source.replace(/\r\n?/g, (ending, at: number) => {
    if (ending.length > 1) dropped.push(at - dropped.length);
    return '\n';
  });
  return {
    text,
    restore(offset: number): number {
      let low = 0, high = dropped.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (dropped[mid] < offset) low = mid + 1; else high = mid;
      }
      return offset + low;
    },
  };
}

/** Advisory top-level block scan via Lezer; returns empty structure on failure. */
export function scanMarkdownStructure(source: string): MarkdownStructure {
  let parsed: any;
  let view: ReturnType<typeof lfView>;
  try {
    view = lfView(source);
    parsed = lezer.parse(view.text);
  } catch {
    return { candidates: [], maxDepth: 0, codeRanges: [] };
  }
  const candidates: Candidate[] = [];
  for (let node = parsed.topNode.firstChild; node; node = node.nextSibling) {
    candidates.push({ from: view.restore(node.from), to: view.restore(node.to), type: node.type.name });
  }
  let depth = 0, maxDepth = 0;
  const codeRanges: { start: number; end: number }[] = [];
  parsed.iterate({
    enter(node: any) {
      if (CONTAINERS.has(node.name)) maxDepth = Math.max(maxDepth, ++depth);
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
        codeRanges.push({ start: view.restore(node.from), end: view.restore(node.to) });
      }
    },
    leave(node: any) { if (CONTAINERS.has(node.name)) depth--; },
  });
  return { candidates, maxDepth, codeRanges };
}
