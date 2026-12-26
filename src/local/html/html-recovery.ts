import { defaultTreeAdapter, html as parse5Html, parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { LocalNode, LocalRecovery, SourceRange } from '../types';
import { LOCAL_HTML_ALIGN_ELEMENTS, LOCAL_HTML_NAMES } from '../../contracts/html-names';
import { HTML_TABLE_CHILDREN, HTML_TABLE_NAMES } from './html-table-names';
import { decodeLocalHtmlEntities } from './html-entities';
import {
  HTML_INLINE_NODE_TYPES, HTML_VOID_ELEMENTS, htmlAlignValue, htmlCommentEnd, htmlTagEnd,
  isHtmlAttributeNameAllowed, isValidHtmlAttributeValue,
} from './html-policy';

type PElement = DefaultTreeAdapterTypes.Element;
type PChild = DefaultTreeAdapterTypes.ChildNode;
type ElementLocation = NonNullable<PElement['sourceCodeLocation']>;
type RecoveryNodeExtra = Partial<LocalNode> & { synthetic?: boolean; syntheticBoundary?: SourceRange };

const HTML_NS = parse5Html.NS.HTML;
const WRAPPER_ELEMENTS = new Set(['html', 'head', 'body']);
const ELEMENT_NODE_TYPES: Readonly<Record<string, string>> = { ...HTML_INLINE_NODE_TYPES, p: 'paragraph', li: 'listItem' };
const MAX_DEPTH = 100;

interface ScannedTag { name: string; closing: boolean; self: boolean; start: number; end: number }
interface ScanResult { tableMode: boolean; contextTag: string | null; strayClose: ScannedTag | null; unclosed: ScannedTag | null }

const isMeaningful = (node: LocalNode): boolean =>
  !(node.type === 'comment' || (node.type === 'text' && !(node.value ?? '').trim()));

function scanFragment(
  source: string,
  start: number,
  end: number,
  componentNames: ReadonlySet<string>,
  contextTag: string | undefined,
): ScanResult | null {
  const context = contextTag?.toLowerCase() ?? null;
  if (context !== null && !LOCAL_HTML_NAMES.has(context) && !HTML_TABLE_NAMES.has(context)) return null;
  const contextTable = context !== null && HTML_TABLE_NAMES.has(context);
  const stack: ScannedTag[] = [];
  const inTable = () => contextTable || stack.some((open) => open.name === 'table');
  let strayClose: ScannedTag | null = null;
  let tableMode = contextTable;

  for (let index = start; index < end;) {
    const next = source.indexOf('<', index);
    const textEnd = next < 0 || next >= end ? end : next;
    if (source.slice(index, textEnd).includes('{{')) return null;
    if (next < 0 || next >= end) break;
    index = next;
    if (source.startsWith('<!--', index)) { index = htmlCommentEnd(source, index, end); continue; }

    const head = /^<(\/?)([A-Za-z][A-Za-z0-9:-]*)/.exec(source.slice(index, Math.min(end, index + 80)));
    if (!head) { index += 1; continue; }
    const afterName = index + head[0].length;
    const following = source[afterName];
    if (following !== '>' && following !== '/' && !(following !== undefined && /\s/.test(following))) { index = afterName; continue; }

    const name = head[2].toLowerCase();
    const closing = head[1] === '/';
    const tagEnd = htmlTagEnd(source, afterName, end);
    if (tagEnd < 0 || componentNames.has(name)) return null;
    const tag: ScannedTag = {
      name, closing, self: !closing && /\/\s*$/.test(source.slice(afterName, tagEnd - 1)), start: index, end: tagEnd,
    };

    if (closing) {
      if (name !== 'table' && (HTML_TABLE_NAMES.has(name) ? !inTable() : !LOCAL_HTML_NAMES.has(name))) return null;
      let matched = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i].name === name) { matched = i; break; }
      if (matched >= 0) stack.length = matched;
      else strayClose ??= tag;
      index = tag.end;
      continue;
    }

    if (name === 'table') tableMode = true;
    else if (HTML_TABLE_NAMES.has(name)) { if (!inTable()) return null; }
    else if (!LOCAL_HTML_NAMES.has(name)) return null;
    if (WRAPPER_ELEMENTS.has(name)) return null;

    if (!HTML_VOID_ELEMENTS.has(name) && !tag.self) {
      if (name === 'code' || name === 'pre') {
        const close = new RegExp(`</${name}\\s*>`, 'gi');
        close.lastIndex = tag.end;
        const found = close.exec(source);
        if (found && found.index < end) { index = found.index + found[0].length; continue; }
        stack.push(tag);
        index = end;
        continue;
      }
      stack.push(tag);
    }
    index = tag.end;
  }
  return { tableMode, contextTag: context, strayClose, unclosed: stack[0] ?? null };
}

