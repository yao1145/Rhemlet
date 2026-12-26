import { createLocalCompileSession } from '../../local/compilation/dispatch';
import {
  startLocalCompileWorkerWithSession, type LocalCompileWorkerControl,
  type LocalCompileWorkerOptions, type LocalCompileWorkerScope,
} from './worker-handler';

export function startLocalCompileWorker(
  scope?: LocalCompileWorkerScope,
  options: LocalCompileWorkerOptions = {},
): LocalCompileWorkerControl {
  return startLocalCompileWorkerWithSession(scope, options, () => createLocalCompileSession(options));
}
