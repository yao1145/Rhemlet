import { standardServices } from './standard-services';
import { readLocalConfig } from './default-config';
import { getLocalComponentDefinition } from './default-registry';
import type { SessionAssembly } from './session-assembly';
import { createSessionAssembly } from './create-session-assembly';
import { readLocalCompileOptionsWithCapabilities } from './default-option-check';

export { LOCAL_HTML_FLAGS, LOCAL_RECOVERY_STRATEGY_VERSION } from '../local/configuration/options-core';
export type { LocalHtmlFlag, LocalOptionCheck } from '../local/configuration/options-core';

export const standardAssembly = createSessionAssembly(
  standardServices, readLocalConfig, readLocalCompileOptionsWithCapabilities, getLocalComponentDefinition,
);
export const readLocalCompileOptions: SessionAssembly['readOptions'] = standardAssembly.readOptions;
export const localCompileOptionsKey: SessionAssembly['compileKey'] = standardAssembly.compileKey;
export const localRuntimeOptionsKey: SessionAssembly['runtimeKey'] = standardAssembly.runtimeKey;
