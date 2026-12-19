import { installEnginePlugins } from './engine-plugins';
import { createLiteEngine } from './lite-engine';
import type { RMDCompilerPlugin } from './lite-compiler';
import { createAssemblyConfig } from './assemblies/config-core';
import {
  startWorkerWithAssembly, type LocalCompileWorkerScope, type LocalCompileWorkerOptions,
} from './compiler/transport/worker-handler-core';

export type RMDWorkerOptions = Omit<LocalCompileWorkerOptions, 'loadPrecompiled'> & {
  readonly plugins?: readonly RMDCompilerPlugin[];
};

/** The caller sends rmd.compileOptions with each full request. Functions stay in this Worker. */
export function startRMDWorker(scope?: LocalCompileWorkerScope, options: RMDWorkerOptions = {}) {
  const { plugins = [], ...policy } = options;
  const { assembly, createSession } = createLiteEngine(installEnginePlugins(plugins, { allowViewOnly: false }), createAssemblyConfig({}));
  return startWorkerWithAssembly({ assembly }, scope, policy, () => createSession(policy));
}
