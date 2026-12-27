import type { SourceFacts } from '../source/source-context';
import type { LocalRecovery, SourceRange } from '../types';
import { HTML_RAW_TEXT_ELEMENTS, htmlCommentEnd } from '../html/html-policy';
import { mathTokenEnd, scanInterpolationEnd } from './lexical';

export interface RhmTagScan {
  readonly name: string;
  readonly closing: boolean;
  readonly self: boolean;
  readonly end: number;
  readonly complete: boolean;
}

export interface RhmRecoveryHooks {
  readonly facts: SourceFacts;
  readonly definitions: readonly SourceRange[];
  isKnown(name: string): boolean;
  isRawBody(name: string): boolean;
  rawBodyEnd(name: string, bodyStart: number): number | null;
  checkRawBody(length: number, start: number, end: number, name: string): void;
  streaming: boolean;
  isPaired(name: string): boolean;
  isHtmlName(lower: string): boolean;
  isVoidHtml(lower: string): boolean;
  rawHtmlEnd(lower: string, bodyStart: number, insideContainer: boolean): number | null;
  protectedEnd(offset: number, insideContainer: boolean): number | null;
  codeEndAt(offset: number): number | null;
  readTag(offset: number): RhmTagScan | null;
  beginsLine(offset: number): boolean;
  charge(units: number, start: number, end: number): void;
}

export interface RhmRecoveryPlan {
  readonly recoveries: readonly LocalRecovery[];
  readonly ranges: readonly SourceRange[];
  readonly byStart: ReadonlyMap<number, number>;
}

type Boundary = LocalRecovery['boundary'];

const RHM_TAG_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_TAG_NAME = 128;
const RECOVERY_UNCLOSED = 'local.recovery.unclosed';
const RECOVERY_MISMATCH = 'local.recovery.mismatch';
const RECOVERY_STRAY_CLOSE = 'local.recovery.stray-close';

interface OpenTag {
  readonly name: string;
  readonly lower: string;
  readonly start: number;
  readonly end: number;
  readonly kind: 'rmd' | 'html';
  readonly known: boolean;
  readonly structural: boolean;
  readonly complete: boolean;
  readonly pendingMark: number;
}

function factLineIndex(facts: SourceFacts, offset: number): number {
  const { lines } = facts;
  let low = 0, high = lines.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (lines[mid].from <= offset) low = mid; else high = mid - 1;
  }
  return low;
}

function atxHeadingAt(source: string, line: SourceFacts['lines'][number]): boolean {
  const text = source.slice(line.from, line.to);
  const rest = text.slice(/^(?: {0,3}> ?)*/.exec(text)![0].length);
  const ws = /^[ \t]*/.exec(rest)![0].length;
  return (ws <= 3 || line.depth !== 0) && /^(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?#{1,6}(?:[ \t]+|$)/.test(rest.slice(ws));
}

const isBlankSeparator = (line: SourceFacts['lines'][number] | undefined): boolean =>
  line !== undefined && (line.blank || /^[ \t]*(?:>[ \t]*)*$/.test(line.text));

function findLastIndex(stack: readonly OpenTag[], predicate: (tag: OpenTag) => boolean, charge: () => void): number {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    charge();
    if (predicate(stack[i])) return i;
  }
  return -1;
}

function createDefinitionSkipper(definitions: readonly SourceRange[]): (index: number) => number | null {
  let cursor = 0;
  return (index: number): number | null => {
    while (cursor < definitions.length && definitions[cursor].end <= index) cursor += 1;
    const def = definitions[cursor];
    return def && def.start <= index ? def.end : null;
  };
}

function skipShield(source: string, index: number, insideContainer: boolean, checkCode: boolean, hooks: RhmRecoveryHooks): number | null {
  if (checkCode) {
    const codeEnd = hooks.codeEndAt(index);
    if (codeEnd !== null && codeEnd > index) return Math.min(codeEnd, source.length);
  }
  const math = mathTokenEnd(source, index, source.length);
  if (math !== null) return math;
  const shield = hooks.protectedEnd(index, insideContainer);
  if (shield !== null && shield > index) return Math.min(shield, source.length);
  if (source.startsWith('<!--', index)) return htmlCommentEnd(source, index, source.length);
  if (source.startsWith('{{', index)) {
    const end = scanInterpolationEnd(source, index, source.length);
    return end < 0 ? index + 2 : end;
  }
  return null;
}

