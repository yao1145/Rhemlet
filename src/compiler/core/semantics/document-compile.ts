import { standardAssembly } from '../../../assemblies/default-options';
import type { LocalCompileOptions, LocalCompileResult, SourceRange } from '../../../local/types';
import { plainCompiledData } from '../publication/compiled-data';
import { compileLocalInternal, compileObserved, compileTracked, type LocalCompilerServices } from './tracked';

export { compileObserved, type LocalCompilerServices } from './tracked';

export function compileLocalTracked(
  source: string, options?: LocalCompileOptions, services?: LocalCompilerServices,
  literalRanges?: readonly SourceRange[], collectPerformance = false,
): ReturnType<typeof compileTracked> {
  return compileTracked(standardAssembly, source, options, services, literalRanges, collectPerformance);
}

/**
 * Authoring diagnostics already depend on document-wide syntax. Keep that
 * narrow entry free of editor checkpoint/session dependencies.
 */
export function compileDocumentForAnalysis(source: string, options?: LocalCompileOptions): LocalCompileResult {
  return compileObserved(options, mark => plainCompiledData(
    compileLocalInternal(standardAssembly, source, options, undefined, undefined, mark),
  ));
}
