import { createAssemblyConfig, readAssemblyConfig } from './config-core';
import { createSessionAssembly, type SemanticCapabilities } from './session-assembly';
import { readOptionCheck } from '../local/configuration/options-core';
import type { LocalParserCapabilities } from '../local/parsing/parser-capabilities';

const empty = createAssemblyConfig({});

export function createLiteAssembly(capabilities: LocalParserCapabilities, semantics: SemanticCapabilities) {
  return createSessionAssembly(readAssemblyConfig, options => readOptionCheck(options, {
    defaults: empty.registry,
    defaultConfigKey: empty.key,
    readConfig: value => readAssemblyConfig(value),
    configKey: config => config.key,
    capabilities,
  }), () => undefined, semantics);
}
