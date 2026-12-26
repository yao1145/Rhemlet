import { createAssemblyConfig, readAssemblyConfig } from './config-core';
import { createSessionAssembly } from './create-session-assembly';
import { readOptionCheck } from '../local/configuration/options-core';
import type { EngineServices } from '../engine-plugins';

const empty = createAssemblyConfig({});

export function createLiteAssembly(services: EngineServices, config = empty) {
  return createSessionAssembly(services, readAssemblyConfig, (options, capabilities) => readOptionCheck(options, {
    defaults: empty.registry,
    defaultConfigKey: empty.key,
    defaultLegacyKeys: empty.legacyKeys,
    readConfig: value => readAssemblyConfig(value),
    configKey: config => config.key,
    capabilities,
  }), name => config.registry.find(definition => definition.name === name));
}
