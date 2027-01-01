import { compileExpression, type LocalExpression } from '../evaluation/expression/compile';
import { documentInputKinds, evaluateComputations, orderComputations } from '../evaluation/computations';
import type { LocalDocument, LocalNode, LocalValue } from '../types';
import { walkLocalNodes } from '../source/source-context';
import type { LocalComponentDefinition } from '../../sdk/types';

function headingText(nodes: LocalNode[] | undefined, initialState: () => Record<string, LocalValue>): string {
  return (nodes ?? []).map((node): string => {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'inlineMath':
      case 'fallback':
        return node.value ?? '';
      case 'image':
        return node.alt ?? '';
      case 'break':
        return ' ';
      case 'interpolation':
        try {
          const value = compileExpression(node.value ?? '').evaluate(initialState());
          return Array.isArray(value) ? 'Cannot compute' : value === null ? '' : String(value);
        } catch {
          return 'Cannot compute';
        }
      default:
        return headingText(node.children, initialState);
    }
  }).join('');
}

const headingSlug = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s+/g, '-') || 'section';

/** Map component names to their anchor id attribute from installed definitions. */
export function anchorRuleAttributes(
  document: LocalDocument,
  installed?: readonly LocalComponentDefinition[],
): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  const definitions = installed ?? (Array.isArray(document.componentDefinitions) ? document.componentDefinitions : []);
  for (const def of definitions.slice(0, 192)) {
    if (!def || typeof def.name !== 'string' || !Array.isArray(def.rules)) continue;
    const rule = def.rules.find((r: NonNullable<LocalComponentDefinition['rules']>[number]) => r?.kind === 'anchor');
    if (rule?.kind === 'anchor') attributes.set(def.name, rule.id);
  }
  return attributes;
}

function explicitAnchorId(node: LocalNode, attributes: ReadonlyMap<string, string>): string | undefined {
  if (node.type !== 'component' && node.type !== 'hostComponent') return undefined;
  const attr = attributes.get(node.name ?? '');
  const id = attr === undefined ? undefined : node.attrs?.[attr];
  return typeof id === 'string' && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) ? id : undefined;
}

function sourceHtmlId(node: LocalNode): string | undefined {
  if (node.type === 'component' || node.type === 'hostComponent' || typeof node.attrs?.id !== 'string') return undefined;
  const normalized = node.attrs.id.trim().replace(/[\u0000- \u007f-\u009f]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized || undefined;
}

/** Build per-render-instance heading, explicit anchor, and P0 HTML id mappings. */
export function createHeadingAnchors(
  document: LocalDocument,
  namespace: string,
  includeExplicitAnchors = true,
  installed?: readonly LocalComponentDefinition[],
  candidates?: readonly LocalNode[],
) {
  const attributes = anchorRuleAttributes(document, installed);
  let environment: Record<string, LocalValue> | undefined;
  const initialState = () => {
    if (environment) return environment;
    if (!document.computations) return document.initialState;
    const constants: Record<string, LocalValue> = {};
    const expressions = new Map<string, LocalExpression>();
    for (const [name, meta] of Object.entries(document.computations)) {
      if (meta.kind === 'const' && Object.hasOwn(meta, 'value')) constants[name] = meta.value as LocalValue;
      try { expressions.set(name, compileExpression(meta.source)); } catch { /* ignore invalid hand-built metadata */ }
    }
    const { order } = orderComputations(document.computations);
    return (environment = evaluateComputations(document.computations, order, expressions, document.initialState, constants,
      undefined, undefined, documentInputKinds(document)).environment);
  };

  const ids = new Map<LocalNode, string>();
  const anchorIds = new Map<LocalNode, string>();
  const htmlIds = new Map<LocalNode, string>();
  const targets = new Map<string, string>();
  const nextSuffix = new Map<string, number>();

  const claim = (base: string): string => {
    let slug = base;
    let suffix = nextSuffix.get(base) ?? 0;
    while (targets.has(slug)) slug = `${base}-${++suffix}`;
    nextSuffix.set(base, suffix);
    const id = `${namespace}-${slug}`;
    targets.set(slug, id);
    return id;
  };

  for (const node of candidates ?? walkLocalNodes(document.nodes)) {
    if (node.type === 'htmlIsland') {
      for (const slug of node.islandMeta?.headingSlugs ?? []) {
        if (!targets.has(slug)) targets.set(slug, `${namespace}-${slug}`);
      }
      continue;
    }
    if (node.type === 'heading') {
      ids.set(node, claim(sourceHtmlId(node) ?? headingSlug(headingText(node.children, initialState))));
      continue;
    }
    if (includeExplicitAnchors) {
      const explicit = explicitAnchorId(node, attributes);
      if (explicit) anchorIds.set(node, claim(explicit));
    }
    const sourceId = sourceHtmlId(node);
    if (sourceId) htmlIds.set(node, claim(sourceId));
  }

  const lookup = (fragment: string): string | undefined => {
    if (!fragment) return undefined;
    const direct = targets.get(fragment);
    if (direct) return direct;
    try { return targets.get(decodeURIComponent(fragment)); } catch { return undefined; }
  };

  return {
    namespace,
    ids,
    anchorIds,
    htmlIds,
    targetId: (to: string): string | undefined => lookup(to),
    referenceId: (to: string): string => lookup(to) ?? `${namespace}-${to}`,
    resolve(href: string): string {
      if (!href.startsWith('#')) return href;
      const target = lookup(href.slice(1));
      return target ? `#${target}` : href;
    },
  };
}
