import { minimalAssembly } from '../assemblies/minimal-options';
import { minimalServices } from '../assemblies/minimal-services';
import { minimalViews } from '../assemblies/minimal-views';
import { minimalReactPresetPackage } from '../components/minimal-preset';
import { JavaScriptSession } from '../compiler/frontends/javascript/frontend';
import { createRhemlet as createLiteRhemlet, type Rhemlet, type RhemletOptions } from '../lite';
import {
  LocalDocumentViewCore, type LocalDocumentViewProps, type LocalReactiveDocumentProps,
} from './rendering/document/LocalDocumentViewCore';
import { LocalReactiveDocumentCore } from './rendering/document/LocalReactiveDocumentCore';
import { createReactHostWithBase, type LocalReactHostInput } from './package-core';
import { createReactConfigWithDefaults, type CreateLocalReactConfigOptions, type LocalReactConfig } from './sdk-core';
import type { LocalConfig } from '../sdk/types';

export type { LocalDocumentViewProps, LocalReactiveDocumentProps, LocalUrlPolicy, LocalImageResolver } from './rendering/document/LocalDocumentViewCore';
export { defineReactComponentPackage, defineReactPreset, type LocalReactPackage, type LocalReactPresetPackage, type LocalReactHostInput, type LocalReactHost } from './package-core';
export { defineReactComponent, type LocalComponentContext, type LocalReactConfig } from './sdk-core';
export type { Rhemlet, RhemletOptions, RhemletPlugin, RhemletSession, RhemletCompileOptions, RhemletDocumentProps, RhemletDocumentViewProps } from '../lite';

/** Extend the Minimal preset and its built-in services with per-instance plugins. */
export const createRhemlet = ({ plugins = [], ...options }: RhemletOptions = {}): Rhemlet => createLiteRhemlet({
  ...options,
  plugins: [minimalReactPresetPackage, minimalServices.gfm, minimalServices.math, minimalViews.highlight, ...plugins],
});

export const createReactHost = (input: LocalReactHostInput = {}) =>
  createReactHostWithBase(input, minimalReactPresetPackage);

export const createReactConfig = (input: LocalConfig, options: CreateLocalReactConfigOptions) =>
  createReactConfigWithDefaults(input, options, minimalReactPresetPackage.components);

let baseConfig: LocalReactConfig | undefined;
const getBaseConfig = () => baseConfig ??= createReactHost().reactConfig;
const createMinimalSession = () => new JavaScriptSession(minimalAssembly);

export const LocalDocumentView = (props: LocalDocumentViewProps) =>
  <LocalDocumentViewCore {...props} views={minimalViews} getBaseConfig={getBaseConfig} />;

export const LocalReactiveDocument = (props: LocalReactiveDocumentProps) => (
  <LocalReactiveDocumentCore {...props} views={minimalViews} assembly={minimalAssembly}
    createSession={createMinimalSession} useBaseCompileConfig getBaseConfig={getBaseConfig} />
);
