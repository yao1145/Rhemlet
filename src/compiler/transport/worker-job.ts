import { standardTransportKeys } from '../../assemblies/standard-option-keys';
import { snapshotWorkerOptions, workerOptionsKey } from './worker-job-core';
import { standardAssembly } from '../../assemblies/default-options';
import type { AuthorAnalysis } from '../../local/source/authoring';
import type { LocalCompileOptions, LocalCompileResult } from '../../local/types';
import { analyzeWorkerResult } from './worker-result-analysis';

export {
  compilePhaseMetrics, LOCAL_COMPILE_DELAY_MS, LOCAL_COMPILE_PREPARATION_DELAY_MS, messageOf, now, safeDuration,
} from './worker-job-core';

export function analyzeResult(source: string, options: LocalCompileOptions | undefined, result: LocalCompileResult, assembly = standardAssembly): AuthorAnalysis {
  return analyzeWorkerResult(assembly, source, options, result);
}

export { standardTransportKeys };
export function snapshotCompileOptions(options: LocalCompileOptions | undefined, assembly = standardTransportKeys) {
  return snapshotWorkerOptions(assembly, options);
}
export function localWorkerOptionsKey(options?: LocalCompileOptions, assembly = standardTransportKeys) {
  return workerOptionsKey(assembly, options);
}
