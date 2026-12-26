import type {
  LocalHostData, LocalHostRenderer, LocalRenderContext, LocalRenderMode, LocalSourceTarget,
} from '../render-types';
import type { LocalComponentDefinition } from '../../../sdk/types';
import { useLocalize, type Localize, type LocalLocale } from '../../localization';
import type { Diagnostic, LocalHtmlPolicy, LocalNode, LocalRuntime, LocalValue, SourceRange } from '../../../local/types';
import type { AuthorAction } from '../../../local/runtime/author-script-protocol';
import { parseAuthorDeclarations, serializeAuthorDeclarationFallbacks } from '../../../local/css/author-css';
import type { LocalImageResolver, LocalUrlPolicy } from './LocalDocumentViewCore';
import type { ViewAnchors } from './heading-lookup';
import { Component, createContext, useContext, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { LocalValidationState } from './validation-state';
import type { DependencyLookup } from './view-revision';
import type { LocalFootnoteIndex } from '../../../local/parsing/footnotes';
import type { LocalStaticExternalResolver, LocalStaticHostDataResolver } from './static-support';
import type { ComponentNetwork } from '../../../runtime-services/network';
import type { LocalReactConfig, LocalReactExtensionRenderer, LocalReactRenderEnvironment } from '../../sdk-core';
import { splitHtmlDetailsChildren } from '../../../local/html/html-details';
import { PrintValue } from '../../component-utils';
import type { LocalReactTraceContext } from '../../component-loader';
import { LocalRenderIssue, type RegisterRenderIssue } from './render-issue';
import type { RhemletViewServices } from '../../../engine-plugins';
import type { LocalBlockSubscriptions } from './view-subscriptions';

interface SharedRenderEnv {
  views: RhemletViewServices;
  trace?: LocalReactTraceContext;
  capabilityPolicy?: LocalHtmlPolicy;
  allowedFrameOrigins?: readonly string[];
  componentStyles?: Readonly<Record<string, string>>;
  rootRef: RefObject<HTMLElement | null>;
  urlPolicy?: LocalUrlPolicy;
  imageResolver?: LocalImageResolver;
  hostData?: LocalHostData;
  hostRenderer?: LocalHostRenderer;
  componentRenderer?: LocalReactExtensionRenderer;
  definitions: ReadonlyMap<string, LocalComponentDefinition>;
  anchors: ViewAnchors;
  t: Localize;
  locale: LocalLocale;
  footnotes: LocalFootnoteIndex;
  report?: (diagnostics: Diagnostic[]) => void;
}

export interface LocalViewContext extends LocalRenderContext, Pick<SharedRenderEnv,
  'views' | 'definitions' | 'locale' | 'urlPolicy' | 'imageResolver' | 'anchors' | 'rootRef' | 't' | 'footnotes'> {
  report: (diagnostics: Diagnostic[]) => void;
  validation: LocalValidationState;
  dependencies: DependencyLookup;
  sourceNavigation?: (target: LocalSourceTarget) => void;
}

export interface RenderEnv extends SharedRenderEnv {
  stableComponentKeys?: boolean;
  network?: ComponentNetwork;
  dispatchAuthorAction?: (nodeId: string, action: AuthorAction) => boolean;
  runtime: LocalRuntime;
  inlineImageBlobs?: boolean;
  extensionRenderer?: LocalReactExtensionRenderer;
  mode: LocalRenderMode;
  dependencies: DependencyLookup;
  readResetTokens?: () => ReadonlyMap<string, number>;
  readSourceNode?: (id: string, initial?: LocalNode) => LocalNode | undefined;
  anchorIndependentKey?: object;
  reuseTranslated?: (before: LocalNode, after: LocalNode, anchorsChanged?: boolean) => boolean;
  blockSubscriptions?: LocalBlockSubscriptions;
  sourceNavigation?: (target: LocalSourceTarget) => void;
  validation: LocalValidationState;
  registerRenderIssue?: RegisterRenderIssue;
  isLongProse?: boolean;
  nativeMarkdown?: boolean;
}

export interface LocalStaticExternalSlot { readonly name: string; readonly locale: LocalLocale; readonly range: SourceRange; }

export interface StaticRenderEnv extends SharedRenderEnv {
  mode: 'static';
  source: string;
  renderExternalSlot?: (slot: LocalStaticExternalSlot) => ReactNode;
  resolveExternalSlot?: LocalStaticExternalResolver;
  resolveHostData?: LocalStaticHostDataResolver;
  staticRuntime: LocalRuntime;
  sdkHostNames: ReadonlySet<string>;
}

export type ProjectionEnv = RenderEnv | StaticRenderEnv;

export const LocalViewContext = createContext<LocalViewContext | null>(null);
export const FULL_EXPRESSION = /^\s*\{\{([\s\S]*)\}\}\s*$/;

function useLocal(): LocalViewContext {
  const value = useContext(LocalViewContext);
  if (!value) throw new Error('LocalViewContext is not initialized');
  return value;
}

export function scalarText(value: LocalValue): string | null {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return typeof value === 'boolean' ? String(value) : null;
}

function collectPlainText(nodes: LocalNode[] | undefined, onInterpolation: (node: LocalNode) => string): string {
  return (nodes ?? []).map((node) =>
    node.type === 'interpolation' ? onInterpolation(node)
      : node.type === 'image' ? (node.alt ?? '')
      : node.type === 'break' ? ' '
      : node.children?.length ? collectPlainText(node.children, onInterpolation) : (node.value ?? ''),
  ).join('');
}

export function readBooleanAttr(
  runtime: LocalRuntime, node: LocalNode, name: string, fallback: boolean,
): { ok: true; value: boolean } | { ok: false } {
  const raw = node.attrs?.[name];
  if (raw === undefined) return { ok: true, value: fallback };
  const full = FULL_EXPRESSION.exec(raw);
  if (!full) return { ok: true, value: raw === 'true' };
  try { const value = runtime.evaluate(full[1]); return typeof value === 'boolean' ? { ok: true, value } : { ok: false }; }
  catch { return { ok: false }; }
}

export function LocalError({ message }: { message?: string }) {
  const detail = message ?? useLocalize()('Cannot compute', '无法计算');
  return <LocalRenderIssue message={detail}><span className="local-error" role="alert">{detail}</span></LocalRenderIssue>;
}

interface LocalBoundaryProps { children: ReactNode; revision: number; fallback?: ReactNode; resetKey?: unknown; }

/** Isolates component failures and retries when revision or resetKey changes. */
export class LocalErrorBoundary extends Component<LocalBoundaryProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous: Readonly<LocalBoundaryProps>) {
    if (this.state.failed && (previous.revision !== this.props.revision || !Object.is(previous.resetKey, this.props.resetKey))) {
      this.setState({ failed: false });
    }
  }
  render() { return this.state.failed ? (this.props.fallback ?? <LocalError />) : this.props.children; }
}

