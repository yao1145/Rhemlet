import { html as nativeHtml } from 'parse5';
import { decodeLocalHtmlAttribute, decodeLocalHtmlEntities } from '../html/html-entities';
import { readHtmlTable } from '../html/html-table';
import { recoverLocalHtml } from '../html/html-recovery';
import type { LocalParserHtmlCapability } from './parser-capabilities';

export const htmlParser: LocalParserHtmlCapability = Object.freeze({
  nativeTagNames: new Set<string>(Object.values(nativeHtml.TAG_NAMES)),
  decodeEntities: (value: string) => decodeLocalHtmlEntities(value, true),
  decodeAttribute: decodeLocalHtmlAttribute,
  readTable: readHtmlTable,
  recoverFragment: recoverLocalHtml,
});
