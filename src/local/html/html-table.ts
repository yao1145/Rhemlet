import { parseFragment } from 'parse5';
import type { LocalNode, SourceRange } from '../types';
import { htmlTagEnd } from './html-policy';
import { HTML_TABLE_CHILDREN, HTML_TABLE_NAMES } from './html-table-names';

export { HTML_TABLE_NAMES, HTML_TABLE_ATTRIBUTES, validHtmlTableValue } from './html-table-names';

export type HtmlTableProblem = 'structure' | 'mixed' | 'attribute' | 'value' | 'unclosed';
interface Hooks {
  shield(offset: number, end: number): number | null;
  budget(offset: number, tokens: number): void;
  node(type: string, start: number, end: number, extra: Partial<LocalNode>): LocalNode;
  attributes(tag: string, start: number, end: number): Record<string, string>;
  content(start: number, end: number): LocalNode[];
  problem(kind: HtmlTableProblem, start: number, end: number, tag?: string, name?: string): void;
}

const RAW_SKIP_TAGS = new Set(['pre', 'code', 'script', 'style']);

function tagAt(source: string, start: number, limit: number) {
  const match = /^<(\/?)([A-Za-z][A-Za-z0-9_-]*)(?=[\s/>])/.exec(source.slice(start, start + 80));
  if (!match) return null;
  const end = htmlTagEnd(source, start + match[0].length, limit);
  return end < 0 ? null : { name: match[2].toLowerCase(), closing: Boolean(match[1]), end };
}

function mathEnd(source: string, start: number, limit: number): number | null {
  const [open, close] = source.startsWith('\\(', start) ? ['\\(', '\\)']
    : source.startsWith('\\[', start) ? ['\\[', '\\]']
    : source[start] === '$' ? (source[start + 1] === '$' ? ['$$', '$$'] : ['$', '$'])
    : ['', ''];
  if (!open) return null;
  for (let i = start + open.length; i < limit; i++) {
    if (source.startsWith(close, i)) {
      if (open === '$' && (/^\s|\s$/.test(source.slice(start + 1, i)) || /\d/.test(source[i + 1] ?? ''))) return null;
      return i + close.length;
    }
    if (source[i] === '\\') i++;
    if (open === '$' && source[i] === '\n') return null;
  }
  return open === '$' ? null : limit;
}

/** Parse only the table skeleton with parse5; cell/caption bodies use the ReactiveMD pipeline. */
export function readHtmlTable(source: string, start: number, limit: number, hooks: Hooks): { node: LocalNode; end: number } | null {
  const first = tagAt(source, start, limit);
  if (!first || first.closing || first.name !== 'table') return null;
  let depth = 0, count = 0, finish = limit, closed = false, candidate = false;
  const tags: SourceRange[] = [];
  for (let i = start; i < limit;) {
    const skip = mathEnd(source, i, limit) ?? hooks.shield(i, limit);
    if (skip !== null) { i = skip; continue; }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end < 0 ? limit : Math.min(limit, end + 3);
      continue;
    }
    const tag = source[i] === '<' ? tagAt(source, i, limit) : null;
    if (!tag) { i++; continue; }
    if (!tag.closing && RAW_SKIP_TAGS.has(tag.name)) {
      const close = new RegExp(`</${tag.name}\\s*>`, 'gi');
      close.lastIndex = tag.end;
      const found = close.exec(source);
      i = found && found.index < limit ? found.index + found[0].length : limit;
      continue;
    }
    if (HTML_TABLE_NAMES.has(tag.name)) {
      tags.push({ start: i, end: tag.end });
      count++;
      if (tag.name !== 'table') candidate = true;
      if (candidate) hooks.budget(i, count);
      if (tag.name === 'table') {
        depth += tag.closing ? -1 : 1;
        if (depth === 0) { finish = tag.end; closed = true; break; }
      }
    }
    i = tag.end;
  }
  if (!candidate) return null;
  if (!closed) hooks.problem('unclosed', start, finish, 'table');

  const masked = source.slice(start, finish).replace(/[^\r\n]/g, ' ').split('');
  for (const tag of tags) for (let i = tag.start; i < tag.end; i++) masked[i - start] = source[i];
  const root = (parseFragment(masked.join(''), { sourceCodeLocationInfo: true }) as any).childNodes
    .find((n: any) => n.tagName === 'table');
  if (!root) {
    hooks.problem('structure', start, finish);
    return { node: hooks.node('htmlTable', start, finish, { children: [] }), end: finish };
  }

  const elementChildren = (el: any): any[] => (el.childNodes ?? []).filter((n: any) => n.tagName);
  const bounds = (el: any): SourceRange => {
    if (el.sourceCodeLocation) return { start: start + el.sourceCodeLocation.startOffset, end: start + el.sourceCodeLocation.endOffset };
    const kids = elementChildren(el);
    return kids.length ? { start: bounds(kids[0]).start, end: bounds(kids.at(-1)).end } : { start, end: start };
  };
  const blank = (from: number, to: number) => !source.slice(from, to).replace(/<!--[\s\S]*?-->/g, '').trim();

  const convert = (el: any, level: number): LocalNode => {
    const name = el.tagName as string;
    const loc = el.sourceCodeLocation;
    const range = bounds(el);
    if (level > 120) {
      hooks.problem('structure', range.start, range.end, name);
      return hooks.node('htmlTableElement', range.start, range.end, { name, children: [] });
    }
    const attrs = loc?.startTag ? hooks.attributes(name, start + loc.startTag.startOffset, start + loc.startTag.endOffset) : {};
    const bodyStart = loc?.startTag ? start + loc.startTag.endOffset : range.start;
    const bodyEnd = loc?.endTag ? start + loc.endTag.startOffset : range.end;
    const kids = elementChildren(el);
    if ((name === 'table' && ['caption', 'thead', 'tfoot'].some((t) => kids.filter((n) => n.tagName === t).length > 1))
      || (name === 'colgroup' && attrs.span !== undefined && kids.length > 0)) {
      hooks.problem('structure', range.start, range.end, name);
    }
    let children: LocalNode[];
    if (name === 'td' || name === 'th' || name === 'caption') {
      children = hooks.content(bodyStart, bodyEnd);
    } else {
      children = [];
      let cursor = bodyStart;
      const allowed = HTML_TABLE_CHILDREN[name] ?? [];
      for (const child of kids) {
        const childRange = bounds(child);
        if (!blank(cursor, childRange.start)) hooks.problem('mixed', cursor, childRange.start, name);
        if (!allowed.includes(child.tagName)) hooks.problem('structure', childRange.start, childRange.end, name);
        else children.push(convert(child, level + 1));
        cursor = childRange.end;
      }
      if (!blank(cursor, bodyEnd)) hooks.problem('mixed', cursor, bodyEnd, name);
    }
    return hooks.node(name === 'table' ? 'htmlTable' : 'htmlTableElement', range.start, range.end, { name, attrs, children });
  };
  return { node: convert(root, 0), end: finish };
}