export function safeUrl(raw: string | undefined, kind: 'image' | 'link', policy?: LocalUrlPolicy): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed.replace(/[\u0000- ]+/g, ''));
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (name !== 'http' && name !== 'https' && !(kind === 'link' && (name === 'mailto' || name === 'tel'))) return null;
  }
  if (!policy) return kind === 'image' ? null : trimmed;
  try { return policy(trimmed, kind) ? trimmed : null; } catch { return null; }
}

export function sourceProps(env: ProjectionEnv, node: LocalNode, componentName?: string): Record<string, string> {
  if (!('sourceNavigation' in env) || env.sourceNavigation === undefined) return {};
  if ('runtime' in env) node = env.readSourceNode?.(node.id, node) ?? node;
  const { start, end } = node.range;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return {};
  return {
    'data-rhm-source-start': String(start), 'data-rhm-source-end': String(end),
    'data-rhm-source-node': node.id, 'data-rhm-source-type': node.type,
    ...(componentName ? { 'data-rhm-source-component': componentName } : {}),
  };
}

/** Line/column for an adapter-owned diagnostic, clamped to the source. */
export function sourcePosition(env: ProjectionEnv, offset: number): { line: number; column: number } {
  let source = '';
  try { source = 'runtime' in env ? env.runtime.document.source ?? '' : env.source; } catch { source = ''; }
  if (typeof source !== 'string' || !source.length) return { line: 1, column: 1 };
  const limit = Math.max(0, Math.min(offset, source.length));
  let line = 1, lineStart = 0;
  for (let i = 0; i < limit; i++) if (source[i] === '\n') { line++; lineStart = i + 1; }
  return { line, column: limit - lineStart + 1 };
}

function jumpWithinDocument(root: HTMLElement | null, target: string): 'ok' | 'missing' | 'hidden' {
  if (!root) return 'missing';
  let element: HTMLElement | null = null;
  try { element = root.querySelector<HTMLElement>(`[id="${target}"]`); } catch { return 'missing'; }
  if (!element) return 'missing';
  if (element.closest('[hidden]')) return 'hidden';
  if (!element.hasAttribute('tabindex')) element.tabIndex = -1;
  try { element.focus({ preventScroll: true }); } catch { /* best-effort */ }
  let behavior: ScrollBehavior = 'smooth';
  try { if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) behavior = 'auto'; } catch { behavior = 'auto'; }
  let container: HTMLElement | null = null;
  for (let el = root.parentElement; el; el = el.parentElement) {
    if (/^(?:auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) { container = el; break; }
  }
  if (container) {
    const cs = getComputedStyle(container);
    const offset = (Number.parseFloat(cs.borderTopWidth) || 0)
      + (Number.parseFloat(cs.scrollPaddingTop) || 0)
      + (Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0);
    const top = Math.max(0, container.scrollTop + element.getBoundingClientRect().top - container.getBoundingClientRect().top - offset);
    try { container.scrollTo({ top, behavior }); } catch { container.scrollTop = top; }
    return 'ok';
  }
  try { element.scrollIntoView({ behavior, block: 'start' }); } catch { /* best-effort */ }
  return 'ok';
}

