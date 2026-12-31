import type { LocalNode, SourceRange } from '../types';
import { LOCAL_HTML_NAMES } from '../../contracts/html-names';
import { HTML_TABLE_NAMES } from '../html/html-table-names';
import { scanInterpolationEnd } from '../parsing/lexical';
import { isDatasetFunction, LocalExpressionError, MAX_EXPRESSION_LENGTH, RESERVED_NAMES } from '../evaluation/expression/values';
import { datasetName } from '../evaluation/expression/internal-names';
import { Parser } from '../evaluation/expression/syntax';

export interface RawAttribute {
  name: string;
  nameRange: SourceRange;
  /** Content between the quotes, without the quotes themselves. */
  valueRange?: SourceRange;
  quoteStart?: number;
  quoteEnd?: number;
  unquoted?: boolean;
}

export interface RawTag {
  start: number;
  end: number;
  contentEnd: number;
  name: string;
  nameRange: SourceRange;
  closing: boolean;
  selfClosing: boolean;
  attrs: RawAttribute[];
}

export interface RawInterpolation {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

export interface IdentifierRange {
  name: string;
  range: SourceRange;
  scope?: 'iteration' | 'unknown';
}

const TAG_START = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/;
const ATTR_NAME = /^[A-Za-z][A-Za-z0-9_-]*/;
const HTML_ENTITIES: Readonly<Record<string, string>> = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };

export const compareRanges = (a: SourceRange, b: SourceRange): number => a.start - b.start || a.end - b.end;
export const isIdentifierStart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z_]/.test(ch);
export const isIdentifierPart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
export const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

/** Advance past a quoted string literal starting at `start`, respecting backslash escapes. */
export function skipQuotedLiteral(source: string, start: number, end: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < end) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return end;
}

/** Find the index of `}}` closing an interpolation opened at `open`, or -1 if unclosed. */
export function scanInterpolationClose(source: string, open: number, end: number): number {
  let quote = '';
  for (let i = open + 2; i < end - 1; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '}' && source[i + 1] === '}') return i;
  }
  return -1;
}

/** Offset of the quote closing an attribute value, skipping `{{ ... }}` expressions. */
export function quotedAttributeEnd(source: string, quote: string, from: number, limit: number): number {
  let cursor = from;
  for (;;) {
    const close = source.indexOf(quote, cursor);
    if (close < 0 || close >= limit) return -1;
    const open = source.indexOf('{{', cursor);
    if (open >= 0 && open < close) {
      const stop = scanInterpolationEnd(source, open, limit);
      if (stop >= 0) { cursor = stop; continue; }
    }
    return close;
  }
}

/** Scan opening-tag attributes between `cursor` and `limit`, preserving unclosed trailing values. */
export function scanTagAttributes(
  source: string, cursor: number, limit: number,
): { attrs: RawAttribute[]; selfClosing: boolean; openAttribute?: RawAttribute } {
  const attrs: RawAttribute[] = [];
  let selfClosing = false;
  let openAttribute: RawAttribute | undefined;
  while (cursor < limit) {
    while (cursor < limit && isWhitespace(source[cursor])) cursor++;
    if (cursor >= limit) break;
    if (source[cursor] === '/') { selfClosing = true; cursor++; continue; }
    const attrMatch = ATTR_NAME.exec(source.slice(cursor, limit));
    if (!attrMatch) { cursor++; continue; }
    const nameStart = cursor;
    const name = attrMatch[0];
    const nameEnd = nameStart + name.length;
    const nameRange = { start: nameStart, end: nameEnd };
    let lookahead = nameEnd;
    while (lookahead < limit && isWhitespace(source[lookahead])) lookahead++;
    if (source[lookahead] !== '=') {
      attrs.push({ name, nameRange });
      cursor = nameEnd;
      continue;
    }
    cursor = lookahead + 1;
    while (cursor < limit && isWhitespace(source[cursor])) cursor++;
    const quote = source[cursor];
    if (quote === '"' || quote === "'") {
      const quoteStart = cursor;
      const valueStart = cursor + 1;
      const close = quotedAttributeEnd(source, quote, valueStart, limit);
      const quoteEnd = close < 0 ? limit : close;
      const attribute: RawAttribute = { name, nameRange, valueRange: { start: valueStart, end: quoteEnd }, quoteStart, quoteEnd };
      attrs.push(attribute);
      if (close < 0) { openAttribute = attribute; break; }
      cursor = close + 1;
      continue;
    }
    const valueStart = cursor;
    while (cursor < limit && !isWhitespace(source[cursor])) cursor++;
    attrs.push({ name, nameRange, valueRange: { start: valueStart, end: cursor }, unquoted: true });
  }
  return { attrs, selfClosing, openAttribute };
}

