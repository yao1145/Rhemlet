import { isAbsolute, relative, sep } from 'node:path';
import type { Diagnostic } from '../local/types';
import { localCodeUnitPrefix } from '../local/source/source-context';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const normalizePath = (file: string): string => file.replaceAll('\\', '/');
export const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
export const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort(compareCodeUnits);
export const posixRelative = (root: string, file: string): string => relative(root, file).split(sep).join('/');

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Build-side diagnostics use the same shape as compile and export diagnostics. */
export function buildDiagnostic(
  code: string,
  message: string,
  structured?: Readonly<Record<string, string | number | boolean>>,
): Diagnostic {
  const resource = structured && Object.hasOwn(structured, 'budget');
  return {
    code,
    message,
    severity: 'error',
    ...(resource
      ? { phase: 'resource' as const, recoverable: false, messageKey: 'local.resource.budget', details: structured }
      : { phase: 'host' as const, recoverable: false }),
    range: { start: 0, end: 0 },
    line: 1,
    column: 1,
  };
}

/** Thrown by the Node build adapter; carries every preflight/build diagnostic. */
export class LocalBuildError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(message: string, diagnostics: readonly Diagnostic[] = []) {
    const summary = diagnostics
      .slice(0, 12)
      .map((item) => `[${item.code}] ${item.message.length > 400 ? `${localCodeUnitPrefix(item.message, 400)}…` : item.message}`)
      .join('\n');
    super(diagnostics.length === 0 ? message : `${message}\n${summary}`);
    this.name = 'LocalBuildError';
    this.diagnostics = Object.freeze(diagnostics.slice());
  }
}
