import type { BlockOptions } from '../../core/syntax/block-parser';
import { componentTag, type ComponentTag } from '../../core/syntax/component-tags';
import { indexDefinitions, parseInline } from './references';
import type { SyntaxRevision } from '../../core/incremental/revision';
import { sequenceOf } from '../../core/syntax/sequence';
import { coldLowering, type ColdSyntaxFacts } from './lower';
import { countLexicalNodes, lowerSyntax, syntaxFacts, type GreenBlock, type GreenNode, type LoweringFragment } from '../../core/syntax/syntax';
import type { LocalNode } from '../../../local/types';
import type { ParsedLocal } from '../../core/syntax/document-parser';
import { componentKind, inlineComponents, readHeader, shiftFresh, singleLineComponent, type Prologue } from './tags';
import { plannedNodes } from './planned';
import { RECORD_WORDS, type HtmlIslandChunk } from './wasm';
import { LOCAL_HTML_NAMES } from '../../../contracts/html-names';
import { HTML_RAW_TEXT_ELEMENTS, HTML_VOID_ELEMENTS, htmlTagEnd } from '../../../local/html/html-policy';
import { HTML_TABLE_NAMES } from '../../../local/html/html-table-names';
import { mathTokenEnd, scanInterpolationEnd } from '../../../local/parsing/lexical';
import { invalid, Kind, readGroup, readTable } from './structured';

interface Container { name: string; attrs: Readonly<Record<string, string>>; from: number; children: GreenNode[] }

export interface RegionProjection {
  parse(text: string): ParsedLocal;
  regions: { start: number; end: number; reason: string }[];
  rejectedAt?: number;
  maxParseWork: number;
  retainedBlocks: number;
}

const REASONS = ['', 'list', 'quote', 'table', 'indent', 'context', 'fence'] as const;
const FAST_NATIVE = /^<(?:br|hr|span|u|mark|sub|sup)(?=[ \t/>])/;
const NATIVE_TAG = /<(\/?)([A-Za-z][A-Za-z0-9]*)(?=[ \t\r\n/>])/y;
const OPAQUE_START = /[`\\$]|\{\{/g;
const TABLE_SECTION_RE = /^[ \t\r\n]*<(?:caption|colgroup|col|thead|tbody|tfoot|tr)(?=[ \t\r\n/>])/i;

const plainBlock = (width: number, node?: GreenNode, syntaxNodes = 0): GreenBlock => ({
  width, ...(node && { node }), syntaxNodes, hasLexical: false, hasSemantics: false, hasAuthorOrDeclarations: false,
});

function proseSnapshot(source: string, words: Uint32Array): ParsedLocal | undefined {
  for (let at = 0; at < words.length; at += RECORD_WORDS) {
    if (words[at] !== Kind.Blank && words[at] !== Kind.TextBlock) return;
  }
  const nodes: LocalNode[] = [];
  let offset = 0, id = 0;
  for (let at = 0; at < words.length; at += RECORD_WORDS) {
    const start = words[at + 1], end = words[at + 2], next = words[at + 3];
    const from = words[at + 4], to = words[at + 5], depth = words[at + 6];
    if (offset !== start || next <= start || next > source.length || end > next
      || from < start || from > to || to > end || depth > 6) invalid();
    offset = next;
    if (words[at] === Kind.Blank) { if (depth) invalid(); continue; }
    if (!depth && from === to) return;
    const children: LocalNode[] = from === to ? [] : [{ type: 'text', id: 'local-' + id++, range: { start: from, end: to }, value: source.slice(from, to) }];
    nodes.push({ type: depth ? 'heading' : 'paragraph', id: 'local-' + id++, range: { start, end }, ...(depth && { depth }), children });
  }
  if (offset !== source.length) invalid();
  return { nodes, syntaxNodes: id, diagnostics: [], hasSemanticNodes: false };
}

function regionNode({ id: _id, range, children, ...fields }: LocalNode, offset: number): GreenNode {
  return { ...fields, from: range.start + offset, to: range.end + offset, ...(children && { children: children.map(c => regionNode(c, offset)) }) };
}

function exposedTag(source: string, start: number, to: number, limit: number): boolean {
  const text = source.slice(start, to);
  if (/(?:^|\n)(?:[ \t]*~{3}| {4}|[ \t]*>)/.test(text)) return false;
  OPAQUE_START.lastIndex = 0;
  for (let token = OPAQUE_START.exec(text); token; token = OPAQUE_START.exec(text)) {
    const at = start + token.index, unit = token[0];
    if (unit === '`') return false;
    const end = unit === '{{' ? scanInterpolationEnd(source, at, limit) : mathTokenEnd(source, at, limit) ?? (unit === '\\' ? at + 2 : at + 1);
    if (end < 0 || end > to) return false;
    OPAQUE_START.lastIndex = end - start;
  }
  return true;
}