/** Single-pass structural recovery planner returning literal fallback ranges and records. */
export function planRhmRecovery(source: string, hooks: RhmRecoveryHooks): RhmRecoveryPlan {
  const recoveries: LocalRecovery[] = [];
  const stack: OpenTag[] = [];
  hooks.charge(source.length, 0, Math.max(1, source.length));

  const record = (code: string, cause: SourceRange, affected: SourceRange, boundary: Boundary): void => {
    if (affected.end <= affected.start) return;
    recoveries.push({
      code, causeRange: { ...cause }, affectedRange: { ...affected }, action: 'literal-fallback', boundary,
    });
  };

  const classify = (name: string, lower: string): 'rmd' | 'html' | 'theme' | 'ignore' =>
    lower === 'theme' ? 'theme' : hooks.isKnown(name) ? 'rmd' : hooks.isHtmlName(lower) ? 'html' : RHM_TAG_NAME.test(name) ? 'rmd' : 'ignore';

  const recoverBeforeClose = (matchedIndex: number, closeStart: number): void => {
    const firstInner = stack[matchedIndex + 1];
    if (!firstInner) return;
    for (let i = matchedIndex + 1; i < stack.length; i += 1) {
      const entry = stack[i];
      if (entry.kind === 'rmd' && entry.structural) {
        record(RECOVERY_MISMATCH, { start: entry.start, end: entry.end }, { start: firstInner.start, end: closeStart }, 'container-end');
      }
    }
  };

  const skipDef = createDefinitionSkipper(hooks.definitions);
  // The only lexical openings inspected by skipShield/readTag. Code and
  // definition ranges also recognize interior offsets, so jumping to a marker
  // inside one still skips the entire protected range.
  const nextMarker = /[<\\`~${]/g;
  for (let index = 0; index < source.length;) {
    const defEnd = skipDef(index);
    if (defEnd !== null) { index = defEnd; continue; }

    const insideContainer = stack.length > 0;
    const shielded = skipShield(source, index, insideContainer, !insideContainer, hooks);
    if (shielded !== null) { index = shielded; continue; }
    if (source[index] !== '<') {
      nextMarker.lastIndex = index + 1;
      index = nextMarker.exec(source)?.index ?? source.length;
      continue;
    }

    const tag = hooks.readTag(index);
    if (!tag) { index += 1; continue; }
    const lower = tag.name.toLowerCase();
    const kind = classify(tag.name, lower);
    const next = Math.max(tag.end, index + 1);

    if (kind === 'rmd' && !hooks.isKnown(tag.name) && (lower === 'css' || lower === 'javascript')) {
      if (tag.closing || !tag.complete) { index = next; continue; }
      const stop = hooks.rawHtmlEnd(lower, tag.end, insideContainer);
      if (!hooks.beginsLine(index)) {
        index = stop !== null && !/\r?\n[\t ]*\r?\n/.test(source.slice(tag.end, stop)) ? Math.max(stop, next) : next;
        continue;
      }
      if (stop !== null) { index = Math.max(stop, next); continue; }
      const blank = /\r?\n[\t ]*\r?\n/.exec(source.slice(tag.end));
      let boundary = blank ? tag.end + blank.index : source.length;
      const enclosing = stack.at(-1)?.name;
      if (enclosing) {
        const closing = new RegExp(`</${enclosing}\\s*>`, 'gi');
        closing.lastIndex = tag.end;
        const match = closing.exec(source);
        if (match && match.index < boundary) boundary = match.index;
      }
      index = Math.max(boundary, tag.end);
      continue;
    }
    if (kind === 'theme' || kind === 'ignore' || tag.name.length > MAX_TAG_NAME) { index = next; continue; }

    if (!tag.complete) {
      if (kind === 'html' || (!hooks.isKnown(tag.name) && !hooks.beginsLine(index))) { index = next; continue; }
      let outerClose: number | null = null;
      for (let cursor = source.indexOf('<', next); cursor >= 0; cursor = source.indexOf('<', cursor + 1)) {
        if (hooks.facts.lines[factLineIndex(hooks.facts, cursor)]?.fenced || hooks.codeEndAt(cursor) !== null) continue;
        if (source.startsWith('<!--', cursor)) {
          const stop = source.indexOf('-->', cursor + 4);
          if (stop < 0) break;
          cursor = stop + 2;
          continue;
        }
        const closing = /^<\/([a-z][a-z0-9-]*)\s*>/.exec(source.slice(cursor, cursor + 256));
        if (closing && findLastIndex(stack, (e) => e.name === closing[1], () => hooks.charge(1, cursor, cursor + closing[0].length)) >= 0) {
          outerClose = cursor;
          break;
        }
      }
      const fallback = outerClose ?? containerBoundary(source, index, index, hooks);
      record(
        RECOVERY_UNCLOSED, { start: index, end: next }, { start: index, end: fallback ?? source.length },
        outerClose !== null ? 'container-end' : fallback === null ? 'eof' : 'fragment',
      );
      if (outerClose !== null) { index = outerClose; continue; }
      break;
    }

    if (!tag.closing && !tag.self && hooks.isRawBody(tag.name)) {
      const stop = hooks.rawBodyEnd(tag.name, tag.end);
      if (stop !== null) { index = Math.max(stop, next); continue; }
      const fragment = hooks.streaming ? null : containerBoundary(source, tag.end, index, hooks);
      const boundary = fragment ?? source.length;
      hooks.checkRawBody(boundary - tag.end, tag.end, Math.max(tag.end + 1, boundary), tag.name);
      if (hooks.streaming) break;
      record(RECOVERY_UNCLOSED, { start: index, end: tag.end }, { start: index, end: boundary }, fragment === null ? 'eof' : 'fragment');
      index = Math.max(boundary, next);
      continue;
    }

    if (kind === 'html') {
      if (tag.closing) {
        const matched = findLastIndex(stack, (e) => e.kind === 'html' && e.lower === lower, () => hooks.charge(1, index, next));
        if (matched >= 0) { recoverBeforeClose(matched, index); stack.length = matched; }
      } else if (!tag.self && !hooks.isVoidHtml(lower)) {
        if (HTML_RAW_TEXT_ELEMENTS.has(lower)) {
          const stop = hooks.rawHtmlEnd(lower, tag.end, insideContainer);
          index = stop === null ? source.length : Math.max(stop, next);
          continue;
        }
        stack.push({ name: tag.name, lower, start: index, end: tag.end, kind: 'html', known: false, structural: false, complete: true, pendingMark: recoveries.length });
      }
      index = next;
      continue;
    }

    if (tag.closing) {
      const matched = findLastIndex(stack, (e) => e.kind === 'rmd' && e.name === tag.name, () => hooks.charge(1, index, next));
      if (matched < 0) {
        if (hooks.isPaired(tag.name)) record(RECOVERY_STRAY_CLOSE, { start: index, end: tag.end }, { start: index, end: tag.end }, 'token');
      } else {
        if (!stack[matched].known) recoveries.length = stack[matched].pendingMark;
        else recoverBeforeClose(matched, index);
        stack.length = matched;
      }
      index = next;
      continue;
    }

    if (!tag.self && hooks.isPaired(tag.name)) {
      const known = hooks.isKnown(tag.name);
      stack.push({
        name: tag.name, lower, start: index, end: tag.end, kind: 'rmd',
        known, structural: known || hooks.beginsLine(index), complete: true, pendingMark: recoveries.length,
      });
    }
    index = next;
  }

  let coveredEnd = -1;
  for (const entry of stack) {
    if (entry.kind !== 'rmd' || !entry.structural || entry.start < coveredEnd) continue;
    const heading = entry.complete ? findHeadingSync(source, entry.end, entry.start, hooks) : null;
    const fragment = heading === null ? containerBoundary(source, entry.end, entry.start, hooks) : null;
    const end = heading ?? fragment ?? source.length;
    record(RECOVERY_UNCLOSED, { start: entry.start, end: entry.end }, { start: entry.start, end }, heading !== null ? 'heading' : fragment !== null ? 'fragment' : 'eof');
    coveredEnd = end;
  }

  return finalize(recoveries);
}

function containerBoundary(source: string, from: number, openStart: number, hooks: RhmRecoveryHooks): number | null {
  const { lines } = hooks.facts;
  const openLine = lines[factLineIndex(hooks.facts, openStart)];
  if (!openLine || (openLine.quoteDepth === 0 && openLine.depth === 0)) return null;
  for (let i = factLineIndex(hooks.facts, Math.min(from, source.length)) + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && !line.blank && !line.fenced && (line.quoteDepth < openLine.quoteDepth || line.depth < openLine.depth)) return line.from;
  }
  return null;
}

function findHeadingSync(source: string, from: number, openStart: number, hooks: RhmRecoveryHooks): number | null {
  const { lines } = hooks.facts;
  if (!lines.length) return null;
  const openLine = lines[factLineIndex(hooks.facts, openStart)];
  let lineIndex = factLineIndex(hooks.facts, Math.min(from, source.length)) + 1;
  if (lineIndex >= lines.length) return null;
  hooks.charge(Math.max(1, source.length - from), Math.max(0, from), source.length);

  const skipDef = createDefinitionSkipper(hooks.definitions);
  for (let index = lines[lineIndex].from; index < source.length;) {
    const defEnd = skipDef(index);
    if (defEnd !== null) { index = defEnd; continue; }

    lineIndex = factLineIndex(hooks.facts, index);
    const line = lines[lineIndex];
    if (line && index === line.from && line.quoteDepth === openLine.quoteDepth && line.depth === openLine.depth
      && !line.fenced && isBlankSeparator(lines[lineIndex - 1]) && atxHeadingAt(source, line)) {
      return line.from;
    }

    const insideContainer = line !== undefined && line.depth > 0;
    const shielded = skipShield(source, index, insideContainer, true, hooks);
    if (shielded !== null) { index = shielded; continue; }
    if (source[index] === '<') {
      const tag = hooks.readTag(index);
      if (!tag) { index += 1; continue; }
      if (!tag.complete) return null;
      const lower = tag.name.toLowerCase();
      if (!tag.closing && HTML_RAW_TEXT_ELEMENTS.has(lower) && hooks.isHtmlName(lower) && !tag.self) {
        const stop = hooks.rawHtmlEnd(lower, tag.end, insideContainer);
        if (stop === null) return null;
        index = Math.max(stop, index + 1);
        continue;
      }
      index = Math.max(tag.end, index + 1);
      continue;
    }
    index += 1;
  }
  return null;
}

function finalize(records: LocalRecovery[]): RhmRecoveryPlan {
  const ordered = records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => a.record.affectedRange.start - b.record.affectedRange.start
      || a.record.affectedRange.end - b.record.affectedRange.end
      || a.record.causeRange.start - b.record.causeRange.start
      || a.index - b.index);
  const recoveries: LocalRecovery[] = [];
  for (const { record } of ordered) {
    const last = recoveries.at(-1);
    if (last && record.affectedRange.start < last.affectedRange.end) {
      if (record.affectedRange.end > last.affectedRange.end) {
        last.affectedRange = { start: last.affectedRange.start, end: record.affectedRange.end };
      }
      continue;
    }
    recoveries.push({ ...record, causeRange: { ...record.causeRange }, affectedRange: { ...record.affectedRange } });
  }
  const ranges = recoveries.map(({ affectedRange }) => affectedRange);
  return { recoveries, ranges, byStart: new Map(ranges.map((r) => [r.start, r.end])) };
}
