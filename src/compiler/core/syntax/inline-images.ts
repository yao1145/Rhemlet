import { MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TOTAL_BYTES, MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { walkLocalNodes } from '../../../local/source/source-context';
import { diagnosticEnglish } from '../../../local/configuration/diagnostics';
import type { SourceRange } from '../../../local/types';
import type { ParseSessionCache } from '../../../local/parsing/parse-budget';
import type { ParsedLocal } from './document-parser';

interface ImageSpan extends SourceRange {
  bytes: number;
}

interface Reference extends ImageSpan {
  offset: number;
  key: string;
}

// Leave room for padding and one excess image so the diagnostic can point
// at the image that crossed the total limit.
const MAX_SOURCE = MAX_LOCAL_DOCUMENT_LENGTH * 2 + Math.ceil((MAX_INLINE_TOTAL_BYTES + MAX_INLINE_IMAGE_BYTES) / 3) * 4;
const REFERENCE_PREFIX = 'rmd-image:';
const previousImages = new WeakMap<ParseSessionCache, { source: string; spans: ImageSpan[] }>();

export function mayContainInlineImages(source: string): boolean {
  return source.length <= MAX_SOURCE && /\]\([ \t]*<?data:image\//i.test(source);
}

function candidates(source: string, cache?: ParseSessionCache): ImageSpan[] {
  const previous = cache && previousImages.get(cache);
  const spans: ImageSpan[] = [];
  const header = /\]\([ \t]*<?(data:image\/(?:png|jpeg|gif|webp);base64,)/gi;
  const payload = /[A-Za-z0-9+/]+={0,2}/y;
  let match;
  while ((match = header.exec(source))) {
    const from = header.lastIndex;
    const start = from - match[1].length;
    const last = previous?.spans[spans.length];
    // Native equality checks skip Base64 validation on unchanged images.
    // Check the delimiter too: the user may have appended to the payload.
    if (last && previous) {
      const end = start + last.end - last.start;
      if (end < source.length && /[>)\t \r\n]/.test(source[end])
        && source.slice(start, end) === previous.source.slice(last.start, last.end)) {
        spans.push({ start, end, bytes: last.bytes });
        header.lastIndex = end;
        continue;
      }
    }
    payload.lastIndex = from;
    if (!payload.test(source)) continue;
    const end = payload.lastIndex;
    header.lastIndex = end;
    if (!/[>)\t \r\n]/.test(source[end] ?? '')) continue;
    const padding = source[end - 1] === '=' ? (source[end - 2] === '=' ? 2 : 1) : 0;
    const length = end - from;
    if (length % 4 === 1 || (padding && length % 4 !== 0)) continue;
    spans.push({ start, end, bytes: Math.floor(length * 3 / 4) - padding });
    if (spans.length > MAX_LOCAL_DOCUMENT_LENGTH / REFERENCE_PREFIX.length) return [];
  }
  if (cache && spans.length) previousImages.set(cache, { source, spans });
  return spans;
}

function imageError(source: string, span: ImageSpan, total: boolean): ParsedLocal {
  const limit = total ? MAX_INLINE_TOTAL_BYTES : MAX_INLINE_IMAGE_BYTES;
  const messageKey = total ? 'local.budget.inlineTotal' : 'local.budget.inlineImage';
  const params = { limit: limit / (1024 * 1024) };
  let line = 1;
  for (let i = source.indexOf('\n'); i >= 0 && i < span.start; i = source.indexOf('\n', i + 1)) {
    line++;
  }
  return { nodes: [], diagnostics: [{
    code: 'local.budget', severity: 'error', phase: 'resource', recoverable: false,
    messageKey, params, message: diagnosticEnglish({ key: messageKey, params }),
    line, column: span.start - source.lastIndexOf('\n', span.start), range: { start: span.start, end: span.start + 1 },
  }] };
}

// The destination is single-line. Only offsets and same-line columns change.
function translate(refs: Reference[], position: number, reverse = false): number {
  let lo = 0, hi = refs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const ref = refs[mid];
    if ((reverse ? ref.start : ref.offset) < position) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return position;
  const ref = refs[lo - 1];
  const shortEnd = ref.offset + ref.key.length;
  return reverse ? shortEnd + Math.max(0, position - ref.end) : ref.end + Math.max(0, position - shortEnd);
}

function restoreRanges(tree: ParsedLocal, refs: Reference[]): ParsedLocal {
  function restore(range: SourceRange): SourceRange {
    return { start: translate(refs, range.start), end: translate(refs, range.end) };
  }
  for (const node of walkLocalNodes(tree.nodes)) {
    node.range = restore(node.range);
    if (node.fallback) node.fallback = { ...node.fallback, range: restore(node.fallback.range) };
    if (node.syntheticBoundary) node.syntheticBoundary = restore(node.syntheticBoundary);
  }
  for (const d of tree.diagnostics) {
    const lineStart = d.range.start - d.column + 1;
    d.range = restore(d.range);
    d.column = d.range.start - translate(refs, lineStart) + 1;
    if (d.relatedRanges) d.relatedRanges = d.relatedRanges.map(item => ({ ...item, range: restore(item.range) }));
  }
  for (const recovery of tree.recoveries ?? []) {
    recovery.causeRange = restore(recovery.causeRange);
    recovery.affectedRange = restore(recovery.affectedRange);
  }
  if (tree.versionDeclaration) tree.versionDeclaration.range = restore(tree.versionDeclaration.range);
  if (tree.themeRange) tree.themeRange = restore(tree.themeRange);
  tree.plans = undefined;
  return tree;
}

export function parseInlineImages(
  source: string,
  cache: ParseSessionCache | undefined,
  literals: readonly SourceRange[] | undefined,
  parse: (body: string, ranges?: readonly SourceRange[]) => ParsedLocal,
): ParsedLocal {
  let spans = candidates(source, cache);
  // A candidate can be in code, an escaped construct or a link. Retry once
  // with only destinations confirmed by the Markdown grammar.
  for (let pass = 0; spans.length && pass < 2; pass++) {
    const refs: Reference[] = [];
    const parts: string[] = [];
    let cursor = 0, length = 0;
    for (const span of spans) {
      const key = REFERENCE_PREFIX + refs.length;
      parts.push(source.slice(cursor, span.start), key);
      length += span.start - cursor;
      refs.push({ ...span, offset: length, key });
      length += key.length;
      cursor = span.end;
    }
    parts.push(source.slice(cursor));
    const ranges = literals?.map(range => ({
      start: translate(refs, range.start, true), end: translate(refs, range.end, true),
    }));
    const tree = parse(parts.join(''), ranges);
    const confirmed = new Set<Reference>();
    for (const node of walkLocalNodes(tree.nodes)) {
      if (node.type !== 'image' || !node.url?.startsWith(REFERENCE_PREFIX)) continue;
      const ref = refs[Number(node.url.slice(REFERENCE_PREFIX.length))];
      if (!ref || ref.key !== node.url || ref.offset < node.range.start || ref.offset >= node.range.end) continue;
      confirmed.add(ref);
      node.inlineImageRange = { start: ref.start, end: ref.end };
      delete node.url;
    }
    if (confirmed.size !== refs.length) {
      spans = refs.filter(ref => confirmed.has(ref));
      continue;
    }
    let total = 0;
    for (const ref of refs) {
      if (ref.bytes > MAX_INLINE_IMAGE_BYTES) return imageError(source, ref, false);
      total += ref.bytes;
      if (total > MAX_INLINE_TOTAL_BYTES) return imageError(source, ref, true);
    }
    return restoreRanges(tree, refs);
  }
  return parse(source, literals);
}
