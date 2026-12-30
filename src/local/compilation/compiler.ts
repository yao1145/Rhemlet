import type { LocalCompileOptions, LocalCompileResult } from '../types';
import { plainCompiledData } from '../../compiler/core/publication/compiled-data';
import { compileObserved, standardCompileCacheKey } from '../../compiler/core/semantics/document-compile';
import type { CompilerInvocation } from './backend';
import { compileOnce } from '../../compiler/dispatch/compiler';

let lastCompile: { key: string; source: string; result: Extract<LocalCompileResult, { ok: true }> } | undefined;

/** Compile to plain data that can cross a React Server Component boundary. */
export function compileLocal(source: string, options?: LocalCompileOptions, selection?: CompilerInvocation): LocalCompileResult {
  if (selection === undefined) {
    const key = standardCompileCacheKey(options);
    if (key !== undefined) {
      if (lastCompile && lastCompile.key === key && lastCompile.source === source) {
        return plainCompiledData(lastCompile.result);
      }
      const compiled = compileOnce(source, options);
      lastCompile = compiled.ok ? { key, source, result: compiled } : undefined;
      return compiled.ok ? plainCompiledData(compiled) : compiled;
    }
  }
  return compileObserved(options, mark => compileOnce(source, options, selection, mark));
}

export function compileLocalDocument(source: string, options?: LocalCompileOptions, selection?: CompilerInvocation): LocalCompileResult {
  return compileLocal(source, options, selection);
}
