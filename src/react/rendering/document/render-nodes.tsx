import {
  extensionEnvironment, FULL_EXPRESSION, HtmlDetailsView, LocalError, LocalErrorBoundary,
  readBooleanAttr, safeUrl, scalarText, sourcePosition, sourceProps,
  staticExtensionEnvironment, StaticHtmlDetails,
  type ProjectionEnv, type RenderEnv, type StaticRenderEnv,
} from './view-render-context';
import type { LocalDocument, LocalNode, LocalRuntime, LocalSnapshot, LocalValue } from '../../../local/types';
import { stableNodeKey } from './stable-node-key';
import { localHtmlAlign, localHtmlLinkRel } from '../../../contracts/html-names';
import { createElement, Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { tableNumericColumns } from '../table/table-numeric-columns';
import { HTML_TABLE_NAMES } from '../../../local/html/html-table';
import { VisualFrame } from '../visual-frame';
import { TableSurface } from '../table/table-surface';
import { blockInputsEqual, runtimeRevision } from './view-revision';
import { collectSubtreeResetTokens, type NodeDependencies } from '../../../local/compilation/dependencies';
import { controlRevisionIdentity, isControlRevision } from '../../../local/compilation/control-revision';
import { staticBlockIdentity } from '../../../local/compilation/static-block-identity';
import { presentationRevision } from '../../../local/compilation/presentation-revision';
import { footnoteLabelText, type LocalFootnoteEntry } from '../../../local/parsing/footnotes';
import type { LocalHostComponentContext, LocalHostPropValue } from '../render-types';
import { LocalReactExtensionMissingError } from '../../sdk-core';
import { CodeBlockCore } from '../code/code-block-core';
import { InlineImagePreview, ZoomableImage } from '../image/image-view';
import { DocumentMath } from '../math-view-core';
import type { Localize } from '../../localization';
import { ExtendedHtmlFragmentCore } from './ExtendedHtmlFragmentCore';
import { StaticExternalSlot, StaticHostData } from './static-support';
import { splitHtmlDetailsChildren } from '../../../local/html/html-details';
import { LocalBranchContext } from '../../component-utils';
import { conditionalBranchReads, isConditionalBranch, type LenientPropRead } from '../../component-api';
import { LocalRenderIssue, LocalRenderIssueScope } from './render-issue';
import { HtmlIslandView } from './HtmlIslandView';

const headingTag = (depth: number | undefined) => `h${Math.min(6, Math.max(1, depth ?? 1))}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
const nodeKey = (env: ProjectionEnv, node: LocalNode, index: number) =>
  'runtime' in env && env.stableComponentKeys ? stableNodeKey(env.runtime, node, index) : (node.id || `${node.type}-${index}`);
const tryRead = <T,>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };

const SAFE_HTML_ATTRIBUTE = /^(?:aria|data)-[a-z0-9_.:-]+$/;
const HTML_IDREF_ATTRIBUTES = new Set([
  'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns',
  'aria-details', 'aria-errormessage', 'aria-flowto', 'aria-activedescendant',
]);
const PROSE_INLINE_TYPES = new Set(['text', 'strong', 'emphasis', 'delete', 'inlineCode', 'break']);
const NATIVE_TYPES = new Set([
  'heading', 'paragraph', 'text', 'emphasis', 'strong', 'delete', 'inlineCode',
  'blockquote', 'break', 'thematicBreak', 'list', 'listItem', 'table', 'tableRow', 'tableCell', 'code',
]);
const SIMPLE_TAGS: Record<string, [string, boolean]> = {
  emphasis: ['em', false], strong: ['strong', false], delete: ['del', false],
  underline: ['u', false], mark: ['mark', false], sup: ['sup', false], sub: ['sub', false],
  span: ['span', false], summary: ['span', false], div: ['div', true],
};
const LEAF_TAGS: Record<string, [string, string | undefined, boolean]> = {
  text: ['span', undefined, false], rawBody: ['span', 'local-raw-body', false],
  html: ['span', 'md-raw-html', false], inlineCode: ['code', 'md-inline-code', true],
};
const METADATA_COMPONENTS = new Set(['computed', 'const', 'external']);
const INLINE_DATA_IMAGE = /^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/|gif;base64,R0lGOD[lh]|webp;base64,UklGR)/i;
const boundHostNodes = new WeakMap<LocalRuntime, WeakMap<LocalDocument, ReadonlySet<string>>>();

function hasHostBinding(runtime: LocalRuntime, nodeId: string): boolean {
  let documents = boundHostNodes.get(runtime);
  if (!documents) boundHostNodes.set(runtime, documents = new WeakMap());
  let nodeIds = documents.get(runtime.document);
  if (!nodeIds) {
    const collected = new Set<string>();
    for (const binding of Object.values(runtime.document.bindings)) {
      for (const id of binding.nodeIds) collected.add(id);
    }
    documents.set(runtime.document, nodeIds = collected);
  }
  return nodeIds.has(nodeId);
}

/** Whitelist of source attributes allowed on rendered P0 elements. */
export function safeHtmlProps(env: ProjectionEnv, node: LocalNode): Record<string, string> {
  const attrs = node.attrs;
  if (!attrs) return {};
  const props: Record<string, string> = {};
  const id = env.anchors.ids.get(node) ?? env.anchors.htmlIds.get(node);
  if (id) props.id = id;
  for (const [rawName, value] of Object.entries(attrs)) {
    const name = rawName.toLowerCase();
    if (name === 'id') continue;
    if (name === 'align' && (node.type === 'div' || node.type === 'paragraph' || node.type === 'heading')) {
      const align = localHtmlAlign(value);
      if (align) props.align = align;
    } else if (name === 'title' || name === 'lang') {
      props[name] = value;
    } else if (name === 'dir') {
      const direction = value.trim().toLowerCase();
      if (direction === 'ltr' || direction === 'rtl' || direction === 'auto') props.dir = direction;
    } else if (SAFE_HTML_ATTRIBUTE.test(name)) {
      props[name] = HTML_IDREF_ATTRIBUTES.has(name)
        ? value.trim().split(/\s+/).filter(Boolean).map(ref => env.anchors.referenceId(ref)).join(' ')
        : value;
    }
  }
  return props;
}

const renderHtmlIsland = (env: ProjectionEnv, node: LocalNode, index: number) => (
  <HtmlIslandView
    key={nodeKey(env, node, index)} node={node} namespace={env.anchors.namespace}
    deferred={index > 0 && 'isLongProse' in env && env.isLongProse === true}
    highlighter={env.views.highlight?.code} mode={env.mode} locale={env.locale}
    includeSourceLocations={'sourceNavigation' in env && env.sourceNavigation !== undefined}
  />
);

const unavailableBadge = (key: string, name: string, reason: 'renderer' | 'data' | 'error' | 'loading', message: string, sdk: boolean): ReactNode => (
  <span
    key={key}
    className={`local-host-component local-host-unavailable${sdk ? ' local-sdk-unavailable' : ''}`}
    data-local-host-component={name}
    data-local-host-reason={reason}
    data-rmd-host-data={reason === 'loading' ? 'loading' : undefined}
    role={reason === 'loading' ? 'status' : 'note'}
  >
    {message}
  </span>
);

function renderNativeTable(env: ProjectionEnv, node: LocalNode, visible: boolean, key: string): ReactNode {
  const rows: LocalNode[] = [];
  const collectRows = (nodes: LocalNode[]) => {
    for (const n of nodes) {
      if (n.name === 'tr') rows.push(n);
      else if (n.name !== 'td' && n.name !== 'th' && n.type !== 'htmlTable') collectRows(n.children ?? []);
    }
  };
  collectRows(node.children ?? []);
  const merged = rows.some(row => row.children?.some(cell => ['colspan', 'rowspan'].some(a => cell.attrs?.[a] !== undefined && cell.attrs[a] !== '1')));
  const bodyRows = rows.filter(row => row.children?.some(cell => cell.name === 'td'));
  const text = (n: LocalNode): string => n.type === 'interpolation'
    ? ('runtime' in env ? tryRead(() => scalarText(env.runtime.evaluate(n.value ?? '')) ?? '', '') : '')
    : (n.value ?? '') + (n.children ?? []).map(text).join('');
  const numeric = merged ? [] : tableNumericColumns(bodyRows.map(row => row.children ?? []), 'runtime' in env ? env.runtime : undefined, env.t);
  const structural = (n: LocalNode, index = 0): ReactNode => {
    if (n.type === 'htmlTable') return renderNativeTable(env, n, visible, n.id);
    const name = n.name ?? '';
    if (!HTML_TABLE_NAMES.has(name) || name === 'table') return null;
    const props: Record<string, unknown> = { ...safeHtmlProps(env, n), key: nodeKey(env, n, index) };
    const attrs = n.attrs ?? {};
    if (name === 'th' || name === 'td') {
      if (attrs.colspan !== undefined) props.colSpan = Number(attrs.colspan);
      if (attrs.rowspan !== undefined) props.rowSpan = Number(attrs.rowspan);
      if (attrs.scope !== undefined) props.scope = attrs.scope.trim().toLowerCase();
      if (attrs.abbr !== undefined) props.abbr = attrs.abbr;
      if (attrs.headers !== undefined) props.headers = attrs.headers.trim().split(/\s+/).map(id => env.anchors.referenceId(id)).join(' ');
      if (numeric[index]) props.className = 'is-numeric';
      const align = attrs.align && localHtmlAlign(attrs.align);
      if (align) props.style = { textAlign: align };
      return createElement(name, props, renderNodes(env, n.children, visible));
    }
    if (name === 'col' || name === 'colgroup') {
      if (attrs.span !== undefined) props.span = Number(attrs.span);
      if (name === 'col') return createElement('col', props);
    }
    return createElement(name, props, (n.children ?? []).map((child, i) => structural(child, i)));
  };
  const caption = node.children?.find(n => n.name === 'caption');
  const title = caption
    ? renderNodes(env, (caption.children ?? []).flatMap(n => n.type === 'paragraph' ? n.children ?? [] : [n]), visible, false)
    : env.t('Table', '表格');
  return (
    <VisualFrame key={key} className="local-visual-table-block local-html-table-block" label={title}>
      <TableSurface tableProps={{ ...safeHtmlProps(env, node), ...(merged ? { 'data-merged': 'true' } : {}) }}>
        <caption {...(caption ? safeHtmlProps(env, caption) : {})} className="local-visual-sr-only">{caption ? text(caption) : env.t('Table', '表格')}</caption>
        {(node.children ?? []).filter(child => child.name !== 'caption').map(child => structural(child))}
      </TableSurface>
    </VisualFrame>
  );
}

interface LocalBlockProps {
  node: LocalNode;
  index: number;
  visible: boolean;
  env: RenderEnv;
  depValues: readonly LocalValue[] | null;
  resetToken: number;
  condition?: LenientPropRead;
  subscribeInline?: boolean;
}

function sameProjection(previous: LocalBlockProps, next: LocalBlockProps): boolean {
  const anchorsChanged = previous.env !== next.env;
  if (!anchorsChanged && previous.node === next.node) return true;
  if (anchorsChanged && (!next.env.anchorIndependentKey || previous.env.anchorIndependentKey !== next.env.anchorIndependentKey)) return false;
  return (!next.env.stableComponentKeys || previous.index === next.index)
    && next.env.reuseTranslated?.(previous.node, next.node, anchorsChanged) === true;
}

const blockPropsEqual = (previous: LocalBlockProps, next: LocalBlockProps) =>
  previous.condition === next.condition
  && previous.subscribeInline === next.subscribeInline
  && blockInputsEqual(previous, next, sameProjection(previous, next));

const LocalBlock = memo(function LocalBlock({ node, index, visible, env, condition, subscribeInline }: LocalBlockProps) {
  return renderNode(env, node, index, visible, true, condition, subscribeInline);
}, blockPropsEqual);

const emptySubscription = () => () => {};

function useInlineSubscription(subscriptions: NonNullable<RenderEnv['blockSubscriptions']>, dependencies: NodeDependencies) {
  const subscribe = useCallback((listener: () => void) => subscriptions.subscribe(dependencies, listener), [subscriptions, dependencies]);
  useSyncExternalStore(subscribe, subscriptions.getSnapshot, subscriptions.getSnapshot);
}

function canSubscribeInline(env: RenderEnv, node: LocalNode): boolean {
  return (node.type === 'paragraph' || node.type === 'heading')
    && Boolean(node.children?.some(c => c.type === 'interpolation'))
    && node.children!.every(c => c.type === 'interpolation' || (PROSE_INLINE_TYPES.has(c.type) && env.dependencies.get(c.id)?.length === 0));
}

const LocalInlineInterpolation = memo(function LocalInlineInterpolation({ env, node }: { env: RenderEnv; node: LocalNode }) {
  useInlineSubscription(env.blockSubscriptions!, env.dependencies.get(node.id) ?? null);
  return renderInterpolation(env, node, 'interpolation');
});

function NativeInlineInterpolation({ runtime, expression, subscriptions, dependencies, t }: {
  runtime: LocalRuntime; expression: string; subscriptions: NonNullable<RenderEnv['blockSubscriptions']>; dependencies: NodeDependencies; t: Localize;
}) {
  useInlineSubscription(subscriptions, dependencies);
  try {
    return <span className="local-interpolation">{interpolationText(runtime, expression)}</span>;
  } catch (error) {
    return (
      <LocalRenderIssueScope.Provider value={null}>
        <LocalRenderIssue message={error instanceof Error ? error.message : t('Cannot compute', '无法计算')}><LocalError /></LocalRenderIssue>
      </LocalRenderIssueScope.Provider>
    );
  }
}

function intrinsicProseLines(env: ProjectionEnv, node: LocalNode): number | undefined {
  if (node.range.end - node.range.start < 512 || env.mode !== 'interactive'
    || !('runtime' in env) || env.runtime.document.nodes.length < 200) return;
  let lines = 0;
  for (const child of node.children ?? []) {
    if (child.type === 'break') continue;
    if (child.type !== 'text') return;
    const text = child.value ?? '';
    lines += Math.ceil(text.length / (/[\u3000-\u9fff\uac00-\ud7af]/.test(text) ? 32 : 64));
  }
  return lines > 2 ? Math.min(lines, 8192) : undefined;
}

function renderProseChildren(env: ProjectionEnv, nodes: LocalNode[] | undefined, visible: boolean, subscribeInline?: boolean): ReactNode {
  if (!subscribeInline || !('runtime' in env)) return renderNodes(env, nodes, visible, false);
  return nodes?.map((node, index) => node.type === 'interpolation'
    ? ('nativeMarkdown' in env && env.nativeMarkdown === true
      ? <NativeInlineInterpolation key={nodeKey(env, node, index)} runtime={env.runtime} expression={node.value ?? ''}
          subscriptions={env.blockSubscriptions!} dependencies={env.dependencies.get(node.id) ?? null} t={env.t} />
      : <LocalInlineInterpolation key={nodeKey(env, node, index)} env={env} node={node} />)
    : renderNode(env, node, index, visible, false));
}

const nativeMarkdownNode = (node: LocalNode) => NATIVE_TYPES.has(node.type) && !node.attrs && typeof node.checked !== 'boolean';

function nativeMarkdown(root: LocalNode, inline: boolean): boolean {
  if (!nativeMarkdownNode(root)) return false;
  const pending = root.children?.slice() ?? [];
  const inlineNodes = inline ? new Set(root.children?.filter(c => c.type === 'interpolation')) : undefined;
  while (pending.length) {
    const node = pending.pop()!;
    if (inlineNodes?.has(node) && !node.attrs && node.children === undefined) continue;
    if (!nativeMarkdownNode(node) || node.type === 'heading') return false;
    if (node.children) pending.push(...node.children);
  }
  return true;
}

interface StaticBlockProjection {
  id: string; index: number; stableKeys?: boolean; heading?: string; content: ReactNode;
  mode?: RenderEnv['mode']; runtime?: LocalRuntime; t?: Localize; dependencies?: LocalDocument['dependencies'];
}

type ControlPresentation = ReturnType<typeof createControlPresentation>;
type LiveRootProps = LocalBlockProps & { dependencies?: NodeDependencies; presentation?: ControlPresentation };
type RootProps = LiveRootProps | { nativeContent: ReactNode };
const emptySelection: { node?: LocalNode; snapshot: LocalSnapshot | null } = { snapshot: null };
const nativeStore = { subscribe: emptySubscription, read: () => emptySelection };

const LocalRootBlock = memo(function LocalRootBlock(props: RootProps) {
  const live = 'env' in props ? props : undefined;
  const authoredNode = live?.node, presentation = live?.presentation, dependencies = live?.dependencies ?? null;
  const subscriptions = live?.subscribeInline ? undefined : live?.env.blockSubscriptions;
  const store = useMemo(() => {
    if (!authoredNode) return nativeStore;
    let checkedSnapshot: LocalSnapshot | null | undefined;
    let selected = { node: authoredNode, snapshot: null as LocalSnapshot | null, resetToken: 0, comparable: false };
    return {
      subscribe(listener: () => void) {
        const stopPresentation = presentation?.subscribe(authoredNode.id, listener);
        const stopRuntime = subscriptions?.subscribe(dependencies, listener);
        return () => { stopPresentation?.(); stopRuntime?.(); };
      },
      read() {
        const node = presentation?.nodes.get(authoredNode.id) ?? authoredNode;
        const snapshot = subscriptions?.getSnapshot() ?? null;
        if (node === selected.node && snapshot === checkedSnapshot) return selected;
        checkedSnapshot = snapshot;
        const resetTokens = tryRead(() => subscriptions?.getResetTokens(), undefined);
        const resetToken = resetTokens?.get(node.id) ?? 0;
        const comparable = dependencies !== null && snapshot !== null && resetTokens !== undefined;
        if (node === selected.node && resetToken === selected.resetToken && comparable && selected.comparable
          && dependencies.every(key => Object.is(snapshot.state[key], selected.snapshot!.state[key]))) return selected;
        return selected = { node, snapshot, resetToken, comparable };
      },
    };
  }, [authoredNode, dependencies, presentation, subscriptions]);
  const { node, snapshot } = useSyncExternalStore(
    presentation || subscriptions ? store.subscribe : emptySubscription,
    store.read,
    store.read,
  );
  if ('nativeContent' in props) return props.nativeContent;
  return renderNode(props.env, node!, props.index, props.visible, true, props.condition, props.subscribeInline, snapshot?.revision);
}, (previous, next) => {
  if ('nativeContent' in previous || 'nativeContent' in next) return previous === next;
  if (!previous.env.blockSubscriptions && !next.env.blockSubscriptions) return blockPropsEqual(previous, next);
  return sameProjection(previous, next)
    && previous.presentation === next.presentation && previous.index === next.index
    && previous.visible === next.visible && previous.subscribeInline === next.subscribeInline
    && previous.dependencies === next.dependencies;
});

function renderSubscribedRoot(env: RenderEnv, node: LocalNode, index: number, visible: boolean, presentation?: ControlPresentation) {
  if (node.type === 'htmlIsland') return renderHtmlIsland(env, node, index);
  return (
    <LocalRootBlock
      key={nodeKey(env, node, index)} node={node} index={index} visible={visible} env={env}
      dependencies={env.dependencies.get(node.id)} subscribeInline={canSubscribeInline(env, node)}
      presentation={presentation} depValues={null} resetToken={0}
    />
  );
}

function createControlPresentation() {
  const nodes = new Map<string, LocalNode>(), listeners = new Map<string, () => void>();
  let committed: LocalDocument | undefined;
  return {
    nodes,
    subscribe(id: string, listener: () => void) {
      listeners.set(id, listener);
      return () => { if (listeners.get(id) === listener) listeners.delete(id); };
    },
    commit(document: LocalDocument) {
      const before = committed;
      committed = document;
      if (!before) return;
      const previousRoots = presentationRevision(before)?.roots, nextRoots = presentationRevision(document)?.roots;
      for (let i = 0; i < document.nodes.length; i++) {
        const node = document.nodes[i];
        if (nextRoots && previousRoots ? nextRoots[i] === previousRoots[i] : node.attrs === before.nodes[i].attrs) continue;
        nodes.set(node.id, node);
        listeners.get(node.id)?.();
      }
    },
  };
}

function staticRoot(
  env: RenderEnv, node: LocalNode, index: number,
  cache: WeakMap<object, StaticBlockProjection>, documentDependencies?: LocalDocument['dependencies'],
): ReactNode {
  const identity = staticBlockIdentity(node);
  if (!identity) return;
  const previous = cache.get(identity);
  const heading = node.type === 'heading' ? env.anchors.ids.get(node) : undefined;
  if (previous && previous.id === node.id && previous.index === index
    && previous.stableKeys === env.stableComponentKeys && previous.heading === heading && previous.mode === env.mode
    && (!previous.runtime || (previous.runtime === env.runtime && previous.t === env.t
      && previous.dependencies === documentDependencies && !env.registerRenderIssue))) return previous.content;
  const inline = !!env.blockSubscriptions && !!documentDependencies && !env.registerRenderIssue && canSubscribeInline(env, node);
  if (!nativeMarkdown(node, inline)) return;
  const content = <LocalRootBlock key={nodeKey(env, node, index)}
    nativeContent={renderNode({ ...env, nativeMarkdown: true }, node, index, true, true, undefined, inline)} />;
  cache.set(identity, {
    id: node.id, index, stableKeys: env.stableComponentKeys, heading, mode: env.mode, content,
    ...(inline && { runtime: env.runtime, t: env.t, dependencies: documentDependencies }),
  });
  return content;
}

/** Keep root elements mounted while notifying only roots with changed labels. */
export function useDocumentRootBlocks(
  env: RenderEnv, document: LocalDocument, snapshot: LocalSnapshot,
  resetRevision?: number, projection?: object, deferred?: (index: number) => ReactNode | undefined,
): ReactNode {
  const revision = presentationRevision(document);
  const identity = !env.blockSubscriptions || env.trace ? null
    : revision?.roots ? revision.identity
    : isControlRevision(document) ? controlRevisionIdentity(document) : null;
  const presentation = useMemo(() => identity && createControlPresentation(), [identity]);
  const cache = useRef<{ env: RenderEnv; presentation: ControlPresentation; elements: ReactNode[] } | null>(null);
  const nativeRoots = useMemo(() => new WeakMap<object, StaticBlockProjection>(), []);
  useLayoutEffect(() => { presentation?.commit(document); }, [presentation, document]);
  const state = projection && resetRevision !== undefined ? snapshot.state : snapshot;
  const elements = useMemo(() => projection && resetRevision !== undefined
    ? new WeakMap<LocalNode, ReactNode>() : undefined, [projection, env, state, resetRevision]);
  const blocks = useMemo(() => {
    if (presentation || deferred) return null;
    if (!env.trace && !env.sourceNavigation && document.nodes.length && staticBlockIdentity(document.nodes[0])) {
      return env.blockSubscriptions
        ? document.nodes.map((node, i) => staticRoot(env, node, i, nativeRoots, document.dependencies) ?? renderSubscribedRoot(env, node, i, true))
        : renderNodes(env, document.nodes, true, true, true, nativeRoots, elements);
    }
    return renderNodes(env, document.nodes, true, true, true);
  }, [presentation, env, document, nativeRoots, elements, state, resetRevision, deferred]);
  if (deferred) return renderNodes(env, document.nodes, true, true, true, undefined, undefined, deferred);
  if (!presentation) { cache.current = null; return blocks; }
  if (cache.current?.env !== env || cache.current.presentation !== presentation) {
    cache.current = { env, presentation, elements: document.nodes.map((node, i) => renderSubscribedRoot(env, node, i, true, presentation)) };
  }
  return cache.current.elements;
}

function LocalBranchProvider({ elseId, selection, children }: { elseId: string; selection: boolean | null; children: ReactNode }) {
  const value = useMemo(() => ({ elseId, shown: selection === true, error: selection === null }), [elseId, selection]);
  return <LocalBranchContext.Provider value={value}>{children}</LocalBranchContext.Provider>;
}

const renderStaticConditional = (
  env: ProjectionEnv, node: LocalNode, key: string, visible: boolean, shown: boolean, className: string, label: string,
): ReactNode => (
  <div key={key} className={className} role="group" aria-label={label} hidden={!shown} aria-hidden={!shown}>
    {shown ? renderNodes(env, node.children, visible) : null}
  </div>
);

export function renderNodes(
  env: ProjectionEnv, nodes: LocalNode[] | undefined, visible: boolean, block = true, root = false,
  nativeRoots?: WeakMap<object, StaticBlockProjection>, elements?: WeakMap<LocalNode, ReactNode>,
  deferred?: (index: number) => ReactNode | undefined,
): ReactNode {
  if (!nodes?.length) return null;
  if ('nativeMarkdown' in env && env.nativeMarkdown === true) return nodes.map((node, i) => renderNode(env, node, i, visible, block));
  const definitionFor = (name: string) => env.definitions.get(name);
  if (!('runtime' in env)) {
    const reads = conditionalBranchReads(nodes, definitionFor, env.staticRuntime);
    return nodes.map((node, i) => {
      const branch = reads.get(node)?.();
      return branch && isConditionalBranch(node, 'else', definitionFor)
        ? renderStaticConditional(env, node, nodeKey(env, node, i), visible, branch.selection === true, 'local-if md-if local-else', env.t('Alternative content', '否则内容'))
        : renderNode(env, node, i, visible, block);
    });
  }
  if (!block) return nodes.map((node, i) => renderNode(env, node, i, visible, false));
  if (root && env.blockSubscriptions) return nodes.map((node, i) => deferred?.(i) ?? renderSubscribedRoot(env, node, i, visible));
  let state: Readonly<Record<string, LocalValue>> | null = null;
  let resetTokens: ReadonlyMap<string, number> | null = null;
  try {
    state = env.runtime.snapshot().state;
    resetTokens = env.readResetTokens?.() ?? collectSubtreeResetTokens(env.runtime);
  } catch { state = null; }
  const reads = conditionalBranchReads(nodes, definitionFor, env.runtime);
  const Block = root ? LocalRootBlock : LocalBlock;
  return nodes.map((node, index) => {
    const gap = deferred?.(index);
    if (gap !== undefined) return gap;
    const cached = elements?.get(node);
    if (cached !== undefined) return cached;
    if (nativeRoots) {
      const plain = staticRoot(env, node, index, nativeRoots);
      if (plain !== undefined) return plain;
    }
    const branch = reads.get(node)?.();
    const deps = env.dependencies.get(node.id);
    const depValues = deps == null || state === null || resetTokens === null ? null : deps.map(k => state![k]);
    const key = nodeKey(env, node, index);
    const rendered = (
      <Block key={key} node={node} index={index} visible={visible} env={env}
        depValues={depValues} resetToken={resetTokens?.get(node.id) ?? 0} condition={branch?.condition} />
    );
    const content = branch && isConditionalBranch(node, 'else', definitionFor)
      ? <LocalBranchProvider key={key} elseId={node.id} selection={branch.selection}>{rendered}</LocalBranchProvider>
      : rendered;
    elements?.set(node, content);
    return content;
  });
}

function fallbackSource(env: ProjectionEnv, node: LocalNode): string {
  if (typeof node.value === 'string') return node.value;
  const { start, end } = node.range;
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start
    ? ('runtime' in env ? env.runtime.document.source : env.source).slice(start, end)
    : '';
}

const renderFallback = (env: ProjectionEnv, node: LocalNode, key: string, block: boolean): ReactNode => (
  <span key={key} className={block ? 'local-fallback local-fallback-block' : 'local-fallback local-fallback-inline'}
    title={env.t('Unsupported syntax shown as source', '未支持的语法，已按源码原样显示')}
    {...sourceProps(env, node)} data-local-fallback="">
    {fallbackSource(env, node)}
  </span>
);

function withRenderIssueScope(env: ProjectionEnv, node: LocalNode, key: string, block: boolean, children: ReactNode): ReactNode {
  if (!('runtime' in env)) return children;
  const value = env.registerRenderIssue
    ? { source: env.runtime.document.source, range: node.macroUseRange ?? node.range, block, register: env.registerRenderIssue }
    : null;
  return <LocalRenderIssueScope.Provider key={key} value={value}>{children}</LocalRenderIssueScope.Provider>;
}

/** Render block-parsed children as inline content for labels and options. */
export function renderInlineNodes(env: ProjectionEnv, nodes: LocalNode[] | undefined, visible: boolean): ReactNode {
  if (!nodes?.length) return null;
  return nodes.map((node, i) => node.type === 'paragraph' || node.type === 'root'
    ? <span key={nodeKey(env, node, i)}>{renderNodes(env, node.children, visible, false)}</span>
    : renderNode(env, node, i, visible, false));
}

function renderFootnoteReference(env: ProjectionEnv, node: LocalNode, key: string): ReactNode {
  const site = env.footnotes.siteFor(node);
  if (!site?.entry) {
    return (
      <span key={key} className="local-footnote-missing" title={env.t('Undefined footnote', '未定义的脚注')} data-local-footnote-missing="">
        {`[^${site?.label || footnoteLabelText(node) || '?'}]`}
      </span>
    );
  }
  const { entry } = site;
  return (
    <sup key={key} className="local-footnote-ref">
      <a id={site.id} href={`#${entry.id}`} className="local-footnote-ref-link" role="doc-noteref"
        data-local-footnote-number={entry.number} aria-label={env.t(`Footnote ${entry.number}`, `脚注 ${entry.number}`)}>
        {entry.number}
      </a>
    </sup>
  );
}

