/** @deprecated Use compileLocal from reactive-md for new consumers. */
import type { LocalCompileOptions } from '../local/types';
import type { CompilerInvocation } from '../local/compilation/backend';
import { createCompilerAssembly } from '../assemblies/single-pass';
import { standardServices } from '../assemblies/standard-services';
import { defaultPreset } from '../presets/default';
import { STANDARD_CHECKS } from './result';
import { singlePassCompiler } from './single-pass';
import type { Compiler } from './types';

export type { CompilerBackend, CompilerSelection, CompilerInvocation, CompilerReport } from '../local/compilation/backend';
export { CompilerConfigurationError } from './types';
export type {
  CheckCoverage,
  CompileFailure,
  CompileResult,
  CompileSuccess,
  Compiler,
  CompilerConfigurationErrorOptions,
  OptionalCheck,
  Program,
} from './types';
export type { DeepReadonly } from './types';
export type { LocalCompileOptions, LocalCompileResult, LocalRecovery } from '../local/types';
export type { LocalEmbeddingOptions, LocalFallbackInfo } from '../local/types';

const assembly = createCompilerAssembly(standardServices, defaultPreset.components);

/** @deprecated Use compileLocal from reactive-md. This adapter retains the frozen CompileResult contract. */
export function createStandardCompiler(options?: LocalCompileOptions, selection?: CompilerInvocation): Compiler {
  return singlePassCompiler(assembly, options, selection, STANDARD_CHECKS);
}
