import { walkLocalNodes } from '../source/source-context';
import { MAX_LOCAL_SDK_COMPONENTS } from '../../sdk/manifest';
import { LOCAL_EXTENSIONS_PROTOCOL } from '../../sdk/version';
import type { LocalComponentDefinition } from '../../sdk/types';
import type { LocalDocument, LocalNode } from '../types';

const staticTypes = new Set([
  'root', 'heading', 'paragraph', 'text', 'rawBody', 'emphasis', 'strong', 'delete', 'underline',
  'mark', 'sup', 'sub', 'span', 'div', 'summary', 'details', 'inlineCode', 'code', 'blockquote',
  'break', 'thematicBreak', 'list', 'listItem', 'link', 'image', 'htmlTable', 'htmlTableElement',
  'table', 'tableRow', 'tableCell', 'math', 'inlineMath', 'html', 'extendedHtml', 'fallback',
  'footnoteReference', 'footnoteDefinition', 'comment', 'definition', 'externalSlot',
]);

export const hasLiteralComponentAttributes = (node: LocalNode): boolean =>
  node.literalAttributes === true || !Object.values(node.attrs ?? {}).some(value => value.includes('{{'));

const staticallyProjectable = (node: LocalNode, definition: LocalComponentDefinition | undefined): boolean =>
  definition?.capabilities.static === true && hasLiteralComponentAttributes(node);

export function localDocumentRequiresRuntime(document: LocalDocument): boolean {
  if (document.html || document.capabilities?.scripts.length
    || [document.bindings, document.computations, document.validations, document.externals, document.dynamicConstraints]
      .some(data => data && Object.keys(data).length)) return true;
  const definitions = new Map((document.componentDefinitions ?? []).map(def => [def.name, def]));
  const extensions = document.extensions;
  if (extensions && (extensions.protocol !== LOCAL_EXTENSIONS_PROTOCOL || !Array.isArray(extensions.components)
    || extensions.components.length > MAX_LOCAL_SDK_COMPONENTS)) return true;
  const requirements = extensions && new Map(extensions.components.flatMap(req =>
    req && typeof req.name === 'string' ? [[req.name, req] as const] : []));
  const builtInIf = definitions.get('if')?.id === 'reactive-md/if';
  for (const node of walkLocalNodes(document.nodes)) {
    if (staticTypes.has(node.type)) continue;
    if (builtInIf && node.type === 'component' && node.name === 'if'
      && (node.attrs?.when === 'true' || node.attrs?.when === 'false')) continue;
    const definition = definitions.get(node.name ?? '');
    if (node.type === 'component' && node.name !== 'if' && staticallyProjectable(node, definition)) continue;
    if (node.type === 'hostComponent' && node.name) {
      const requirement = requirements?.get(node.name);
      if (!definition && !requirement && node.hostForm !== undefined && hasLiteralComponentAttributes(node)) continue;
      if (definition?.capabilities.interactive === false && requirement?.id === definition.id
        && requirement.version === definition.version && staticallyProjectable(node, definition)) continue;
    }
    return true;
  }
  return false;
}
