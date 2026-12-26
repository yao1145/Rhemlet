import { useProgressiveRoots } from './use-progressive-roots';
import type {
  Diagnostic, LocalCompileOptions, LocalDocument, LocalHtmlOptions, LocalHtmlPolicy,
  LocalNode, LocalRuntime, LocalSnapshot, LocalSourcePhase, LocalValue,
} from '../../../local/types';
import { activeLocalFontAliases, LOCAL_TEXT_COMPONENT_ID, localTextFontChoices } from '../../../contracts/font-aliases';
import { MathDisplayContext } from '../math-view-core';
import { LocalFontAliasesContext } from '../../font-aliases';
import { createNetworkSession, unavailableNetwork, type NetworkConfig, type NetworkSession } from '../../../runtime-services/network';
import { defaultLocalize, localize, LocalLocaleProvider, type Localize, type LocalLocale } from '../../localization';
import { DEFAULT_LOCAL_THEME, resolveLocalTheme, type LocalColorScheme, type LocalThemeDefinition } from '../../../themes/document-theme';
import type { LocalHostData, LocalHostRenderer, LocalRenderMode, LocalSourceTarget } from '../render-types';
import { localReactExtensionRenderer, validateLocalReactExtensions, type LocalReactConfig } from '../../sdk-core';
import type { LocalComponentStateDocument, LocalComponentStateStorage } from '../../../runtime-services/component-state';
import { textProblem as componentTextProblem } from '../../field-validation';
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type MouseEvent as ReactMouseEvent, type ReactNode,
} from 'react';
import type { RMDViewServices } from '../../../engine-plugins';
import { intersectCapabilityPolicy } from '../../../local/configuration/capability-policy';
import { DEFAULT_MAX_LOCAL_SYNTAX_NODES, MAX_LOCAL_DIAGNOSTICS } from '../../../contracts/limits';
import { assertExtensionProps, LocalViewContext, type RenderEnv } from './view-render-context';
import { beginLocalComponentRender, isConditionalBranch } from '../../component-api';
import {
  composeDiagnostics, diagnosticsSignature, projectDocumentStructure, sameAnchorProjection,
  sameFootnoteProjection, themesSignature, useDependencyIndex, useProjectedMemo,
  validationDiagnosticKey, validationProjectionKey,
} from './view-revision';
import { createHeadingAnchors } from '../../../local/parsing/heading-anchors';
import { useHeadingLookup } from './heading-lookup';
import { createRangeReuse, refreshTranslatedLocations, syncSourceRange } from './range-reuse';
import { hasRangeShift, sameRangeIdentity } from '../../../local/compilation/range-identity';
import { collectLocalFootnotes, type LocalFootnoteIndex } from '../../../local/parsing/footnotes';
import { bindLocalNetworkExternals, localRuntimeNode, localRuntimeResetRevision } from '../../../local/runtime/runtime-core';
import type { LocalComponentDefinition } from '../../../sdk/types';
import { readAssemblyConfig, validateDocumentConfig } from '../../../assemblies/config-core';
import { validateLocalComponentContracts } from '../../../export/contract-check';
import { useResolvedColorScheme } from './use-color-scheme';
import { useStableValidation } from './validation-state';
import { EndnotesView, renderNodes, useDocumentRootBlocks } from './render-nodes';
import { controlRevisionIdentity, isControlRevision, sameControlRevision } from '../../../local/compilation/control-revision';
import { presentationRevision } from '../../../local/compilation/presentation-revision';
import { createLocalBlockSubscriptions } from './view-subscriptions';
import { useAuthorScript } from './use-author-script';
import { scopeAuthorStyles } from '../../../local/css/author-css';
import { RenderLifecycle } from '../../render-lifecycle';
import type { LocalReactTraceContext } from '../../component-loader';
import { OverflowTextTooltip } from '../../overflow-text-tooltip';
import type { RegisterRenderIssue } from './render-issue';

/** Host-owned URL allowlist run after protocol validation; throwing denies the URL. */
export type LocalUrlPolicy = (url: string, kind: 'image' | 'link') => boolean;

/** Trusted image URL mapping applied after protocol and policy validation. */
export type LocalImageResolver = (url: string) => string | null;

