import { MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TOTAL_BYTES, MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';
import { walkLocalNodes } from '../../../local/source/source-context';
import { sourceChange } from '../../../local/source/source-change';
import { diagnosticEnglish } from '../../../local/configuration/diagnostics';
import type { Diagnostic, LocalCompileResult, LocalDocument, LocalNode, LocalRecovery, SourceRange } from '../../../local/types';
import type { ParseSessionCache } from '../../../local/parsing/parse-budget';
import type { ParsedLocal } from './document-parser';

export interface InlineImageSpan extends SourceRange { bytes: number }
export interface InlineImageReference extends InlineImageSpan { offset: number; key: string }
export interface InlineImageSubstitution { body: string; refs: InlineImageReference[]; bodyHasDataImage: boolean }

type CachedSpans = { source: string; spans: readonly InlineImageSpan[] };
type PreviousSubstitution = { source: string; body: string; refs: readonly InlineImageReference[]; bodyHasDataImage: boolean };

const MAX_SOURCE = MAX_LOCAL_DOCUMENT_LENGTH * 2 + Math.ceil((MAX_INLINE_TOTAL_BYTES + MAX_INLINE_IMAGE_BYTES) / 3) * 4;
const REFERENCE_PREFIX = 'rhm-image:';
const previousImages = new WeakMap<ParseSessionCache, CachedSpans>();

export const mayContainInlineImages = (source: string): boolean =>
  source.length <= MAX_SOURCE && /\]\([ \t]*<?data:image\//i.test(source);

export function clearInlineImageCache(cache: ParseSessionCache): void {
  previousImages.delete(cache);
}

export function hasInlineImageCache(cache: ParseSessionCache): boolean {
  return previousImages.has(cache);
}

function candidates(source: string, previous?: CachedSpans): InlineImageSpan[] {
  const spans: InlineImageSpan[] = [];
  const header = /\]\([ \t]*<?(data:image\/(?:png|jpeg|gif|webp);base64,)/gi, payload = /[A-Za-z0-9+/]+={0,2}/y;
  for (let match = header.exec(source); match; match = header.exec(source)) {
    const from = header.lastIndex, start = from - match[1].length, last = previous?.spans[spans.length];
    if (last && previous) {
      const end = start + last.end - last.start;
      if (end < source.length && /[>)\t \r\n]/.test(source[end]) && source.slice(start, end) === previous.source.slice(last.start, last.end)) {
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
    const padding = source[end - 1] === '=' ? (source[end - 2] === '=' ? 2 : 1) : 0, length = end - from;
    if (length % 4 === 1 || (padding && length % 4 !== 0)) continue;
    spans.push({ start, end, bytes: Math.floor(length * 3 / 4) - padding });
    if (spans.length > MAX_LOCAL_DOCUMENT_LENGTH / REFERENCE_PREFIX.length) return [];
  }
  return spans;
}

function inlineImageBudgetDiagnostic(source: string, span: InlineImageSpan, total: boolean): Diagnostic {
  const limit = total ? MAX_INLINE_TOTAL_BYTES : MAX_INLINE_IMAGE_BYTES;
  const messageKey = total ? 'local.budget.inlineTotal' : 'local.budget.inlineImage';
  const params = { limit: limit / (1024 * 1024) };
  let line = 1;
  for (let i = source.indexOf('\n'); i >= 0 && i < span.start; i = source.indexOf('\n', i + 1)) line++;
  return {
    code: 'local.budget', severity: 'error', phase: 'resource', recoverable: false,
    messageKey, params, message: diagnosticEnglish({ key: messageKey, params }),
    line, column: span.start - source.lastIndexOf('\n', span.start), range: { start: span.start, end: span.start + 1 },
  };
}

function imageError(source: string, span: InlineImageSpan, total: boolean): ParsedLocal {
  return { nodes: [], diagnostics: [inlineImageBudgetDiagnostic(source, span, total)] };
}

function translate(refs: readonly InlineImageReference[], position: number, reverse = false): number {
  let lo = 0, hi = refs.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if ((reverse ? refs[mid].start : refs[mid].offset) < position) lo = mid + 1; else hi = mid; }
  if (!lo) return position;
  const ref = refs[lo - 1], shortEnd = ref.offset + ref.key.length;
  return reverse ? shortEnd + Math.max(0, position - ref.end) : ref.end + Math.max(0, position - shortEnd);
}

export function buildInlineImageSubstitution(source: string, spans: readonly InlineImageSpan[]): InlineImageSubstitution {
  const refs: InlineImageReference[] = [], parts: string[] = [];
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
  const body = parts.join('');
  return { body, refs, bodyHasDataImage: mayContainInlineImages(body) };
}

export function substituteInlineImages(source: string, previous?: PreviousSubstitution): InlineImageSubstitution {
  if (previous) {
    if (previous.source === source) return { body: previous.body, refs: [...previous.refs], bodyHasDataImage: previous.bodyHasDataImage };
    if (previous.refs.length && !previous.bodyHasDataImage) {
      const edit = sourceChange(previous.source, source);
      const outside = previous.refs.every(ref => edit.oldTo < ref.start - 2 || edit.from > ref.end + 1);
      const inserted = source.slice(edit.from, edit.newTo);
      if (outside && !/data:image\//i.test(inserted)
        && !mayContainInlineImages(source.slice(Math.max(0, edit.from - 32), Math.min(source.length, edit.newTo + 32)))) {
        const delta = edit.newTo - edit.oldTo;
        const bodyFrom = translate(previous.refs, edit.from, true);
        const bodyOldTo = translate(previous.refs, edit.oldTo, true);
        const refs = previous.refs.map(ref => ref.start > edit.oldTo
          ? { ...ref, start: ref.start + delta, end: ref.end + delta, offset: ref.offset + delta }
          : ref);
        const body = previous.body.slice(0, bodyFrom) + inserted + previous.body.slice(bodyOldTo);
        return { body, refs, bodyHasDataImage: false };
      }
    }
  }
  const spans = candidates(source, previous && { source: previous.source, spans: previous.refs });
  return spans.length ? buildInlineImageSubstitution(source, spans) : { body: source, refs: [], bodyHasDataImage: mayContainInlineImages(source) };
}

function restoreRangeEntries<T extends { range: SourceRange }>(
  entries: Record<string, T>, restore: (r: SourceRange) => SourceRange,
): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [key, entry] of Object.entries(entries)) result[key] = { ...entry, range: restore(entry.range) };
  return result;
}