type NodeRenderer<E extends ProjectionEnv = RenderEnv> = (env: E, nodes: LocalNode[] | undefined, visible: boolean) => ReactNode;

const authorStyleProps = (styles: Readonly<Record<string, string>> | undefined, id: string) => (
  styles && Object.hasOwn(styles, id)
    ? { authorStyle: parseAuthorDeclarations(styles[id]), authorStyleText: serializeAuthorDeclarationFallbacks(styles[id]) }
    : {}
);

function sharedExtensionServices<E extends ProjectionEnv>(
  env: E, renderNodes: NodeRenderer<E>, renderInlineNodes: NodeRenderer<E>, renderToText: (nodes: LocalNode[] | undefined) => string,
) {
  return {
    renderChildren: (nodes: LocalNode[] | undefined, visible: boolean) => renderNodes(env, nodes ?? [], visible),
    renderInline: (nodes: LocalNode[] | undefined, visible: boolean) => renderInlineNodes(env, nodes ?? [], visible),
    renderToText,
    report: (diagnostics: Diagnostic[]) => env.report?.(diagnostics),
    positionOf: (offset: number) => sourcePosition(env, offset),
    definitionFor: (name: string) => env.definitions.get(name),
    targetId: (to: string) => env.anchors.targetId(to),
    anchorId: (node: LocalNode) => env.anchors.anchorIds.get(node),
    jumpAllowed: (to: string) => {
      if (env.anchors.targetId(to) === undefined) return false;
      if (env.urlPolicy === undefined) return true;
      try { return env.urlPolicy(`#${to}`, 'link') === true; } catch { return false; }
    },
    jumpTo: (target: string) => jumpWithinDocument(env.rootRef.current, target),
  };
}

const documentServices = new WeakMap<RenderEnv, {
  renderNodes: NodeRenderer;
  renderInlineNodes: NodeRenderer;
  services: ReturnType<typeof sharedExtensionServices<RenderEnv>> & Pick<LocalReactRenderEnvironment, 'validationField' | 'validationHint' | 'sourceAttributes'>;
}>();

export function staticExtensionEnvironment(
  env: StaticRenderEnv, node: LocalNode, visible: boolean,
  renderNodes: NodeRenderer<StaticRenderEnv>, renderInlineNodes: NodeRenderer<StaticRenderEnv>,
): LocalReactRenderEnvironment {
  return {
    runtime: env.staticRuntime, trace: env.trace, ...authorStyleProps(env.componentStyles, node.id),
    mode: 'static', visible, disabled: node.attrs?.disabled === 'true', disabledInvalid: false, resetToken: 0, locale: env.locale,
    ...sharedExtensionServices(env, renderNodes, renderInlineNodes, (nodes) => collectPlainText(nodes, n => n.value ?? '')),
    validationField: () => ({ invalid: false }), validationHint: () => null, sourceAttributes: () => ({}),
    urlPolicy: env.urlPolicy, imageResolver: env.imageResolver,
  };
}

export function extensionEnvironment(
  env: RenderEnv, node: LocalNode, visible: boolean, renderNodes: NodeRenderer, renderInlineNodes: NodeRenderer,
): LocalReactRenderEnvironment {
  let shared = documentServices.get(env);
  if (!shared || shared.renderNodes !== renderNodes || shared.renderInlineNodes !== renderInlineNodes) {
    const base = sharedExtensionServices(env, renderNodes, renderInlineNodes, (nodes) =>
      collectPlainText(nodes, (child) => {
        try { return scalarText(env.runtime.evaluate(child.value ?? '')) ?? env.t('Cannot compute', '无法计算'); }
        catch { return env.t('Cannot compute', '无法计算'); }
      }));
    shared = {
      renderNodes, renderInlineNodes,
      services: {
        ...base,
        validationField: (n: LocalNode) => env.validation.fieldFor(n),
        validationHint: (n: LocalNode) => env.validation.hintFor(n),
        sourceAttributes: (n: LocalNode, name?: string) => sourceProps(env, n, name),
      },
    };
    documentServices.set(env, shared);
  }
  const disabledRead = readBooleanAttr(env.runtime, node, 'disabled', false);
  let resetToken = 0;
  try { resetToken = env.runtime.resetToken(node); } catch { resetToken = 0; }
  return {
    runtime: env.runtime, trace: env.trace, ...authorStyleProps(env.componentStyles, node.id),
    dispatchAuthorAction: env.dispatchAuthorAction && (action => env.dispatchAuthorAction!(node.id, action)),
    services: env.runtime.services, network: env.network, mode: env.mode, visible,
    disabled: disabledRead.ok ? disabledRead.value : true, disabledInvalid: !disabledRead.ok, resetToken, locale: env.locale,
    ...shared.services, urlPolicy: env.urlPolicy, imageResolver: env.imageResolver,
  };
}

