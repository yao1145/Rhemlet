import { inspectLocalMathDisplay } from '../local/evaluation/math/display';
import { sanitizeLocalHtmlFragment } from '../local/html/html';
import { readLocalConfig } from './default-config';
import { getLocalComponentDefinition } from './default-registry';
import { createSessionAssembly } from './session-assembly';
import { readLocalCompileOptionsWithCapabilities } from './default-option-check';
import { STANDARD_PARSER_CAPABILITIES } from '../local/parsing/parser-standard';
import type { LocalOptionCheck } from '../local/configuration/options-core';
import type { LocalCompileOptions } from '../local/types';

export { LOCAL_HTML_FLAGS, LOCAL_RECOVERY_STRATEGY_VERSION } from '../local/configuration/options-core';
export type { LocalHtmlFlag, LocalOptionCheck } from '../local/configuration/options-core';

export function readLocalCompileOptions(options: LocalCompileOptions | undefined): LocalOptionCheck {
  return readLocalCompileOptionsWithCapabilities(options, STANDARD_PARSER_CAPABILITIES);
}

export const standardAssembly = createSessionAssembly(readLocalConfig, readLocalCompileOptions, getLocalComponentDefinition, {
  display: inspectLocalMathDisplay,
  htmlFragment: sanitizeLocalHtmlFragment,
});
export const localCompileOptionsKey = standardAssembly.compileKey;
export const localRuntimeOptionsKey = standardAssembly.runtimeKey;
