import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { Diagnostic, LocalDocument, LocalRuntime, LocalValue } from '../../../local/types';
import { SharedComponentLoader, type LocalReactTraceContext } from '../../component-loader';
import { localize } from '../../localization';
import { RenderLifecycle } from '../../render-lifecycle';
import type { LocalStaticExternalSlot } from './view-render-context';

export type LocalStaticHostDataResolver = (input: { readonly kind: string; readonly ref: string; readonly signal: AbortSignal }) => unknown;

type SlotComponent = ComponentType<LocalStaticExternalSlot>;
export type LocalStaticExternalResolver = (input: { readonly name: string; readonly signal: AbortSignal }) => SlotComponent | null | PromiseLike<SlotComponent | null>;

const loaders = new WeakMap<LocalStaticExternalResolver, SharedComponentLoader<{ name: string }, SlotComponent>>();

/** Read-only runtime projection for a compiler-proven static document. */
export function createStaticRuntime(document: LocalDocument): LocalRuntime {
  const state = Object.freeze({ ...document.initialState }) as Readonly<Record<string, LocalValue>>;
  const readOnly = (): never => { throw new Error('Static rendering has no writable runtime state.'); };
  const noop = () => {};
  return Object.freeze({
    document,
    snapshot: () => ({ revision: 0, state }),
    get: () => null, set: readOnly, setMany: readOnly,
    parameterNames: () => Object.freeze(Object.keys(document.bindings ?? {})),
    getParameter: (name: string) => state[name], getParameters: () => state,
    readSubmissionFields: (fields: readonly string[]) => ({ ok: false as const, field: fields[0] ?? '', reason: 'unavailable' as const }),
    registerSubmissionField: () => noop,
    setParameter: readOnly, setParameters: readOnly,
    getExternal: () => undefined, getExternalValues: () => Object.freeze({}), setExternalValues: readOnly,
    evaluate: (): never => { throw new Error('Static rendering does not evaluate expressions.'); },
    validate: () => [], text: (template: string) => template,
    reset: readOnly, resetToken: () => 0, subscribe: () => noop, dispose: noop,
  });
}

export function StaticHostData({ kind, reference, resolve, render, placeholder }: {
  kind: string; reference: string; resolve: LocalStaticHostDataResolver;
  render: (data: unknown) => ReactNode; placeholder: (reason: 'loading' | 'data' | 'error') => ReactNode;
}) {
  const request = useMemo(() => ({ kind, ref: reference, resolve }), [kind, reference, resolve]);
  const [result, setResult] = useState<{ request: typeof request; data?: unknown; failed?: true }>();
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    void Promise.resolve()
      .then(() => signal.aborted ? undefined : request.resolve({ kind: request.kind, ref: request.ref, signal }))
      .then(data => { if (!signal.aborted) setResult({ request, data }); }, () => { if (!signal.aborted) setResult({ request, failed: true }); });
    return () => controller.abort();
  }, [request]);
  if (result?.request !== request) return placeholder('loading');
  return result.failed ? placeholder('error') : result.data === undefined ? placeholder('data') : render(result.data);
}

type SlotProps = {
  slot: LocalStaticExternalSlot;
  render?: (slot: LocalStaticExternalSlot) => ReactNode;
  resolver?: LocalStaticExternalResolver;
  trace?: LocalReactTraceContext;
  report?: (diagnostics: Diagnostic[]) => void;
  position?: () => Pick<Diagnostic, 'line' | 'column'>;
};

export function StaticExternalSlot({ slot, render, resolver, trace, report, position }: SlotProps) {
  const failure = useRef<unknown>(null), reported = useRef(false);
  let content: ReactNode = null;
  if (render) {
    try { content = render(slot); failure.current = null; } catch (error) { failure.current = error; }
  }
  if (content != null) { reported.current = false; return content; }
  if (failure.current !== null) {
    if (!reported.current) {
      reported.current = true;
      try {
        report?.([{
          code: 'local.extension.render',
          message: `External slot "${slot.name}" failed: ${failure.current instanceof Error ? failure.current.message : String(failure.current)}`,
          severity: 'error', range: slot.range, ...(position?.() ?? { line: 1, column: 1 }), phase: 'host', recoverable: true,
        }]);
      } catch { /* host isolation */ }
    }
    return <span data-rhm-external-slot={slot.name} data-local-host-reason="error" role="note">{localize(slot.locale, 'Content unavailable', '内容暂不可用')}</span>;
  }
  return resolver
    ? <DeferredExternalSlot slot={slot} resolver={resolver} trace={trace} report={report} position={position} />
    : <span data-rhm-external-slot={slot.name}>{localize(slot.locale, 'Content unavailable', '内容暂不可用')}</span>;
}

function DeferredExternalSlot({ slot, resolver, trace, report, position }: Omit<SlotProps, 'render'> & { resolver: LocalStaticExternalResolver }) {
  let loader = loaders.get(resolver);
  if (!loader) loaders.set(resolver, loader = new SharedComponentLoader(resolver, d => d.name, (_d, c) => typeof c === 'function' ? c : null));
  const definition = useMemo(() => ({ name: slot.name }), [slot.name]);
  const subscribe = useCallback((notify: () => void) => loader.subscribe(definition, notify, trace), [loader, definition, trace]);
  const snapshot = useCallback(() => loader.snapshot(definition), [loader, definition]);
  const state = useSyncExternalStore(subscribe, snapshot, loader.serverSnapshot);
  const reported = useRef(false);
  const loading = state.status === 'loading';
  const code = loading ? 'local.extension.load' : 'local.extension.load-failed';
  const message = loading ? localize(slot.locale, 'Loading component…', '正在加载组件…') : localize(slot.locale, 'The component could not be loaded.', '组件加载失败。');
  useEffect(() => {
    if (state.status !== 'failed') { reported.current = false; return; }
    if (reported.current || !report || !position) return;
    reported.current = true;
    report([{ code, message, messageKey: code, severity: 'warning', range: slot.range, ...position(), phase: 'host', recoverable: true }]);
  }, [state.status, report, code, message, slot.range, position]);
  if (state.status === 'ready') {
    return <>{trace?.observer?.onTrace && <RenderLifecycle trace={trace} component={definition} />}<state.component {...slot} /></>;
  }
  return (
    <span data-rhm-external-slot={slot.name} data-rhm-component-load={state.status} role="status">
      {message}{!loading && <button type="button" onClick={() => loader.retry(definition, trace)}>{localize(slot.locale, 'Retry', '重试')}</button>}
    </span>
  );
}
