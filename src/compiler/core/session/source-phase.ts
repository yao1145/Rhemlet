import type { LocalCompileOptions, LocalCompileResult, LocalSourcePhase } from '../../../local/types';

export const readSourcePhase = (value: unknown): LocalSourcePhase | undefined =>
  value === 'streaming' || value === 'final' ? value : undefined;

/** An explicitly declared but unsupported phase must fail closed, never compile as final. */
export const invalidSourcePhaseResult = (): LocalCompileResult => ({
  ok: false,
  status: 'failed',
  diagnostics: [{
    code: 'local.options.invalid',
    message: 'Compile option sourcePhase must be "streaming" or "final".',
    severity: 'error', range: { start: 0, end: 0 }, line: 1, column: 1,
    messageKey: 'local.options.invalid.source-phase', phase: 'host', recoverable: false,
  }],
});

export function optionSourcePhase(options: LocalCompileOptions | undefined): LocalSourcePhase | undefined {
  try {
    return typeof options === 'object' && options !== null
      ? readSourcePhase((options as { sourcePhase?: unknown }).sourcePhase) : undefined;
  } catch {
    return undefined;
  }
}

export function withFinalStatus(result: LocalCompileResult, phase: LocalSourcePhase | undefined): LocalCompileResult {
  if (phase !== 'final') return result;
  return result.ok
    ? { ...result, status: Object.hasOwn(result, 'recoveries') && result.recoveries !== undefined ? 'recovered' : 'valid' }
    : { ...result, status: 'failed' };
}
