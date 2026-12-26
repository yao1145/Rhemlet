import { decodeBase64 } from '../../contracts/base64';

/** Host policy, not document syntax; excluded from IR/config hashes. */
export type CompilerBackend = 'auto' | 'v2' | 'v3';
export interface CompilerReport {
  readonly backend: 'v2' | 'v3';
  readonly route: 'rust-blocks' | 'rust-hybrid' | 'rust-index' | 'js';
  readonly fallbackReason?: 'wasm-load' | 'wasm-init' | 'wasm-session';
  readonly syntaxFallback?: { readonly reason: string; readonly offset: number };
  readonly fallbackCodeUnits?: number;
}
export interface CompilerSelection { readonly backend?: CompilerBackend }
export interface CompilerInvocation extends CompilerSelection { readonly onBackend?: (report: CompilerReport) => void }

export function reportBackend(selection: CompilerInvocation | undefined, report: CompilerReport): void {
  try { selection?.onBackend?.(report); } catch { /* Telemetry cannot affect the result. */ }
}

declare const __RHM_V3_WASM__: string;
let compiled: WebAssembly.Module | null | undefined;

/** Compiled Wasm module is reusable; memory and parser state belong to one session. */
export function compilerModule(selection?: CompilerSelection): WebAssembly.Module | null {
  if (selection?.backend === 'v2') return null;
  if (compiled !== undefined) return compiled;
  try { compiled = new WebAssembly.Module(decodeBase64(__RHM_V3_WASM__)); }
  catch { compiled = null; }
  return compiled;
}
