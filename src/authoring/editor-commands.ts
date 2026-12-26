/**
 * Pure text transformations behind the Markdown source toolbar.
 *
 * Every command receives the current source value and selection, clamps the
 * selection, and returns a new value plus the restored selection. No DOM access.
 */

import { EDITOR_COMMAND_COPY, type EditorCommandCopy } from './editor-i18n';
import type { EditorEdit, EditorLocale, EditorSelection } from './command-types';

export type { EditorEdit, EditorSelection } from './command-types';

export interface InsertTemplateOptions {
  block?: boolean;
}

interface LineInfo {
  start: number;
  end: number;
  text: string;
}

interface LineEdit {
  start: number;
  end: number;
  text: string;
  oldPrefixLength: number;
  newPrefixLength: number;
}

interface PrefixMatch {
  indent: string;
  prefix: string;
  prefixLength: number;
}

interface MarkerRun {
  start: number;
  end: number;
  length: number;
}

function clampIndex(index: number, length: number): number {
  if (typeof index !== 'number' || Number.isNaN(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), length);
}

const HEADING_PREFIX = /^(#{1,6})[ \t]+/;
const BULLET_PREFIX = /^([ \t]*)([-*+] )/;
const ORDERED_PREFIX = /^([ \t]*)(\d+[.)] )/;
const TASK_PREFIX = /^([ \t]*)([-*+] \[[ xX]\] )/;
const QUOTE_PREFIX = /^([ \t]*)(> ?)/;
// Only consume toolbar-owned tokens; leave reactive expressions untouched.
const TEMPLATE_MARKER = /\{\{(selection(?::[^{}]*)?|caret|select:[^{}]*)\}\}/g;

const commandCopy = (locale: EditorLocale): EditorCommandCopy =>
  EDITOR_COMMAND_COPY[locale] ?? EDITOR_COMMAND_COPY.en;

function normalizeSelection(value: string, selection: EditorSelection): EditorSelection {
  const start = clampIndex(selection.start, value.length);
  const end = clampIndex(selection.end, value.length);
  return start <= end ? { start, end } : { start: end, end: start };
}

function replaceRange(
  value: string,
  start: number,
  end: number,
  text: string,
  selection: EditorSelection,
): EditorEdit {
  return { value: value.slice(0, start) + text + value.slice(end), selection };
}

// lastIndexOf('\n', -1) matches a newline at index 0 and skips the first line.
function lineStartAt(value: string, index: number): number {
  return index <= 0 ? 0 : value.lastIndexOf('\n', index - 1) + 1;
}

function collectLines(value: string, selection: EditorSelection): LineInfo[] {
  const firstStart = lineStartAt(value, selection.start);
  // A selection ending just after a newline must not pull in the next line.
  const probe =
    selection.end > selection.start && value[selection.end - 1] === '\n'
      ? selection.end - 1
      : selection.end;
  const lastNewline = value.indexOf('\n', probe);
  const lastEnd = lastNewline === -1 ? value.length : lastNewline;
  const lines: LineInfo[] = [];
  for (let start = firstStart; ; ) {
    const newline = value.indexOf('\n', start);
    const end = newline === -1 || newline > lastEnd ? lastEnd : newline;
    lines.push({ start, end, text: value.slice(start, end) });
    if (end >= lastEnd) return lines;
    start = end + 1;
  }
}

function lineEdit(
  line: LineInfo,
  text: string,
  oldPrefixLength: number,
  newPrefixLength: number,
): LineEdit | null {
  return text === line.text
    ? null
    : { start: line.start, end: line.end, text, oldPrefixLength, newPrefixLength };
}

