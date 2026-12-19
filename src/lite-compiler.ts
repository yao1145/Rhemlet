import { createAssemblyConfig, readAssemblyConfig } from './assemblies/config-core';
import { createLiteEngine, type RMDCompiler } from './lite-engine';
import { installEnginePlugins, type RMDEnginePlugin } from './engine-plugins';
import type { LocalConfig } from './sdk/types';

export type { RMDCompiler, RMDCompileOptions, RMDSession } from './lite-engine';
export type RMDCompilerPlugin = Exclude<RMDEnginePlugin, { engine: 'highlight' }>;

export interface RMDCompilerOptions {
  readonly plugins?: readonly RMDCompilerPlugin[];
  readonly config?: LocalConfig;
}

/** A React-free compiler with the same sessions as the Lite document host. */
export function createRMDCompiler({ plugins = [], config }: RMDCompilerOptions = {}): RMDCompiler {
  const installed = installEnginePlugins(plugins, { allowViewOnly: false });
  return createLiteEngine(installed, config === undefined ? createAssemblyConfig({}) : readAssemblyConfig(config)).compiler;
}
