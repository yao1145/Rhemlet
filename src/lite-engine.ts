import type { LocalIncrementalStats } from './compiler/core/session/worker-session';
import { createLiteAssembly } from './assemblies/lite-options';
import { compileObserved } from './compiler/core/semantics/tracked';
import { JavaScriptSession } from './compiler/frontends/javascript/frontend';
import type { CompilerSelection } from './local/compilation/backend';
import type { LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from './local/types';
import type { LocalConfig } from './sdk/types';
import type { EngineServices } from './engine-plugins';

export type RhemletCompileOptions = Omit<LocalCompileOptions, 'config' | 'hostComponents'>;

export interface RhemletSession {
  compile(source: string, input?: RhemletCompileOptions, phase?: LocalSourcePhase): LocalCompileResult;
  readonly stats: Readonly<LocalIncrementalStats>;
  clear(): void;
  dispose(): void;
}

export interface RhemletCompiler {
  compile(source: string, input?: RhemletCompileOptions, selection?: CompilerSelection): LocalCompileResult;
  createSession(selection?: CompilerSelection): RhemletSession;
}

export function createLiteEngine(services: EngineServices, config: LocalConfig) {
  const assembly = createLiteAssembly(services, config);
  const defaults = Object.freeze({ config });
  const backend = services['compiler-v3'];

  function createSession(selection?: CompilerSelection) {
    return backend && selection?.backend !== 'v2'
      ? backend.createSession(assembly)
      : new JavaScriptSession(assembly);
  }

  function bind(input?: LocalCompileOptions): LocalCompileOptions {
    if (input?.config !== undefined || input?.hostComponents !== undefined) {
      throw new TypeError('createRhemlet owns the component registry. Install components through plugins.');
    }
    return input ? { ...input, config } : defaults;
  }

  function createBoundSession(selection?: CompilerSelection) {
    const session = createSession(selection);
    return {
      compile(source: string, input?: RhemletCompileOptions, phase?: LocalSourcePhase) {
        return session.compile(source, bind(input), phase);
      },
      get stats() { return session.stats; },
      clear: () => session.clear(),
      dispose: () => session.dispose(),
    };
  }

  function compile(source: string, input?: RhemletCompileOptions, selection?: CompilerSelection) {
    const session = createBoundSession(selection);
    try {
      return compileObserved(input, () => session.compile(source, input));
    } finally {
      session.dispose();
    }
  }

  const compiler: RhemletCompiler = Object.freeze({ compile, createSession: createBoundSession });
  return { assembly, createSession, bind, compiler };
}