function applyLineEdits(
  value: string,
  selection: EditorSelection,
  edits: LineEdit[],
): EditorEdit {
  if (edits.length === 0) return { value, selection };

  let runningDelta = 0;
  const placed = [...edits]
    .sort((a, b) => a.start - b.start)
    .map((edit) => {
      const entry = { edit, newStart: edit.start + runningDelta, deltaBefore: runningDelta };
      runningDelta += edit.text.length - (edit.end - edit.start);
      return entry;
    });

  let result = '';
  let cursor = 0;
  for (const { edit } of placed) {
    result += value.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  result += value.slice(cursor);

  const mapOffset = (offset: number): number => {
    for (const { edit, newStart, deltaBefore } of placed) {
      if (offset < edit.start) return offset + deltaBefore;
      if (offset <= edit.end) {
        const local = offset - edit.start;
        const mapped =
          local <= edit.oldPrefixLength
            ? edit.newPrefixLength
            : local + (edit.newPrefixLength - edit.oldPrefixLength);
        return newStart + Math.min(Math.max(mapped, 0), edit.text.length);
      }
    }
    return offset + runningDelta;
  };

  return {
    value: result,
    selection: { start: mapOffset(selection.start), end: mapOffset(selection.end) },
  };
}

/* ------------------------------------------------------------------ */
/* Inline markers                                                      */
/* ------------------------------------------------------------------ */

function markerBoundariesAreSafe(
  value: string,
  selection: EditorSelection,
  marker: string,
  exactWrap: boolean,
): boolean {
  // Keep a single `*` from eating one half of a `**bold**` marker.
  if (marker !== '*') return true;
  const pad = exactWrap ? 0 : marker.length;
  return value[selection.start - pad - 1] !== '*' && value[selection.end + pad] !== '*';
}

function toggleInlineMarker(
  value: string,
  rawSelection: EditorSelection,
  marker: string,
  placeholder: string,
): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const { start, end } = selection;
  const size = marker.length;
  const selected = value.slice(start, end);

  if (start === end) {
    return replaceRange(value, start, end, marker + placeholder + marker, {
      start: start + size,
      end: start + size + placeholder.length,
    });
  }

  const exactWrap =
    selected.length >= size * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker) &&
    !(marker === '*' && (selected.startsWith('**') || selected.endsWith('**'))) &&
    markerBoundariesAreSafe(value, selection, marker, true);
  if (exactWrap) {
    const inner = selected.slice(size, -size);
    return replaceRange(value, start, end, inner, { start, end: start + inner.length });
  }

  const outerStart = start - size;
  const outerEnd = end + size;
  const surroundingWrap =
    outerStart >= 0 &&
    outerEnd <= value.length &&
    value.slice(outerStart, start) === marker &&
    value.slice(end, outerEnd) === marker &&
    markerBoundariesAreSafe(value, selection, marker, false);
  if (surroundingWrap) {
    return replaceRange(value, outerStart, outerEnd, selected, {
      start: outerStart,
      end: outerStart + selected.length,
    });
  }

  return replaceRange(value, start, end, marker + selected + marker, {
    start: start + size,
    end: end + size,
  });
}

export function formatBold(value: string, selection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  return toggleInlineMarker(value, selection, '**', commandCopy(locale).boldPlaceholder);
}

export function formatItalic(value: string, selection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  return toggleInlineMarker(value, selection, '*', commandCopy(locale).italicPlaceholder);
}

export function formatStrike(value: string, selection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  return toggleInlineMarker(value, selection, '~~', commandCopy(locale).strikePlaceholder);
}