interface SharedDocumentProps {
  stableComponentKeys?: boolean;
  progressive?: boolean;
  trace?: LocalReactTraceContext;
  capabilityGrants?: LocalHtmlOptions;
  allowedFrameOrigins?: readonly string[];
  network?: NetworkConfig;
  onDiagnostics?: (diagnostics: Diagnostic[]) => void;
  urlPolicy?: LocalUrlPolicy;
  locale?: LocalLocale;
  themes?: readonly LocalThemeDefinition[];
  colorScheme?: LocalColorScheme;
  mode?: LocalRenderMode;
  staticFirst?: boolean;
  imageResolver?: LocalImageResolver;
  hostData?: LocalHostData;
  hostRenderer?: LocalHostRenderer;
  reactConfig?: LocalReactConfig;
  externalValues?: Readonly<Record<string, LocalValue>>;
  onSourceNavigate?: (target: LocalSourceTarget) => void;
}

export interface LocalDocumentViewProps extends SharedDocumentProps {
  document: LocalDocument;
  runtime: LocalRuntime;
  recoverRenderErrors?: boolean;
  authorScriptPaused?: boolean;
  inlineImageBlobs?: boolean;
}

export interface LocalReactiveDocumentProps extends SharedDocumentProps {
  source: string;
  compilerBackend?: import('../../../local/compilation/backend').CompilerBackend;
  sourcePhase?: LocalSourcePhase;
  onTransientDiagnostics?: (diagnostics: Diagnostic[]) => void;
  documentId?: string;
  randomSeed?: number;
  componentState?: unknown;
  componentStateStorage?: LocalComponentStateStorage;
  componentStateWriteDelayMs?: number;
  onComponentStateChange?: (state: LocalComponentStateDocument) => void;
  initialParameters?: Readonly<Record<string, LocalValue>>;
  onParametersChange?: (parameters: Readonly<Record<string, LocalValue>>, snapshot: LocalSnapshot) => void;
  compileOptions?: LocalCompileOptions;
}

export type BaseConfigProps = { readonly getBaseConfig: () => LocalReactConfig; readonly views: RMDViewServices };
type LocalDocumentViewCoreProps = LocalDocumentViewProps & BaseConfigProps & { readonly networkScope?: string | symbol };

const EMPTY_SNAPSHOT: LocalSnapshot = { revision: 0, state: {} };
const EMPTY_FOOTNOTES: LocalFootnoteIndex = { entries: [], siteFor: () => undefined };
const INTERACTIVE_TARGET = 'input, textarea, select, button, a, summary, [contenteditable="true"], [role="button"], [role="listbox"], [role="option"], [role="menu"], [role="dialog"]';

export function textProblem(value: string, options: Parameters<typeof componentTextProblem>[1], t: Localize = defaultLocalize): string | null {
  return componentTextProblem(value, options, t);
}

export function LocalHtmlSourceFallback({ source, mode }: { source: string; mode: LocalRenderMode }) {
  return (
    <article className={`md-document local-document${mode === 'static' ? ' local-static' : ''}`}
      data-source-mode="html" data-render-mode={mode} data-html-fallback="document">
      <pre className="local-fallback local-fallback-block" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{source}</pre>
    </article>
  );
}

function useRenderedMode(mode: LocalRenderMode, staticFirst: boolean): LocalRenderMode {
  const [settled, setSettled] = useState(!staticFirst);
  useEffect(() => { if (staticFirst) setSettled(true); }, [staticFirst]);
  return mode === 'interactive' && staticFirst && !settled ? 'static' : mode;
}

function useEffectivePolicy(base: LocalHtmlPolicy | undefined, grants: LocalHtmlOptions | undefined, renderedMode: LocalRenderMode) {
  const { enableCss, enableJavaScript, enableExtendedHtml } = intersectCapabilityPolicy(base, grants);
  const js = renderedMode === 'interactive' && enableJavaScript;
  return useMemo(() => ({ enableCss, enableJavaScript: js, enableExtendedHtml }), [enableCss, js, enableExtendedHtml]);
}

