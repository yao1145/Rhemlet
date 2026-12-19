import type { JSX } from 'react';
import type { LocalIncrementalStats } from './compiler/core/session/worker-session';
import { liteAssembly } from './assemblies/lite-options';
import { createSessionWithModule } from './compiler/dispatch/session';
import { compileObserved } from './compiler/core/semantics/tracked';
import { JavaScriptSession } from './compiler/frontends/javascript/frontend';
import { compilerModule, type CompilerSelection } from './local/compilation/backend';
import type { LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from './local/types';
import { createReactHost } from './react/packed-host';
import type { LocalReactComponent } from './react/component-api';
import type { LocalReactHost, LocalReactHostInput, LocalReactPackage, LocalReactPresetPackage } from './react/package-core';
import type { LocalReactiveDocumentProps } from './react/rendering/document/LocalDocumentViewCore';
import { LocalReactiveDocumentCore } from './react/rendering/document/LocalReactiveDocumentCore';

export { defineReactComponentPackage, defineReactPreset, deriveLocalReactPreset } from './react/package-core';
export { defineReactComponent } from './react/component-api';
export { defineLocalComponent } from './sdk/manifest';
export { defineLocalPreset } from './sdk/preset';
export { LOCAL_COMPONENT_PROTOCOL, LOCAL_PRESET_PROTOCOL, LOCAL_REACT_PRESET_PROTOCOL } from './sdk/version';
export type { LocalReactComponent, LocalComponentContext } from './react/component-api';
export type { LocalReactPackage, LocalReactPresetPackage, LocalReactComponentPackage } from './react/package-core';
export type { LocalCompileResult, LocalDocument, LocalSourcePhase, Diagnostic } from './local/types';

export type RMDPlugin = LocalReactPresetPackage | LocalReactPackage | LocalReactComponent;
export type RMDOptions = Omit<LocalReactHostInput, 'presets' | 'packages' | 'components'> & {
  readonly plugins?: readonly RMDPlugin[];
};
export type RMDCompileOptions = Omit<LocalCompileOptions, 'config' | 'hostComponents'>;
export type RMDDocumentProps = Omit<LocalReactiveDocumentProps,
  'reactConfig' | 'hostData' | 'hostRenderer' | 'themes' | 'compileOptions'> & {
  compileOptions?: RMDCompileOptions;
};

export interface RMDSession {
  compile(source: string, input?: RMDCompileOptions, phase?: LocalSourcePhase): LocalCompileResult;
  readonly stats: Readonly<LocalIncrementalStats>;
  clear(): void;
  dispose(): void;
}

export interface RMD extends LocalReactHost {
  readonly Document: (props: RMDDocumentProps) => JSX.Element;
  compile(source: string, input?: RMDCompileOptions, selection?: CompilerSelection): LocalCompileResult;
  createSession(selection?: CompilerSelection): RMDSession;
}

function createSession(selection?: CompilerSelection) {
  return selection?.backend === 'v2'
    ? new JavaScriptSession(liteAssembly)
    : createSessionWithModule(liteAssembly, compilerModule(selection));
}

/** A document, renderer and independent edit sessions bound to one immutable registry. */
export function createRMD({ plugins = [], ...options }: RMDOptions = {}): RMD {
  const presets: LocalReactPresetPackage[] = [];
  const packages: LocalReactPackage[] = [];
  const components: LocalReactComponent[] = [];
  for (const plugin of plugins) {
    if ('preset' in plugin) presets.push(plugin);
    else if ('components' in plugin) packages.push(plugin);
    else components.push(plugin);
  }
  const host = createReactHost({ ...options, presets, packages, components });
  const getBaseConfig = () => host.reactConfig;

  function bind(input?: LocalCompileOptions): LocalCompileOptions {
    if (input?.config !== undefined || input?.hostComponents !== undefined) {
      throw new TypeError('createRMD owns the component registry. Install components through plugins.');
    }
    return input ? { ...input, config: host.config } : host.compileOptions;
  }

  function Document(props: RMDDocumentProps) {
    return <LocalReactiveDocumentCore {...props} compileOptions={bind(props.compileOptions)}
      reactConfig={host.reactConfig} getBaseConfig={getBaseConfig} assembly={liteAssembly} createSession={createSession} />;
  }

  function createBoundSession(selection?: CompilerSelection) {
    const session = createSession(selection);
    return {
      compile(source: string, input?: RMDCompileOptions, phase?: LocalSourcePhase) {
        return session.compile(source, bind(input), phase);
      },
      get stats() { return session.stats; },
      clear: () => session.clear(),
      dispose: () => session.dispose(),
    };
  }

  function compile(source: string, input?: RMDCompileOptions, selection?: CompilerSelection) {
    const session = createBoundSession(selection);
    try {
      return compileObserved(input, () => session.compile(source, input));
    } finally {
      session.dispose();
    }
  }

  return Object.freeze({ ...host, Document, compile, createSession: createBoundSession });
}