function longestBacktickRun(text: string): number {
  return (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
}

function backtickRunAt(text: string, index: number, step: 1 | -1): number {
  let length = 0;
  while (text[index] === '`') {
    length += 1;
    index += step;
  }
  return length;
}

function surroundingBackticks(
  value: string,
  selection: EditorSelection,
): { run: number; padding: number } | null {
  const { start, end } = selection;
  const left = backtickRunAt(value, start - 1, -1);
  const right = backtickRunAt(value, end, 1);
  const paddedLeft = backtickRunAt(value, start - 2, -1);
  const paddedRight = backtickRunAt(value, end + 1, 1);
  const outer =
    left > 0 && left === right
      ? { run: left, padding: 0 }
      : value[start - 1] === ' ' && value[end] === ' ' && paddedLeft > 0 && paddedLeft === paddedRight
        ? { run: paddedLeft, padding: 1 }
        : null;
  return outer && longestBacktickRun(value.slice(start, end)) < outer.run ? outer : null;
}

export function formatInlineCode(
  value: string,
  rawSelection: EditorSelection,
  locale: EditorLocale = 'en',
): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const { start, end } = selection;
  const selected = value.slice(start, end);

  if (start === end) {
    const placeholder = commandCopy(locale).inlineCodePlaceholder;
    return replaceRange(value, start, end, `\`${placeholder}\``, {
      start: start + 1,
      end: start + 1 + placeholder.length,
    });
  }

  const leading = backtickRunAt(selected, 0, 1);
  const trailing = backtickRunAt(selected, selected.length - 1, -1);
  if (
    leading > 0 &&
    leading === trailing &&
    selected.length >= leading * 2 &&
    longestBacktickRun(selected.slice(leading, selected.length - leading)) < leading
  ) {
    let inner = selected.slice(leading, selected.length - leading);
    if (inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
      inner = inner.slice(1, -1);
    }
    return replaceRange(value, start, end, inner, { start, end: start + inner.length });
  }

  const outer = surroundingBackticks(value, selection);
  if (outer) {
    const removed = outer.run + outer.padding;
    return replaceRange(value, start - removed, end + removed, selected, {
      start: start - removed,
      end: start - removed + selected.length,
    });
  }

  const delimiter = '`'.repeat(longestBacktickRun(selected) + 1);
  const padding = /^[` ]|[` ]$/.test(selected) ? ' ' : '';
  const opening = delimiter + padding;
  return replaceRange(value, start, end, opening + selected + padding + delimiter, {
    start: start + opening.length,
    end: start + opening.length + selected.length,
  });
}

/* ------------------------------------------------------------------ */
/* Headings, lists, quotes and indentation                             */
/* ------------------------------------------------------------------ */

export function formatHeading(
  value: string,
  rawSelection: EditorSelection,
  level: 0 | 1 | 2 | 3 | 4 | 5 | 6,
): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const prefix = level === 0 ? '' : `${'#'.repeat(level)} `;
  const edits: LineEdit[] = [];
  for (const line of collectLines(value, selection)) {
    const match = HEADING_PREFIX.exec(line.text);
    if (level === 0 && !match) continue;
    const oldLen = match ? match[0].length : 0;
    const edit = lineEdit(line, prefix + line.text.slice(oldLen), oldLen, prefix.length);
    if (edit) edits.push(edit);
  }
  return applyLineEdits(value, selection, edits);
}

function matchPrefix(text: string, pattern: RegExp): PrefixMatch | null {
  const match = pattern.exec(text);
  if (!match) return null;
  const indent = match[1] ?? '';
  const prefix = match[2] ?? '';
  return { indent, prefix, prefixLength: indent.length + prefix.length };
}

function toggleLinePrefix(
  value: string,
  rawSelection: EditorSelection,
  pattern: RegExp,
  makePrefix: (index: number) => string,
): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const lines = collectLines(value, selection);
  const matches = lines.map((line) => matchPrefix(line.text, pattern));
  const remove =
    lines.some((line, i) => matches[i] || line.text.trim().length > 0) &&
    lines.every((line, i) => matches[i] || line.text.trim().length === 0);

  const edits: LineEdit[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as LineInfo;
    const current = matches[i];
    if (remove) {
      if (!current) continue;
      const edit = lineEdit(
        line,
        current.indent + line.text.slice(current.prefixLength),
        current.prefixLength,
        current.indent.length,
      );
      if (edit) edits.push(edit);
      continue;
    }
    const indent = current ? current.indent : (/^[ \t]*/.exec(line.text)?.[0] ?? '');
    const oldLen = current ? current.prefixLength : indent.length;
    const prefix = makePrefix(i + 1);
    const edit = lineEdit(
      line,
      indent + prefix + line.text.slice(oldLen),
      oldLen,
      indent.length + prefix.length,
    );
    if (edit) edits.push(edit);
  }
  return applyLineEdits(value, selection, edits);
}

