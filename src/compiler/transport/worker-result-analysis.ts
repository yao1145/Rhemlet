import type { LocalCompileOptions, LocalCompileResult } from '../../local/types';
import { macroSyntax } from '../core/syntax/authored-syntax';
import type { AuthorAnalysis } from '../../local/source/authoring';
import { analyzeCheckedSource } from '../../local/source/authoring-analysis';
import type { SessionAssembly } from '../../local/configuration/session-assembly';

// Budget failures must never start another parse. Successful documents carry
// the exact source and nodes already produced by this compile.
export function analyzeWorkerResult(
  assembly: SessionAssembly, source: string, options: LocalCompileOptions | undefined, result: LocalCompileResult,
  analyzeSource?: typeof import('../../local/source/authoring').analyzeLocalSource,
): AuthorAnalysis {
  const empty:AuthorAnalysis={ tokens: [], bindings: [], diagnostics: [] };
  if (result.ok && result.document.source !== source) return empty;
  if (!result.ok && result.diagnostics.some(d=>d.code.startsWith('local.budget') || d.code.startsWith('local.options.'))) return empty;
  // A temporarily unknown binding must not blank the whole editor. Recover
  // syntax on this worker with the same limits, without another semantic compile.
  try {
    const document = result.ok ? result.document : undefined;
    const syntax = document?.source === source ? macroSyntax(document) : undefined;
    if (!syntax && analyzeSource) return analyzeSource(source, options, { document, diagnostics: false });
    const check = assembly.readOptions(options);
    if (!check.ok) return empty;
    return analyzeCheckedSource(source, check, { document }, [], syntax);
  }
  catch { return { tokens: [], bindings: [], diagnostics: [] }; }
}
