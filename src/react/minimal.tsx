import { minimalAssembly } from '../assemblies/minimal-options';
import { minimalViews } from '../assemblies/minimal-views';
import { minimalReactPresetPackage } from '../components/minimal-preset';
import { JavaScriptSession } from '../compiler/frontends/javascript/frontend';
import {
  LocalDocumentViewCore,
  type LocalDocumentViewProps,
  type LocalReactiveDocumentProps,
} from './rendering/document/LocalDocumentViewCore';
import { LocalReactiveDocumentCore } from './rendering/document/LocalReactiveDocumentCore';
import { createReactHostWithBase, type LocalReactHostInput } from './package-core';
import { createReactConfigWithDefaults, type CreateLocalReactConfigOptions, type LocalReactConfig } from './sdk-core';
import type { LocalConfig } from '../sdk/types';

export type { LocalDocumentViewProps, LocalReactiveDocumentProps, LocalUrlPolicy, LocalImageResolver } from './rendering/document/LocalDocumentViewCore';
export { defineReactComponentPackage, defineReactPreset } from './package-core';
export type { LocalReactPackage, LocalReactPresetPackage, LocalReactHostInput, LocalReactHost } from './package-core';
export { defineReactComponent } from './sdk-core';
export type { LocalComponentContext, LocalReactConfig } from './sdk-core';

export function createReactHost(input: LocalReactHostInput = {}) {
  return createReactHostWithBase(input, minimalReactPresetPackage);
}

export function createReactConfig(input: LocalConfig, options: CreateLocalReactConfigOptions) {
  return createReactConfigWithDefaults(input, options, minimalReactPresetPackage.components);
}

let baseConfig: LocalReactConfig | undefined;
const getBaseConfig = () => baseConfig ??= createReactHost().reactConfig;
const createMinimalSession = () => new JavaScriptSession(minimalAssembly);

export function LocalDocumentView(props: LocalDocumentViewProps) {
  return <LocalDocumentViewCore {...props} views={minimalViews} getBaseConfig={getBaseConfig} />;
}

export function LocalReactiveDocument(props: LocalReactiveDocumentProps) {
  return (
    <LocalReactiveDocumentCore
      {...props}
      views={minimalViews}
      assembly={minimalAssembly}
      createSession={createMinimalSession}
      useBaseCompileConfig
      getBaseConfig={getBaseConfig}
    />
  );
}