export const formatBulletList = (value: string, selection: EditorSelection): EditorEdit =>
  toggleLinePrefix(value, selection, BULLET_PREFIX, () => '- ');

export const formatOrderedList = (value: string, selection: EditorSelection): EditorEdit =>
  toggleLinePrefix(value, selection, ORDERED_PREFIX, (index) => `${index}. `);

export const formatTaskList = (value: string, selection: EditorSelection): EditorEdit =>
  toggleLinePrefix(value, selection, TASK_PREFIX, () => '- [ ] ');

export const formatQuote = (value: string, selection: EditorSelection): EditorEdit =>
  toggleLinePrefix(value, selection, QUOTE_PREFIX, () => '> ');

export function indentSelection(value: string, rawSelection: EditorSelection): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const edits = collectLines(value, selection).map((line) => ({
    start: line.start,
    end: line.end,
    text: `  ${line.text}`,
    oldPrefixLength: 0,
    newPrefixLength: 2,
  }));
  return applyLineEdits(value, selection, edits);
}

export function outdentSelection(value: string, rawSelection: EditorSelection): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const edits: LineEdit[] = [];
  for (const line of collectLines(value, selection)) {
    const removed = line.text.startsWith('\t')
      ? 1
      : (/^ {1,2}/.exec(line.text)?.[0].length ?? 0);
    if (removed === 0) continue;
    const edit = lineEdit(line, line.text.slice(removed), removed, 0);
    if (edit) edits.push(edit);
  }
  return applyLineEdits(value, selection, edits);
}

/* ------------------------------------------------------------------ */
/* Insertions                                                          */
/* ------------------------------------------------------------------ */

function insertBracketedResource(
  value: string,
  rawSelection: EditorSelection,
  opening: '[' | '![',
  placeholder: string,
  url: string,
): EditorEdit {
  const { start, end } = normalizeSelection(value, rawSelection);
  const selected = value.slice(start, end);
  if (selected.length > 0) {
    const urlStart = start + opening.length + selected.length + 2;
    return replaceRange(value, start, end, `${opening}${selected}](${url})`, {
      start: urlStart,
      end: urlStart + url.length,
    });
  }
  const textStart = start + opening.length;
  return replaceRange(value, start, end, `${opening}${placeholder}](${url})`, {
    start: textStart,
    end: textStart + placeholder.length,
  });
}

export function insertLink(value: string, rawSelection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  return insertBracketedResource(value, rawSelection, '[', commandCopy(locale).linkText, 'https://example.com');
}

export function insertImage(value: string, rawSelection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  return insertBracketedResource(value, rawSelection, '![', commandCopy(locale).imageAlt, 'images/example.png');
}

function blockPadding(value: string, selection: EditorSelection): { prefix: string; suffix: string } {
  const lineStart = lineStartAt(value, selection.start);
  const before = value.slice(lineStart, selection.start);
  const newline = value.indexOf('\n', selection.end);
  const after = value.slice(selection.end, newline === -1 ? value.length : newline);

  let prefix = '';
  if (/\S/.test(before)) {
    prefix = '\n\n';
  } else if (lineStart > 0 && /\S/.test(value.slice(lineStartAt(value, lineStart - 1), lineStart - 1))) {
    prefix = '\n';
  }
  return { prefix, suffix: /\S/.test(after) ? '\n\n' : '' };
}

function insertBlock(
  value: string,
  selection: EditorSelection,
  text: string,
  target: EditorSelection,
): EditorEdit {
  const { prefix, suffix } = blockPadding(value, selection);
  const base = selection.start + prefix.length;
  return replaceRange(value, selection.start, selection.end, prefix + text + suffix, {
    start: base + target.start,
    end: base + target.end,
  });
}

