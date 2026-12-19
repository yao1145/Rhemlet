import { standardViews } from '../standard-views';
import { createReactHost } from './packed-host';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from './rendering/document/LocalDocumentViewCore';
import { StandardDocument } from './rendering/document/StandardDocument';
import type { LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
import { createDeferredReactConfigWithDefaults, type CreateDeferredLocalReactConfigOptions, type LocalReactConfig } from './sdk-core';
import type { LocalConfig } from '../sdk/types';

export { createReactHost, type LocalPackedReactHostInput } from './packed-host';
export { LocalStaticDocumentView } from './rendering/document/LocalStaticDocumentView';
export type { LocalReactPresetPackage, LocalReactHost } from './package-core';
export { deriveLocalReactPreset } from './package-core';
export type { LocalDocumentViewProps, LocalReactiveDocumentProps } from './rendering/document/LocalDocumentViewCore';
export type { CreateDeferredLocalReactConfigOptions, LocalReactComponentResolver, LocalReactSynchronousComponentResolver, LocalReactTraceContext } from './sdk-core';

export function createDeferredReactConfig(input: LocalConfig, options: CreateDeferredLocalReactConfigOptions) {
  return createDeferredReactConfigWithDefaults(input, options, []);
}

let baseConfig: LocalReactConfig | undefined;
const getBaseConfig = () => baseConfig ??= createReactHost().reactConfig;

export function LocalDocumentView(props: LocalDocumentViewProps) {
  return <LocalDocumentViewCore {...props} views={standardViews} getBaseConfig={getBaseConfig} />;
}

export function LocalReactiveDocument(props: LocalReactiveDocumentProps) {
  return <StandardDocument {...props} useBaseCompileConfig getBaseConfig={getBaseConfig} />;
}
