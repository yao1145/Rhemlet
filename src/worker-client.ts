import { WorkerClientScheduler, type LocalCompileSchedulerOptions } from './compiler/transport/worker-client-core';

export { compileFailureDiagnostic } from './compiler/transport/worker-client-core';
export type * from './compiler/transport/worker-client-core';
export { localCompileOptionsKey } from './assemblies/standard-option-keys';
import { workerOptionsKey } from './compiler/transport/worker-job-core';
import { standardTransportKeys } from './assemblies/standard-option-keys';
import type { LocalCompileOptions } from './local/types';

export function localWorkerOptionsKey(options?: LocalCompileOptions) {
  return workerOptionsKey(standardTransportKeys, options);
}
export { LOCAL_COMPILE_DELAY_MS, LOCAL_COMPILE_PREPARATION_DELAY_MS } from './compiler/transport/worker-job-core';

const loadFallback = () => import('./compiler/transport/worker-client-fallback')
  .then(({ createLocalCompileSession, analyzeResult }) => ({ createLocalCompileSession, analyzeResult }));

/**
 * Full Standard Worker protocol with an on-demand, offline-bundleable fallback.
 * Unlike the root compatibility entry, the first built-in fallback is asynchronous.
 * Use onResult / onPending instead of assuming results before schedule() returns.
 */
export class LocalCompileScheduler extends WorkerClientScheduler {
  constructor(options: LocalCompileSchedulerOptions) { super(options, loadFallback, standardTransportKeys); }
}