export function insertCodeBlock(value: string, rawSelection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const body = value.slice(selection.start, selection.end) || commandCopy(locale).codeBlockPlaceholder;
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1));
  const opening = `${fence}text\n`;
  return insertBlock(value, selection, `${opening}${body}\n${fence}`, {
    start: opening.length,
    end: opening.length + body.length,
  });
}

export function insertTable(value: string, rawSelection: EditorSelection, locale: EditorLocale = 'en'): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const copy = commandCopy(locale);
  const table = [
    `| ${copy.tableHeaders.join(' | ')} |`,
    `| ${copy.tableHeaders.map(() => '---').join(' | ')} |`,
    ...copy.tableRows.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');
  const anchor = copy.tableRows[0][0];
  const cellOffset = table.indexOf(anchor);
  return insertBlock(value, selection, table, { start: cellOffset, end: cellOffset + anchor.length });
}

export function insertDivider(value: string, rawSelection: EditorSelection): EditorEdit {
  return insertBlock(value, normalizeSelection(value, rawSelection), '---', { start: 3, end: 3 });
}

export function insertText(value: string, rawSelection: EditorSelection, text: string): EditorEdit {
  const { start, end } = normalizeSelection(value, rawSelection);
  const caret = start + text.length;
  return replaceRange(value, start, end, text, { start: caret, end: caret });
}

/* ------------------------------------------------------------------ */
/* Templates for native components                                     */
/* ------------------------------------------------------------------ */

export function insertTemplate(
  value: string,
  rawSelection: EditorSelection,
  template: string,
  options: InsertTemplateOptions = {},
): EditorEdit {
  const selection = normalizeSelection(value, rawSelection);
  const selected = value.slice(selection.start, selection.end);

  let text = '';
  let lastIndex = 0;
  let select: EditorSelection | null = null;
  let fallback: EditorSelection | null = null;
  let caret: number | null = null;

  TEMPLATE_MARKER.lastIndex = 0;
  for (let match = TEMPLATE_MARKER.exec(template); match; match = TEMPLATE_MARKER.exec(template)) {
    text += template.slice(lastIndex, match.index);
    lastIndex = match.index + match[0].length;
    const body = match[1] ?? '';

    if (body === 'selection') {
      text += selected;
    } else if (body.startsWith('selection:')) {
      if (selected.length > 0) {
        text += selected;
      } else {
        const start = text.length;
        text += body.slice('selection:'.length);
        fallback ??= { start, end: text.length };
      }
    } else if (body === 'caret') {
      caret ??= text.length;
    } else if (body.startsWith('select:')) {
      const start = text.length;
      text += body.slice('select:'.length);
      select ??= { start, end: text.length };
    }
  }
  text += template.slice(lastIndex);

  const padding =
    options.block === true && text.length > 0
      ? blockPadding(value, selection)
      : { prefix: '', suffix: '' };
  const base = selection.start + padding.prefix.length;
  const chosen =
    select ??
    fallback ??
    (caret !== null ? { start: caret, end: caret } : { start: text.length, end: text.length });

  return replaceRange(value, selection.start, selection.end, padding.prefix + text + padding.suffix, {
    start: base + chosen.start,
    end: base + chosen.end,
  });
}

/* ------------------------------------------------------------------ */
/* Current format state                                                */
/* ------------------------------------------------------------------ */

export type EditorListType = 'bullet' | 'ordered' | 'task';

export interface EditorFormatState {
  headingLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  inlineCode: boolean;
  list: EditorListType | null;
  quote: boolean;
}

type InlineMarkerKind = 'bold' | 'italic' | 'strike' | 'inlineCode';

function markerRuns(text: string, char: string): MarkerRun[] {
  const runs: MarkerRun[] = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] !== char) {
      i += 1;
      continue;
    }
    const start = i;
    while (text[i] === char) i += 1;
    runs.push({ start, end: i, length: i - start });
  }
  return runs;
}

