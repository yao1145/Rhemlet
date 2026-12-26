import type { RhemletViewServices } from './engine-plugins';
import type { LocalDocument, LocalNode } from './local/types';

export const MATH = 1, HTML = 2, HIGHLIGHT = 4, ALL = MATH | HTML | HIGHLIGHT;
const simple = new Set([
  'root', 'heading', 'paragraph', 'text', 'strong', 'emphasis', 'delete', 'blockquote', 'list', 'listItem',
  'table', 'tableRow', 'tableCell', 'htmlTable', 'link', 'image', 'inlineCode', 'break', 'thematicBreak',
  'footnoteReference', 'footnoteDefinition', 'definition', 'comment', 'span', 'div', 'sub', 'sup',
  'mark', 'underline', 'summary', 'details', 'interpolation', 'rawBody', 'fallback', 'html',
]);

/** Scan the compiled IR, not source spellings. Include inactive branches to avoid work on first interaction. */
export function standardViewDemand(doc: LocalDocument, componentDemand: (name: string) => number) {
  let services = doc.html ? HTML : 0, count = 0, allStock = false;
  const components = new Set<string>();
  // Iterative traversal uses O(depth) storage even for long flat documents.
  const stack: { nodes: readonly LocalNode[]; i: number }[] = [{ nodes: doc.nodes, i: 0 }];
  while (stack.length) {
    const level = stack[stack.length - 1];
    if (level.i >= level.nodes.length) { stack.pop(); continue; }
    const node = level.nodes[level.i++];
    if (!node || ++count > 250_000 || stack.length > 512) return { services: ALL, components, allStock: true };
    if ((node.type === 'component' || (node.type === 'hostComponent' && node.hostForm !== undefined)) && typeof node.name === 'string') {
      if (!components.has(node.name)) {
        components.add(node.name);
        const required = componentDemand(node.name);
        services |= required;
        if (required === ALL) allStock = true;
      }
    } else if (node.type === 'math' || node.type === 'inlineMath') services |= MATH;
    else if (node.type === 'code' || (node.type === 'htmlIsland' && node.islandMeta?.hasCodeBlocks === true)) services |= HIGHLIGHT;
    else if (node.type === 'htmlDocument' || node.type === 'extendedHtml') services |= HTML;
    else if (node.type !== 'htmlIsland' && !simple.has(node.type)) { services |= ALL; allStock = true; }
    if (node.children?.length) stack.push({ nodes: node.children, i: 0 });
  }
  return { services, components, allStock };
}

const values: Partial<{ -readonly [K in keyof RhemletViewServices]: RhemletViewServices[K] }> = {};
const pending = new Map<keyof RhemletViewServices, Promise<void>>();
const loaders = {
  math: () => import('./plugins/math').then(m => m.math),
  html: () => import('./plugins/html').then(m => m.html),
  highlight: () => import('./plugins/highlight').then(m => m.highlight),
};
const flags = { math: MATH, html: HTML, highlight: HIGHLIGHT };
const cache = new Map<number, RhemletViewServices>([[0, Object.freeze({})]]);
type Service = keyof typeof flags;

function request(key: Service) {
  if (values[key]) return undefined;
  let wait = pending.get(key);
  if (!wait) {
    wait = loaders[key]().then(service => { Object.assign(values, { [key]: service }); }).finally(() => pending.delete(key));
    pending.set(key, wait);
  }
  return wait;
}
function ready(mask: number): RhemletViewServices {
  let cached = cache.get(mask);
  if (!cached) {
    cached = Object.freeze(Object.fromEntries((Object.keys(flags) as Service[]).filter(key => mask & flags[key]).map(key => [key, values[key]])));
    cache.set(mask, cached);
  }
  return cached;
}
/** Start every missing capability in this turn, never in a React effect or first-click handler. */
export function loadStandardViewServices(mask: number): RhemletViewServices | Promise<RhemletViewServices> {
  const cached = cache.get(mask);
  if (cached) return cached;
  const waits: Promise<void>[] = [];
  for (const key of Object.keys(flags) as Service[]) {
    const wait = mask & flags[key] ? request(key) : undefined;
    if (wait) waits.push(wait);
  }
  return waits.length ? Promise.all(waits).then(() => ready(mask)) : ready(mask);
}
