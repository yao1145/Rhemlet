import { standardTransportKeys } from '../../assemblies/standard-option-keys';
import { snapshotWorkerOptions, workerOptionsKey } from './worker-job-core';
import { standardAssembly } from '../../assemblies/default-options';
import type { AuthorAnalysis } from '../../local/source/authoring';
import type { LocalCompileOptions, LocalCompileResult } from '../../local/types';
import { analyzeWorkerResult } from './worker-result-analysis';

export {
  compilePhaseMetrics, LOCAL_COMPILE_DELAY_MS, LOCAL_COMPILE_PREPARATION_DELAY_MS, messageOf, now, safeDuration,
} from './worker-job-core';
export { standardTransportKeys };

export const analyzeResult = (
  source: string, options: LocalCompileOptions | undefined, result: LocalCompileResult, assembly = standardAssembly,
): AuthorAnalysis => analyzeWorkerResult(assembly, source, options, result);

export const snapshotCompileOptions = (options: LocalCompileOptions | undefined, assembly = standardTransportKeys) =>
  snapshotWorkerOptions(assembly, options);

export const localWorkerOptionsKey = (options?: LocalCompileOptions, assembly = standardTransportKeys) =>
  workerOptionsKey(assembly, options);
