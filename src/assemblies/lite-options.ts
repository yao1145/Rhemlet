import { createAssemblyConfig, readAssemblyConfig } from './config-core';
import { createSessionAssembly } from './session-assembly';
import { readOptionCheck } from '../local/configuration/options-core';
import { STANDARD_PARSER_CAPABILITIES } from '../local/parsing/parser-standard';

const empty = createAssemblyConfig({});

export const liteAssembly = createSessionAssembly(readAssemblyConfig, options => readOptionCheck(options, {
  defaults: empty.registry,
  defaultConfigKey: empty.key,
  readConfig: value => readAssemblyConfig(value),
  configKey: config => config.key,
  capabilities: STANDARD_PARSER_CAPABILITIES,
}), () => undefined);
