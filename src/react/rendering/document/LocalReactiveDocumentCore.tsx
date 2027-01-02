import { LocalDocumentViewCore, type BaseConfigProps, type LocalReactiveDocumentProps } from './LocalDocumentViewCore';
import type {
  Diagnostic, LocalCompileOptions, LocalCompileResult, LocalDocument,
  LocalRuntime, LocalSnapshot, LocalSourcePhase, LocalValue,
} from '../../../local/types';
import { assertExtensionProps } from './view-render-context';
import type { SessionAssembly } from '../../../assemblies/session-assembly';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRuntimeWithRegistry, notifyLocalRuntime, updateLocalRuntime } from '../../../local/runtime/runtime-core';
import { cloneParameterValues, composeDiagnostics, diagnosticsSignature, parameterRecordsEqual, themesSignature } from './view-revision';
import type { CompilerSelection } from '../../../local/compilation/backend';
import { resolveLocalTheme } from '../../../themes/document-theme';
import { localize } from '../../localization';
import { formatLocalDiagnostic } from '../../../local/configuration/diagnostics';
import { readEmbedding } from '../../../local/configuration/embedding';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../../../contracts/limits';

const DEFAULT_NETWORK_SCOPE = Symbol('implicit document identity');
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type LocalReactiveDocumentCoreProps = LocalReactiveDocumentProps & BaseConfigProps & {
  readonly useBaseCompileConfig?: boolean;
  readonly assembly: SessionAssembly;
  readonly createSession: (selection?: CompilerSelection) => SharedCompileSession;
};

/** Optional incremental compile path returning shared node identities across edits. */
export interface SharedCompileSession {
  compileShared?(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase): LocalCompileResult;
  compile(source: string, options?: LocalCompileOptions, phase?: LocalSourcePhase): LocalCompileResult;
  dispose(): void;
}

const safeDispose = (target: { dispose(): void } | null | undefined) => { try { target?.dispose(); } catch { /* best-effort */ } };
const flushState = (runtime: LocalRuntime) => { try { runtime.services?.state.flush(); } catch { /* best-effort */ } };

