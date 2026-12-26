import { LOCAL_HTML_ALIGN_ELEMENTS, LOCAL_HTML_ANCHOR_ATTRIBUTES, localHtmlAlign } from '../../contracts/html-names';
import { scanInterpolationEnd } from '../parsing/lexical';
import { HTML_TABLE_ATTRIBUTES, validHtmlTableValue } from './html-table-names';

/** Inline P0 names and the Markdown node type they lower to. */
export const HTML_INLINE_NODE_TYPES: Readonly<Record<string, string>> = {
  b: 'strong', strong: 'strong', i: 'emphasis', em: 'emphasis',
  s: 'delete', del: 'delete', u: 'underline', mark: 'mark', sup: 'sup', sub: 'sub',
};

/** Elements with no end tag in HTML, including table-only `col`. */
export const HTML_VOID_ELEMENTS: ReadonlySet<string> = new Set(['br', 'hr', 'img', 'col']);

/** Raw-text elements whose inner text is inert source. */
export const HTML_RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'pre', 'code', 'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext',
]);

/** Attributes accepted on every P0 element. */
export const HTML_GLOBAL_ATTRIBUTES: ReadonlySet<string> = new Set(['id', 'title', 'lang', 'dir']);

/** Per-tag attribute surface beyond globals, ARIA, and `data-*`. */
export const HTML_TAG_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  a: LOCAL_HTML_ANCHOR_ATTRIBUTES,
  img: new Set(['src', 'alt', 'width', 'height']),
  ol: new Set(['start']),
  details: new Set(['open']),
  ...HTML_TABLE_ATTRIBUTES,
};

/** End offset (exclusive) of a tag starting at `from`, or -1 before `limit`. */
export function htmlTagEnd(source: string, from: number, limit: number, interpolation = false): number {
  let quote = '';
  for (let index = from; index < limit; index += 1) {
    const ch = source[index];
    if (quote) {
      if (interpolation && ch === '{' && source[index + 1] === '{') {
        const stop = scanInterpolationEnd(source, index, limit);
        if (stop >= 0) { index = stop - 1; continue; }
      }
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return index + 1;
    }
  }
  return -1;
}

/** End offset of the HTML comment starting at `start` (including `<!-->` and `<!--->`). */
export function htmlCommentEnd(source: string, start: number, limit: number): number {
  if (source.startsWith('<!-->', start)) return Math.min(limit, start + 5);
  if (source.startsWith('<!--->', start)) return Math.min(limit, start + 6);
  const close = source.indexOf('-->', start + 4);
  return close < 0 || close + 3 > limit ? limit : close + 3;
}

/** URL comparison form: trimmed with embedded controls and spaces removed. */
export function normalizedHtmlUrl(value: string): string {
  return value.trim().replace(/[\u0000- ]+/g, '');
}

/** True when a URL scheme escapes the accepted P0 link/image surface. */
export function unsafeHtmlUrl(value: string, kind: 'link' | 'image'): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalizedHtmlUrl(value));
  if (!scheme) return false;
  const name = scheme[1].toLowerCase();
  return name !== 'http' && name !== 'https' && (kind === 'image' || (name !== 'mailto' && name !== 'tel'));
}

/** Attribute-name policy shared by inline HTML and isolated HTML repair. */
export function isHtmlAttributeNameAllowed(tag: string, name: string): boolean {
  if (name === 'class' || name === 'style' || /^on[a-z]/i.test(name)) return false;
  return (name === 'align' && LOCAL_HTML_ALIGN_ELEMENTS.has(tag))
    || HTML_GLOBAL_ATTRIBUTES.has(name)
    || /^(?:aria|data)-[a-z0-9_.-]+$/.test(name)
    || (HTML_TAG_ATTRIBUTES[tag]?.has(name) ?? false);
}

/** Value policy shared by inline HTML and isolated HTML repair. */
export function isValidHtmlAttributeValue(name: string, value: string): boolean {
  const trimmed = value.trim();
  if (name === 'dir') return ['ltr', 'rtl', 'auto'].includes(trimmed.toLowerCase());
  if (name === 'id') return trimmed !== '';
  if (name === 'width' || name === 'height') return /^\d{1,6}$/.test(trimmed);
  if (name === 'start') return /^-?\d{1,9}$/.test(trimmed);
  if (name === 'href') return !unsafeHtmlUrl(value, 'link');
  if (name === 'src') return !unsafeHtmlUrl(value, 'image');
  return validHtmlTableValue(name, value);
}

/** Normalized `align` value for a tag that declares it, or null. */
export function htmlAlignValue(tag: string, value: string): string | null {
  return LOCAL_HTML_ALIGN_ELEMENTS.has(tag) ? localHtmlAlign(value) : null;
}