function restoreDiagnostic(d: Diagnostic, restore: (r: SourceRange) => SourceRange, refs: readonly InlineImageReference[]): Diagnostic {
  const lineStart = d.range.start - d.column + 1;
  const range = restore(d.range);
  return {
    ...d,
    range,
    column: range.start - translate(refs, lineStart) + 1,
    ...(d.relatedRanges && { relatedRanges: d.relatedRanges.map(item => ({ ...item, range: restore(item.range) })) }),
  };
}

function restoreRecovery(r: LocalRecovery, restore: (r: SourceRange) => SourceRange): LocalRecovery {
  return { ...r, causeRange: restore(r.causeRange), affectedRange: restore(r.affectedRange) };
}

/** Validate substituted image references without mutating the compiler-owned result. */
export function confirmAndRestoreInlineImageResult(
  source: string, refs: readonly InlineImageReference[], result: Extract<LocalCompileResult, { ok: true }>,
):
  | { readonly status: 'ok'; readonly result: Extract<LocalCompileResult, { ok: true }> }
  | { readonly status: 'budget'; readonly result: Extract<LocalCompileResult, { ok: false }> }
  | { readonly status: 'unconfirmed'; readonly confirmed: InlineImageSpan[] } {
  const confirmed = new Set<InlineImageReference>();
  const matched = new WeakMap<LocalNode, InlineImageReference>();
  for (const node of walkLocalNodes(result.document.nodes)) {
    if (node.type !== 'image') continue;
    // A nested parseInlineImages pass leaves body-relative inlineImageRange values;
    // reject and replay on raw source so coordinates and total byte budgets stay exact.
    if (node.inlineImageRange) return { status: 'unconfirmed', confirmed: [] };
    if (!node.url?.startsWith(REFERENCE_PREFIX)) continue;
    const ref = refs[Number(node.url.slice(REFERENCE_PREFIX.length))];
    if (!ref || ref.key !== node.url || ref.offset < node.range.start || ref.offset >= node.range.end) continue;
    confirmed.add(ref);
    matched.set(node, ref);
  }
  if (confirmed.size !== refs.length) {
    return { status: 'unconfirmed', confirmed: refs.filter(r => confirmed.has(r)).map(({ start, end, bytes }) => ({ start, end, bytes })) };
  }
  let total = 0;
  for (const ref of refs) {
    if (ref.bytes > MAX_INLINE_IMAGE_BYTES) return { status: 'budget', result: { ok: false, diagnostics: [inlineImageBudgetDiagnostic(source, ref, false)] } };
    if ((total += ref.bytes) > MAX_INLINE_TOTAL_BYTES) return { status: 'budget', result: { ok: false, diagnostics: [inlineImageBudgetDiagnostic(source, ref, true)] } };
  }
  const restore = (r: SourceRange): SourceRange => ({ start: translate(refs, r.start), end: translate(refs, r.end) });
  const cloneNode = (node: LocalNode): LocalNode => {
    const ref = matched.get(node);
    const next: LocalNode = { ...node, range: restore(node.range) };
    if (ref) {
      next.inlineImageRange = { start: ref.start, end: ref.end };
      delete next.url;
    }
    if (node.fallback) next.fallback = { ...node.fallback, range: restore(node.fallback.range) };
    if (node.syntheticBoundary) next.syntheticBoundary = restore(node.syntheticBoundary);
    if (node.macroUseRange) next.macroUseRange = restore(node.macroUseRange);
    if (node.islandMeta?.headings) {
      next.islandMeta = { ...node.islandMeta, headings: node.islandMeta.headings.map(h => ({ ...h, range: restore(h.range) })) };
    }
    if (node.children) next.children = node.children.map(cloneNode);
    return next;
  };
  const doc: LocalDocument = result.document;
  const document: LocalDocument = {
    ...doc,
    source,
    nodes: doc.nodes.map(cloneNode),
    ...(doc.versionDeclaration && { versionDeclaration: { ...doc.versionDeclaration, range: restore(doc.versionDeclaration.range) } }),
    ...(doc.themeRange && { themeRange: restore(doc.themeRange) }),
    ...(doc.computations && { computations: restoreRangeEntries(doc.computations, restore) }),
    ...(doc.externals && { externals: restoreRangeEntries(doc.externals, restore) }),
    ...(doc.validations && { validations: doc.validations.map(item => ({ ...item, range: restore(item.range) })) }),
    ...(doc.dynamicConstraints && {
      dynamicConstraints: Object.fromEntries(
        Object.entries(doc.dynamicConstraints).map(([id, map]) => [id, Object.fromEntries(
          Object.entries(map).map(([name, c]) => [name, { ...c, offset: translate(refs, c.offset) }]),
        )]),
      ),
    }),
    ...(doc.capabilities && {
      capabilities: {
        ...doc.capabilities,
        styles: doc.capabilities.styles.map(item => ({ ...item, range: restore(item.range) })),
        scripts: doc.capabilities.scripts.map(item => ({ ...item, range: restore(item.range) })),
      },
    }),
  };
  return {
    status: 'ok',
    result: {
      ...result,
      document,
      diagnostics: result.diagnostics.map(d => restoreDiagnostic(d, restore, refs)),
      ...(result.transientDiagnostics && { transientDiagnostics: result.transientDiagnostics.map(d => restoreDiagnostic(d, restore, refs)) }),
      ...(result.recoveries && { recoveries: result.recoveries.map(r => restoreRecovery(r, restore)) }),
    },
  };
}

