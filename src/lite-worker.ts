import { installEnginePlugins } from './engine-plugins';
import { createLiteEngine } from './lite-engine';
import type { RhemletCompilerPlugin } from './lite-compiler';
import { createAssemblyConfig } from './assemblies/config-core';
import {
  startWorkerWithAssembly, type LocalCompileWorkerScope, type LocalCompileWorkerOptions,
} from './compiler/transport/worker-handler-core';

export type RhemletWorkerOptions = Omit<LocalCompileWorkerOptions, 'loadPrecompiled'> & {
  readonly plugins?: readonly RhemletCompilerPlugin[];
};

/** The caller sends rmd.compileOptions with each full request. Functions stay in this Worker. */
export function startRhemletWorker(scope?: LocalCompileWorkerScope, options: RhemletWorkerOptions = {}) {
  const { plugins = [], ...policy } = options;
  const { assembly, createSession } = createLiteEngine(installEnginePlugins(plugins, { allowViewOnly: false }), createAssemblyConfig({}));
  return startWorkerWithAssembly({ assembly }, scope, policy, () => createSession(policy));
}
