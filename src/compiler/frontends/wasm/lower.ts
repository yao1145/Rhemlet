import type { GreenNode } from '../../core/syntax/syntax';
import type { LocalNode } from '../../../local/types';

export interface ColdSyntaxFacts {
  plan?: Uint32Array;
  hasAuthorContent?: boolean;
  hasMacroSyntax?: boolean;
  hasAuthorOrDeclarations: boolean;
  displayFormulas: string[];
  ownedAttrs: Record<string, string>[];
}

const DECL_NAMES = new Set(['const', 'computed', 'dataset', 'external']);
const CONTAINER_TYPES = new Set(['paragraph', 'tableCell', 'tableRow', 'strong', 'emphasis', 'delete', 'blockquote', 'linkReference']);

export function coldLowering(cold: ColdSyntaxFacts, header: { reserved: number }) {
  const nodes: LocalNode[] = [], pending: LocalNode[] = [];
  const facts = { hasElse: false, hasLegacyFence: false, hasDisplayMath: false };
  let serial = 0;
  const next = () => 'local-' + (header.reserved + serial++);
  const assign = (from: number) => { for (let i = from; i < pending.length; i++) pending[i].id = next(); pending.length = from; };

  function lower(node: GreenNode, base: number): LocalNode {
    const first = pending.length, { type, attrs } = node;
    const range = { start: base + node.from, end: base + node.to };
    if (type === 'text') {
      const text = { type, id: '', range, value: node.value };
      pending.push(text);
      return text;
    }
    const children = node.children?.map(child => lower(child, base));
    const math = type === 'math' || type === 'inlineMath', lexical = node.lexical || math || type === 'interpolation';
    if (lexical) { assign(first); if (node.discardedParagraph) serial++; }
    const id = lexical ? next() : '';
    const hasAuthorAttr = !!attrs && (Object.hasOwn(attrs, 'css') || Object.hasOwn(attrs, 'action-id'));
    if (attrs) cold.ownedAttrs.push(attrs);
    if (type === 'authorCss' || type === 'authorJavaScript' || type === 'extendedHtmlRaw' || hasAuthorAttr) cold.hasAuthorContent = true;
    let output: LocalNode;
    if (type === 'component') {
      const name = node.name!;
      if (name === 'else') facts.hasElse = true;
      cold.hasAuthorOrDeclarations ||= DECL_NAMES.has(name) || hasAuthorAttr;
      output = { type, id, range, name, attrs, children };
    } else if (math || type === 'interpolation' || type === 'inlineCode') {
      if (math) { facts.hasDisplayMath = true; cold.displayFormulas.push(node.value ?? ''); }
      output = { type, id, range, value: node.value };
    } else if (CONTAINER_TYPES.has(type)) {
      output = { type, id, range, children };
    } else if (type === 'heading') {
      output = { type, id, range, depth: node.depth, children };
    } else {
      if (type === 'code' && (node.lang ?? '').trim().toLowerCase() === 'reactive-md') facts.hasLegacyFence = true;
      const { from: _f, to: _t, lexical: _l, discardedParagraph: _d, children: _c, ...data } = node;
      output = { ...data, id, range, ...(children && { children }) } as LocalNode;
    }
    if (!lexical) pending.push(output);
    return output;
  }
  return {
    get serial() { return serial; },
    segment(node: LocalNode, size: number) { nodes.push(node); serial += size; if (cold.displayFormulas.length) facts.hasDisplayMath = true; },
    push(node: GreenNode, base: number) { nodes.push(lower(node, base)); },
    finish() { const regionNodes = serial + header.reserved; assign(0); return { nodes, regionNodes, syntaxNodes: serial + header.reserved, checkpointFacts: facts }; },
  };
}
