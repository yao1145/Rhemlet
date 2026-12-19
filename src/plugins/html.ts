import { htmlParser } from '../local/parsing/parser-html';
import { localHtmlSandbox, sanitizeLocalHtmlDocument, sanitizeLocalHtmlFragment } from '../local/html/html';
import { extendedFragmentDocument, sanitizeExtendedFragment } from '../local/html/extended-fragment';

export const html = Object.freeze({
  engine: 'html',
  parser: htmlParser,
  inspect: sanitizeLocalHtmlFragment,
  document: sanitizeLocalHtmlDocument,
  fragment: sanitizeExtendedFragment,
  frame: extendedFragmentDocument,
  sandbox: localHtmlSandbox,
});
export default html;
