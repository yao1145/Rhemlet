import { deriveLocalReactPreset as derivePreset } from './package-core';
import { LocalStaticDocumentView as StaticView } from './rendering/document/LocalStaticDocumentView';
import { standardViews } from '../standard-views';
import { createReactHost } from './packed-host';
import { LocalDocumentViewCore, type LocalDocumentViewProps, type LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
import { StandardDocument } from './rendering/document/StandardDocument';
import { createDeferredReactConfigWithDefaults, type CreateDeferredLocalReactConfigOptions, type LocalReactConfig } from './sdk-core';
import type { LocalConfig } from '../sdk/types';

export type { LocalPackedReactHostInput } from './packed-host';
export type { LocalReactPresetPackage, LocalReactHost } from './package-core';
export type { LocalDocumentViewProps, LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
export type { CreateDeferredLocalReactConfigOptions, LocalReactComponentResolver, LocalReactSynchronousComponentResolver, LocalReactTraceContext } from './sdk-core';

/** @deprecated Use createRMD from reactive-md/lite. */
export { createReactHost };
/** @deprecated Import LocalStaticDocumentView from reactive-md/react/static. */
export const LocalStaticDocumentView = StaticView;
/** @deprecated Import deriveLocalReactPreset from reactive-md/lite. */
export const deriveLocalReactPreset = derivePreset;

/** @deprecated For Standard use createDeferredReactConfig from reactive-md/react; use createRMD for bound Lite views. */
export const createDeferredReactConfig = (input: LocalConfig, options: CreateDeferredLocalReactConfigOptions) =>
  createDeferredReactConfigWithDefaults(input, options, []);

let baseConfig: LocalReactConfig | undefined;
const getBaseConfig = () => baseConfig ??= createReactHost().reactConfig;

/** @deprecated Use createRMD from reactive-md/lite and its bound views. */
export const LocalDocumentView = (props: LocalDocumentViewProps) =>
  <LocalDocumentViewCore {...props} views={standardViews} getBaseConfig={getBaseConfig} />;

/** @deprecated Use createRMD from reactive-md/lite and its bound views. */
export const LocalReactiveDocument = (props: LocalReactiveDocumentProps) =>
  <StandardDocument {...props} useBaseCompileConfig getBaseConfig={getBaseConfig} />;