function useReportedDiagnostics(diagnostics: Diagnostic[], report: (items: Diagnostic[]) => void) {
  const previous = useRef('');
  useEffect(() => {
    const signature = diagnosticsSignature(diagnostics);
    if (signature === previous.current) return;
    const hadPrevious = previous.current !== '';
    previous.current = signature;
    if (diagnostics.length > 0 || hadPrevious) report(diagnostics);
  }, [diagnostics, report]);
}

function useViewDiagnostics(
  onDiagnostics: ((diagnostics: Diagnostic[]) => void) | undefined,
  document: LocalDocument,
  renderedMode: LocalRenderMode,
) {
  const reportRef = useRef(onDiagnostics);
  reportRef.current = onDiagnostics;
  const viewDiagnostics = useRef<Diagnostic[]>([]);
  const renderIssues = useRef(new Map<symbol, Diagnostic>());
  const queued = useRef(false), active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const publish = useCallback(() => {
    reportRef.current?.(renderIssues.current.size
      ? composeDiagnostics(viewDiagnostics.current, [...renderIssues.current.values()])
      : viewDiagnostics.current);
  }, []);
  const report = useCallback((diagnostics: Diagnostic[]) => { viewDiagnostics.current = diagnostics; publish(); }, [publish]);
  const queue = useCallback(() => {
    if (queued.current) return;
    queued.current = true;
    queueMicrotask(() => { queued.current = false; if (active.current) publish(); });
  }, [publish]);
  const registerRenderIssue = useCallback<RegisterRenderIssue>((diagnostic) => {
    if (renderIssues.current.size >= MAX_LOCAL_DIAGNOSTICS) return () => {};
    const key = Symbol();
    renderIssues.current.set(key, diagnostic);
    queue();
    return () => { renderIssues.current.delete(key); queue(); };
  }, [queue]);
  useEffect(() => { if (renderIssues.current.size) queue(); }, [document, renderedMode, queue]);
  return { report, registerRenderIssue };
}

function LocalDocumentViewHtml({ views, document, capabilityGrants, mode = 'interactive', staticFirst = false, locale = 'en', onDiagnostics }: LocalDocumentViewCoreProps) {
  const renderedMode = useRenderedMode(mode, staticFirst);
  const policy = useEffectivePolicy(document.html, capabilityGrants, renderedMode);
  const sourceFallback = !views.html || (document.nodes.length === 1 && document.nodes[0].type === 'fallback');
  const result = useMemo(
    () => sourceFallback || !views.html
      ? { markup: '', diagnostics: [] }
      : views.html.document(document.source, policy, Math.max(DEFAULT_MAX_LOCAL_SYNTAX_NODES, document.source.length * 2 + 10)),
    [document.source, policy, sourceFallback, views.html],
  );
  const report = useRef(onDiagnostics);
  report.current = onDiagnostics;
  useEffect(() => { if (!sourceFallback) report.current?.(result.diagnostics); }, [result, sourceFallback]);
  if (sourceFallback || result.diagnostics.some(item => item.severity === 'error')) {
    return <LocalHtmlSourceFallback source={document.source} mode={renderedMode} />;
  }
  return (
    <article className={`md-document local-document reactive-md-native-document${renderedMode === 'static' ? ' local-static' : ''}`}
      data-source-mode="html" data-render-mode={renderedMode} data-rmd-snapshot-css={policy.enableCss ? '' : undefined}>
      <iframe
        key={`${Number(policy.enableCss)}${Number(policy.enableJavaScript)}${Number(policy.enableExtendedHtml)}:${document.source}`}
        className="reactive-md-native-frame" title={localize(locale, 'HTML document', 'HTML 文档')}
        sandbox={views.html?.sandbox(policy)} referrerPolicy="no-referrer" srcDoc={result.markup}
        style={{ display: 'block', width: '100%', minHeight: '60vh', border: 0, background: '#fff', colorScheme: 'light' }}
      />
    </article>
  );
}

/** Keeps HTML and local render paths in separate components to preserve hook ordering. */
export function LocalDocumentViewCore(props: LocalDocumentViewCoreProps) {
  assertExtensionProps(props.reactConfig, props);
  beginLocalComponentRender(props.runtime);
  return props.document.html && props.document.nodes.length === 1
    && (props.document.nodes[0].type === 'htmlDocument' || props.document.nodes[0].type === 'fallback')
    ? <LocalDocumentViewHtml {...props} />
    : <MathDisplayContext.Provider value={props.views.math}><LocalDocumentViewLocal {...props} /></MathDisplayContext.Provider>;
}

