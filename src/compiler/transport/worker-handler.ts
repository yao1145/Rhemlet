import { analyzeLocalSource } from '../../local/source/authoring';
import { standardAssembly } from '../../assemblies/default-options';
import { readLocalPrecompiled } from '../../precompiled';
import {
  startWorkerWithAssembly, type LocalCompileWorkerOptions, type LocalCompileWorkerScope,
  type LocalWorkerCompileSession,
} from './worker-handler-core';

export * from './worker-handler-core';

export function startLocalCompileWorkerWithSession(
  scope: LocalCompileWorkerScope | undefined,
  options: LocalCompileWorkerOptions,
  createSession: () => LocalWorkerCompileSession,
  releaseBackend?: () => void,
  assembly = standardAssembly,
) {
  const readPrecompiled = assembly === standardAssembly ? readLocalPrecompiled : undefined;
  const analyzeSource = assembly === standardAssembly ? analyzeLocalSource : undefined;
  return startWorkerWithAssembly({ assembly, readPrecompiled, analyzeSource }, scope, options, createSession, releaseBackend);
}