function resolveHostProp(runtime: LocalRuntime, raw: string): LocalHostPropValue {
  const full = FULL_EXPRESSION.exec(raw);
  return tryRead(() => {
    if (!full) return runtime.text(raw);
    const value = runtime.evaluate(full[1]);
    return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
  }, null);
}

function renderHostComponent(env: ProjectionEnv, node: LocalNode, key: string, visible: boolean): ReactNode {
  const name = node.name ?? '';
  const unavailable = (reason: 'renderer' | 'data' | 'error' | 'loading', sdk = false): ReactNode => {
    const message = reason === 'loading'
      ? env.t('Loading host content…', '正在加载宿主内容…')
      : env.t(`Host component <${name}> is unavailable here.`, `宿主组件 <${name}> 在此不可用。`);
    const content = unavailableBadge(key, name, reason, message, sdk);
    return reason === 'loading' ? content : <LocalRenderIssue key={key} message={message}>{content}</LocalRenderIssue>;
  };
  if ('runtime' in env && env.extensionRenderer) {
    try {
      return createElement(Fragment, { key }, env.extensionRenderer(node, extensionEnvironment(env, node, visible, renderNodes, renderInlineNodes)));
    } catch (error) {
      return unavailable(error instanceof LocalReactExtensionMissingError ? 'renderer' : 'error', true);
    }
  }
  const staticView = 'staticRuntime' in env;
  const runtime = staticView ? env.staticRuntime : env.runtime;
  const kind = node.attrs?.kind?.trim() ?? '', ref = node.attrs?.ref?.trim() ?? '';
  const dataKey = kind !== '' && ref !== '' ? `${kind}:${ref}` : null;
  if (dataKey === null && !tryRead(() => hasHostBinding(runtime, node.id), false)
    && node.hostForm !== 'container' && node.hostForm !== 'inline') return unavailable('data');
  const renderer = env.hostRenderer;
  if (!renderer) return unavailable('renderer');
  const render = (data: unknown): ReactNode => {
    try {
      const content = renderer(node, data, legacyHostContext(env, node, visible));
      return staticView || env.registerRenderIssue
        ? <LocalErrorBoundary key={key} revision={env.trace?.sourceRevision ?? 0} resetKey={data} fallback={unavailable('error')}>{content}</LocalErrorBoundary>
        : createElement(Fragment, { key }, content);
    } catch { return unavailable('error'); }
  };
  if (dataKey === null) return render(undefined);
  const data = env.hostData?.[dataKey];
  if (data === undefined) {
    return staticView && env.resolveHostData
      ? <StaticHostData key={key} kind={kind} reference={ref} resolve={env.resolveHostData} render={render} placeholder={unavailable} />
      : unavailable('data');
  }
  return render(data);
}

