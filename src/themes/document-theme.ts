import type { Diagnostic, SourceRange } from '../local/types';
import { diagnosticEnglish, localDiagnosticDetails, type LocalDiagnosticDetails } from '../local/configuration/diagnostics';

/** Versioned theme contract; documents carry only a theme name, never CSS or URLs. */
export const LOCAL_THEME_PROTOCOL = 'reactive-md-theme-1' as const;

export type LocalColorScheme = 'light' | 'dark' | 'auto';

export interface LocalThemeDefinition {
  readonly name: string;
  readonly protocol: typeof LOCAL_THEME_PROTOCOL;
  readonly colorSchemes: readonly ('light' | 'dark')[];
}

/** Built-in theme supplied by the package, so old documents keep working. */
export const DEFAULT_LOCAL_THEME: LocalThemeDefinition = Object.freeze({
  name: 'default',
  protocol: LOCAL_THEME_PROTOCOL,
  colorSchemes: Object.freeze(['light', 'dark'] as const),
});

export interface LocalThemeResolution {
  name: string;
  diagnostics: Diagnostic[];
}

const THEME_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MAX_THEME_NAME_LENGTH = 64;

/** Bounded, URL-free theme identifier used by documents and host manifests. */
export function isLocalThemeName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_THEME_NAME_LENGTH && THEME_NAME.test(value);
}

function clampRange(range: SourceRange | undefined, source: string | undefined): SourceRange {
  const limit = typeof source === 'string' ? source.length : Number.POSITIVE_INFINITY;
  if (!range || !Number.isFinite(range.start) || !Number.isFinite(range.end)) return { start: 0, end: 0 };
  const start = Math.max(0, Math.min(limit, Math.floor(range.start)));
  return { start, end: Math.max(start, Math.min(limit, Math.floor(range.end))) };
}

function positionOf(source: string | undefined, start: number): { line: number; column: number } {
  if (typeof source !== 'string' || !source) return { line: 1, column: 1 };
  const prefix = source.slice(0, Math.min(start, source.length));
  const lastNewline = prefix.lastIndexOf('\n');
  let line = 1;
  for (let i = 0; i < prefix.length; i += 1) if (prefix[i] === '\n') line += 1;
  return { line, column: prefix.length - lastNewline };
}

function themeDiagnostic(
  code: string,
  detail: LocalDiagnosticDetails,
  range: SourceRange | undefined,
  source: string | undefined,
): Diagnostic {
  const safe = clampRange(range, source);
  const { line, column } = positionOf(source, safe.start);
  return {
    code,
    message: diagnosticEnglish(detail),
    severity: 'warning',
    range: safe,
    line,
    column,
    messageKey: detail.key,
    ...(detail.params ? { params: detail.params } : {}),
  };
}

/**
 * Pure validation step resolving a document theme against a host manifest.
 * Malformed selections or manifests degrade to `default` with a warning without throwing.
 */
export function resolveLocalTheme(
  requested?: string,
  themes?: readonly LocalThemeDefinition[],
  range?: SourceRange,
  source?: string,
): LocalThemeResolution {
  const fail = (code: string, key: string, params?: Record<string, string | number>): LocalThemeResolution => ({
    name: DEFAULT_LOCAL_THEME.name,
    diagnostics: [themeDiagnostic(code, localDiagnosticDetails(key, params), range, source)],
  });

  if (requested === undefined || requested === null || requested === '') {
    return { name: DEFAULT_LOCAL_THEME.name, diagnostics: [] };
  }
  if (!isLocalThemeName(requested)) {
    return fail('local.theme.name', 'local.theme.name', { name: String(requested), limit: MAX_THEME_NAME_LENGTH });
  }
  if (requested === DEFAULT_LOCAL_THEME.name) {
    return { name: DEFAULT_LOCAL_THEME.name, diagnostics: [] };
  }
  if (!Array.isArray(themes)) {
    return fail('local.theme.missing', 'local.theme.missing', { name: requested });
  }

  let matches = 0;
  let selected: unknown = null;
  try {
    for (const entry of themes as readonly unknown[]) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as { name?: unknown }).name === requested) {
        matches += 1;
        selected = entry;
      }
    }
  } catch {
    return fail('local.theme.manifest', 'local.theme.manifest.unreadable');
  }

  if (matches === 0) return fail('local.theme.missing', 'local.theme.missing', { name: requested });
  if (matches > 1) return fail('local.theme.duplicate', 'local.theme.duplicate', { name: requested });

  try {
    const entry = selected as Partial<LocalThemeDefinition> | null;
    if (!entry || typeof entry !== 'object') {
      return fail('local.theme.manifest', 'local.theme.manifest.definition', { name: requested });
    }
    if (entry.protocol !== LOCAL_THEME_PROTOCOL) {
      return fail('local.theme.protocol', 'local.theme.protocol', { name: requested, protocol: LOCAL_THEME_PROTOCOL });
    }
    const schemes = (entry as { colorSchemes?: unknown }).colorSchemes;
    if (!Array.isArray(schemes) || !schemes.includes('light') || !schemes.includes('dark')) {
      return fail('local.theme.modes', 'local.theme.modes', { name: requested });
    }
  } catch {
    return fail('local.theme.manifest', 'local.theme.manifest.selected', { name: requested });
  }

  return { name: requested, diagnostics: [] };
}
