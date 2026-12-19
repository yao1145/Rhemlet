/** Host policy, not document syntax. Do not include this in IR/config hashes. */
export type CompilerBackend = 'auto' | 'v2' | 'v3';
export interface CompilerReport {
  /** Selected backend and the work done for this revision are distinct. */
  readonly backend: 'v2' | 'v3';
  readonly route: 'rust-blocks' | 'rust-hybrid' | 'rust-index' | 'js';
  readonly fallbackReason?: 'wasm-load' | 'wasm-init' | 'wasm-session';
  /** Syntax fallback does not imply a V2 backend switch. Offset is UTF-16. */
  readonly syntaxFallback?: { readonly reason: string; readonly offset: number };
  /** UTF-16 length delegated to the shared grammar in a hybrid revision. */
  readonly fallbackCodeUnits?: number;
}

export interface CompilerSelection {
  /** auto (default) and v3 try the bundled Wasm; v2 never instantiates it. */
  readonly backend?: CompilerBackend;
}

/** Single-pass APIs expose work without adding transport fields to the IR. */
export interface CompilerInvocation extends CompilerSelection {
  readonly onBackend?: (report: CompilerReport) => void;
}

export function reportBackend(selection: CompilerInvocation | undefined, report: CompilerReport): void {
  try { selection?.onBackend?.(report); } catch { /* Telemetry cannot affect the result. */ }
}

declare const __RMD_V3_WASM__: string;
let compiled: WebAssembly.Module | null | undefined;

function decodeCompilerBinary(source: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array as typeof Uint8Array & { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> };
  if (typeof bytes.fromBase64 === 'function') return bytes.fromBase64(source);
  // Node 22 predates Uint8Array.fromBase64. Buffer is a Uint8Array, so the
  // native decoder avoids an intermediate string and per-byte JavaScript.
  const host = globalThis as typeof globalThis & {
    Buffer?: { from(input: string, encoding: 'base64'): Uint8Array<ArrayBuffer>; isBuffer(value: unknown): boolean };
  };
  if (typeof host.Buffer?.from === 'function' && typeof host.Buffer?.isBuffer === 'function') {
    return host.Buffer.from(source, 'base64');
  }
  const binary = atob(source);
  const decoded = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) decoded[i] = binary.charCodeAt(i);
  return decoded;
}

/** Compiled code is reusable. Linear memory and parser state belong to one session. */
export function compilerModule(selection?: CompilerSelection): WebAssembly.Module | null {
  if (selection?.backend === 'v2') return null;
  if (compiled !== undefined) return compiled;
  try {
    compiled = new WebAssembly.Module(decodeCompilerBinary(__RMD_V3_WASM__));
  } catch {
    // WebAssembly, base64 decoding or dynamic code generation may be unavailable.
    compiled = null;
  }
  return compiled;
}