function legacyHostContext(env: ProjectionEnv, node: LocalNode, visible: boolean): LocalHostComponentContext {
  const staticView = 'staticRuntime' in env, runtime = staticView ? env.staticRuntime : env.runtime;
  const props: Record<string, LocalHostPropValue> = {};
  for (const [propName, raw] of Object.entries(node.attrs ?? {})) {
    if (propName === 'bind' || propName === 'initial' || propName === 'disabled') continue;
    props[propName] = staticView || (node.literalAttributes && raw.includes('{{')) || node.macroLiteralAttrs?.includes(propName)
      ? raw : resolveHostProp(runtime, raw);
  }
  const disabledRead = readBooleanAttr(runtime, node, 'disabled', false);
  return {
    runtime, visible, mode: env.mode,
    render: (nodes, nextVisible = true) => renderNodes(env, nodes ?? node.children ?? [], nextVisible),
    value: tryRead(() => runtime.get(node), null),
    setValue: (next: LocalValue): boolean => {
      if (staticView) return false;
      return tryRead(() => {
        const diagnostics = runtime.set(node, next);
        if (diagnostics.length) { env.report?.(diagnostics); return false; }
        return true;
      }, false);
    },
    disabled: disabledRead.ok ? disabledRead.value : true,
    resetToken: tryRead(() => runtime.resetToken(node), 0),
    props: Object.freeze(props),
    report: (diagnostics) => env.report?.(diagnostics),
  };
}

