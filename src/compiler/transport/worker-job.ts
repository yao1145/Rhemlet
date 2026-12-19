import { standardAssembly } from '../../assemblies/default-options';
import type { AuthorAnalysis } from '../../local/source/authoring';
import type { LocalCompileOptions, LocalCompileResult } from '../../local/types';
import { analyzeWorkerResult, snapshotWorkerOptions, workerOptionsKey } from './worker-job-core';

export {
  compilePhaseMetrics, LOCAL_COMPILE_DELAY_MS, LOCAL_COMPILE_PREPARATION_DELAY_MS, messageOf, now, safeDuration,
} from './worker-job-core';

export function analyzeResult(source: string, options: LocalCompileOptions | undefined, result: LocalCompileResult, assembly = standardAssembly): AuthorAnalysis {
  return analyzeWorkerResult(assembly, source, options, result);
}

export function snapshotCompileOptions(options: LocalCompileOptions | undefined, assembly = standardAssembly) {
  return snapshotWorkerOptions(assembly, options);
}

export function localWorkerOptionsKey(options?: LocalCompileOptions, assembly = standardAssembly) {
  return workerOptionsKey(assembly, options);
}