export function LocalReactiveDocumentCore({
  source, assembly, createSession, compilerBackend, sourcePhase, onTransientDiagnostics, onDiagnostics,
  useBaseCompileConfig, documentId, randomSeed, componentState, componentStateStorage,
  componentStateWriteDelayMs, onComponentStateChange, initialParameters, onParametersChange,
  compileOptions, capabilityGrants, themes, mode = 'interactive', staticFirst = false, locale = 'en',
  colorScheme = 'auto', ...viewProps
}: LocalReactiveDocumentCoreProps) {
  const { reactConfig, hostData, hostRenderer, getBaseConfig, externalValues, onSourceNavigate, urlPolicy, imageResolver, trace } = viewProps;
  assertExtensionProps(reactConfig, { hostData, hostRenderer, themes });
  if (reactConfig !== undefined) {
    const optionConfig = compileOptions?.config;
    if (optionConfig !== undefined && optionConfig !== reactConfig.config) {
      let same = false;
      try { same = assembly.readConfig(optionConfig).key === reactConfig.config.key; } catch { same = false; }
      if (!same) throw new Error('reactConfig and compileOptions.config must be the same local config.');
    }
    if (compileOptions?.hostComponents !== undefined) {
      throw new Error('reactConfig cannot be combined with compileOptions.hostComponents.');
    }
  }
  const implicitConfig = reactConfig === undefined && useBaseCompileConfig ? getBaseConfig() : undefined;
  const injectDefaultConfig = implicitConfig !== undefined && compileOptions?.config === undefined && compileOptions?.hostComponents === undefined;
  const embeddingProfile = compileOptions?.embedding === undefined ? undefined : readEmbedding(compileOptions.embedding);
  const embeddingAllowsIslands = embeddingProfile === undefined
    || (embeddingProfile !== null && embeddingProfile.allowImages && embeddingProfile.expressions === 'evaluate');
  const autoHtmlIslands = compilerBackend !== 'v2' && !onSourceNavigate && !urlPolicy && !imageResolver && !trace
    && !staticFirst && sourcePhase !== 'streaming' && compileOptions?.sourcePhase !== 'streaming'
    && compileOptions?.htmlIslands !== false && embeddingAllowsIslands;
  const resolvedHtmlIslands = autoHtmlIslands
    ? (compileOptions?.htmlIslands === true || compileOptions?.htmlIslands === undefined
      ? { includeCodeBlocks: true, locale: (locale === 'zh' ? 'zh' : 'en') as 'en' | 'zh', staticMode: mode === 'static' }
      : compileOptions.htmlIslands)
    : undefined;
  const baseCompileOptions = reactConfig !== undefined
    ? { ...compileOptions, config: reactConfig.config }
    : injectDefaultConfig ? { ...compileOptions, config: implicitConfig.config } : compileOptions;
  const effectiveCompileOptions = resolvedHtmlIslands ? { ...baseCompileOptions, htmlIslands: resolvedHtmlIslands } : baseCompileOptions;
  const effectiveThemes = reactConfig?.themes ?? themes ?? implicitConfig?.themes;
  const islandsKey = resolvedHtmlIslands
    ? `:hi=${resolvedHtmlIslands.includeCodeBlocks !== false ? 1 : 0}${resolvedHtmlIslands.locale ?? 'en'}${resolvedHtmlIslands.staticMode ? 's' : 'i'}`
    : '';
  const optionsKey = `${compilerBackend ?? 'auto'}${islandsKey}:${assembly.compileKey(effectiveCompileOptions)}`;
  const runtimeKey = `${assembly.runtimeKey(effectiveCompileOptions)}|${documentId ?? ''}|${randomSeed ?? ''}`;
  const declaredPhase: unknown = sourcePhase ?? effectiveCompileOptions?.sourcePhase;
  const phase: LocalSourcePhase = declaredPhase === 'streaming' || declaredPhase === 'final'
    ? declaredPhase : declaredPhase === undefined ? 'final' : declaredPhase as LocalSourcePhase;
  const streaming = phase === 'streaming';
  const tolerant = streaming || (phase === 'final' && effectiveCompileOptions?.strict === false);

  const opts = {
    externalValues, documentId, randomSeed, componentState, componentStateStorage,
    componentStateWriteDelayMs, onComponentStateChange, initialParameters, onParametersChange,
    onDiagnostics, onTransientDiagnostics,
  };
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const initialDiagnosticsRef = useRef<Diagnostic[]>([]);
  const runtimeConfig = effectiveCompileOptions?.config;
  const runtimeLegacyConfigKeys = runtimeConfig?.legacyKeys.map(e => e.key) ?? [];
  const safeInit = (document: LocalDocument): LocalRuntime | null => {
    try {
      const o = optsRef.current;
      const configKey = runtimeConfig?.key ?? document.componentConfigKey;
      const created = createRuntimeWithRegistry(assembly.stockDefinition, document, {
        externalValues: o.externalValues, documentId: o.documentId, randomSeed: o.randomSeed, componentState: o.componentState,
        ...(o.componentStateStorage !== undefined && { componentStateStorage: o.componentStateStorage }),
        ...(o.componentStateWriteDelayMs !== undefined && { componentStateWriteDelayMs: o.componentStateWriteDelayMs }),
        ...(configKey !== undefined && { configKey }),
        ...(runtimeLegacyConfigKeys.length > 0 && { legacyConfigKeys: runtimeLegacyConfigKeys }),
      });
      initialDiagnosticsRef.current = o.initialParameters && Object.keys(o.initialParameters).length
        ? created.setParameters(cloneParameterValues(o.initialParameters)) : [];
      return created;
    } catch { return null; }
  };

  const compileSession = useRef<SharedCompileSession | null>(null);
  const sessionOptionsKey = useRef<string | null>(null);
  const retiredSessions = useRef<SharedCompileSession[]>([]);
  const compiled = useMemo(() => {
    const reuse = compileSession.current !== null && sessionOptionsKey.current === optionsKey;
    const session = reuse ? compileSession.current! : createSession({ backend: compilerBackend });
    const nextResult = typeof session.compileShared === 'function'
      ? session.compileShared(source, effectiveCompileOptions, phase)
      : session.compile(source, effectiveCompileOptions, phase);
    return { session, optionsKey, result: nextResult };
  }, [source, optionsKey, phase]);
  const result = compiled.result;

  const runtimeRef = useRef<LocalRuntime | null>(null);
  const runtimeOptionsKey = useRef<string | null>(null);
  const retiredRuntimes = useRef<LocalRuntime[]>([]);
  const pendingNotify = useRef(false);
  const failedInitResult = useRef<LocalCompileResult | null>(null);
  const [commitVersion, setCommitVersion] = useState(0);

  const runtimeSelection = useMemo(() => {
    if (!result.ok || failedInitResult.current === result) {
      return { runtime: null as LocalRuntime | null, document: null as LocalDocument | null, needsAdopt: false };
    }
    const nextDocument = result.document;
    const current = runtimeRef.current;
    if (current && runtimeOptionsKey.current === runtimeKey) {
      if (current.document === nextDocument) {
        return { runtime: current, document: nextDocument, needsAdopt: false };
      }
      return { runtime: current, document: current.document, needsAdopt: true };
    }
    return { runtime: safeInit(nextDocument), document: nextDocument, needsAdopt: false };
  }, [result, runtimeKey, commitVersion]);
  const runtime = runtimeSelection.runtime;
  const effectiveDocument = runtimeSelection.document;

  const mounted = useRef(0), lastTransientSignature = useRef(''), reportedTransient = useRef(false);
  const transientDiagnostics = result.transientDiagnostics ?? [];
  const transientSignature = transientDiagnostics.length ? diagnosticsSignature(transientDiagnostics) : '';
  useEffect(() => {
    if (transientSignature === lastTransientSignature.current) return;
    lastTransientSignature.current = transientSignature;
    if (!transientDiagnostics.length) {
      if (reportedTransient.current) { reportedTransient.current = false; optsRef.current.onTransientDiagnostics?.([]); }
      return;
    }
    reportedTransient.current = true;
    optsRef.current.onTransientDiagnostics?.(transientDiagnostics);
  }, [transientSignature]);

  const themesKey = themesSignature(effectiveThemes);
  const themeDiagnostics = useMemo(() => {
    if (!result.ok) return [] as Diagnostic[];
    try { return resolveLocalTheme(result.document.theme, effectiveThemes, result.document.themeRange, result.document.source).diagnostics; }
    catch { return [] as Diagnostic[]; }
  }, [result, themesKey]);

  const lastReport = useRef<string | null>(null);
  const emit = useCallback((diagnostics: Diagnostic[]) => {
    const signature = diagnosticsSignature(diagnostics);
    if (signature === lastReport.current) return;
    lastReport.current = signature;
    optsRef.current.onDiagnostics?.(diagnostics);
  }, []);
  const viewDiagnostics = useRef<Diagnostic[]>([]), stateDiagnostics = useRef<Diagnostic[]>([]);
  const flush = useCallback(() => {
    emit(composeDiagnostics(result.diagnostics, themeDiagnostics, initialDiagnosticsRef.current, viewDiagnostics.current, stateDiagnostics.current));
  }, [result, themeDiagnostics, emit]);
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useIsomorphicLayoutEffect(() => {
    if (!result.ok || !runtimeSelection.needsAdopt) return;
    const current = runtimeRef.current;
    if (!current || current !== runtimeSelection.runtime || current.document === result.document) return;
    let adopted = false;
    try {
      const update = updateLocalRuntime(current, result.document, { notify: false });
      adopted = update.ok;
      if (update.ok && update.changed) pendingNotify.current = true;
    } catch { adopted = false; }
    if (!adopted) {
      const replacement = safeInit(result.document);
      retiredRuntimes.current.push(current);
      runtimeRef.current = replacement;
      runtimeOptionsKey.current = replacement ? runtimeKey : null;
      if (!replacement) failedInitResult.current = result;
    }
    setCommitVersion(v => v + 1);
  }, [result, runtimeSelection, runtimeKey]);

  useEffect(() => {
    const sync = () => {
      const next = runtime?.services?.state.diagnostics() ?? [], prev = stateDiagnostics.current;
      if (next.length === prev.length && next.every((item, i) => item === prev[i])) return;
      stateDiagnostics.current = [...next];
      flushRef.current();
    };
    sync();
    const state = runtime?.services?.state;
    if (!state) return;
    return state.subscribe(sync);
  }, [runtime, result, flush]);
  useEffect(() => { viewDiagnostics.current = []; }, [result]);
  useEffect(() => { flush(); }, [flush]);
  const handleViewDiagnostics = useCallback((diagnostics: Diagnostic[]) => { viewDiagnostics.current = diagnostics; flushRef.current(); }, []);

  useEffect(() => {
    if (!runtime) return;
    flushRef.current();
    let active = true, last: Readonly<Record<string, LocalValue>>, unsubscribe: () => void;
    try {
      last = runtime.getParameters();
      unsubscribe = runtime.subscribe(() => {
        if (!active) return;
        let current: Readonly<Record<string, LocalValue>>, snapshot: LocalSnapshot;
        try { current = runtime.getParameters(); snapshot = runtime.snapshot(); } catch { return; }
        if (parameterRecordsEqual(last, current)) return;
        last = current;
        try { optsRef.current.onParametersChange?.(current, snapshot); } catch { /* host isolation */ }
      });
    } catch { return; }
    return () => { active = false; unsubscribe(); };
  }, [runtime]);

  useEffect(() => {
    mounted.current += 1;
    return () => {
      mounted.current -= 1;
      queueMicrotask(() => {
        if (mounted.current !== 0) return;
        const owned = runtimeRef.current;
        runtimeRef.current = runtimeOptionsKey.current = null;
        if (owned) { flushState(owned); safeDispose(owned); }
        for (const retired of retiredRuntimes.current.splice(0)) { flushState(retired); safeDispose(retired); }
        safeDispose(compileSession.current);
        compileSession.current = sessionOptionsKey.current = null;
        for (const retired of retiredSessions.current.splice(0)) safeDispose(retired);
      });
    };
  }, []);

  useEffect(() => {
    if (compileSession.current !== compiled.session) {
      if (compileSession.current) retiredSessions.current.push(compileSession.current);
      compileSession.current = compiled.session;
      sessionOptionsKey.current = compiled.optionsKey;
    }
    const disposeRetiredSession = (owned: SharedCompileSession) => queueMicrotask(() => {
      if (compileSession.current !== owned) safeDispose(owned);
    });
    for (const owned of retiredSessions.current.splice(0)) disposeRetiredSession(owned);

    if (!runtimeSelection.needsAdopt && runtimeRef.current !== runtimeSelection.runtime) {
      if (runtimeRef.current) retiredRuntimes.current.push(runtimeRef.current);
      runtimeRef.current = runtimeSelection.runtime;
      runtimeOptionsKey.current = runtimeSelection.runtime ? runtimeKey : null;
    }
    const disposeRetired = (owned: LocalRuntime) => queueMicrotask(() => {
      if (runtimeRef.current !== owned) { flushState(owned); safeDispose(owned); }
    });
    for (const owned of retiredRuntimes.current.splice(0)) disposeRetired(owned);
    if ((!result.ok || !runtime) && runtimeRef.current) {
      const owned = runtimeRef.current;
      runtimeRef.current = runtimeOptionsKey.current = null;
      disposeRetired(owned);
    }
    if (!runtimeSelection.needsAdopt && pendingNotify.current) {
      pendingNotify.current = false;
      if (runtimeRef.current) notifyLocalRuntime(runtimeRef.current);
    }
  });

  useEffect(() => {
    const services = runtime?.services;
    if (services && onComponentStateChange !== undefined) {
      return services.state.subscribe(() => optsRef.current.onComponentStateChange?.(services.state.snapshot()));
    }
  }, [runtime, onComponentStateChange]);

  useEffect(() => {
    const state = runtime?.services?.state;
    if (state === undefined) return;
    const onFlush = () => state.flush();
    const onVisibility = () => { if (document.visibilityState === 'hidden') onFlush(); };
    window.addEventListener('pagehide', onFlush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { window.removeEventListener('pagehide', onFlush); document.removeEventListener('visibilitychange', onVisibility); };
  }, [runtime]);

  if (!result.ok || !runtime || !effectiveDocument) {
    if (tolerant && !result.diagnostics.some(d => d.severity === 'error' && d.code.startsWith('local.version.'))) {
      return (
        <article className="md-document local-document local-static" data-render-mode="static">
          <pre className="local-fallback local-fallback-block" data-local-fallback="">
            {typeof source === 'string' ? source.slice(0, MAX_LOCAL_DOCUMENT_LENGTH) : ''}
          </pre>
        </article>
      );
    }
    return (
      <div className={`md-document local-document local-inactive${mode === 'static' ? ' local-static' : ''}`} data-render-mode={mode} role="alert">
        <p className="local-inactive-title">
          {result.ok
            ? localize(locale, 'Interactive initialization failed; preview is disabled.', '交互初始化失败，预览已停用。')
            : localize(locale, 'The document contains syntax errors; interactive preview is disabled.', '文档包含语法错误，交互预览已停用。')}
        </p>
        {result.diagnostics.length > 0 && (
          <ul className="local-inactive-list">
            {result.diagnostics.map((d, i) => (
              <li key={`${d.code}-${i}`}>
                {formatLocalDiagnostic(d, locale)}
                {localize(locale, ` (line ${d.line}, column ${d.column})`, `（第 ${d.line} 行，第 ${d.column} 列）`)}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const options = assembly.readOptions(effectiveCompileOptions);
  const grants = options.ok ? {
    enableCss: options.html.enableCss && (capabilityGrants?.enableCss ?? true) === true,
    enableJavaScript: options.html.enableJavaScript && (capabilityGrants?.enableJavaScript ?? true) === true,
    enableExtendedHtml: options.html.enableExtendedHtml && (capabilityGrants?.enableExtendedHtml ?? true) === true,
  } : undefined;
  return (
    <LocalDocumentViewCore
      {...viewProps}
      key={runtimeKey} document={effectiveDocument} runtime={runtime}
      trace={trace?.observer?.onTrace ? { ...trace, documentId: trace.documentId ?? documentId, sourcePhase: phase } : trace}
      capabilityGrants={grants} networkScope={documentId ?? DEFAULT_NETWORK_SCOPE}
      onDiagnostics={handleViewDiagnostics} locale={locale} colorScheme={colorScheme}
      themes={reactConfig === undefined ? effectiveThemes : undefined}
      mode={streaming ? 'static' : mode} recoverRenderErrors={tolerant} staticFirst={streaming ? false : staticFirst}
    />
  );
}