function restoreRanges(tree: ParsedLocal, refs: readonly InlineImageReference[]): ParsedLocal {
  const restore = (r: SourceRange): SourceRange => ({ start: translate(refs, r.start), end: translate(refs, r.end) });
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
  for (const r of tree.recoveries ?? []) { r.causeRange = restore(r.causeRange); r.affectedRange = restore(r.affectedRange); }
  if (tree.versionDeclaration) tree.versionDeclaration.range = restore(tree.versionDeclaration.range);
  if (tree.themeRange) tree.themeRange = restore(tree.themeRange);
  tree.plans = undefined;
  return tree;
}

export function parseInlineImages(
  source: string, cache: ParseSessionCache | undefined, literals: readonly SourceRange[] | undefined,
  parse: (body: string, ranges?: readonly SourceRange[]) => ParsedLocal,
): ParsedLocal {
  let spans = candidates(source, cache ? previousImages.get(cache) : undefined);
  if (cache && spans.length) previousImages.set(cache, { source, spans });
  for (let pass = 0; spans.length && pass < 2; pass++) {
    const { body, refs } = buildInlineImageSubstitution(source, spans);
    const tree = parse(body, literals?.map(r => ({ start: translate(refs, r.start, true), end: translate(refs, r.end, true) })));
    const confirmed = new Set<InlineImageReference>();
    for (const node of walkLocalNodes(tree.nodes)) {
      if (node.type !== 'image' || !node.url?.startsWith(REFERENCE_PREFIX)) continue;
      const ref = refs[Number(node.url.slice(REFERENCE_PREFIX.length))];
      if (!ref || ref.key !== node.url || ref.offset < node.range.start || ref.offset >= node.range.end) continue;
      confirmed.add(ref);
      node.inlineImageRange = { start: ref.start, end: ref.end };
      delete node.url;
    }
    if (confirmed.size !== refs.length) { spans = refs.filter(r => confirmed.has(r)); continue; }
    let total = 0;
    for (const ref of refs) {
      if (ref.bytes > MAX_INLINE_IMAGE_BYTES) return imageError(source, ref, false);
      if ((total += ref.bytes) > MAX_INLINE_TOTAL_BYTES) return imageError(source, ref, true);
    }
    return restoreRanges(tree, refs);
  }
  return parse(source, literals);
}
