import type { LocalConfig, LocalComponentDefinition } from '../../sdk/types';
import type { LocalOptionCheck } from './options-core';
import type { LocalCompileOptions } from '../types';

/** All configuration-dependent session services travel together, including on fallback. */
export interface SemanticCapabilities {
  readonly plotMath?: import('../evaluation/math/plot-service').PlotMath;
  readonly display?: typeof import('../evaluation/math/display').inspectLocalMathDisplay;
  readonly htmlFragment?: typeof import('../html/html').sanitizeLocalHtmlFragment;
}

export interface SessionAssembly {
  readonly semantics: SemanticCapabilities;
  readConfig(value: unknown): LocalConfig;
  readOptions(options?: LocalCompileOptions): LocalOptionCheck;
  stockDefinition(name: string): LocalComponentDefinition | undefined;
  compileKey(options?: LocalCompileOptions): string;
  runtimeKey(options?: LocalCompileOptions): string;
}