function renderDeepContainerChain(env: ProjectionEnv, node: LocalNode, visible: boolean, rootKey: string): ReactNode | undefined {
  const plain = (n: LocalNode) => n.type === 'blockquote' || n.type === 'list' || (n.type === 'listItem' && typeof n.checked !== 'boolean');
  if (!plain(node) || node.children?.length !== 1 || !plain(node.children[0])) return;
  const chain: LocalNode[] = [];
  let current = node;
  while (chain.push(current) && current.children?.length === 1 && plain(current.children[0])) current = current.children[0];
  if (chain.length < 32) return;
  let children = renderNodes(env, current.children, visible);
  for (let i = chain.length - 1; i >= 0; i--) {
    const item = chain[i], props = safeHtmlProps(env, item), key = i === 0 ? rootKey : nodeKey(env, item, 0);
    children = item.type === 'blockquote' ? <blockquote key={key} {...props}>{children}</blockquote>
      : item.type === 'listItem' ? <li key={key} {...props} className="md-list-item">{children}</li>
      : item.ordered ? <ol key={key} {...props} start={item.start ?? 1} className="md-list">{children}</ol>
      : <ul key={key} {...props} className="md-list">{children}</ul>;
  }
  return children;
}

function interpolationText(runtime: LocalRuntime, expression: string): string {
  const text = scalarText(runtime.evaluate(expression));
  if (text === null) throw new Error('Cannot display an array');
  return text;
}

