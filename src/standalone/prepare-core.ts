import type { StandaloneServices } from './services';
import { createLocalStateFile, parseLocalState, type LocalStateFile } from '../local/runtime/state-core';
import { LOCAL_SYNTAX_VERSION, type Diagnostic, type LocalCompileOptions, type LocalDocument, type LocalValue } from '../local/types';
import { resolveStateBaseline } from '../local/runtime/state-baseline';
import { compileLegacyHtmlLocal } from '../compiler/core/semantics/compiler-core';
import { ReactiveMDMountError, standaloneDiagnostic } from './diagnostics';

export interface PreparedStandaloneDocument {
  document: LocalDocument;
  precompiled?: true;
  /** Joint state to apply before first render, with private Reset defaults intact. */
  restoredValues?: Readonly<Record<string, LocalValue>>;
  /** Compiler diagnostics, including errors retained for native source fallback. */
  diagnostics: Diagnostic[];
}

function mountError(detail: string, diagnostics: Diagnostic[]): never {
  throw new ReactiveMDMountError(`Cannot mount a Reactive MD document: ${detail}`, diagnostics);
}

/**
 * Compile the source once and rebase any exported state through
 * `resolveLocalStateBaseline`. Invalid ReactiveMD source, host options or state
 * throw before mounting; native HTML compile failures become literal fallbacks.
 */
export function prepareWithServices(
  services: StandaloneServices,
  source: string,
  state?: LocalStateFile | string,
  theme?: string,
  compileOptions?: LocalCompileOptions,
  beforeState?: (document: LocalDocument) => void,
  legacyPayload = false,
  macroState?: unknown,
  offlineIr?: string,
): PreparedStandaloneDocument {
  if (typeof source !== 'string') {
    mountError('source must be a string.', [standaloneDiagnostic('standalone.source', 'source must be a string.')]);
  }

  const effectiveOptions = legacyPayload && compileOptions?.enableCss === undefined
    ? { ...compileOptions, enableCss: false }
    : compileOptions;
  const options = services.assembly.readOptions(effectiveOptions);
  const legacyHtml = !!services.views.html && legacyPayload && options.ok
    && (options.html.enableCss || options.html.enableJavaScript || options.html.enableExtendedHtml);
  const restored = !legacyPayload && options.ok ? services.readOfflineIr?.(offlineIr, source, effectiveOptions) : undefined;
  const compiled = legacyHtml
    ? compileLegacyHtmlLocal(source, options, services.views.html!.document)
    : restored ?? services.compile(source, effectiveOptions);

  let document: LocalDocument;
  if (!compiled.ok) {
    if (!legacyHtml) mountError('the source contains syntax errors.', compiled.diagnostics);
    // Keep the failed compile's diagnostics while displaying literal source.
    document = {
      syntax: 'local',
      syntaxVersion: LOCAL_SYNTAX_VERSION,
      source,
      html: options.html,
      initialState: {},
      bindings: {},
      nodes: [{ type: 'fallback', id: 'local-0', range: { start: 0, end: source.length }, value: source }],
    };
  } else {
    document = compiled.document;
  }

  beforeState?.(document);
  let restoredValues: PreparedStandaloneDocument['restoredValues'];
  if (state !== undefined || macroState !== undefined) {
    const parsed = parseLocalState(state ?? createLocalStateFile(document, document.initialState));
    if (!parsed.ok) mountError('the state payload is invalid.', parsed.diagnostics);
    const baseline = resolveStateBaseline(services.createRuntime, document, parsed.file, macroState);
    if (!baseline.ok) mountError('the state does not match this source.', baseline.diagnostics);
    document = baseline.baseline.document;
    if (macroState !== undefined) restoredValues = baseline.baseline.state;
  }

  if (typeof theme === 'string' && theme.trim().length > 0) {
    document = { ...document, theme: theme.trim(), themeRange: undefined };
  }

  return {
    document,
    ...(restored ? { precompiled: true } : {}),
    ...(restoredValues ? { restoredValues } : {}),
    diagnostics: compiled.diagnostics.slice(),
  };
}
