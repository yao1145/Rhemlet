import remarkGfm from 'remark-gfm';
import type { LocalMarkdownPlugin } from '../local/parsing/parser-capabilities';

export const gfm = Object.freeze({ engine: 'gfm', syntax: remarkGfm as LocalMarkdownPlugin });
export default gfm;
