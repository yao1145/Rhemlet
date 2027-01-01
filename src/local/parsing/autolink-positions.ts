import { decodeString } from 'micromark-util-decode-string';

/**
 * remark-gfm links some bare URLs and e-mail addresses in a tree transform
 * (for example after an unbalanced '['). The nodes it inserts have no position.
 * Character references and escapes can also create autolink text.
 */
const CANDIDATE = /[@&\\]|:\/\/|www\./i;
const ESCAPE_OR_REFERENCE = /\\([!-/:-@[-`{-~])|&(#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});|\0/gi;

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { offset: number }; end: { offset: number } };
}

const at = (start: number, end: number) => ({ start: { offset: start }, end: { offset: end } });

interface Replacement {
  /** Decoded UTF-16 offsets. */
  start: number; end: number;
  /** Authored UTF-16 offsets (relative to the run). */
  from: number; to: number;
}

/** Decode once for the whole run, recording only non-identity spans. */
function decodedRun(source: string, from: number, to: number) {
  const substitutions: Replacement[] = [];
  let delta = 0;
  const text = source.slice(from, to).replace(ESCAPE_OR_REFERENCE, (match, _escape, _reference, offset: number) => {
    const decoded = match === '\0' ? '\ufffd' : decodeString(match);
    if (decoded !== match) {
      substitutions.push({ start: offset + delta, end: offset + delta + decoded.length, from: offset, to: offset + match.length });
      delta += decoded.length - match.length;
    }
    return decoded;
  });

  const rawOffset = (offset: number, endBoundary: boolean): number => {
    let low = 0, high = substitutions.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (substitutions[mid].start < offset || (!endBoundary && substitutions[mid].start === offset)) low = mid + 1;
      else high = mid;
    }
    const replacement = substitutions[low - 1];
    if (!replacement) return from + offset;
    if (offset < replacement.end) return from + (endBoundary ? replacement.to : replacement.from);
    return from + offset + replacement.to - replacement.end;
  };
  return { text, range: (start: number, end: number) => {
    const begin = rawOffset(start, false);
    return at(begin, end === start ? begin : rawOffset(end, true));
  } };
}

/** Find decoded text in source order; continuation prefixes are not part of a text node. */
function locate(text: string, value: string, from: number): { start: number; end: number } | undefined {
  if (!value.length) return { start: from, end: from };
  if (text.startsWith(value, from)) return { start: from, end: from + value.length };
  // A blockquote/list continuation can insert indentation and '>' between
  // lines. Locate line segments monotonically rather than guessing offsets.
  let start: number | undefined, cursor = from;
  for (const part of value.split(/(?<=\n)|(?<=\r)(?!\n)/)) {
    if (!part.length) continue;
    const index = text.indexOf(part, cursor);
    if (index < 0) return undefined;
    start ??= index;
    cursor = index + part.length;
  }
  return { start: start ?? from, end: cursor };
}

/** Place one run of inserted text/link siblings between two known offsets. */
function positionRun(run: readonly MarkdownNode[], source: string, from: number, to: number): void {
  const decoded = decodedRun(source, from, to);
  const values = run.map(node => node.type === 'link' ? node.children?.[0]?.value ?? '' : node.value ?? '');
  // The usual case is a contiguous run. Find it as a whole so formatting
  // delimiters outside the text cannot be mistaken for a leading literal.
  const joined = values.join('');
  const whole = /[\r\n]/.test(joined) ? -1 : decoded.text.indexOf(joined);
  let cursor = whole < 0 ? 0 : whole;
  for (let i = 0; i < run.length; i++) {
    const value = values[i], node = run[i];
    const found = whole < 0 ? locate(decoded.text, value, cursor) : { start: cursor, end: cursor + value.length };
    // Positionless plugin nodes still need valid bounded ranges, even if a
    // literal cannot be aligned. Do not attribute the rest of the run to it.
    const range = found && value.length ? decoded.range(found.start, found.end) : decoded.range(cursor, cursor);
    node.position = range;
    if (node.type === 'link' && node.children?.[0]) node.children[0].position = range;
    if (found) cursor = found.end;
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
