/**
 * remark-gfm links some bare URLs and e-mail addresses in a tree transform
 * (for example after an unbalanced `[`). The nodes it inserts have no position,
 * but the document converter reads offsets from every text node.
 */
const CANDIDATE = /@|:\/\/|www\./i;

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { offset: number }; end: { offset: number } };
}

const at = (start: number, end: number) => ({ start: { offset: start }, end: { offset: end } });

/** Find decoded text in the source; the second pass allows backslash escapes. */
function locate(source: string, text: string, from: number, to: number): { start: number; end: number } | undefined {
  const exact = source.indexOf(text, from);
  if (exact >= 0 && exact + text.length <= to) return { start: exact, end: exact + text.length };
  const escaped = new RegExp(text.replace(/[^]/g, ch => (/[!-/:-@[-`{-~]/.test(ch) ? `\\\\?\\${ch}` : ch))).exec(source.slice(from, to));
  return escaped ? { start: from + escaped.index, end: from + escaped.index + escaped[0].length } : undefined;
}

/** Place one run of inserted `text` and `link` siblings between two known offsets. */
function positionRun(run: readonly MarkdownNode[], source: string, from: number, to: number): void {
  let cursor = from;
  for (let i = 0; i < run.length; i++) {
    const lead = run[i].type === 'text' ? run[i] : undefined, link = lead ? run[i + 1] : run[i];
    const label = link?.type === 'link' ? link.children?.[0] : undefined;
    if (!label) {
      const value = lead?.value ?? '';
      const end = source.startsWith(value, cursor) ? Math.min(to, cursor + value.length) : to;
      run[i].position = at(cursor, end);
      cursor = end;
      continue;
    }
    const literal = label.value ?? '', before = lead?.value ?? '';
    const whole = before ? locate(source, before + literal, cursor, to) : undefined;
    const range = (whole && locate(source, literal, whole.end - literal.length, whole.end))
      ?? locate(source, literal, cursor, to) ?? { start: cursor, end: to };
    if (lead) {
      lead.position = at(whole?.start ?? cursor, range.start);
      i++;
    }
    label.position = at(range.start, range.end);
    link.position = at(range.start, range.end);
    cursor = range.end;
  }
}

/** Give transform-inserted autolinks and their neighbours source positions, in place. */
export function positionAutolinks<T extends MarkdownNode>(tree: T, source: string): T {
  if (!CANDIDATE.test(source)) return tree;
  const pending: MarkdownNode[] = [tree];
  while (pending.length) {
    const { children, position } = pending.pop()!;
    if (!children) continue;
    for (let i = 0; i < children.length; i++) {
      if (children[i].position || !position) continue;
      let stop = i + 1;
      while (stop < children.length && !children[stop].position) stop++;
      positionRun(children.slice(i, stop), source,
        children[i - 1]?.position?.end.offset ?? position.start.offset, children[stop]?.position?.start.offset ?? position.end.offset);
      i = stop - 1;
    }
    for (const child of children) if (child.children) pending.push(child);
  }
  return tree;
}
