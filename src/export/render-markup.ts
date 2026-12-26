import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { mayContainUnavailableExtension } from './render-markers';

export type UnavailableExtensionReason = 'extension-error' | 'sdk-unavailable';

export interface UnavailableExtensionMarkup {
  readonly reason: UnavailableExtensionReason;
  readonly component?: string;
  readonly detail?: string;
}

const ERROR_ATTRIBUTE = 'data-rmd-extension-error';
const ERROR_FLAG_ATTRIBUTE = 'data-local-extension-error';
const HOST_COMPONENT_ATTRIBUTE = 'data-local-host-component';
const SDK_UNAVAILABLE_CLASS = 'local-sdk-unavailable';
const MAX_DETAIL_LENGTH = 300;

const attributeValue = (element: DefaultTreeAdapterTypes.Element, name: string): string | undefined =>
  element.attrs.find((attr) => attr.name.toLowerCase() === name)?.value;

const boundedDetail = (value: string | undefined): string | undefined => {
  const text = value?.replace(/\s+/g, ' ').trim();
  return !text ? undefined : text.length > MAX_DETAIL_LENGTH ? `${text.slice(0, MAX_DETAIL_LENGTH)}…` : text;
};

function inspectElement(element: DefaultTreeAdapterTypes.Element): UnavailableExtensionMarkup | undefined {
  const errorMessage = attributeValue(element, ERROR_ATTRIBUTE);
  if (errorMessage !== undefined) {
    const detail = boundedDetail(errorMessage);
    return { reason: 'extension-error', ...(detail === undefined ? {} : { detail }) };
  }
  if (attributeValue(element, ERROR_FLAG_ATTRIBUTE) !== undefined) return { reason: 'extension-error' };
  const hostComponent = attributeValue(element, HOST_COMPONENT_ATTRIBUTE);
  if (hostComponent !== undefined && (attributeValue(element, 'class')?.split(/\s+/).includes(SDK_UNAVAILABLE_CLASS) ?? false)) {
    const component = boundedDetail(hostComponent);
    return { reason: 'sdk-unavailable', ...(component === undefined ? {} : { component }) };
  }
  return undefined;
}

/** Find the first unavailable-extension marker in rendered static markup. */
export function findUnavailableExtensionMarkup(markup: string): UnavailableExtensionMarkup | null {
  if (typeof markup !== 'string' || markup.trim() === '' || !mayContainUnavailableExtension(markup)) return null;
  let fragment: DefaultTreeAdapterTypes.DocumentFragment;
  try { fragment = parseFragment(markup, { scriptingEnabled: false }); }
  catch { return null; }

  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...fragment.childNodes].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    const found = inspectElement(node);
    if (found) return found;
    const children = node.tagName.toLowerCase() === 'template'
      ? defaultTreeAdapter.getTemplateContent(node as DefaultTreeAdapterTypes.Template).childNodes
      : node.childNodes;
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return null;
}

/** One-line diagnostic text for a marker found by {@link findUnavailableExtensionMarkup}. */
export function unavailableExtensionMessage(marker: UnavailableExtensionMarkup): string {
  if (marker.reason === 'sdk-unavailable') {
    return marker.component
      ? `Rendered output leaves host component <${marker.component}> unavailable.`
      : 'Rendered output leaves a host component unavailable.';
  }
  return marker.detail
    ? `Rendered output contains an unavailable extension component: ${marker.detail}`
    : 'Rendered output contains an unavailable extension component.';
}
