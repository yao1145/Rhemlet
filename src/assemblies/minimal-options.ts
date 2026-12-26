import { readOptionCheck, type LocalOptionCheck } from '../local/configuration/options-core';
import type { LocalParserCapabilities } from '../local/parsing/parser-capabilities';
import type { LocalCompileOptions } from '../local/types';
import { minimalPreset } from '../presets/minimal';
import type { LocalComponentDefinition, LocalConfig } from '../sdk/types';
import { createAssemblyConfig, readAssemblyConfig } from './config-core';
import { createSessionAssembly } from './create-session-assembly';
import { minimalServices } from './minimal-services';

let defaultMinimalConfig: LocalConfig | undefined;

export function getDefaultMinimalConfig(): LocalConfig {
  return defaultMinimalConfig ??= createAssemblyConfig({}, minimalPreset);
}

function getMinimalComponentDefinition(name: string, config?: LocalConfig): LocalComponentDefinition | undefined {
  const registry = config ? readAssemblyConfig(config).registry : minimalPreset.components;
  return registry.find((definition) => definition.name === name);
}

/** Validate minimal-profile compile options with the installed GFM/math capabilities. */
export function readMinimalCompileOptionsWithCapabilities(
  options: LocalCompileOptions | undefined,
  capabilities: LocalParserCapabilities,
): LocalOptionCheck {
  return readOptionCheck(options, {
    defaults: minimalPreset.components,
    preset: { id: minimalPreset.id, version: minimalPreset.version },
    defaultConfigKey: getDefaultMinimalConfig().key,
    defaultLegacyKeys: getDefaultMinimalConfig().legacyKeys,
    readConfig: (value) => readAssemblyConfig(value),
    configKey: (config) => readAssemblyConfig(config).key,
    capabilities,
  });
}

export const minimalAssembly = createSessionAssembly(
  minimalServices,
  readAssemblyConfig,
  readMinimalCompileOptionsWithCapabilities,
  getMinimalComponentDefinition,
);
