import type { EngineServices } from '../engine-plugins';
import { readCompilerOptions } from '../local/configuration/options-core';
import { readCompilerConfig } from '../sdk/compiler-config';
import type { LocalComponentDefinition } from '../sdk/types';
import { createSessionAssembly } from './create-session-assembly';

/** Compatibility entries accept semantic configurations without loading theme CSS. */
export function createCompilerAssembly(services: EngineServices, defaults: readonly LocalComponentDefinition[] = []) {
  return createSessionAssembly(
    services,
    value => readCompilerConfig(value, defaults),
    (options, parser) => readCompilerOptions(options, defaults, parser),
    name => defaults.find(definition => definition.name === name),
  );
}
