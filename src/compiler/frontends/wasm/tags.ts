import type { BlockOptions } from '../../core/syntax/block-parser';
import { componentTag, type ComponentTag } from '../../core/syntax/component-tags';
import type { ParsedLocal } from '../../core/syntax/document-parser';
import { parseInline, type InlineOptions } from './references';
import type { GreenNode } from '../../core/syntax/syntax';
import { SOURCE_REVISION, SOURCE_REVISION_PREFIX } from '../../../local/parsing/source-revision';
import { standaloneTheme, themeNameFrom, themeTagAt } from '../../../local/parsing/theme-declaration';
import { isCurrentSyntaxVersion } from '../../../local/types';

export function shiftFresh(nodes: readonly GreenNode[], delta: number): readonly GreenNode[] {
  if (delta) for (const node of nodes) {
    const fresh = node as { from: number; to: number };
    fresh.from += delta;
    fresh.to += delta;
    if (node.children) shiftFresh(node.children, delta);
  }
  return nodes;
}

const inlineHtml: Readonly<Record<string, string>> = { sub: 'sub', sup: 'sup', mark: 'mark', span: 'span', u: 'underline' };

export const componentKind = (options: BlockOptions, name: string, form: 'leaf' | 'container' | 'inline') =>
  options.externalNames.has(name) ? { type: 'hostComponent' as const, hostForm: form } : { type: 'component' as const };

function nativeInline(text: string, at: number, tag: ComponentTag, options: InlineOptions): GreenNode | undefined {
  if (options.nativeHtml === false || options.components.has(tag.name) || options.externalNames.has(tag.name) || Object.keys(tag.attrs).length) return;
  if (tag.name === 'br') return { type: 'break', from: at, to: at + tag.end, lexical: true, attrs: tag.attrs };
  const type = Object.hasOwn(inlineHtml, tag.name) ? inlineHtml[tag.name] : undefined;
  const value = type && !tag.selfClosing ? paired(text, at, tag, options, true) : undefined;
  if (!value) return;
  const { name: _name, ...fields } = value;
  return { ...fields, type: type! };
}

export interface Prologue extends Pick<ParsedLocal, 'versionDeclaration' | 'theme' | 'themeRange'> { reserved: number }

export function readHeader(source: string, start: number, end: number, header: Prologue): boolean {
  if (source.startsWith('<!--', start)) {
    const value = source.slice(start, end).trimEnd();
    if (!value.endsWith('-->') || value.indexOf('-->') !== value.length - 3 || value.startsWith('<!-->')) return false;
    const match = SOURCE_REVISION.exec(value);
    if (match) {
      if (header.versionDeclaration || header.theme || !isCurrentSyntaxVersion(match[1])
        || (match[2] && match[2] !== 'macros') || (end < source.length && !/^\r?\n/.test(source.slice(end, end + 2)))) return false;
      header.versionDeclaration = { version: match[1], range: { start, end: start + value.length }, ...(match[2] && { features: ['macros'] }) };
    } else if (SOURCE_REVISION_PREFIX.test(value)) return false;
  } else {
    const tag = themeTagAt(source, start, end);
    if (!tag || header.theme || tag.closing || !standaloneTheme(source, tag)) return false;
    const theme = themeNameFrom(tag.rest);
    if (!theme.name) return false;
    header.theme = theme.name;
    header.themeRange = { start, end: tag.end };
  }
  header.reserved++;
  return true;
}

function paired(text: string, at: number, tag: ComponentTag, options: InlineOptions, inline: boolean): GreenNode | undefined {
  const start = at + tag.end, closeAt = text.indexOf('<', start);
  if (closeAt < 0) return;
  let closeLength = tag.name.length + 3;
  if (!text.startsWith('</' + tag.name + '>', closeAt)) {
    const close = componentTag(text.slice(closeAt), true);
    if (!close?.closing || close.name !== tag.name) return;
    closeLength = close.end;
  }
  const value = text.slice(start, closeAt);
  if (/^[ \t>#]|^[-+*](?:\s|$)|^\d+[.)](?:\s|$)|[\r\n]|^(\x60{3}|~{3}|\$\$)/.test(value)
    || /^([*_-])(?:[ \t]*\1){2,}[ \t]*$/.test(value) || (options.labels?.size && value.includes('['))) return;
  const content = parseInline(value, 0, value.replace(/[ \t]+$/, '').length, options);
  if (!content) return;
  const body = shiftFresh(content, start);
  const children = inline || !body.length ? body : [{ type: 'paragraph' as const, from: start, to: closeAt, children: body }];
  return {
    ...componentKind(options, tag.name, inline ? 'inline' : 'container'),
    name: tag.name, attrs: tag.attrs, lexical: true, from: at, to: closeAt + closeLength,
    children, discardedParagraph: inline && children.length > 0,
  };
}

export function singleLineComponent(text: string, options: BlockOptions, tag?: ComponentTag): GreenNode | undefined {
  if (!tag || tag.closing || tag.selfClosing) return;
  const schema = options.components.get(tag.name), inline = schema?.form === 'inline';
  if ((!inline && schema?.form !== 'container') || schema?.structure.rule === 'raw-body') return;
  const result = paired(text, 0, tag, options, inline);
  if (!result || !/^[ \t]*$/.test(text.slice(result.to))) return;
  return inline ? { type: 'paragraph', from: 0, to: text.length, children: [result] } : result;
}

export function inlineComponents(text: string, options: BlockOptions): GreenNode[] | undefined {
  const nodes: GreenNode[] = [];
  for (let offset = 0; offset < text.length;) {
    const at = text.indexOf('<', offset), prose = text.slice(offset, at < 0 ? text.length : at);
    if (/[\x60$\\\[\]]/.test(prose) || /[\r\n]$/.test(prose)) return;
    if (/[*_~]/.test(prose)) {
      const plain = prose.replace(/(?:^|\s)(\*\*|__|~~|\*|_)[\p{L}\p{N} .-]+\1(?=\s|$)/gu, ' ');
      if (/[*_~]/.test(plain) || (at >= 0 && !/\s$/.test(prose)) || (offset && !/^\s/.test(prose))) return;
    }
    const children = parseInline(prose, 0, prose.length, options);
    if (!children) return;
    nodes.push(...shiftFresh(children, offset));
    if (at < 0) break;
    const tag = componentTag(text.slice(at), true);
    if (!tag || tag.closing) return;
    const component = !tag.selfClosing && options.components.get(tag.name)?.form === 'inline'
      ? paired(text, at, tag, options, true) : nativeInline(text, at, tag, options);
    if (!component) return;
    nodes.push(component);
    offset = component.to;
  }
  return nodes;
}
