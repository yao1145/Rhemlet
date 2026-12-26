import type { LocalCompileOptions, LocalCompileResult } from '../../local/types';
import { macroSyntax } from '../core/syntax/authored-syntax';
import type { AuthorAnalysis } from '../../local/source/authoring';
import { analyzeCheckedSource } from '../../local/source/authoring-analysis';
import type { SessionAssembly } from '../../local/configuration/session-assembly';

const emptyAnalysis = (): AuthorAnalysis => ({ tokens: [], bindings: [], diagnostics: [] });

export function analyzeWorkerResult(
  assembly: SessionAssembly, source: string, options: LocalCompileOptions | undefined, result: LocalCompileResult,
  analyzeSource?: typeof import('../../local/source/authoring').analyzeLocalSource,
): AuthorAnalysis {
  if (result.ok && result.document.source !== source) return emptyAnalysis();
  if (!result.ok && result.diagnostics.some((d) => d.code.startsWith('local.budget') || d.code.startsWith('local.options.'))) {
    return emptyAnalysis();
  }
  try {
    const document = result.ok ? result.document : undefined;
    const syntax = document?.source === source ? macroSyntax(document) : undefined;
    if (!syntax && analyzeSource) return analyzeSource(source, options, { document, diagnostics: false });
    const check = assembly.readOptions(options);
    return check.ok ? analyzeCheckedSource(source, check, { document }, [], syntax) : emptyAnalysis();
  } catch {
    return emptyAnalysis();
  }
}
