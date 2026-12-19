import type { EngineServices } from '../engine-plugins';
import type { LocalParserCapabilities } from '../local/parsing/parser-capabilities';
import type { LocalOptionCheck } from '../local/configuration/options-core';
import type { LocalCompileOptions } from '../local/types';
import { compileOptionsKey, type SessionAssembly, type SemanticCapabilities } from './session-assembly';

/** The entry supplies its registry policy. All entries project services here. */
export function createSessionAssembly(
  services: EngineServices,
  readConfig: SessionAssembly['readConfig'],
  check: (options: LocalCompileOptions | undefined, parser: LocalParserCapabilities) => LocalOptionCheck,
  stockDefinition: SessionAssembly['stockDefinition'],
): SessionAssembly {
  const { math, html, gfm, planner } = services;
  const parser: LocalParserCapabilities = Object.freeze({
    ...(gfm && { markdownPlugins: Object.freeze([gfm.syntax]) }),
    ...(html && { html: html.parser }),
    ...(planner && { markdownStructure: planner.scan }),
  });
  const semantics: SemanticCapabilities = Object.freeze({
    display: math?.inspect, plotMath: math?.plotMath, htmlFragment: html?.inspect,
  });
  return Object.freeze({
    readConfig, readOptions: (options?: LocalCompileOptions) => check(options, parser),
    stockDefinition, semantics,
    compileKey: (options?: LocalCompileOptions) => compileOptionsKey(options, true, readConfig),
    runtimeKey: (options?: LocalCompileOptions) => compileOptionsKey(options, false, readConfig),
  });
}