function LocalDocumentViewLocal({
  views, document, runtime, stableComponentKeys, progressive, trace, capabilityGrants, authorScriptPaused = false,
  allowedFrameOrigins, network, networkScope, onDiagnostics, urlPolicy, locale = 'en', themes, colorScheme = 'auto',
  mode = 'interactive', staticFirst = false, recoverRenderErrors = false, imageResolver, inlineImageBlobs,
  hostData, hostRenderer, reactConfig, externalValues, onSourceNavigate, getBaseConfig,
}: LocalDocumentViewCoreProps) {
  const renderedMode = useRenderedMode(mode, staticFirst);
  const policy = useEffectivePolicy(document.capabilities?.policy, capabilityGrants, renderedMode);
  const networkIdentity = networkScope ?? runtime;
  const [activeNetwork, setActiveNetwork] = useState<{ config: NetworkConfig; identity: typeof networkIdentity; session: NetworkSession }>();
  useLayoutEffect(() => {
    if (renderedMode !== 'interactive' || network === undefined) { setActiveNetwork(undefined); return; }
    const session = createNetworkSession(network);
    setActiveNetwork({ config: network, identity: networkIdentity, session });
    return () => session.dispose();
  }, [network, networkIdentity, renderedMode]);
  const viewSession = renderedMode === 'interactive' && activeNetwork?.config === network && activeNetwork?.identity === networkIdentity
    ? activeNetwork.session : undefined;
  const viewNetwork = network === undefined ? undefined : (viewSession?.network ?? unavailableNetwork);
  const instanceId = useId(), rootRef = useRef<HTMLElement>(null);
  const sourceStyles = policy.enableCss ? document.capabilities?.styles : undefined;
  const sourceRules = useMemo(() => sourceStyles?.map(b => scopeAuthorStyles(b.text)).join('\n'), [sourceStyles]);
  const componentStyles = policy.enableCss ? document.capabilities?.componentStyles : undefined;
  const hasAuthorStyles = Boolean(sourceRules || (componentStyles && Object.keys(componentStyles).length));
  const t = useMemo<Localize>(() => (en, zh) => localize(locale, en, zh), [locale]);
  const effectiveReactConfig = useMemo(() => reactConfig ?? getBaseConfig(), [reactConfig, getBaseConfig]);
  const registry = useMemo(() => {
    try { return readAssemblyConfig(effectiveReactConfig.config).registry; } catch { return []; }
  }, [effectiveReactConfig]);

  const projection = onSourceNavigate || trace || hostRenderer || reactConfig || recoverRenderErrors
    ? undefined : presentationRevision(document);
  const roots = projection?.renderRoots ?? document.nodes;
  const renderDocument = useMemo(() => roots === document.nodes ? document : { ...document, nodes: roots },
    [roots, projection?.identity ?? document]);
  const projectionIdentity = projection?.projection ?? controlRevisionIdentity(renderDocument);
  let structure: ReturnType<typeof projectDocumentStructure> | undefined;
  const projectStructure = (value: LocalDocument) => structure ??= projectDocumentStructure(value, registry);
  const anchors = useHeadingLookup(useProjectedMemo(
    renderDocument, v => projectStructure(v).anchors, sameAnchorProjection,
    ({ nodes }) => createHeadingAnchors(renderDocument, `local-heading-${instanceId}`, true, registry, nodes), projectionIdentity,
  ));
  const footnotes = useProjectedMemo(
    renderDocument, v => projectStructure(v).footnotes, sameFootnoteProjection,
    ({ nodes }) => nodes.length ? collectLocalFootnotes(renderDocument, instanceId) : EMPTY_FOOTNOTES, projectionIdentity,
  );
  const dependencyIndex = useDependencyIndex(document, registry);
  const { report, registerRenderIssue } = useViewDiagnostics(onDiagnostics, document, renderedMode);

  const dispatchAuthorAction = useAuthorScript(document, runtime, policy.enableJavaScript, authorScriptPaused, report);
  useLayoutEffect(() => { if (viewSession) return bindLocalNetworkExternals(runtime, viewSession, report); }, [runtime, viewSession, report]);

  const fontAliases = useMemo(() => activeLocalFontAliases(effectiveReactConfig.config, document.theme), [effectiveReactConfig.config, document.theme]);
  const definitions = useMemo(() => {
    const map = new Map<string, LocalComponentDefinition>(registry.map(d => [d.name, d]));
    const text = map.get('text');
    if (text?.id === LOCAL_TEXT_COMPONENT_ID && text.props.font?.kind === 'enum' && Object.keys(fontAliases).length) {
      map.set('text', { ...text, props: { ...text.props, font: { ...text.props.font, enum: localTextFontChoices(fontAliases, text.props.font.enum) } } });
    }
    return map;
  }, [registry, fontAliases]);

  const extensionKey = useMemo(() => {
    try { return `${effectiveReactConfig.config.key}\u0000${JSON.stringify(document.extensions ?? null)}`; }
    catch { return `${effectiveReactConfig.config.key}\u0000unreadable`; }
  }, [effectiveReactConfig, document.extensions]);
  const extensionDiagnostics = useMemo(() => [
    ...validateLocalReactExtensions(effectiveReactConfig, document.extensions),
    ...validateDocumentConfig(document, effectiveReactConfig.config),
    ...validateLocalComponentContracts({
      document, installed: registry, externalNames: new Set(effectiveReactConfig.config.components.map(d => d.name)),
    }),
  ], [effectiveReactConfig, extensionKey, document.componentConfigKey, projectionIdentity, registry]);
  const extensionContractsValid = extensionDiagnostics.length === 0;
  useReportedDiagnostics(extensionDiagnostics, report);

  const componentRenderer = useMemo(
    () => localReactExtensionRenderer(extensionContractsValid ? effectiveReactConfig : getBaseConfig()),
    [effectiveReactConfig, extensionContractsValid, getBaseConfig],
  );
  const extensionRenderer = useMemo(
    () => (reactConfig !== undefined && extensionContractsValid ? localReactExtensionRenderer(effectiveReactConfig) : undefined),
    [reactConfig, effectiveReactConfig, extensionContractsValid],
  );

  const externalRef = useRef(externalValues);
  externalRef.current = externalValues;
  useEffect(() => {
    if (!externalRef.current) return;
    try { const d = runtime.setExternalValues(externalRef.current); if (d.length) report(d); } catch { /* disposed */ }
  }, [runtime, document, externalValues, report]);

  const navigateRef = useRef(onSourceNavigate);
  navigateRef.current = onSourceNavigate;
  const sourceNavigation = useMemo<((target: LocalSourceTarget) => void) | undefined>(
    () => onSourceNavigate === undefined ? undefined : (target) => { try { navigateRef.current?.(target); } catch { /* host isolation */ } },
    [onSourceNavigate === undefined],
  );
  const reuseTranslated = useMemo(() => (
    renderedMode === 'interactive' && localRuntimeResetRevision(runtime) !== undefined
      && !recoverRenderErrors && !hostRenderer && !trace && extensionContractsValid && !footnotes.entries.length && !hasAuthorStyles
      ? createRangeReuse(effectiveReactConfig) : undefined
  ), [renderedMode, runtime, recoverRenderErrors, hostRenderer, trace, extensionContractsValid, footnotes, hasAuthorStyles, effectiveReactConfig]);
  const readSourceNode = useCallback((id: string, initial?: LocalNode) => {
    const current = localRuntimeNode(runtime, id);
    if (current === initial || !current) return undefined;
    return isControlRevision(runtime.document) || (initial && sameRangeIdentity(initial, current)) ? current : undefined;
  }, [runtime]);

  const committedDocument = useRef<LocalDocument | null>(null);
  useLayoutEffect(() => {
    const previous = committedDocument.current;
    committedDocument.current = document;
    const root = rootRef.current;
    if (!sourceNavigation || !root || !previous) return;
    if (previous !== document && reuseTranslated && hasRangeShift(document, previous)) {
      refreshTranslatedLocations(root, runtime);
      return;
    }
    if (!sameControlRevision(previous, document)
      || !document.nodes.some(({ range }, i) => range.start !== previous.nodes[i].range.start || range.end !== previous.nodes[i].range.end)) return;
    for (let el = root.firstElementChild; el; el = el.nextElementSibling) {
      const id = el.getAttribute('data-rmd-source-node');
      const node = id && localRuntimeNode(runtime, id);
      if (node) syncSourceRange(el, node);
    }
  }, [document, rootRef, runtime, sourceNavigation, reuseTranslated]);

  const handleSourceClick = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!sourceNavigation || event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const origin = event.target;
    if (!(origin instanceof Element) || origin.closest(INTERACTIVE_TARGET)) return;
    const target = origin.closest<HTMLElement>('[data-rmd-source-start]');
    if (!target || !rootRef.current?.contains(target)) return;
    const selection = typeof window === 'undefined' ? null : window.getSelection();
    if (selection?.toString().trim() && selection.anchorNode && rootRef.current?.contains(selection.anchorNode)) return;
    const start = Number(target.dataset.rmdSourceStart), end = Number(target.dataset.rmdSourceEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return;
    const componentName = target.dataset.rmdSourceComponent;
    sourceNavigation({
      range: { start, end }, nodeId: target.dataset.rmdSourceNode ?? '', nodeType: target.dataset.rmdSourceType ?? '',
      ...(componentName ? { componentName } : {}),
    });
  }, [rootRef, sourceNavigation]);

  const effectiveThemes = reactConfig?.themes ?? themes;
  const themesKey = themesSignature(effectiveThemes);
  const theme = useMemo(() => {
    try { return resolveLocalTheme(document.theme, effectiveThemes, document.themeRange, document.source); }
    catch { return { name: DEFAULT_LOCAL_THEME.name, diagnostics: [] as Diagnostic[] }; }
  }, [document.theme, document.themeRange?.start, document.themeRange?.end, document.source, themesKey]);
  const resolvedScheme = useResolvedColorScheme(rootRef, colorScheme);
  useReportedDiagnostics(theme.diagnostics, report);

  const subscriptions = useMemo(() => createLocalBlockSubscriptions(runtime), [runtime]);
  const blockSubscriptions = useMemo(() => (
    renderedMode === 'interactive' && localRuntimeResetRevision(runtime) !== undefined
      && !hostRenderer && !document.extensions && !document.validations?.length && !footnotes.entries.length
      && (isControlRevision(document) || !document.nodes.some(node => isConditionalBranch(node, 'else', name => definitions.get(name))))
      ? subscriptions : undefined
  ), [renderedMode, runtime, hostRenderer, document, footnotes, definitions, subscriptions]);

  const subscribe = useCallback((listener: () => void) => {
    if (blockSubscriptions) return () => {};
    try { return runtime.subscribe(listener); } catch { return () => {}; }
  }, [runtime, blockSubscriptions]);
  const getSnapshot = useCallback(() => {
    if (blockSubscriptions) return EMPTY_SNAPSHOT;
    try { return runtime.snapshot(); } catch { return EMPTY_SNAPSHOT; }
  }, [runtime, blockSubscriptions]);
  const viewSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  let validationKey = '';
  if (document.validations?.length) {
    try { validationKey = validationDiagnosticKey(document, runtime.validate()); } catch { validationKey = 'unavailable'; }
  }
  const validation = useStableValidation(
    document, runtime, instanceId, t,
    `${document.validations?.length ? validationProjectionKey(document) : ''}\u0000${validationKey}`,
  );
  const isLongProse = useMemo(
    () => document.nodes.reduce((sum, node) => sum + (node.type === 'htmlIsland' ? (node.islandMeta?.blockCount ?? 1) : 1), 0) >= 200,
    [document.nodes],
  );

  const renderInputs = useMemo<Omit<RenderEnv, 'anchors'>>(() => ({
    runtime, stableComponentKeys, trace, network: viewNetwork, views, capabilityPolicy: policy, allowedFrameOrigins,
    componentStyles, dispatchAuthorAction, rootRef, urlPolicy, imageResolver, inlineImageBlobs, hostData,
    hostRenderer: extensionContractsValid ? hostRenderer : undefined, extensionRenderer, componentRenderer, definitions,
    t, locale, mode: renderedMode, dependencies: dependencyIndex, readResetTokens: subscriptions.getResetTokens,
    readSourceNode, reuseTranslated, blockSubscriptions, footnotes, sourceNavigation, validation, report,
    registerRenderIssue: recoverRenderErrors ? registerRenderIssue : undefined, isLongProse,
  }), [runtime, stableComponentKeys, trace, viewNetwork, views, policy, allowedFrameOrigins, componentStyles, dispatchAuthorAction, rootRef, urlPolicy, imageResolver, inlineImageBlobs, hostData, hostRenderer, extensionContractsValid, extensionRenderer, componentRenderer, definitions, t, locale, renderedMode, dependencyIndex, subscriptions, blockSubscriptions, footnotes, sourceNavigation, readSourceNode, reuseTranslated, validation, report, recoverRenderErrors, registerRenderIssue, isLongProse]);
  const env = useMemo<RenderEnv>(() => ({ ...renderInputs, anchors, anchorIndependentKey: renderInputs }), [renderInputs, anchors]);
  const render = useCallback((nodes?: LocalNode[], nextVisible = true): ReactNode => renderNodes(env, nodes ?? [], nextVisible), [env]);
  const contextValue = useMemo<LocalViewContext>(() => ({
    views, runtime, render, definitions, locale, visible: true, mode: renderedMode, imageResolver, validation, report,
    urlPolicy, anchors, rootRef, t, dependencies: dependencyIndex, footnotes, sourceNavigation,
  }), [views, runtime, render, definitions, locale, report, urlPolicy, imageResolver, renderedMode, anchors, rootRef, t, validation, dependencyIndex, footnotes, sourceNavigation]);
  const deferred = useProgressiveRoots(env, document, progressive === true && renderedMode === 'interactive' && !staticFirst);
  const rootBlocks = useDocumentRootBlocks(env, renderDocument, viewSnapshot, localRuntimeResetRevision(runtime), projection?.identity, deferred);
  const denseSliders = renderedMode === 'interactive' && !hasAuthorStyles
    ? isControlRevision(document) && document.nodes.length >= 120 ? 'flat'
      : presentationRevision(document)?.roots && document.nodes.length >= 32 ? 'nested' : undefined
    : undefined;

  return (
    <LocalLocaleProvider locale={locale}>
      <article
        ref={rootRef}
        className={`md-document local-document${renderedMode === 'static' ? ' local-static' : ''}`}
        lang={locale === 'zh' ? 'zh-CN' : 'en'} data-rmd-theme={theme.name} data-rmd-document=""
        data-rmd-progressive={deferred ? 'pending' : undefined} data-rmd-snapshot-css={hasAuthorStyles ? '' : undefined}
        data-color-scheme={resolvedScheme} data-render-mode={renderedMode}
        data-rmd-long-prose={isLongProse ? '' : undefined} data-rmd-dense-sliders={denseSliders}
        style={{ colorScheme: resolvedScheme }} onClick={sourceNavigation ? handleSourceClick : undefined}
        aria-label={renderedMode === 'static' ? t('Static document', '静态文档') : t('Interactive document', '交互文档')}
      >
        {trace?.observer?.onTrace && <RenderLifecycle trace={trace} />}
        {sourceRules && <style data-rmd-author-css="" dangerouslySetInnerHTML={{ __html: sourceRules }} />}
        <LocalFontAliasesContext.Provider value={fontAliases}>
          <LocalViewContext.Provider value={contextValue}>
            {!recoverRenderErrors && extensionDiagnostics.length > 0 && (
              <div className="local-extension-error" role="alert" data-local-extension-error=""
                data-rmd-extension-error={extensionDiagnostics.map(d => d.message).join('; ')}>
                {extensionDiagnostics.map((d, i) => <p key={`${d.code}-${i}`}>{d.message}</p>)}
              </div>
            )}
            {rootBlocks}
            {footnotes.entries.length > 0 && <EndnotesView entries={footnotes.entries} env={env} t={t} titleId={`${instanceId}-footnotes-title`} />}
            <OverflowTextTooltip rootRef={rootRef} enabled={renderedMode !== 'static'} />
          </LocalViewContext.Provider>
        </LocalFontAliasesContext.Provider>
      </article>
    </LocalLocaleProvider>
  );
}
