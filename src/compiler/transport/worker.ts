import { WorkerClientScheduler, type LocalCompileSchedulerOptions } from './worker-client-core';
import { createLocalCompileSession } from '../../local/compilation/dispatch';
import { analyzeResult, standardTransportKeys } from './worker-job';

const fallback = { createLocalCompileSession, analyzeResult };

export { compileFailureDiagnostic, isCompileResult } from './worker-client-core';
export type * from './worker-client-core';
export { startLocalCompileWorker } from './worker-default';
export type {
  LocalCompileWorkerScope, LocalCompileWorkerControlMessage, LocalCompileWorkerControl,
  LocalCompileWorkerOptions, LocalWorkerCompileSession,
} from './worker-handler';
export {
  LOCAL_COMPILE_DELAY_MS, LOCAL_COMPILE_PREPARATION_DELAY_MS, messageOf, now, safeDuration,
  analyzeResult, snapshotCompileOptions, localWorkerOptionsKey,
} from './worker-job';

export class LocalCompileScheduler extends WorkerClientScheduler {
  constructor(options: LocalCompileSchedulerOptions) { super(options, fallback, standardTransportKeys); }
}
