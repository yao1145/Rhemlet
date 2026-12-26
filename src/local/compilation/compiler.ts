import type { LocalCompileOptions, LocalCompileResult } from '../types';
import { plainCompiledData } from '../../compiler/core/publication/compiled-data';
import { compileObserved } from '../../compiler/core/semantics/document-compile';
import type { CompilerInvocation } from './backend';
import { compileOnce } from '../../compiler/dispatch/compiler';

let lastDefaultCompile: Extract<LocalCompileResult, { ok: true }> | undefined;

/** Compile to plain data that can cross a React Server Component boundary. */
export function compileLocal(source: string, options?: LocalCompileOptions, selection?: CompilerInvocation): LocalCompileResult {
  if (options === undefined && selection === undefined) {
    if (lastDefaultCompile?.document.source === source) return plainCompiledData(lastDefaultCompile);
    const compiled = compileOnce(source);
    lastDefaultCompile = compiled.ok ? compiled : undefined;
    return compiled.ok ? plainCompiledData(compiled) : compiled;
  }
  return compileObserved(options, mark => compileOnce(source, options, selection, mark));
}

export function compileLocalDocument(source: string, options?: LocalCompileOptions, selection?: CompilerInvocation): LocalCompileResult {
  return compileLocal(source, options, selection);
}
