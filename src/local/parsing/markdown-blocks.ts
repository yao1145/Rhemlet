import { planFastMarkdown, planFencedMarkdown, type FastMarkdownCache, type FastMarkdownPlan, type InlinePlanLookup, type FastMarkdownContext } from './fast-markdown';
import type { SourceContext } from '../source/source-context';

export interface MarkdownBlockStats {
  fastBlocks: number; generalBlocks: number; fastCharacters: number; generalCharacters: number; lines: number;
}
export interface Candidate { from: number; to: number; type: string }
export interface MarkdownStructure { candidates: Candidate[]; maxDepth: number; codeRanges: { start: number; end: number }[] }
export interface MarkdownTreeFacts {
  codeRanges: { start: number; end: number }[];
  definitions: { start: number; end: number }[];
  mathLiterals: { start: number; end: number }[];
}
interface FastRegion { from: number; to: number; plan: FastMarkdownPlan }
interface CompactAnchor { at: number; kept: number; from: number; to: number }

const FAST_BLOCK = 'rhmFastBlock';
const CONTAINERS = new Set(['BulletList', 'OrderedList', 'Blockquote']);
const LIST_START = /^([-+*]|\d{1,9}[.)]) /;
const ITEM_AFTER_BLANKS = /[ \t]*(?:\r\n?|\n)(?:[ \t]*(?:\r\n?|\n))*[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r|\n|$)/y;
const FENCE_START = /^ {0,3}(`|~)/;
const CLOSED_LEAVES = new Set(['ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6', 'HorizontalRule']);

const isLineEnding = (code: number): boolean => code === 10 || code === 13;
const fastBlock = (r: FastRegion) => ({ type: FAST_BLOCK, position: { start: { offset: r.from }, end: { offset: r.to } }, plan: r.plan });
const root = (source: string, children: any[]) => ({ type: 'root', position: { start: { offset: 0 }, end: { offset: source.length } }, children });

/** Split a Markdown document into fast-planned blocks and a general-parsed remainder. */
export function parseMarkdownBlocks(
  source: string,
  parseGeneral: (source: string) => any,
  context?: SourceContext,
  cache?: FastMarkdownCache,
  structure?: MarkdownStructure | (() => MarkdownStructure | undefined),
  rowPlans?: InlinePlanLookup,
  fastContext?: FastMarkdownContext,
): { tree: any; stats: MarkdownBlockStats } {
  const lines = context?.source === source ? context.logicalLineCount : countLines(source);
  const whole = planOf(source, cache, rowPlans, fastContext);
  if (whole) {
    return {
      tree: root(source, [fastBlock({ from: 0, to: source.length, plan: whole })]),
      stats: { fastBlocks: whole.blockCount, generalBlocks: 0, fastCharacters: source.length, generalCharacters: 0, lines },
    };
  }
  const generalResult = () => {
    const tree = parseGeneral(source);
    return {
      tree,
      stats: { fastBlocks: 0, generalBlocks: Array.isArray(tree?.children) ? tree.children.length : 0, fastCharacters: 0, generalCharacters: source.length, lines },
    };
  };

  const candidates = (typeof structure === 'function' ? structure() : structure)?.candidates ?? [];
  const proposed: FastRegion[] = [];
  for (let i = 0, floor = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.from < floor || !isBlockBoundary(source, c) || !safePredecessor(source, c, candidates[i - 1], proposed.at(-1))) continue;
    const text = source.slice(c.from, c.to);
    const plan = c.type === 'FencedCode' ? planFencedMarkdown(text)
      : planOf(text, cache, rowPlans, fastContext ? { ...fastContext, offset: c.from } : undefined);
    if (plan) { proposed.push({ from: c.from, to: c.to, plan }); floor = c.to; }
  }

  const regions = keepFollowingContext(source, keepListSeparators(candidates, proposed));
  if (!regions.length) return generalResult();

  const masked = compactRegions(source, regions);
  const general = /^[ \t\r\n]*$/.test(masked.text) ? root(source, []) : masked.restore(parseGeneral(masked.text));
  if (!Array.isArray(general?.children) || overlapsFastRegions(general.children, regions)
    || footnoteContinuesIntoFastLine(source, general.children, regions)
    || contextCrossesBlankLines(source, general.children, regions)) {
    return generalResult();
  }

  let fastCharacters = 0, fastBlocks = 0;
  for (const r of regions) { fastCharacters += r.to - r.from; fastBlocks += r.plan.blockCount; }
  return {
    tree: root(source, mergeChildren(general.children, regions)),
    stats: { fastBlocks, generalBlocks: general.children.length, fastCharacters, generalCharacters: source.length - fastCharacters, lines },
  };
}

function planOf(source: string, cache?: FastMarkdownCache, rowPlans?: InlinePlanLookup, context?: FastMarkdownContext): FastMarkdownPlan | undefined {
  if (!source.length || typeof planFastMarkdown !== 'function') return undefined;
  let plan: FastMarkdownPlan | undefined;
  try {
    const shield = context?.shield?.(source, context.offset ?? 0);
    if (shield !== undefined) {
      const advisory = planFastMarkdown(shield, cache, undefined, { allowBraces: true });
      if (advisory) return { ...advisory, shieldOnly: true, emit() { throw new Error('Cannot emit an advisory shielding plan'); } };
    }
    plan = planFastMarkdown(source, cache, rowPlans, context);
  } catch { return undefined; }
  return plan && Number.isInteger(plan.blockCount) && plan.blockCount > 0
    && typeof plan.emit === 'function' && typeof plan.overflowAt === 'function' ? plan : undefined;
}

const treeFactsCache = new WeakMap<object, { all?: MarkdownTreeFacts; outer?: MarkdownTreeFacts }>();

/** One iterative semantic-fact traversal shared by shielding and containers. */
export function markdownTreeFacts(tree: any, enterFootnotes = true): MarkdownTreeFacts {
  const cached = treeFactsCache.get(tree) ?? {};
  const key = enterFootnotes ? 'all' : 'outer';
  if (cached[key]) return cached[key]!;
  const result: MarkdownTreeFacts = { codeRanges: [], definitions: [], mathLiterals: [] };
  const stack = [tree];
  while (stack.length) {
    const raw = stack.pop()!;
    const from = raw.position?.start?.offset, to = raw.position?.end?.offset;
    if ((raw.type === 'code' || raw.plan?.fencedCode) && Number.isInteger(from) && Number.isInteger(to)) result.codeRanges.push({ start: from, end: to });
    if (raw.type === 'footnoteDefinition' && Number.isInteger(from) && Number.isInteger(to)) result.definitions.push({ start: from, end: to });
    const whole = raw.type === 'image' || raw.type === 'imageReference' || raw.type === 'definition';
    if (whole || raw.type === 'link' || raw.type === 'linkReference') {
      const start = whole ? from : raw.children?.at(-1)?.position?.end?.offset ?? from;
      if (Number.isInteger(start) && Number.isInteger(to)) result.mathLiterals.push({ start, end: to });
    }
    if (!enterFootnotes && raw.type === 'footnoteDefinition') continue;
    for (let children = raw.children ?? [], i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  cached[key] = result;
  treeFactsCache.set(tree, cached);
  return result;
}

function isBlockBoundary(source: string, c: Candidate): boolean {
  return Number.isInteger(c.from) && Number.isInteger(c.to) && c.from >= 0 && c.to <= source.length && c.from < c.to
    && (c.from === 0 || isLineEnding(source.charCodeAt(c.from - 1)))
    && (c.to === source.length || isLineEnding(source.charCodeAt(c.to)));
}

function isBlankSpan(source: string, start: number, step: -1 | 1): boolean {
  for (let i = start; step < 0 ? i > 0 : i < source.length; i += step) {
    const ch = source.charCodeAt(step < 0 ? i - 1 : i);
    if (isLineEnding(ch)) return true;
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function safePredecessor(source: string, candidate: Candidate, previous: Candidate | undefined, region: FastRegion | undefined): boolean {
  if (candidate.from === 0) return true;
  let breakStart = candidate.from;
  if (source.charCodeAt(breakStart - 1) === 10) breakStart--;
  if (breakStart > 0 && source.charCodeAt(breakStart - 1) === 13) breakStart--;
  if (isBlankSpan(source, breakStart, -1)) return true;
  if (!previous || previous.to !== breakStart || CONTAINERS.has(previous.type)) return false;
  if (previous.type === 'LinkReference') return !(candidate.type === 'Paragraph' && source.startsWith('[^', previous.from));
  return CLOSED_LEAVES.has(previous.type) || region?.to === previous.to;
}

function keepListSeparators(candidates: readonly Candidate[], proposed: readonly FastRegion[]): FastRegion[] {
  const fast = new Map(proposed.map((r) => [r.from, r]));
  let previousList: Candidate | undefined;
  let separator: FastRegion | undefined;
  for (const c of candidates) {
    if (c.type === 'BulletList' || c.type === 'OrderedList') {
      if (previousList?.type === c.type && separator && (!fast.has(c.from) || !fast.has(previousList.from))) fast.delete(separator.from);
      previousList = c;
      separator = undefined;
      continue;
    }
    const region = fast.get(c.from);
    if (!region) { previousList = undefined; separator = undefined; }
    else if (previousList && !separator && (CLOSED_LEAVES.has(c.type) || region.plan.fencedCode)) separator = region;
  }
  return [...fast.values()];
}

function keepFollowingContext(source: string, proposed: readonly FastRegion[]): FastRegion[] {
  const kept: FastRegion[] = [];
  for (let i = proposed.length - 1, following: number | undefined; i >= 0; i--) {
    const region = proposed[i], next = nextLineStart(source, region.to);
    if (!region.plan.fencedCode && next !== undefined && !isBlankSpan(source, next, 1) && following !== next) continue;
    kept.push(region);
    following = region.from;
  }
  return kept.reverse();
}

function compactRegions(source: string, regions: readonly FastRegion[]): { text: string; restore(tree: any): any } {
  const parts: string[] = [], anchors: CompactAnchor[] = [];
  let cursor = 0, length = 0;
  for (const region of regions) {
    const before = source.slice(cursor, region.from);
    parts.push(before);
    length += before.length;
    const kept = /[\r\n]/.test(source.slice(region.from, region.to)) ? 1 : 0;
    if (kept) parts.push('\n');
    anchors.push({ at: length, kept, from: region.from, to: region.to });
    length += kept;
    cursor = region.to;
  }
  parts.push(source.slice(cursor));
  const map = (index: number): number => {
    let low = 0, high = anchors.length - 1, found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (anchors[mid].at <= index) { found = mid; low = mid + 1; } else high = mid - 1;
    }
    if (found < 0) return index;
    const a = anchors[found], inside = index - a.at;
    return inside < a.kept ? a.from + inside : a.to + inside - a.kept;
  };
  const copy = (node: any): any => {
    if (!node || typeof node !== 'object') return node;
    const next = { ...node };
    if (node.position) {
      const start = node.position.start?.offset, end = node.position.end?.offset;
      const from = Number.isInteger(start) ? map(start) : start;
      const to = !Number.isInteger(end) ? end
        : Number.isInteger(start) && end > start ? map(end - 1) + 1
          : end === start ? from : map(end);
      next.position = { start: { offset: from }, end: { offset: to } };
    }
    return next;
  };
  return {
    text: parts.join(''),
    restore(tree: any): any {
      if (!tree || typeof tree !== 'object') return tree;
      const result = copy(tree);
      for (const pending = [result]; pending.length;) {
        const node = pending.pop();
        if (!Array.isArray(node.children)) continue;
        node.children = node.children.map(copy);
        for (const child of node.children) if (child && typeof child === 'object') pending.push(child);
      }
      return result;
    },
  };
}

function overlapsFastRegions(children: readonly any[], regions: readonly FastRegion[]): boolean {
  let index = 0, previousStart = -1;
  for (const child of children) {
    const start = child?.position?.start?.offset, end = child?.position?.end?.offset;
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start || start < previousStart) return true;
    previousStart = start;
    while (index < regions.length && regions[index].to <= start) index++;
    if (regions[index] && regions[index].from < end && start < regions[index].to) return true;
  }
  return false;
}

function footnoteContinuesIntoFastLine(source: string, children: readonly any[], regions: readonly FastRegion[]): boolean {
  const starts = new Set(regions.map((r) => r.from));
  for (const stack = [...children]; stack.length;) {
    const node = stack.pop();
    if (node?.type === 'footnoteDefinition') {
      const end = node.position?.end?.offset;
      const next = Number.isInteger(end) ? nextLineStart(source, end) : undefined;
      if (next !== undefined && starts.has(next)) return true;
    }
    if (Array.isArray(node?.children)) stack.push(...node.children);
  }
  return false;
}

function contextCrossesBlankLines(source: string, children: readonly any[], regions: readonly FastRegion[]): boolean {
  const blocks: { from: number; to: number; list: boolean; indentedCode: boolean; open: boolean; fast: boolean }[] = [];
  for (const child of children) {
    const from = child.position.start.offset as number, to = child.position.end.offset as number;
    const indentedCode = child.type === 'code' && !FENCE_START.test(source.slice(from, from + 4));
    if (indentedCode) { ITEM_AFTER_BLANKS.lastIndex = to; if (ITEM_AFTER_BLANKS.test(source)) return true; }
    blocks.push({ from, to, list: child.type === 'list', indentedCode, open: indentedCode || (child.type === 'list' && !child.children?.at(-1)?.children?.length), fast: false });
  }
  for (const r of regions) {
    blocks.push({ from: r.from, to: r.to, list: LIST_START.test(source.slice(r.from, r.to)), indentedCode: false, open: false, fast: true });
  }
  blocks.sort((a, b) => a.from - b.from);
  let maskedAfterList = false;
  for (let i = 1; i < blocks.length; i++) {
    const prev = blocks[i - 1], block = blocks[i];
    const adjacent = /^[ \t\r\n]*$/.test(source.slice(prev.to, block.from));
    if (adjacent && block.indentedCode && prev.fast && maskedAfterList) return true;
    maskedAfterList = adjacent && block.fast && (prev.fast ? maskedAfterList : prev.list);
    if (adjacent && (((prev.fast || block.fast) && prev.list && block.list) || (prev.open && block.fast))) return true;
  }
  return false;
}

function nextLineStart(source: string, end: number): number | undefined {
  let i = end;
  while (i < source.length && (source.charCodeAt(i) === 32 || source.charCodeAt(i) === 9)) i++;
  if (i >= source.length) return undefined;
  const ch = source.charCodeAt(i);
  return ch === 10 ? i + 1 : ch === 13 ? i + (source.charCodeAt(i + 1) === 10 ? 2 : 1) : undefined;
}

function mergeChildren(children: readonly any[], regions: readonly FastRegion[]): any[] {
  const merged: any[] = [];
  let i = 0;
  for (const child of children) {
    while (i < regions.length && regions[i].to <= child.position.start.offset) merged.push(fastBlock(regions[i++]));
    merged.push(child);
  }
  while (i < regions.length) merged.push(fastBlock(regions[i++]));
  return merged;
}

function countLines(source: string): number {
  if (!source.length) return 0;
  let lines = 1;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10) lines++;
    else if (ch === 13) { lines++; if (source.charCodeAt(i + 1) === 10) i++; }
  }
  return lines;
}
