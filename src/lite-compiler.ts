import { createAssemblyConfig, readAssemblyConfig } from './assemblies/config-core';
import { createLiteEngine, type RhemletCompiler } from './lite-engine';
import { installEnginePlugins, type RhemletEnginePlugin } from './engine-plugins';
import type { LocalConfig } from './sdk/types';

export type { RhemletCompiler, RhemletCompileOptions, RhemletSession } from './lite-engine';
export type RhemletCompilerPlugin = Exclude<RhemletEnginePlugin, { engine: 'highlight' }>;

export interface RhemletCompilerOptions {
  readonly plugins?: readonly RhemletCompilerPlugin[];
  readonly config?: LocalConfig;
}

/** A React-free compiler with the same sessions as the Lite document host. */
export function createRhemletCompiler({ plugins = [], config }: RhemletCompilerOptions = {}): RhemletCompiler {
  const installed = installEnginePlugins(plugins, { allowViewOnly: false });
  return createLiteEngine(installed, config === undefined ? createAssemblyConfig({}) : readAssemblyConfig(config)).compiler;
}
