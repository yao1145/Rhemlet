import type { Diagnostic } from '../local/types';

/** Build a host-level diagnostic for payload, fetch and mount failures. */
export const standaloneDiagnostic = (code: string, message: string): Diagnostic => ({
  code,
  message,
  severity: 'error',
  range: { start: 0, end: 0 },
  line: 1,
  column: 1,
});

/** Human-readable text used inside thrown errors and the alert fallback. */
export function formatStandaloneDiagnostics(diagnostics: readonly Diagnostic[], limit = 8): string {
  const shown = diagnostics.slice(0, limit).map((item) => (
    `- [${item.code}] ${item.message} (line ${item.line}, column ${item.column})`
  ));
  if (diagnostics.length > shown.length) shown.push(`- ${diagnostics.length - shown.length} more diagnostic(s).`);
  return shown.join('\n');
}

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function tryRun(fn: (() => void) | undefined): void {
  if (!fn) return;
  try { fn(); } catch { /* Best-effort host/teardown action. */ }
}

export function dispatchStandaloneEvent(doc: Document, target: EventTarget, name: string, detail: unknown): void {
  const CustomEventCtor = doc.defaultView?.CustomEvent;
  if (typeof CustomEventCtor !== 'function') return;
  tryRun(() => target.dispatchEvent(new CustomEventCtor(name, { detail, bubbles: true, composed: true })));
}

/**
 * Thrown by `mount`/`prepareStandaloneDocument` before any content is mounted.
 */
export class ReactiveMDMountError extends Error {
  readonly diagnostics: Diagnostic[];

  constructor(message: string, diagnostics: Diagnostic[]) {
    const details = formatStandaloneDiagnostics(diagnostics);
    super(details ? `${message}\n${details}` : message);
    this.name = 'ReactiveMDMountError';
    this.diagnostics = diagnostics;
  }
}

/** Recover a diagnostic list from a caught value, keeping unknown errors readable. */
export function diagnosticsFromError(error: unknown, fallbackCode = 'standalone.mount'): Diagnostic[] {
  const diagnostics = error !== null && typeof error === 'object'
    ? (error as { diagnostics?: unknown }).diagnostics
    : undefined;
  return Array.isArray(diagnostics) && diagnostics.length > 0
    ? (diagnostics as Diagnostic[])
    : [standaloneDiagnostic(fallbackCode, errorText(error))];
}