function nativeBoundary(source: string, start: number, end: number, inline: boolean, options: BlockOptions): number | undefined {
  const stack: string[] = [];
  let at = inline ? source.indexOf('<', start) : start;
  while (at >= start && at < end) {
    NATIVE_TAG.lastIndex = at;
    const tag = NATIVE_TAG.exec(source);
    if (!tag) return;
    const name = tag[2].toLowerCase(), parent = stack.at(-1);
    if ((parent === 'pre' || parent === 'code') && (tag[1] ? parent !== name : parent !== 'pre' || name !== 'code')) return;
    const html = LOCAL_HTML_NAMES.has(name) || HTML_TABLE_NAMES.has(name);
    const component = options.components.get(tag[2]), root = !inline && !stack.length;
    if ((HTML_RAW_TEXT_ELEMENTS.has(name) && name !== 'pre' && name !== 'code')
      || (!html && (root || !component || options.externalNames.has(tag[2]) || component.structure.rule === 'raw-body'))) return;
    const stop = htmlTagEnd(source, NATIVE_TAG.lastIndex, end);
    if (stop < 0) return;
    const attrs = source.slice(NATIVE_TAG.lastIndex, stop - 1);
    if (root && name === 'table' && component && !TABLE_SECTION_RE.test(source.slice(stop, end))) return;
    if (tag[1]) {
      if (attrs.trim() || stack.pop() !== name) return;
    } else if (html ? !HTML_VOID_ELEMENTS.has(name) : component!.form !== 'leaf') {
      if (attrs.trimEnd().endsWith('/') || stack.length >= 32) return;
      stack.push(name);
    }
    if (!inline && !stack.length) return stop;
    const next = source.indexOf('<', stop);
    if (!exposedTag(source, stop, next < 0 || next > end ? end : next, end)) return;
    at = next;
  }
  return inline && !stack.length ? end : undefined;
}

