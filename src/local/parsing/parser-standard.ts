import remarkGfm from 'remark-gfm';
import { htmlParser } from './parser-html';
import { scanMarkdownStructure } from './parser-planner';
import type { LocalParserCapabilities } from './parser-capabilities';

export { scanMarkdownStructure };

export const STANDARD_PARSER_CAPABILITIES: LocalParserCapabilities = Object.freeze({
  markdownPlugins: Object.freeze([remarkGfm]),
  html: htmlParser,
  markdownStructure: scanMarkdownStructure,
});
