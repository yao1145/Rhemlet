import type { JSX } from 'react';
import { createLiteEngine, type RMDCompiler, type RMDCompileOptions } from './lite-engine';
import { installEnginePlugins, type EngineServices, type RMDEnginePlugin } from './engine-plugins';
import { createReactHost } from './react/packed-host';
import type { LocalReactComponent } from './react/component-api';
import type { LocalReactHost, LocalReactHostInput, LocalReactPackage, LocalReactPresetPackage } from './react/package-core';
import { createRuntimeWithRegistry } from './local/runtime/runtime-core';
import type { LocalDocument, LocalRuntime, LocalRuntimeOptions } from './local/types';
import { LocalDocumentViewCore, type LocalDocumentViewProps, type LocalReactiveDocumentProps } from './react/rendering/document/LocalDocumentViewCore';
import { LocalReactiveDocumentCore } from './react/rendering/document/LocalReactiveDocumentCore';

export { defineReactComponentPackage, defineReactPreset, deriveLocalReactPreset } from './react/package-core';
export { defineReactComponent } from './react/component-api';
export { defineLocalComponent } from './sdk/manifest';
export { defineLocalPreset } from './sdk/preset';
export { LOCAL_COMPONENT_PROTOCOL, LOCAL_PRESET_PROTOCOL, LOCAL_REACT_PRESET_PROTOCOL } from './sdk/version';
export type { LocalReactComponent, LocalComponentContext } from './react/component-api';
export type { LocalReactPackage, LocalReactPresetPackage, LocalReactComponentPackage } from './react/package-core';
export type { LocalCompileResult, LocalDocument, LocalSourcePhase, Diagnostic } from './local/types';

export type { RMDSession, RMDCompileOptions } from './lite-engine';
export type { RMDEnginePlugin } from './engine-plugins';

export type RMDPlugin = RMDEnginePlugin | LocalReactPresetPackage | LocalReactPackage | LocalReactComponent;
export type RMDOptions = Omit<LocalReactHostInput, 'presets' | 'packages' | 'components'> & {
  readonly plugins?: readonly RMDPlugin[];
};
export type RMDDocumentProps = Omit<LocalReactiveDocumentProps,
  'reactConfig' | 'hostData' | 'hostRenderer' | 'themes' | 'compileOptions'> & {
  compileOptions?: RMDCompileOptions;
};

export type RMDDocumentViewProps = Omit<LocalDocumentViewProps, 'reactConfig' | 'hostData' | 'hostRenderer' | 'themes'>;
export type { EngineServices, RMDViewServices } from './engine-plugins';
export type { LocalRuntime, LocalRuntimeOptions } from './local/types';

export interface RMD extends LocalReactHost, RMDCompiler {
  readonly views: EngineServices;
  readonly DocumentView: (props: RMDDocumentViewProps) => JSX.Element;
  createRuntime(document: LocalDocument, options?: LocalRuntimeOptions): LocalRuntime;
  readonly Document: (props: RMDDocumentProps) => JSX.Element;
}

/** A document, renderer and independent edit sessions bound to one immutable registry. */
export function createRMD({ plugins = [], ...options }: RMDOptions = {}): RMD {
  const engines: RMDEnginePlugin[] = [];
  const presets: LocalReactPresetPackage[] = [];
  const packages: LocalReactPackage[] = [];
  const components: LocalReactComponent[] = [];
  for (const plugin of plugins) {
    if ('engine' in plugin) engines.push(plugin);
    else if ('preset' in plugin) presets.push(plugin);
    else if ('components' in plugin) packages.push(plugin);
    else components.push(plugin);
  }
  const host = createReactHost({ ...options, presets, packages, components });
  const getBaseConfig = () => host.reactConfig;

  const views = installEnginePlugins(engines);
  const { bind, assembly, createSession, compiler } = createLiteEngine(views, host.config);

  function createRuntime(document: LocalDocument, input?: LocalRuntimeOptions) {
    return createRuntimeWithRegistry(assembly.stockDefinition, document, {
      ...input, configKey: host.config.key, legacyConfigKeys: host.config.legacyKeys.map(entry => entry.key),
    });
  }

  function DocumentView(props: RMDDocumentViewProps) {
    return <LocalDocumentViewCore {...props} reactConfig={host.reactConfig} getBaseConfig={getBaseConfig} views={views} />;
  }

  function Document(props: RMDDocumentProps) {
    return <LocalReactiveDocumentCore {...props} compileOptions={bind(props.compileOptions)}
      reactConfig={host.reactConfig} getBaseConfig={getBaseConfig} views={views}
      assembly={assembly} createSession={createSession} />;
  }

  return Object.freeze({ ...host, ...compiler, views, createRuntime, DocumentView, Document });
}