export function projectRevision(
  source: string, options: BlockOptions, words: Uint32Array, staticOnly = false,
  cold?: ColdSyntaxFacts, hybrid?: RegionProjection, htmlIslands?: ReadonlyMap<number, HtmlIslandChunk>,
): SyntaxRevision | ParsedLocal | undefined {
  if (staticOnly && !htmlIslands) {
    const prose = proseSnapshot(source, words);
    if (prose) return prose;
  }
  const possibleDefinitions = source.includes(']:');
  const references = possibleDefinitions ? indexDefinitions(source, words, Kind.Definition) : undefined;
  if (possibleDefinitions && !references) return;
  const hasDocumentReferences = !!references?.labels.size;
  const inline = { ...options, isolated: !source.includes('[^'), labels: references?.labels };
  const header: Prologue = { reserved: 0 }, blocks: GreenBlock[] = [], stack: Container[] = [];
  let inHeader = true, hasMacroSyntax = false, fragments: Map<GreenBlock, LoweringFragment> | undefined;
  let fragmentWork = 0, lastFragment: { start: number; end: number; result: ParsedLocal } | undefined;

  const parseFragment = (text: string, start: number, end: number): ParsedLocal | undefined => {
    if (!hybrid || fragmentWork + source.length > hybrid.maxParseWork) return;
    if (lastFragment?.start === start && lastFragment.end === end) return lastFragment.result;
    const result = hybrid.parse(text);
    fragmentWork += result.work?.parseWork ?? text.length;
    if (fragmentWork + source.length > hybrid.maxParseWork) return;
    return (lastFragment = { start, end, result }).result;
  };
  const hasRefContext = (text: string) => text.includes('[^') || text.includes(']:') || (hasDocumentReferences && text.includes('['));
  const rejectedParsed = (parsed: ParsedLocal | undefined) => !parsed || parsed.diagnostics.length > 0
    || !!parsed.hasAuthorOrDeclarations || !!parsed.versionDeclaration || !!parsed.themeRange || !!parsed.checkpointFacts?.hasLegacyFence;

  const flat = cold && coldLowering(cold, header);
  const planned = cold?.plan && plannedNodes(source, words, cold.plan, cold);
  const staticTree = staticOnly && !hasDocumentReferences;
  const maxSyntaxNodes = cold ? undefined : options.maxSyntaxNodes;
  const noComments = maxSyntaxNodes !== undefined && !source.includes('<!--');
  const noLexicalTokens = noComments && !hasDocumentReferences && !/[<{$]|\\[\(\[]/.test(source);
  let syntaxNodes = 0, lexicalNodes = 0, lexicalSpans = 0, semanticSpans = 0, authorSpans = 0;
  let earlyExit = false, base = 0, offset = 0, cursor = 0, previousKind = Kind.Blank;

  const skipUntil = (limit: number) => { while (cursor < words.length && words[cursor + 1] < limit) cursor += RECORD_WORDS; };
  const recordBlock = (width: number, node: GreenNode) => {
    const facts = syntaxFacts(node);
    syntaxNodes += facts.syntaxNodes;
    lexicalSpans += Number(facts.hasLexical);
    semanticSpans += Number(facts.hasSemantics);
    authorSpans += Number(facts.hasAuthorOrDeclarations);
    blocks.push({ width, node, ...facts });
    return facts;
  };

  const fragment = (start: number, end: number, reason: string): GreenNode | undefined => {
    if (!hybrid || !reason) return;
    const text = source.slice(start, end);
    if (text.includes('<') || hasRefContext(text) || (/^(?: {4}|[ \t]*\t)/m.test(text) && /\{\{|\$|\\\(/.test(text))) return;
    const parsed = parseFragment(text, start, end);
    if (rejectedParsed(parsed) || parsed!.nodes.length !== 1 || parsed!.nodes[0].type === 'code') return;
    hybrid.regions.push({ start, end, reason });
    return regionNode(parsed!.nodes[0], start - base);
  };

  const island = (start: number, end: number, next: number, reason: string): boolean => {
    if (!hybrid || stack.length || flat || staticTree || end - start > 65_536 || end <= start) return false;
    const text = source.slice(start, end);
    if (reason !== 'fence' && hasRefContext(text)) return false;
    const parsed = parseFragment(text, start, end);
    if (rejectedParsed(parsed) || parsed!.recoveries?.length || !parsed!.nodes.length || parsed!.checkpointFacts?.hasElse
      || parsed!.syntaxNodes === undefined || parsed!.regionNodes === undefined || !parsed!.checkpointFacts) return false;
    if (reason === 'fence' && (parsed!.nodes.length !== 1 || parsed!.nodes[0].type !== 'code')) return false;
    if (reason === 'html') {
      for (const pending = [...parsed!.nodes]; pending.length;) {
        const n = pending.pop()!;
        if (n.fallback || n.synthetic || n.macroUseRange || n.type === 'hostComponent') return false;
        if (n.children) pending.push(...n.children);
      }
    }
    const block: GreenBlock = {
      width: next - start, syntaxNodes: parsed!.syntaxNodes,
      hasLexical: parsed!.regionNodes > 0, hasSemantics: true, hasAuthorOrDeclarations: false,
    };
    (fragments ??= new Map()).set(block, {
      nodes: parsed!.nodes, syntaxNodes: parsed!.syntaxNodes, regionNodes: parsed!.regionNodes, facts: parsed!.checkpointFacts,
    });
    syntaxNodes += parsed!.syntaxNodes;
    blocks.push(block);
    hybrid.regions.push({ start, end, reason });
    return true;
  };

  const interpolated = (start: number, end: number): GreenNode[] => {
    const children: GreenNode[] = [];
    let at = start;
    while (words[cursor] === Kind.Interpolation) {
      const from = words[cursor + 1], to = words[cursor + 2];
      if (from < at || to > end || from + 4 > to || words[cursor + 3] !== to
        || words[cursor + 4] !== from || words[cursor + 5] !== to || words[cursor + 6] !== 0) invalid();
      if (from > at) children.push({ type: 'text', from: at - base, to: from - base, value: source.slice(at, from) });
      children.push({ type: 'interpolation', from: from - base, to: to - base, value: source.slice(from + 2, to - 2).trim() });
      at = to;
      cursor += RECORD_WORDS;
    }
    if (at < end) children.push({ type: 'text', from: at - base, to: end - base, value: source.slice(at, end) });
    return children;
  };

  while (cursor < words.length && !earlyExit) {
    const chunk = htmlIslands && !stack.length && !flat ? htmlIslands.get(offset) : undefined;
    if (chunk) {
      if (chunk.sourceStart !== offset || chunk.sourceNext <= offset || chunk.sourceNext > source.length) invalid();
      skipUntil(chunk.sourceNext);
      blocks.push(plainBlock(chunk.sourceNext - offset, {
        type: 'htmlIsland', from: 0, to: chunk.sourceEnd - offset, value: chunk.html, islandMeta: chunk.meta,
      }, 1));
      syntaxNodes++;
      offset = chunk.sourceNext;
      inHeader = false;
      previousKind = Kind.Blank;
      if (hybrid) hybrid.retainedBlocks += chunk.meta.blockCount;
      continue;
    }
    const precededByBlank = previousKind === Kind.Blank;
    const kind = previousKind = words[cursor];
    const start = words[cursor + 1], end = words[cursor + 2], next = words[cursor + 3];
    const bodyStart = words[cursor + 4], bodyEnd = words[cursor + 5], argument = words[cursor + 6];
    cursor += RECORD_WORDS;
    if (hybrid) hybrid.rejectedAt = start;
    if (start !== offset || next <= start || next > source.length || end > next
      || bodyStart < start || bodyStart > bodyEnd || bodyEnd > end) invalid();
    if (!stack.length) base = start;
    offset = next;
    const from = start - base, to = end - base;
    if (hasDocumentReferences && stack.length && kind !== Kind.Tag && /\[[^\[\]\r\n]+\](?!\()/.test(source.slice(start, end))) return;
    if (staticTree && (kind === Kind.Tag || kind === Kind.Math)) return;

    const atBlockBoundary = () => (precededByBlank || stack.at(-1)?.children.length === 0)
      && (next === source.length || words[cursor] === Kind.Blank
        || (!!stack.length && source.startsWith('</' + stack.at(-1)!.name + '>', next)));

    if (kind === Kind.Tag && inHeader && readHeader(source, start, end, header)) {
      const separators: GreenNode[] = [];
      let last = end;
      if (source.startsWith('<!--', start)) {
        while (words[cursor] === Kind.Tag && source.startsWith('<!--', offset)) {
          if (source[last - 1] !== '>' || words[cursor + 1] !== offset || !readHeader(source, offset, words[cursor + 2], header)) return;
          separators.push({
            type: options.markdownBreaks ? 'break' : 'text', from: last - start, to: offset - start,
            ...(!options.markdownBreaks && { value: source.slice(last, offset) }),
          });
          last = words[cursor + 2];
          offset = words[cursor + 3];
          cursor += RECORD_WORDS;
        }
        if (offset < source.length && words[cursor] !== Kind.Blank && words[cursor] !== Kind.Tag && !(words[cursor + 6] && source[offset] === '#')) return;
      }
      const paragraph: GreenNode | undefined = separators.length ? { type: 'paragraph', from: 0, to: last - start, children: separators } : undefined;
      const count = paragraph ? separators.length + 1 : 0;
      syntaxNodes += count;
      if (flat) { if (paragraph) flat.push(paragraph, start); }
      else blocks.push(plainBlock(offset - start, paragraph, count));
      continue;
    }
    if (kind !== Kind.Blank) inHeader = false;
    const regionsBefore = hybrid?.regions.length;
    if (hybrid && options.nativeHtml !== false && !stack.length && (start === 0 || precededByBlank)
      && kind === Kind.Tag && /^<[A-Za-z]/.test(source.slice(start, start + 2))) {
      const line = source.slice(start, end);
      const existing = FAST_NATIVE.test(line) && (/^<hr[ \t]*\/?>[ \t]*$/.test(line)
        || !!inlineComponents(line.replace(/[ \t]+$/, ''), inline)?.some(c => c.lexical));
      const stop = existing ? undefined : nativeBoundary(source, start, Math.min(source.length, start + 65_536), false, options);
      if (stop !== undefined) {
        const lf = source.indexOf('\n', stop), after = lf < 0 ? source.length : lf + 1;
        const last = lf < 0 ? after : source.charCodeAt(lf - 1) === 13 ? lf - 1 : lf;
        if (last >= stop && /^[ \t]*$/.test(source.slice(stop, last))) {
          const savedCursor = cursor;
          skipUntil(after);
          if ((after === source.length || (words[cursor + 1] === after && words[cursor] === Kind.Blank)) && island(start, last, after, 'html')) {
            offset = after;
            continue;
          }
          cursor = savedCursor;
        }
      }
    }

    let node: GreenNode;
    switch (kind) {
      case Kind.Blank:
        if (argument) invalid();
        if (!flat && !stack.length) blocks.push(plainBlock(next - start));
        continue;
      case Kind.TextBlock:
      case Kind.InlineBlock: {
        if (argument > 6) invalid();
        let children: readonly GreenNode[];
        if (kind === Kind.TextBlock) children = interpolated(bodyStart, bodyEnd);
        else {
          const text = source.slice(start, end);
          const parsed = parseInline(text, bodyStart - start, bodyEnd - start, inline)
            ?? (bodyStart === start && bodyEnd === end && text.includes('<') ? inlineComponents(text, inline) : undefined);
          if (!parsed) {
            if (options.nativeHtml !== false && (start === 0 || precededByBlank) && (next === source.length || words[cursor] === Kind.Blank)
              && text.includes('<') && nativeBoundary(source, start, end, true, options) === end && island(start, end, next, 'html')) continue;
            const local = fragment(start, end, 'inline');
            if (!local) return;
            node = local;
            break;
          }
          children = from ? shiftFresh(parsed, from) : parsed;
        }
        if (!argument && !children.length) return;
        node = argument ? { type: 'heading', depth: argument, from, to, children } : { type: 'paragraph', from, to, children };
        break;
      }
      case Kind.Region: {
        const reason = REASONS[argument];
        if (!reason) invalid();
        if (reason === 'fence' && island(start, next, next, reason)) continue;
        const local = fragment(start, end, reason);
        if (!local) { if (reason === 'context' && island(start, end, next, reason)) continue; return; }
        node = local;
        break;
      }
      case Kind.List:
      case Kind.Quote:
      case Kind.Table: {
        const group = kind === Kind.Table
          ? readTable(source, words, cursor - RECORD_WORDS, base, inline, !!cold)
          : readGroup(source, words, cursor - RECORD_WORDS, base, inline, 0,
              noLexicalTokens && !stack.length && !fragments && !header.reserved && !hasMacroSyntax ? maxSyntaxNodes! - syntaxNodes : undefined);
        if (!group) {
          const local = fragment(start, end, kind === Kind.List ? 'list' : kind === Kind.Quote ? 'quote' : 'table');
          if (!local) return;
          node = local;
          skipUntil(next);
          break;
        }
        node = group.node;
        cursor = group.cursor;
        if ('earlyExit' in group && group.earlyExit) { recordBlock(next - base, node); earlyExit = true; continue; }
        break;
      }
      case Kind.Math:
        if (argument || bodyStart !== start + 2 || bodyEnd + 2 > end) invalid();
        node = { type: 'math', from, to: bodyEnd + 2 - base, value: source.slice(bodyStart, bodyEnd) };
        break;
      case Kind.Definition: {
        const definition = references?.nodes.get(start);
        if (!definition || stack.length || argument) return;
        node = definition;
        break;
      }
      case Kind.IndentedCode:
        if (stack.length) return;
        if (argument || bodyStart !== start + 4 || bodyEnd !== end) invalid();
        node = { type: 'code', from, to, lang: null, value: source.slice(bodyStart, end).replace(/([\r\n]) {4}/g, '$1') };
        break;
      case Kind.Code:
        if (argument < start + 3 || argument > bodyStart) invalid();
        node = { type: 'code', from, to, lang: /^[^ \t]+/.exec(source.slice(argument, bodyStart).trim())?.[0] ?? null, value: source.slice(bodyStart, bodyEnd) };
        break;
      case Kind.Rule:
        if (argument) invalid();
        node = { type: 'thematicBreak', from, to };
        break;
      case Kind.Tag: {
        if (planned && flat) {
          const group = planned(cursor - RECORD_WORDS, flat.serial);
          if (!group) return;
          flat.segment(group.node, group.size);
          cursor = group.cursor;
          offset = cursor < words.length ? words[cursor + 1] : source.length;
          continue;
        }
        const line = source.slice(start, end);
        let opening: ComponentTag | undefined;
        if (argument) {
          const count = ((argument & 0x7fffffff) >>> 22) - 1, tagEnd = argument & 0xfffff;
          const closing = !!(argument & 0x100000), selfClosing = !!(argument & 0x200000);
          if (count < 0 || count > 64 || (closing && (selfClosing || count)) || bodyStart !== start + (closing ? 2 : 1)
            || bodyEnd <= bodyStart || bodyEnd >= tagEnd || tagEnd > end || source[tagEnd - 1] !== '>') invalid();
          const attrs: Record<string, string> = Object.create(null);
          let previous = bodyEnd;
          for (let i = 0; i < count; i++, cursor += RECORD_WORDS) {
            const key = words[cursor + 1], keyEnd = words[cursor + 2], value = words[cursor + 4], valueEnd = words[cursor + 5];
            if (words[cursor] !== Kind.Attribute || key <= previous || keyEnd <= key || value !== keyEnd + 2
              || valueEnd < value || valueEnd + 1 >= tagEnd || words[cursor + 3] !== valueEnd + 1 || words[cursor + 6]) invalid();
            const attrName = source.slice(key, keyEnd);
            if (Object.hasOwn(attrs, attrName)) return;
            attrs[attrName] = source.slice(value, valueEnd);
            previous = valueEnd;
          }
          const name = source.slice(bodyStart, bodyEnd);
          if (argument >>> 31) {
            const closeAt = end - name.length - 3;
            if (closing || selfClosing || words[cursor] !== Kind.TextBlock || words[cursor + 1] !== tagEnd
              || words[cursor + 2] !== closeAt || words[cursor + 3] !== closeAt || words[cursor + 4] !== tagEnd
              || words[cursor + 5] !== closeAt || words[cursor + 6] || closeAt <= tagEnd || !source.startsWith('</' + name + '>', closeAt)) invalid();
            if (hasDocumentReferences && line.includes('[')) return;
            cursor += RECORD_WORDS;
            const content = interpolated(tagEnd, closeAt), schema = options.components.get(name), isInline = schema?.form === 'inline';
            if ((isInline || schema?.form === 'container') && schema?.structure.rule !== 'raw-body') {
              if (isInline && !atBlockBoundary()) return;
              const children = isInline ? content : [{ type: 'paragraph' as const, from: tagEnd - base, to: closeAt - base, children: content }];
              const pair: GreenNode = { ...componentKind(options, name, schema.form), name, attrs, from, to, lexical: true, discardedParagraph: isInline, children };
              node = isInline ? { type: 'paragraph', from, to, children: [pair] } : pair;
              break;
            }
          }
          opening = { name, closing, selfClosing, attrs, end: tagEnd - start };
        } else opening = componentTag(line, true);

        const tag = opening && (opening.end === line.length || /^[ \t]*$/.test(line.slice(opening.end))) ? opening : undefined;
        if (!tag || (tag.name === 'br' && !tag.closing && !options.components.has(tag.name))) {
          if (hasDocumentReferences && line.includes('[')) return;
          if (opening && options.externalNames.has(opening.name) && options.components.get(opening.name)?.form === 'inline') return;
          let paired = singleLineComponent(line, inline, opening);
          if (!paired) {
            const children = inlineComponents(line.replace(/[ \t]+$/, ''), inline);
            if (!children?.some(c => c.lexical)) return;
            paired = { type: 'paragraph', from: 0, to: line.length, children };
          }
          if (paired.type === 'paragraph' && !atBlockBoundary()) return;
          node = from ? shiftFresh([paired], from)[0] : paired;
          break;
        }
        const schema = options.components.get(tag.name);
        if (!schema && (tag.name === 'macro' || tag.name === 'use')) hasMacroSyntax = true;
        if (tag.closing) {
          const frame = stack.pop();
          if (!frame || frame.name !== tag.name) return;
          node = { ...componentKind(options, frame.name, 'container'), name: frame.name, attrs: frame.attrs, lexical: true, from: frame.from, to: from + tag.end, children: frame.children };
        } else if (options.nativeHtml !== false && tag.name === 'hr' && !schema && !Object.keys(tag.attrs).length) {
          node = { type: 'thematicBreak', from, to: from + tag.end, attrs: tag.attrs, lexical: true };
        } else if (schema?.form === 'leaf' || (!schema && tag.name === 'use')) {
          node = { ...componentKind(options, tag.name, 'leaf'), name: tag.name, attrs: tag.attrs, lexical: true, componentLeaf: true, from, to: from + tag.end, children: [] };
        } else if (!tag.selfClosing && ((schema?.form === 'container' && schema.structure.rule !== 'raw-body') || (!schema && tag.name === 'macro'))) {
          if (stack.length >= 100) return;
          stack.push({ name: tag.name, attrs: tag.attrs, from, children: [] });
          continue;
        } else return;
        break;
      }
      default: invalid();
    }
    if (flat && !stack.length) { flat.push(node, base); continue; }
    const parent = stack.at(-1);
    if (parent) { parent.children.push(node); continue; }
    const facts = recordBlock(next - base, node);
    if (hybrid && hybrid.regions.length === regionsBefore) hybrid.retainedBlocks++;
    if (noComments && maxSyntaxNodes !== undefined && !fragments && !header.reserved && !hasMacroSyntax) {
      if (facts.hasLexical) lexicalNodes += countLexicalNodes(node);
      if (lexicalNodes > maxSyntaxNodes || (noLexicalTokens && syntaxNodes > maxSyntaxNodes)) { earlyExit = true; break; }
    }
  }
  if (!earlyExit && (offset !== source.length || stack.length)) return offset !== source.length ? invalid() : undefined;
  if (flat && cold) {
    const { reserved: _reserved, ...metadata } = header;
    cold.hasMacroSyntax = hasMacroSyntax || header.versionDeclaration?.features?.includes('macros');
    const projected = flat.finish();
    if (staticTree && (projected.checkpointFacts.hasLegacyFence || projected.checkpointFacts.hasDisplayMath)) return;
    return { ...metadata, ...projected, diagnostics: [], hasSemanticNodes: !staticTree, hasAuthorOrDeclarations: hasMacroSyntax || cold.hasAuthorOrDeclarations };
  }
  const tree = sequenceOf(blocks, b => b.width);
  if (header.reserved || fragments || hasMacroSyntax) {
    const { reserved, ...metadata } = header;
    const facts = { hasElse: false, hasLegacyFence: false, hasDisplayMath: false }, output = { facts, regionNodes: 0 };
    const nodes = lowerSyntax(tree, lexicalSpans > 0, { firstSpan: 0, firstId: reserved, from: 0, to: source.length }, false, output, fragments);
    return { ...metadata, nodes, diagnostics: [], syntaxNodes: syntaxNodes + reserved, regionNodes: output.regionNodes, hasAuthorOrDeclarations: authorSpans > 0, checkpointFacts: facts };
  }
  return {
    ...(hasDocumentReferences && { hasDocumentReferences: true as const }),
    ...(earlyExit && { overflowEarly: true as const }),
    tree, syntaxNodes, lexicalSpans, semanticSpans, authorSpans,
    work: { reparsedFrom: 0, reparsedTo: earlyExit ? offset : source.length, scannedCodeUnits: earlyExit ? offset : source.length, parsedSpans: blocks.length, reusedSpans: 0 },
  };
}
