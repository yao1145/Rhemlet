import { LOCAL_HTML_NAMES } from '../../../contracts/html-names';
import type { LocalNode, SourceRange } from '../../../local/types';
import type { LocalDiagnosticDetails } from '../../../local/configuration/diagnostics';
import type { FastMarkdownContext } from '../../../local/parsing/fast-markdown';

export const MARK_OPEN = String.fromCharCode(0xe000);
export const MARK_CLOSE = String.fromCharCode(0xe001);
export const MARK_BOUNDARY = String.fromCharCode(0xe002);
export const HTML_NAMES = LOCAL_HTML_NAMES;
export const BLOCK_HTML_RESULTS = new Set([
  'paragraph', 'heading', 'div', 'details', 'blockquote', 'code', 'list', 'listItem', 'thematicBreak', 'htmlTable',
]);
export const NATIVE_HTML_VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
export const BASIC_ENTITIES: Readonly<Record<string, string>> = {
  quot: '"', apos: "'", amp: '&', lt: '<', gt: '>',
};

export const decodeBasicEntities = (value: string): string =>
  value.includes('&') ? value.replace(/&(quot|apos|amp|lt|gt);/g, (_, key: string) => BASIC_ENTITIES[key]) : value;

export function rangeEndAt(ranges: readonly SourceRange[], offset: number): number | null {
  let low = 0, high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1, range = ranges[mid];
    if (offset < range.start) high = mid - 1;
    else if (offset >= range.end) low = mid + 1;
    else return range.end;
  }
  return null;
}

export interface Token { start: number; end: number; block?: boolean; node: LocalNode }
export interface RegionResult { tokens: Token[]; end: number; contentEnd: number; indent: number }
export interface DefinitionRange { start: number; end: number }

export interface RegionOptions {
  footnote?: boolean;
  indent?: number;
  container?: boolean;
  definitions?: readonly DefinitionRange[];
  stripBlockquote?: boolean;
}

export interface ConvertOptions {
  literalHtml?: boolean;
  stripBlockquote?: boolean;
}

export class LocalBudgetError extends Error {
  constructor(
    readonly code: string, message: string, readonly start: number, readonly end: number,
    readonly key: string = code,
    readonly params?: Record<string, string | number | boolean | null>,
    readonly actual?: number,
  ) {
    super(message);
    this.name = 'LocalBudgetError';
  }
}

export type CreateNode = (type: string, start: number, end: number, extra?: Partial<LocalNode>) => LocalNode;
export type ParseDiagnostic = (code: string, message: string | LocalDiagnosticDetails, start: number, end?: number, details?: LocalDiagnosticDetails) => void;
export type ParseMarkdown = (text: string, tryFast?: boolean, fastContext?: FastMarkdownContext) => any;
