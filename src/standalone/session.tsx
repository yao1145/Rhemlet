import { standardStandalone } from './standard-services';
import { LocalDocumentView } from '../react/rendering/document/LocalDocumentView';
import {
  createStandaloneMountWithView,
  mountAllWithView,
  type RhemletMountOptions,
  type StandaloneHostHooks,
} from './session-core';

export { isRhemletMounted, RHEMLET_MOUNTED_ATTRIBUTE } from './session-core';
export type { RhemletMountOptions, RhemletHandle, StandaloneHostHooks } from './session-core';

export function createStandaloneMount(element: HTMLElement, options: RhemletMountOptions, hooks?: StandaloneHostHooks) {
  return createStandaloneMountWithView(standardStandalone, element, options, LocalDocumentView, hooks);
}

export function mount(element: HTMLElement, options: RhemletMountOptions) {
  return createStandaloneMount(element, options);
}

export function mountAll(root?: ParentNode, host: Pick<RhemletMountOptions, 'reactConfig'> = {}) {
  return mountAllWithView(standardStandalone, LocalDocumentView, root, host);
}