export function readTagAt(source: string, start: number): RawTag | null {
  if (source[start] !== '<') return null;
  const match = TAG_START.exec(source.slice(start));
  if (!match) return null;
  const closing = Boolean(match[1]);
  const name = match[2];
  const nameStart = start + (closing ? 2 : 1);
  let quote = '';
  let i = start + match[0].length;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '{' && source[i + 1] === '{') {
        const stop = scanInterpolationEnd(source, i, source.length);
        if (stop >= 0) { i = stop - 1; continue; }
      }
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') break;
  }
  if (i >= source.length) return null;
  const nameRange = { start: nameStart, end: nameStart + name.length };
  if (closing) return { start, end: i + 1, contentEnd: i, name, nameRange, closing: true, selfClosing: false, attrs: [] };
  const attrsStart = nameStart + name.length;
  const { attrs } = scanTagAttributes(source, attrsStart, i);
  return {
    start, end: i + 1, contentEnd: i, name, nameRange, closing: false,
    selfClosing: /\/\s*$/.test(source.slice(attrsStart, i)), attrs,
  };
}

export function closingTagOf(source: string, node: LocalNode, openingEnd: number): RawTag | null {
  if (node.range.end <= openingEnd) return null;
  const start = source.lastIndexOf('</', node.range.end - 1);
  if (start < openingEnd) return null;
  const tag = readTagAt(source, start);
  if (!tag || !tag.closing || tag.end > node.range.end) return null;
  const lower = tag.name.toLowerCase();
  if (tag.name !== node.name && !((LOCAL_HTML_NAMES.has(lower) || HTML_TABLE_NAMES.has(lower)) && lower === node.name?.toLowerCase())) {
    return null;
  }
  return tag;
}

/** Mirrors the compiler's attribute-template scanner, including `\{{` escapes. */
export function rawInterpolations(source: string, start: number, end: number): RawInterpolation[] {
  const found: RawInterpolation[] = [];
  for (let i = start; i < end;) {
    if (source[i] === '\\' && source.startsWith('{{', i + 1)) { i += 3; continue; }
    if (!source.startsWith('{{', i)) { i++; continue; }
    const close = scanInterpolationClose(source, i, end);
    if (close < 0) break;
    found.push({ start: i, end: close + 2, innerStart: i + 2, innerEnd: close });
    i = close + 2;
  }
  return found;
}

/** Attribute decoding matching the parser while retaining original boundaries. */
export function decodedAttribute(source: string, range: SourceRange): { text: string; offsets: number[] } {
  const offsets = [range.start];
  let text = '';
  for (let cursor = range.start; cursor < range.end;) {
    const entity = source[cursor] === '&' ? /^&(quot|apos|amp|lt|gt);/.exec(source.slice(cursor, range.end)) : null;
    text += entity ? HTML_ENTITIES[entity[1]] : source[cursor];
    cursor += entity ? entity[0].length : 1;
    offsets.push(cursor);
  }
  return { text, offsets };
}

/** Free references, with offsets in the original source even in Markdown table cells. */
export function expressionIdentifiers(source: string, start: number, end: number, tablePipes = false, typedDatasets?: ReadonlySet<string>): IdentifierRange[] {
  let text = source.slice(start, end);
  const offsets = tablePipes ? [start] : undefined;
  if (offsets) {
    text = '';
    for (let cursor = start; cursor < end;) {
      if (source[cursor] === '\\' && source[cursor + 1] === '|') cursor++;
      text += source[cursor];
      offsets.push(++cursor);
    }
  }
  if (text.length <= MAX_EXPRESSION_LENGTH) {
    const references: IdentifierRange[] = [];
    const offsetAt = (offset: number) => offsets?.[offset] ?? start + offset;
    try {
      new Parser(text, (name, offset, inIterationScope) => {
        const dataset = datasetName(name);
        if (dataset !== undefined) {
          if (!typedDatasets?.has(dataset)) return;
          name = dataset;
        }
        references.push({
          name,
          range: { start: offsetAt(offset), end: offsetAt(offset + name.length) },
          ...(inIterationScope ? { scope: 'iteration' } : {}),
        });
      }).parse();
      return references;
    } catch (error) {
      if (!(error instanceof LocalExpressionError)) throw error;
    }
  }
  return approximateExpressionIdentifiers(source, start, end);
}

function approximateExpressionIdentifiers(source: string, start: number, end: number): IdentifierRange[] {
  const found: IdentifierRange[] = [];
  let hasScopedCall = false;
  for (let i = start; i < end;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") { i = skipQuotedLiteral(source, i, end); continue; }
    if (/[0-9]/.test(ch) || (ch === '.' && source[i + 1] !== undefined && /[0-9]/.test(source[i + 1]))) {
      const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i, end));
      if (number) { i += number[0].length; continue; }
    }
    if (isIdentifierStart(ch)) {
      const idStart = i++;
      while (i < end && isIdentifierPart(source[i])) i++;
      const name = source.slice(idStart, i);
      let lookahead = i;
      while (lookahead < end && isWhitespace(source[lookahead])) lookahead++;
      if (lookahead < end && source[lookahead] === '(') {
        hasScopedCall ||= name === 'filter' || name === 'map' || name === 'sortBy' || name === 'derive' || isDatasetFunction(name);
        continue;
      }
      if (name === 'true' || name === 'false' || name === 'null' || name === 'pi' || name === 'e' || RESERVED_NAMES.has(name)) continue;
      found.push({ name, range: { start: idStart, end: i } });
      continue;
    }
    i++;
  }
  if (hasScopedCall) for (const reference of found) reference.scope = 'unknown';
  return found;
}