/** Delimiters for an inline format; odd `*` runs (e.g. `***`) carry both bold and italic. */
function inlineDelimiters(text: string, kind: InlineMarkerKind): MarkerRun[] {
  if (kind === 'inlineCode') return markerRuns(text, '`');
  const runs = markerRuns(text, kind === 'strike' ? '~' : '*');
  return runs.filter((run) => (kind === 'italic' ? run.length % 2 === 1 : run.length >= 2));
}

function selectionHasDelimiters(
  start: number,
  end: number,
  delimiters: MarkerRun[],
  wrapped: boolean,
): boolean {
  if (start >= end) return false;
  return delimiters.some(
    (open) =>
      (wrapped ? open.start : open.end) === start &&
      delimiters.some(
        (close) =>
          (wrapped ? close.end : close.start) === end &&
          close.length === open.length &&
          close.start >= open.end,
      ),
  );
}

function caretIsInsideMarkers(caret: number, delimiters: MarkerRun[]): boolean {
  for (let i = 0; i < delimiters.length; ) {
    const open = delimiters[i] as MarkerRun;
    let candidate = i + 1;
    while (candidate < delimiters.length && delimiters[candidate].length !== open.length) {
      candidate += 1;
    }
    const close = delimiters[candidate];
    if (!close) {
      i += 1;
      continue;
    }
    if (caret >= open.end && caret <= close.start) return true;
    i = candidate + 1;
  }
  return false;
}

function lineContentStart(text: string): number {
  let index = 0;
  for (;;) {
    const rest = text.slice(index);
    const match =
      matchPrefix(rest, TASK_PREFIX) ??
      matchPrefix(rest, BULLET_PREFIX) ??
      matchPrefix(rest, ORDERED_PREFIX) ??
      matchPrefix(rest, QUOTE_PREFIX);
    if (!match) return index;
    index += match.prefixLength;
  }
}

function readInlineMarker(
  value: string,
  selection: EditorSelection,
  line: LineInfo,
  kind: InlineMarkerKind,
): boolean {
  if (selection.start !== selection.end) {
    const delimiters = inlineDelimiters(value, kind);
    return (
      selectionHasDelimiters(selection.start, selection.end, delimiters, true) ||
      selectionHasDelimiters(selection.start, selection.end, delimiters, false)
    );
  }
  const caret = Math.min(Math.max(selection.start - line.start, 0), line.text.length);
  const contentStart = lineContentStart(line.text);
  return caretIsInsideMarkers(
    caret,
    inlineDelimiters(line.text, kind).filter((run) => run.start >= contentStart),
  );
}

function readLineListType(text: string): EditorListType | null {
  // Check task prefix before bullet prefix because task markers also start with `- `.
  if (matchPrefix(text, TASK_PREFIX)) return 'task';
  if (matchPrefix(text, BULLET_PREFIX)) return 'bullet';
  if (matchPrefix(text, ORDERED_PREFIX)) return 'ordered';
  return null;
}

/** Reads active formatting at the selection without mutating the document. */
export function readFormatState(value: string, rawSelection: EditorSelection): EditorFormatState {
  const selection = normalizeSelection(value, rawSelection);
  const line = collectLines(value, { start: selection.start, end: selection.start })[0] as LineInfo;
  const heading = HEADING_PREFIX.exec(line.text);
  return {
    headingLevel: (heading ? heading[1].length : 0) as EditorFormatState['headingLevel'],
    bold: readInlineMarker(value, selection, line, 'bold'),
    italic: readInlineMarker(value, selection, line, 'italic'),
    strike: readInlineMarker(value, selection, line, 'strike'),
    inlineCode: readInlineMarker(value, selection, line, 'inlineCode'),
    list: readLineListType(line.text),
    quote: matchPrefix(line.text, QUOTE_PREFIX) !== null,
  };
}
