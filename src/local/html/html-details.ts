import type { LocalNode } from '../types';

const WHITESPACE_TEXT = /^\s*$/;

function hasContent(node: LocalNode): boolean {
  return node.type !== 'text' || !WHITESPACE_TEXT.test(node.value ?? '');
}

function paragraphWithBody(paragraph: LocalNode, children: LocalNode[]): LocalNode {
  const first = children[0]?.range;
  const last = children.at(-1)?.range;
  if (
    first && last
    && Number.isInteger(first.start) && Number.isInteger(last.end)
    && first.start >= paragraph.range.start && last.end <= paragraph.range.end && first.start <= last.end
  ) {
    return { ...paragraph, children, range: { start: first.start, end: last.end } };
  }
  return { ...paragraph, children };
}

function splitParagraph(paragraph: LocalNode): { summary: LocalNode; body?: LocalNode } | null {
  const { children } = paragraph;
  const index = children?.findIndex((child) => child.type === 'summary') ?? -1;
  if (!children || index < 0) return null;
  const remaining = children.filter((_, i) => i !== index);
  return remaining.some(hasContent)
    ? { summary: children[index], body: paragraphWithBody(paragraph, remaining) }
    : { summary: children[index] };
}

/** Split a `<details>` child list into its summary and body without mutating input. */
export function splitHtmlDetailsChildren(
  nodes: readonly LocalNode[],
): { summary?: LocalNode; body: LocalNode[] } {
  const direct = nodes.findIndex((node) => node.type === 'summary');
  if (direct >= 0) {
    return { summary: nodes[direct], body: nodes.filter((_, i) => i !== direct) };
  }
  const body: LocalNode[] = [];
  let summary: LocalNode | undefined;
  for (const node of nodes) {
    if (summary === undefined && node.type === 'paragraph') {
      const split = splitParagraph(node);
      if (split) {
        summary = split.summary;
        if (split.body) body.push(split.body);
        continue;
      }
    }
    body.push(node);
  }
  return summary === undefined ? { body } : { summary, body };
}

/** Place the `<summary>` first and body nodes afterwards (idempotent). */
export function normalizeHtmlDetailsChildren(nodes: readonly LocalNode[]): LocalNode[] {
  const { summary, body } = splitHtmlDetailsChildren(nodes);
  return summary === undefined ? body : [summary, ...body];
}