export const DisclosureChevron = ({ open }: { open: boolean }) => (
  <svg className={`local-chevron${open ? ' is-open' : ''}`} viewBox="0 0 24 24" width="17" height="17"
    fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

export function StaticHtmlDetails({ groupLabel, nodeProps, summaryContent, bodyContent }: {
  groupLabel: string; nodeProps: Record<string, string>; summaryContent: ReactNode; bodyContent: ReactNode;
}) {
  return (
    <div className="local-accordion" role="group" aria-label={groupLabel}>
      <section className="local-disclosure local-static-disclosure local-html-details" {...nodeProps}>
        <h3 className="local-disclosure-heading">
          <span className="local-disclosure-trigger local-static-disclosure-trigger">
            <span className="local-disclosure-label">{summaryContent}</span>
            <DisclosureChevron open />
          </span>
        </h3>
        <div className="local-disclosure-panel"><div className="local-disclosure-body">{bodyContent}</div></div>
      </section>
    </div>
  );
}

/** P0 `<details>`/`<summary>` rendered as a single-disclosure accordion. */
export function HtmlDetailsView({ node, visible, renderInlineNodes, safeHtmlProps }: {
  node: LocalNode; visible: boolean; renderInlineNodes: NodeRenderer; safeHtmlProps: (env: RenderEnv, node: LocalNode) => Record<string, string>;
}) {
  const domId = useId(), local = useLocal(), t = useLocalize();
  const { summary, body } = splitHtmlDetailsChildren(node.children ?? []);
  const summaryContent = summary
    ? <span {...safeHtmlProps(local, summary)}>{renderInlineNodes(local, summary.children, visible)}</span>
    : t('Details', '折叠内容');
  const initialOpen = node.attrs !== undefined && Object.hasOwn(node.attrs, 'open');
  const [open, setOpen] = useState(initialOpen);
  let token = 0;
  try { token = local.runtime.resetToken(node); } catch { token = 0; }
  const prevToken = useRef(token);
  useEffect(() => { if (prevToken.current !== token) { prevToken.current = token; setOpen(initialOpen); } }, [token, initialOpen]);
  const groupLabel = t('Accordion', '折叠面板');

  if (local.mode === 'static') {
    return <StaticHtmlDetails groupLabel={groupLabel} nodeProps={safeHtmlProps(local, node)} summaryContent={summaryContent} bodyContent={local.render(body, visible)} />;
  }
  const triggerId = `${domId}-html-details-trigger`, panelId = `${domId}-html-details-panel`;
  return (
    <div className="local-accordion" role="group" aria-label={groupLabel}>
      <div className="local-disclosure local-html-details" {...safeHtmlProps(local, node)}>
        <h3 className="local-disclosure-heading">
          <button id={triggerId} type="button" className="local-disclosure-trigger" data-rhm-appearance="custom"
            aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(v => !v)}>
            <span className="local-disclosure-label">{summaryContent}</span>
            <DisclosureChevron open={open} />
          </button>
          <PrintValue value={summaryContent} />
        </h3>
        <div id={panelId} className="local-disclosure-panel" role="region" aria-labelledby={triggerId} hidden={!open}>
          <div className="local-disclosure-body">{local.render(body, visible && open)}</div>
        </div>
      </div>
    </div>
  );
}

/** Reject combining `reactConfig` with legacy host/theme props. */
export function assertExtensionProps(
  reactConfig: LocalReactConfig | undefined,
  legacy: { hostData?: unknown; hostRenderer?: unknown; themes?: unknown },
): void {
  if (reactConfig === undefined) return;
  for (const [key, detail] of [
    ['hostRenderer', 'hostRenderer.'], ['hostData', 'hostData.'], ['themes', 'themes; themes are derived from the config.'],
  ] as const) {
    if (legacy[key] !== undefined) throw new Error(`reactConfig cannot be combined with ${detail}`);
  }
}