function readAttributes(tag: string, element: PElement): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  for (const attr of element.attrs) {
    if (attr.prefix || attr.namespace || attr.value.includes('{{')) return null;
    const name = attr.name.toLowerCase();
    if (!isHtmlAttributeNameAllowed(tag, name)) return null;
    if (name === 'align' && LOCAL_HTML_ALIGN_ELEMENTS.has(tag)) {
      const align = htmlAlignValue(tag, attr.value);
      if (!align) return null;
      attrs.align = align;
    } else if (!isValidHtmlAttributeValue(name, attr.value)) {
      return null;
    } else {
      attrs[name] = attr.value;
    }
  }
  if (tag === 'details' && Object.hasOwn(attrs, 'open')) attrs.open = 'true';
  return attrs;
}

/** Recover an isolated P0 HTML fragment inside `[start, end)`, or return `null` to fall back. */
export function recoverLocalHtml(
  source: string,
  start: number,
  end: number,
  createNode: (type: string, start: number, end: number, extra?: Partial<LocalNode>) => LocalNode,
  componentNames: ReadonlySet<string>,
  contextTag?: string,
): { nodes: LocalNode[]; recovery: LocalRecovery; end: number } | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > source.length || end <= start) return null;
  const scan = scanFragment(source, start, end, componentNames, contextTag);
  if (scan === null) return null;

  const length = end - start;
  const absolute = (offset: number): number => start + Math.max(0, Math.min(length, offset));
  const clampAbs = (offset: number): number => Math.max(start, Math.min(end, offset));
  const evidence: SourceRange[] = [];
  const syntheticEvidence: SourceRange[] = [];
  if (scan.strayClose) evidence.push({ start: scan.strayClose.start, end: scan.strayClose.end });
  if (scan.unclosed) evidence.push({ start: scan.unclosed.start, end: scan.unclosed.end });

  const options = { scriptingEnabled: false, sourceCodeLocationInfo: true };
  const html = source.slice(start, end);
  const fragment = scan.contextTag === null
    ? parseFragment(html, options)
    : parseFragment(defaultTreeAdapter.createElement(scan.contextTag, HTML_NS, []), html, options);

  const locationRange = (loc: ElementLocation): SourceRange | null => {
    if (!Number.isInteger(loc.startOffset) || !Number.isInteger(loc.endOffset)) return null;
    const from = absolute(loc.startOffset), to = absolute(loc.endOffset);
    return to < from ? null : { start: from, end: to };
  };

  const resolveRange = (
    loc: ElementLocation | null | undefined,
    children: readonly LocalNode[],
    anchor: number,
    extra: RecoveryNodeExtra,
    recordUnclosed: boolean,
  ): SourceRange | null => {
    if (loc) {
      const measured = locationRange(loc);
      if (measured === null) return null;
      if (recordUnclosed && !loc.endTag && loc.startTag) {
        evidence.push({ start: absolute(loc.startTag.startOffset), end: absolute(loc.startTag.endOffset) });
      }
      return measured;
    }
    let from = Number.POSITIVE_INFINITY, to = Number.NEGATIVE_INFINITY;
    for (const child of children) { from = Math.min(from, child.range.start); to = Math.max(to, child.range.end); }
    const clamped = clampAbs(anchor);
    const range: SourceRange = children.length
      ? { start: Math.max(start, from), end: Math.min(end, Math.max(from, to)) }
      : { start: clamped, end: clamped };
    extra.synthetic = true;
    extra.syntheticBoundary = { ...range };
    syntheticEvidence.push({ ...range });
    return range;
  };

  const finishChildren = (tag: string, children: LocalNode[]): LocalNode[] | null => {
    if (tag === 'details') {
      const summary = children.findIndex((c) => c.type === 'summary');
      if (summary > 0) children.unshift(children.splice(summary, 1)[0]);
    } else if (tag === 'li' && children.length === 1 && children[0].type === 'paragraph') {
      return children[0].children ?? [];
    } else if (tag === 'ul' || tag === 'ol') {
      const items = children.filter(isMeaningful);
      return items.every((c) => c.type === 'listItem') ? items : null;
    }
    return children;
  };

  const collectOrdered = (
    rawChildren: readonly PChild[],
    convert: (child: PChild) => LocalNode | null | undefined,
    checkBounds = false,
  ): LocalNode[] | null => {
    const out: LocalNode[] = [];
    let cursor = Number.NEGATIVE_INFINITY;
    for (const child of rawChildren) {
      const node = convert(child);
      if (node === null) return null;
      if (node === undefined) continue;
      if (node.range.start < cursor || (checkBounds && (node.range.start < start || node.range.end > end))) return null;
      cursor = node.range.end;
      out.push(node);
    }
    return out;
  };

  const convertChildren = (element: PElement, tag: string, depth: number, anchor: number): LocalNode[] | null => {
    const children = collectOrdered(element.childNodes, (child) => convertChild(child, depth + 1, anchor));
    return children === null ? null : finishChildren(tag, children);
  };

  const convertChild = (child: PChild, depth: number, anchor: number): LocalNode | null | undefined => {
    if (defaultTreeAdapter.isElementNode(child)) return convertElement(child, depth, anchor);
    if (!defaultTreeAdapter.isTextNode(child) && !defaultTreeAdapter.isCommentNode(child)) return null;
    const range = child.sourceCodeLocation ? locationRange(child.sourceCodeLocation) : null;
    if (range === null) return null;
    if (defaultTreeAdapter.isCommentNode(child)) return createNode('comment', range.start, range.end);
    if (range.start === range.end) return undefined;
    return child.value.includes('{{') ? null : createNode('text', range.start, range.end, { value: child.value.replace(/\u0000/g, '\uFFFD') });
  };

  const elementExtra = (tag: string, attrs: Record<string, string>, children: LocalNode[]): RecoveryNodeExtra => {
    if (tag === 'a') {
      return attrs.href === undefined
        ? { attrs, children, type: 'span' }
        : { attrs, children, type: 'link', url: attrs.href, title: attrs.title ?? null };
    }
    if (/^h[1-6]$/.test(tag)) return { attrs, children, type: 'heading', depth: Number(tag.slice(1)) };
    if (tag === 'ul' || tag === 'ol') {
      const first = attrs.start === undefined ? undefined : Number(attrs.start);
      return { attrs, children, type: 'list', ordered: tag === 'ol', ...(tag === 'ol' && first !== undefined && Number.isFinite(first) ? { start: first } : {}) };
    }
    return { attrs, children, type: ELEMENT_NODE_TYPES[tag] ?? tag };
  };

  const convertTableElement = (
    element: PElement,
    tag: string,
    attrs: Record<string, string>,
    depth: number,
    anchor: number,
    loc: ElementLocation | null | undefined,
  ): LocalNode | null => {
    if (depth > MAX_DEPTH) return null;
    let children: LocalNode[] | null;
    if (tag === 'td' || tag === 'th' || tag === 'caption') {
      children = convertChildren(element, tag, depth, anchor);
    } else {
      const allowed = HTML_TABLE_CHILDREN[tag];
      if (!allowed) return null;
      children = collectOrdered(element.childNodes, (child) => {
        if (defaultTreeAdapter.isTextNode(child)) return !child.value.trim() ? undefined : null;
        if (defaultTreeAdapter.isCommentNode(child)) return undefined;
        if (!defaultTreeAdapter.isElementNode(child) || child.namespaceURI !== HTML_NS) return null;
        const childTag = child.tagName.toLowerCase();
        const childAttrs = allowed.includes(childTag) ? readAttributes(childTag, child) : null;
        return childAttrs === null ? null : convertTableElement(child, childTag, childAttrs, depth + 1, anchor, child.sourceCodeLocation);
      });
    }
    if (children === null) return null;
    const extra: RecoveryNodeExtra = tag === 'table' ? { attrs, children } : { attrs, children, name: tag };
    const range = resolveRange(loc, children, anchor, extra, !HTML_VOID_ELEMENTS.has(tag));
    return range === null ? null : createNode(tag === 'table' ? 'htmlTable' : 'htmlTableElement', range.start, range.end, extra);
  };

  const convertElement = (element: PElement, depth: number, anchor: number): LocalNode | null => {
    if (depth > MAX_DEPTH || element.namespaceURI !== HTML_NS) return null;
    const tag = element.tagName.toLowerCase();
    if (WRAPPER_ELEMENTS.has(tag) || (!LOCAL_HTML_NAMES.has(tag) && !(scan.tableMode && HTML_TABLE_NAMES.has(tag)))) return null;
    const loc = element.sourceCodeLocation;
    const attrs = readAttributes(tag, element);
    if (attrs === null) return null;

    if (tag === 'br' || tag === 'hr' || tag === 'img') {
      const range = loc ? locationRange(loc) : null;
      if (range === null) return null;
      if (tag !== 'img') return createNode(tag === 'br' ? 'break' : 'thematicBreak', range.start, range.end, { attrs });
      const width = attrs.width === undefined ? undefined : Number(attrs.width);
      const height = attrs.height === undefined ? undefined : Number(attrs.height);
      return createNode('image', range.start, range.end, {
        attrs, url: attrs.src, alt: attrs.alt ?? '', title: attrs.title ?? null,
        ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}),
      });
    }

    if (tag === 'code' || tag === 'pre') {
      const range = loc?.startTag ? locationRange(loc) : null;
      if (!loc?.startTag || range === null) return null;
      const bodyStart = absolute(loc.startTag.endOffset);
      const bodyEnd = loc.endTag ? absolute(loc.endTag.startOffset) : absolute(loc.endOffset);
      if (bodyEnd < bodyStart) return null;
      if (loc.endTag === undefined) evidence.push({ start: absolute(loc.startTag.startOffset), end: absolute(loc.startTag.endOffset) });
      const raw = source.slice(bodyStart, bodyEnd);
      const wrapped = tag === 'pre' ? /^<code(?:\s[^>]*)?>([\s\S]*)<\/code>$/.exec(raw) : null;
      return createNode(tag === 'pre' ? 'code' : 'inlineCode', range.start, range.end, {
        attrs, value: decodeLocalHtmlEntities(wrapped ? wrapped[1] : raw, true),
      });
    }

    if (HTML_TABLE_NAMES.has(tag)) return convertTableElement(element, tag, attrs, depth, anchor, loc);
    const children = convertChildren(element, tag, depth, anchor);
    if (children === null) return null;
    const extra = elementExtra(tag, attrs, children);
    const range = resolveRange(loc, children, anchor, extra, true);
    return range === null ? null : createNode(extra.type ?? tag, range.start, range.end, extra);
  };

  const nodes = collectOrdered(fragment.childNodes, (child) => convertChild(child, 0, start), true);
  if (!nodes?.length || !nodes.some(isMeaningful)) return null;

  const byOffset = (a: SourceRange, b: SourceRange) => a.start - b.start || a.end - b.end;
  evidence.sort(byOffset);
  syntheticEvidence.sort(byOffset);
  const first = evidence[0] ?? syntheticEvidence[0];
  const causeStart = first === undefined ? start : clampAbs(first.start);
  const causeEnd = first === undefined ? causeStart : Math.max(causeStart, Math.min(end, first.end));
  return {
    nodes,
    recovery: {
      code: 'local.html.repair', causeRange: { start: causeStart, end: causeEnd },
      affectedRange: { start, end }, action: 'html-repair', boundary: 'fragment',
    },
    end,
  };
}