function renderInterpolation(env: RenderEnv, node: LocalNode, key: string): ReactNode {
  try {
    return <span className="local-interpolation" key={key} {...sourceProps(env, node)}>{interpolationText(env.runtime, node.value ?? '')}</span>;
  } catch (error) {
    return withRenderIssueScope(env, node, key, false,
      <LocalRenderIssue key={key} message={error instanceof Error ? error.message : env.t('Cannot compute', '无法计算')}><LocalError /></LocalRenderIssue>);
  }
}

function inlineImageSource(env: ProjectionEnv, node: LocalNode): string | null {
  const range = node.inlineImageRange;
  if (!range) return null;
  const url = ('runtime' in env ? env.runtime.document.source : env.source).slice(range.start, range.end);
  return INLINE_DATA_IMAGE.test(url) && tryRead(() => !env.urlPolicy || env.urlPolicy(url, 'image'), false) ? url : null;
}

function renderTaskMarker(env: ProjectionEnv, checked: boolean): ReactNode {
  const label = checked ? env.t('Completed', '已完成') : env.t('Not completed', '未完成');
  if (env.mode !== 'static') {
    return <input type="checkbox" className="md-task-checkbox" checked={checked} readOnly tabIndex={-1} aria-label={label} />;
  }
  return (
    <span className="md-task-marker" role="img" data-checked={checked ? '' : undefined} aria-label={label}>
      {checked ? (
        <svg className="local-static-check-icon" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true" focusable="false">
          <path d="M4.25 9.25 7.25 12.25 13.75 5.75" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
    </span>
  );
}

function renderNode(
  env: ProjectionEnv, node: LocalNode, index: number, visible: boolean,
  block = true, condition?: LenientPropRead, subscribeInline?: boolean, revision?: number,
): ReactNode {
  if ('runtime' in env && env.reuseTranslated) node = env.readSourceNode?.(node.id, node) ?? node;
  const key = nodeKey(env, node, index);
  if (node.type === 'component') {
    if (!('runtime' in env)) {
      return node.name === 'if'
        ? renderStaticConditional(env, node, key, visible, node.attrs?.when === 'true', 'local-if md-if', env.t('Conditional content', '条件内容'))
        : renderStaticComponent(env, node, key, visible);
    }
    return withRenderIssueScope(env, node, key, block, (
      <LocalErrorBoundary key={key} revision={revision ?? runtimeRevision(env.runtime)}>
        {renderComponent(env, node, visible, condition)}
      </LocalErrorBoundary>
    ));
  }
  const chain = renderDeepContainerChain(env, node, visible, key);
  if (chain !== undefined) return chain;
  const simple = SIMPLE_TAGS[node.type];
  if (simple) return createElement(simple[0], { key, ...safeHtmlProps(env, node) }, renderNodes(env, node.children, visible, simple[1]));
  const leaf = LEAF_TAGS[node.type];
  if (leaf) return createElement(leaf[0], { key, ...(leaf[1] ? { className: leaf[1] } : {}), ...(leaf[2] ? safeHtmlProps(env, node) : {}) }, node.value ?? '');

  switch (node.type) {
    case 'htmlIsland': return renderHtmlIsland(env, node, index);
    case 'root': return <div key={key}>{renderNodes(env, node.children, visible)}</div>;
    case 'heading':
      return createElement(headingTag(node.depth), { key, id: env.anchors.ids.get(node), ...safeHtmlProps(env, node), ...sourceProps(env, node) },
        renderProseChildren(env, node.children, visible, subscribeInline));
    case 'paragraph':
      return <p key={key} {...safeHtmlProps(env, node)} {...sourceProps(env, node)} data-rmd-prose-lines={intrinsicProseLines(env, node)}>
        {renderProseChildren(env, node.children, visible, subscribeInline)}
      </p>;
    case 'code':
      return <CodeBlockCore key={key} highlighter={env.views.highlight?.code} value={node.value ?? ''} language={node.lang ?? undefined} mode={env.mode} htmlProps={safeHtmlProps(env, node)} />;
    case 'blockquote': return <blockquote key={key} {...safeHtmlProps(env, node)} {...sourceProps(env, node)}>{renderNodes(env, node.children, visible)}</blockquote>;
    case 'break': return <br key={key} {...safeHtmlProps(env, node)} />;
    case 'thematicBreak': return <hr key={key} {...safeHtmlProps(env, node)} />;
    case 'details': {
      if (!('runtime' in env)) {
        const { summary, body } = splitHtmlDetailsChildren(node.children ?? []);
        const summaryContent = summary ? <span {...safeHtmlProps(env, summary)}>{renderInlineNodes(env, summary.children, visible)}</span> : env.t('Details', '折叠内容');
        return <StaticHtmlDetails key={key} groupLabel={env.t('Accordion', '折叠面板')} nodeProps={safeHtmlProps(env, node)} summaryContent={summaryContent} bodyContent={renderNodes(env, body, visible)} />;
      }
      return <HtmlDetailsView key={key} node={node} visible={visible} renderInlineNodes={renderInlineNodes} safeHtmlProps={safeHtmlProps} />;
    }
    case 'list':
      return node.ordered
        ? <ol key={key} start={node.start ?? 1} className="md-list" {...safeHtmlProps(env, node)}>{renderNodes(env, node.children, visible)}</ol>
        : <ul key={key} className="md-list" {...safeHtmlProps(env, node)}>{renderNodes(env, node.children, visible)}</ul>;
    case 'listItem': {
      const task = typeof node.checked === 'boolean';
      return (
        <li key={key} className={task ? 'md-list-item md-task-item' : 'md-list-item'} {...safeHtmlProps(env, node)} {...sourceProps(env, node)}>
          {task ? renderTaskMarker(env, node.checked === true) : null}
          {renderNodes(env, node.children, visible)}
        </li>
      );
    }
    case 'link': {
      const allowedHref = safeUrl(node.url, 'link', env.urlPolicy);
      if (!allowedHref) {
        return <span {...safeHtmlProps(env, node)} className="md-link-rejected" key={key} title={env.t('Unsafe link URL rejected', '已拒绝不安全的链接地址')}>{renderNodes(env, node.children, visible, false)}</span>;
      }
      const href = env.anchors.resolve(allowedHref), external = /^https?:/i.test(href);
      const target = node.attrs?.target ?? (external ? '_blank' : undefined);
      return <a key={key} {...safeHtmlProps(env, node)} href={href} title={node.title ?? undefined} target={target}
        rel={localHtmlLinkRel(node.attrs?.rel ?? (external ? 'noopener noreferrer' : undefined), target)}>
        {renderNodes(env, node.children, visible, false)}
      </a>;
    }
    case 'image': {
      const accepted = node.inlineImageRange ? inlineImageSource(env, node) : safeUrl(node.url, 'image', env.urlPolicy);
      const src = accepted && env.imageResolver
        ? tryRead(() => { const mapped = env.imageResolver!(accepted); return typeof mapped === 'string' && mapped.trim() !== '' ? mapped : null; }, null)
        : accepted;
      if (!src) {
        const alt = node.alt ? env.t(`: ${node.alt}`, `：${node.alt}`) : '';
        return <span className="md-image-rejected" key={key} {...safeHtmlProps(env, node)}>[{env.t('Unsafe image rejected', '已拒绝不安全的图片')}{alt}]</span>;
      }
      const ImageView = 'runtime' in env && env.inlineImageBlobs && env.mode === 'interactive'
        && node.inlineImageRange && src === accepted && src.length >= 64 * 1024 ? InlineImagePreview : ZoomableImage;
      return <ImageView key={key} src={src} alt={node.alt ?? ''} title={node.title ?? undefined} mode={env.mode} rootRef={env.rootRef}
        imageProps={node.attrs === undefined ? undefined : { ...safeHtmlProps(env, node), width: node.width, height: node.height }} />;
    }
    case 'htmlTable': return renderNativeTable(env, node, visible, key);
    case 'table': {
      const [headRow, ...bodyRows] = node.children ?? [];
      const native = 'nativeMarkdown' in env && env.nativeMarkdown === true;
      return (
        <div className="md-table-scroll" key={key}>
          <table className="md-table">
            {headRow ? <thead><tr>{renderTableCells(env, headRow, 'th', node.align, visible)}</tr></thead> : null}
            {bodyRows.length ? (
              <tbody>
                {bodyRows.map((row, rowIndex) => native
                  ? <NativeMarkdownRow key={nodeKey(env, row, rowIndex)} env={env} row={row} align={node.align} visible={visible} />
                  : <tr key={nodeKey(env, row, rowIndex)}>{renderTableCells(env, row, 'td', node.align, visible)}</tr>)}
              </tbody>
            ) : null}
          </table>
        </div>
      );
    }
    case 'tableRow': return <tr key={key}>{renderTableCells(env, node, 'td', undefined, visible)}</tr>;
    case 'tableCell': return <td key={key} style={{ textAlign: node.align?.[0] ?? undefined }}>{renderNodes(env, node.children, visible, false)}</td>;
    case 'interpolation': return 'runtime' in env ? renderInterpolation(env, node, key) : null;
    case 'math':
    case 'inlineMath': {
      const display = node.type === 'math';
      return (
        <span key={key} className={display ? 'local-math-display' : 'local-math-inline'} {...sourceProps(env, node)}>
          <LocalErrorBoundary revision={'runtime' in env ? runtimeRevision(env.runtime) : 0}>
            <DocumentMath source={node.value ?? ''} display={display} />
          </LocalErrorBoundary>
        </span>
      );
    }
    case 'extendedHtml':
      return env.capabilityPolicy?.enableExtendedHtml && env.views.html ? (
        <ExtendedHtmlFragmentCore html={env.views.html} key={key} inline={!block} source={fallbackSource(env, node)}
          sourceAttributes={sourceProps(env, node)} policy={env.capabilityPolicy} allowedFrameOrigins={env.allowedFrameOrigins}
          onDiagnostics={items => env.report?.(items.map(item => {
            const start = node.range.start + item.range.start;
            return { ...item, ...sourcePosition(env, start), range: { start, end: node.range.start + item.range.end } };
          }))} />
      ) : renderFallback(env, node, key, block);
    case 'fallback': return renderFallback(env, node, key, block);
    case 'footnoteReference': return renderFootnoteReference(env, node, key);
    case 'footnoteDefinition':
    case 'comment':
    case 'definition': return null;
    case 'hostComponent':
      return withRenderIssueScope(env, node, key, block, 'staticRuntime' in env && env.sdkHostNames.has(node.name ?? '')
        ? renderStaticComponent(env, node, key, visible)
        : renderHostComponent(env, node, key, visible));
    case 'externalSlot':
      return withRenderIssueScope(env, node, key, block, (
        <LocalErrorBoundary key={key} revision={env.trace?.sourceRevision ?? 0}>
          <StaticExternalSlot slot={{ name: node.name ?? '', locale: env.locale, range: node.range }} trace={env.trace} report={env.report}
            position={env.report ? () => sourcePosition(env, node.range.start) : undefined}
            render={'renderExternalSlot' in env ? env.renderExternalSlot : undefined}
            resolver={'resolveExternalSlot' in env ? env.resolveExternalSlot : undefined} />
        </LocalErrorBoundary>
      ));
    default:
      if (node.children?.length) return <span key={key}>{renderNodes(env, node.children, visible, block)}</span>;
      return typeof node.value === 'string' ? <span key={key}>{node.value}</span> : null;
  }
}

const NativeMarkdownRow = memo(function NativeMarkdownRow({ env, row, align, visible }: {
  env: ProjectionEnv; row: LocalNode; align: LocalNode['align']; visible: boolean;
}) {
  return <tr>{renderTableCells(env, row, 'td', align, visible)}</tr>;
}, (before, after) => {
  const identity = staticBlockIdentity(before.row);
  return (before.row === after.row || (identity !== undefined && identity === staticBlockIdentity(after.row)))
    && before.visible === after.visible && before.align === after.align
    && ('stableComponentKeys' in before.env ? before.env.stableComponentKeys : undefined)
      === ('stableComponentKeys' in after.env ? after.env.stableComponentKeys : undefined);
});

const renderTableCells = (
  env: ProjectionEnv, row: LocalNode, tag: 'th' | 'td',
  tableAlign: ('left' | 'center' | 'right' | null)[] | undefined, visible: boolean,
): ReactNode => (row.children ?? []).map((cell, index) => createElement(
  tag,
  { key: nodeKey(env, cell, index), style: { textAlign: cell.align?.[0] ?? row.align?.[index] ?? tableAlign?.[index] ?? undefined } },
  renderNodes(env, cell.children, visible, false),
));

function renderStaticComponent(env: StaticRenderEnv, node: LocalNode, key: string, visible: boolean): ReactNode {
  const name = node.name ?? '';
  if (METADATA_COMPONENTS.has(name)) return null;
  const unavailable = (reason: 'renderer' | 'error') =>
    unavailableBadge(key, name, reason, env.t(`Component <${name}> is unavailable here.`, `组件 <${name}> 在此不可用。`), true);
  if (!env.componentRenderer) return unavailable('renderer');
  try {
    return (
      <LocalErrorBoundary key={key} revision={0}>
        {env.componentRenderer(node, staticExtensionEnvironment(env, node, visible, renderNodes, renderInlineNodes))}
      </LocalErrorBoundary>
    );
  } catch (error) {
    return unavailable(error instanceof LocalReactExtensionMissingError ? 'renderer' : 'error');
  }
}

function renderComponent(env: RenderEnv, node: LocalNode, visible: boolean, condition?: LenientPropRead): ReactNode {
  const name = node.name ?? '';
  if (METADATA_COMPONENTS.has(name)) return null;
  const renderer = env.componentRenderer ?? env.extensionRenderer;
  if (renderer) {
    try {
      const environment = extensionEnvironment(env, node, visible, renderNodes, renderInlineNodes);
      if (condition) environment.branchCondition = condition;
      return renderer(node, environment);
    } catch (error) {
      if (!(error instanceof LocalReactExtensionMissingError)) throw error;
    }
  }
  return (
    <LocalRenderIssue message={env.t(`Unknown component "${name}"`, `未知组件“${name}”`)}>
      <span className="component-error">
        {env.t('Unknown component "', '未知组件“')}{name || env.t('(missing name)', '（缺少名称）')}{env.t('"', '”')}
      </span>
    </LocalRenderIssue>
  );
}

/** One document-wide endnote list with backlinks for every reference occurrence. */
export function EndnotesView({ entries, env, t, titleId }: {
  entries: readonly LocalFootnoteEntry[]; env: ProjectionEnv; t: Localize; titleId: string;
}) {
  return (
    <section className="local-footnotes" role="doc-endnotes" aria-labelledby={titleId} data-local-footnotes="">
      <h2 id={titleId} className="local-footnotes-title">{t('Footnotes', '脚注')}</h2>
      <ol className="local-footnotes-list">
        {entries.map((entry) => {
          const multiple = entry.references.length > 1;
          const body = entry.definition.children?.length
            ? renderNodes(env, entry.definition.children, true)
            : typeof entry.definition.value === 'string' && entry.definition.value !== '' ? <p>{entry.definition.value}</p> : null;
          return (
            <li key={entry.id} id={entry.id} className="local-footnote" data-local-footnote-number={entry.number}>
              <div className="local-footnote-body">{body}</div>
              <span className="local-footnote-backlinks">
                {entry.references.map((reference, i) => (
                  <a key={reference.id} href={`#${reference.id}`} className="local-footnote-backlink" role="doc-backlink"
                    aria-label={multiple
                      ? t(`Back to reference ${entry.number} (${i + 1} of ${entry.references.length})`, `返回脚注 ${entry.number} 的第 ${i + 1} 处引用`)
                      : t(`Back to reference ${entry.number}`, `返回脚注 ${entry.number}`)}>
                    {'↩'}
                  </a>
                ))}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
