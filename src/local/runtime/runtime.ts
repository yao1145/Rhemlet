import { getLocalComponentDefinition } from '../../assemblies/default-registry';
import type { LocalDocument, LocalRuntime, LocalRuntimeOptions } from '../types';
import { createRuntimeWithRegistry } from './runtime-core';

export {
  bindLocalNetworkExternals, localRuntimeNode, localRuntimeResetRevision, notifyLocalRuntime,
  restoreLocalRuntimeValues, updateLocalRuntime, type LocalRuntimeDocumentUpdate, type LocalRuntimeUpdateOptions,
} from './runtime-core';

export function createLocalRuntime(document: LocalDocument, options?: LocalRuntimeOptions): LocalRuntime {
  return createRuntimeWithRegistry(getLocalComponentDefinition, document, options);
}
