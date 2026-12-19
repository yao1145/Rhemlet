import { deriveLocalReactPreset as derivePreset } from './package-core';
import { LocalStaticDocumentView as StaticView } from './rendering/document/LocalStaticDocumentView';
import { standardViews } from '../standard-views';
import { createReactHost } from './packed-host';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from './rendering/document/LocalDocumentViewCore';
import { StandardDocument } from './rendering/document/StandardDocument';
import type { LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
import { createDeferredReactConfigWithDefaults, type CreateDeferredLocalReactConfigOptions, type LocalReactConfig } from './sdk-core';
import type { LocalConfig } from '../sdk/types';

export type { LocalPackedReactHostInput } from './packed-host';
/** @deprecated Use createRMD from reactive-md/lite. */
const createPackedHost = createReactHost;
export { createPackedHost as createReactHost };
/** @deprecated Import LocalStaticDocumentView from reactive-md/react/static. */
export const LocalStaticDocumentView = StaticView;
export type { LocalReactPresetPackage, LocalReactHost } from './package-core';
/** @deprecated Import deriveLocalReactPreset from reactive-md/lite. */
export const deriveLocalReactPreset = derivePreset;
export type { LocalDocumentViewProps, LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
export type { CreateDeferredLocalReactConfigOptions, LocalReactComponentResolver, LocalReactSynchronousComponentResolver, LocalReactTraceContext } from './sdk-core';

/** @deprecated For Standard use createDeferredReactConfig from reactive-md/react; use createRMD for bound Lite views. */
export function createDeferredReactConfig(input: LocalConfig, options: CreateDeferredLocalReactConfigOptions) {
  return createDeferredReactConfigWithDefaults(input, options, []);
}

let baseConfig: LocalReactConfig | undefined;
const getBaseConfig = () => baseConfig ??= createReactHost().reactConfig;

/** @deprecated Use createRMD from reactive-md/lite and its bound views. */
export function LocalDocumentView(props: LocalDocumentViewProps) {
  return <LocalDocumentViewCore {...props} views={standardViews} getBaseConfig={getBaseConfig} />;
}

/** @deprecated Use createRMD from reactive-md/lite and its bound views. */
export function LocalReactiveDocument(props: LocalReactiveDocumentProps) {
  return <StandardDocument {...props} useBaseCompileConfig getBaseConfig={getBaseConfig} />;
}
