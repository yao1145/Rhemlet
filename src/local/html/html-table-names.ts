import { localHtmlAlign } from '../../contracts/html-names';

/** Contextual table tags shared by the parser, HTML policy, and audit passes. */
export const HTML_TABLE_NAMES: ReadonlySet<string> = new Set([
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
]);

export const HTML_TABLE_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  colgroup: new Set(['span']),
  col: new Set(['span']),
  td: new Set(['colspan', 'rowspan', 'headers', 'align']),
  th: new Set(['colspan', 'rowspan', 'headers', 'scope', 'abbr', 'align']),
};

export const HTML_TABLE_CHILDREN: Readonly<Record<string, readonly string[]>> = {
  table: ['caption', 'colgroup', 'thead', 'tbody', 'tfoot'],
  colgroup: ['col'],
  thead: ['tr'],
  tbody: ['tr'],
  tfoot: ['tr'],
  tr: ['th', 'td'],
  col: [],
};

export function validHtmlTableValue(name: string, value: string): boolean {
  const text = value.trim();
  if (name === 'colspan' || name === 'rowspan' || name === 'span') {
    if (!/^\d{1,5}$/.test(text)) return false;
    const count = Number(text);
    return name === 'rowspan' ? count >= 0 && count <= 65534 : count >= 1 && count <= 1000;
  }
  if (name === 'align') return localHtmlAlign(value) !== null;
  if (name === 'scope') return ['row', 'col', 'rowgroup', 'colgroup'].includes(text.toLowerCase());
  return true;
}
