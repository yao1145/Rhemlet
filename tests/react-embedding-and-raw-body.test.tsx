import { readFileSync } from 'node:fs';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileLocal,
  createLocalRuntime,
  createLocalRuntimePool,
  localCompileOptionsKey,
} from '../src/local';
import { readLocalCompileOptions } from '../src/assemblies/default-options';
import {
  createLocalAuthoringLookup,
  createLocalComponentCatalog,
  localComponentCatalogKey,
} from '../src/authoring';
import { compileLocalStreamingTracked } from '../src/compiler/core/session/streaming';
import { createLocalCompileSession } from '../src/compiler/frontends/javascript/compile-session';
import {
  applyLocalResultPatch,
  applySharedLocalResultPatch,
  encodeLocalResultPatch,
} from '../src/compiler/transport/compile-patch';
import {
  startLocalCompileWorker,
  type LocalCompileWorker,
  type LocalCompileWorkerRequest,
} from '../src/compiler/transport/worker';
import { localWorkerOptionsKey, snapshotCompileOptions } from '../src/compiler/transport/worker-job';
import { defaultReactPreset } from '../src/components/default-preset';
import dataPack from '../src/components/packs/data';
import layoutPack from '../src/components/packs/layout';
import visualsPack from '../src/components/packs/visuals';
import { hasRangeShift, sameRangeIdentity } from '../src/local/compilation/range-identity';
import { formatLocalDiagnostic } from '../src/local/configuration/diagnostics';
import { portableCompileOptions } from '../src/local/configuration/portable-options';
import { createHeadingAnchors } from '../src/local/parsing/heading-anchors';
import { createLocalStateFile } from '../src/local/runtime/state';
import {
  analyzeLocalSource,
  completeLocalSource,
  formatLocalSource,
  renameLocalBinding,
} from '../src/local/source/authoring';
import { walkLocalNodes } from '../src/local/source/source-context';
import { createLocalCompilePool } from '../src/local/transport/worker-pool';
import type {
  Diagnostic,
  LocalCompileOptions,
  LocalCompileResult,
  LocalDocument,
  LocalHostComponentSchema,
  LocalNode,
} from '../src/local/types';
import {
  createDiagnosticReport,
  createLocalPerformanceReport,
  type LocalTraceEvent,
} from '../src/observability';
import {
  createDeferredReactConfig,
  defineReactComponent,
  LocalDocumentView,
  type LocalHostRenderer,
} from '../src/react';
import { LocalComponentLoader } from '../src/react/component-loader';
import { createReactHost, deriveLocalReactPreset } from '../src/react/packed';
import { createHeadingLookup } from '../src/react/rendering/document/heading-lookup';
import { createRangeReuse } from '../src/react/rendering/document/range-reuse';
import {
  projectAnchors,
  sameAnchorProjection,
} from '../src/react/rendering/document/view-revision';
import type { LocalReactConfig } from '../src/react/sdk-core';
import { renderLocalStaticDocument, renderLocalStaticMarkup } from '../src/react/server';
import {
  canonicalLocalComponent,
  createLocalConfig,
  defineLocalComponent,
  deriveLocalPreset,
  LOCAL_COMPONENT_PROTOCOL,
  readLocalComponentManifest,
} from '../src/sdk';
import {
  componentSchemaFromDefinition,
  normalizedComponentFromDefinition,
} from '../src/sdk/registry-core';
import { createShareableHtml } from '../src/shareable';
import { prepareStandaloneDocument } from '../src/standalone/prepare';

type EffectEntry = {
  deps?: unknown[];
  fn: () => void | (() => void);
  cleanup?: () => void;
};

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps?: unknown[]; value: unknown }>;
  effects: EffectEntry[];
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  transitionCalls: number;
  flushSyncCalls: number;
  pendingRerender: boolean;
}

const sameDeps = (a?: unknown[], b?: unknown[]) =>
  a !== undefined &&
  b !== undefined &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]));

let activeHarness: HarnessState | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    startTransition(fn: () => void) {
      if (!activeHarness) return actual.startTransition(fn);
      activeHarness.transitionCalls += 1;
      fn();
    },
    useSyncExternalStore(
      sub: () => () => void,
      getClient: () => unknown,
      getServer?: () => unknown,
    ) {
      if (!activeHarness) {
        return actual.useSyncExternalStore(sub, getClient, getServer);
      }
      return getClient();
    },
    useRef(initial: unknown) {
      if (!activeHarness) return actual.useRef(initial);
      const h = activeHarness;
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx];
    },
    useState(initial: unknown) {
      if (!activeHarness) return actual.useState(initial);
      const h = activeHarness;
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown) => {
        const value =
          typeof next === 'function'
            ? (next as (prev: unknown) => unknown)(h.states[idx])
            : next;
        if (!Object.is(h.states[idx], value)) {
          h.states[idx] = value;
          h.pendingRerender = true;
        }
      };
      return [h.states[idx], set];
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      if (!activeHarness) return actual.useMemo(factory, deps as unknown[]);
      const h = activeHarness;
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = factory();
      h.memos[idx] = { deps, value };
      return value;
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useLayoutEffect(fn, deps);
      const h = activeHarness;
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        h.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
      }
    },
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    flushSync(fn: () => unknown) {
      if (!activeHarness) return actual.flushSync(fn);
      activeHarness.flushSyncCalls += 1;
      return fn();
    },
  };
});

import { useProgressiveRoots } from '../src/react/rendering/document/use-progressive-roots';

type CompileSuccess = Extract<LocalCompileResult, { ok: true }>;

function compileOk(source: string, options?: LocalCompileOptions): CompileSuccess {
  const result = compileLocal(source, options);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('\n'));
  return result;
}

function compileDocument(source: string, options?: LocalCompileOptions): LocalDocument {
  return compileOk(source, options).document;
}

/* ------------------------------------------- embedding & static pipeline */

describe('embedding and static rendering', () => {
  const hostOptions = {
    hostComponents: [
      {
        name: 'host-widget',
        form: 'leaf',
        props: { kind: { kind: 'string' }, ref: { kind: 'string' } },
      },
      { name: 'host-panel', form: 'container', props: {} },
    ],
  } as const;

  it('renders original legacy host nodes synchronously and isolates missing data and callback failures', () => {
    const source =
      '<host-widget kind="x" ref="good"/>\n\n<host-widget kind="x" ref="bad"/>\n\n' +
      '<host-widget kind="x" ref="missing"/>\n\n<host-panel>**Child**</host-panel>\n\nAfter';
    const document = compileDocument(source, {
      ...hostOptions,
      embedding: { allowInteractive: false },
    });
    const canonicalDoc = structuredClone(document);
    const widgets = [...walkLocalNodes(document.nodes)].filter(
      (node) => node.name === 'host-widget',
    );
    const hostRenderer: LocalHostRenderer = (node, data, ctx) => {
      if (node === widgets[1]) throw new Error('widget failed');
      if (node.name === 'host-panel') return <section>{ctx.render()}</section>;
      expect(node).toBe(widgets[0]);
      expect(source.slice(node.range.start, node.range.end)).toBe(
        '<host-widget kind="x" ref="good"/>',
      );
      expect(ctx.runtime.document).toBe(document);
      expect(ctx.mode).toBe('static');
      expect(ctx.props.ref).toBe('good');
      expect(ctx.setValue('no')).toBe(false);
      return <b>{String(data)}</b>;
    };
    expect(document).toMatchObject({
      requiresRuntime: false,
      usedComponents: ['host-widget', 'host-panel'],
    });
    const result = renderLocalStaticMarkup({
      document,
      hostRenderer,
      hostData: { 'x:good': 0, 'x:bad': true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.markup).toContain('<b>0</b>');
    expect(result.markup).toContain('data-local-host-reason="error"');
    expect(result.markup).toContain('data-local-host-reason="data"');
    expect(result.markup).toContain('<strong><span>Child</span></strong>');
    expect(result.markup).toContain('After');
    expect(document).toEqual(canonicalDoc);
  });

  it('uses a deterministic server placeholder for missing async host data', () => {
    const document = compileDocument('<host-widget kind="x" ref="pending"/>', hostOptions);
    const resolveHostData = vi.fn(() => Promise.resolve(null));
    const render = () =>
      renderLocalStaticMarkup({
        document,
        resolveHostData,
        hostRenderer: () => <b>Ready</b>,
      });
    expect(render()).toMatchObject({
      ok: true,
      markup: expect.stringContaining('data-rhm-host-data="loading"'),
    });
    expect(render()).toEqual(render());
    expect(resolveHostData).not.toHaveBeenCalled();
  });

  it('prunes a component whose attribute fails semantic validation and rebuilds its bindings', () => {
    const result = compileLocal('<input bind="broken" label="{{ missing }}" />\n\nAfter', {
      embedding: { onUnsupported: 'fallback' },
    });
    expect(result).toMatchObject({
      ok: true,
      diagnostics: [expect.objectContaining({ code: 'local.embedding.attribute' })],
      document: { bindings: {}, requiresRuntime: false },
    });
    expect(
      compileLocal('Before {{ unfinished\n\nAfter', { embedding: { expressions: 'literal' } }),
    ).toMatchObject({ ok: true });
    const conditional = compileDocument('<if when="true">\n\nStatic branch\n\n</if>', {
      embedding: { expressions: 'literal', allowInteractive: false, onUnsupported: 'fallback' },
    });
    expect(conditional.requiresRuntime).toBe(false);
    expect(renderLocalStaticMarkup({ document: conditional })).toMatchObject({
      ok: true,
      markup: expect.stringContaining('class="local-if md-if"'),
    });
  });

  it('renders a selected static pack component without a runtime', () => {
    const layoutSubset = deriveLocalReactPreset(layoutPack, { include: ['card'] });
    const host = createReactHost({ presets: [layoutSubset] });
    const source = '<card title="Selected card">\n\nPack body **bold**\n\n</card>';
    const result = compileLocal(source, {
      ...host.compileOptions,
      embedding: { expressions: 'literal', onUnsupported: 'fallback', allowImages: false },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.requiresRuntime).toBe(false);
    expect(
      [...walkLocalNodes(result.document.nodes)].some(
        (node) => node.type === 'component' && node.name === 'card',
      ),
    ).toBe(true);

    const rendered = renderLocalStaticMarkup({
      document: result.document,
      reactConfig: host.reactConfig,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.markup).toContain('md-card');
    expect(rendered.markup).toContain('Selected card');
    expect(rendered.markup).toContain('<strong>');
    expect(rendered.markup).toContain('Pack body');
    expect(rendered.markup).not.toContain('class="local-if');
  });

  it('keeps sibling content when one static slot renderer throws', () => {
    const document = compileDocument(
      '<external slot="good" />\n\nBetween\n\n<external slot="bad" />\n\nAfter',
      {
        embedding: { allowExternalSlots: true, expressions: 'literal' },
      },
    );
    const diagnostics: Diagnostic[] = [];
    const rendered = renderLocalStaticMarkup({
      document,
      onDiagnostics: (items) => diagnostics.push(...items),
      renderExternalSlot: (slot) => {
        if (slot.name === 'bad') throw new Error('slot exploded');
        return <b>{slot.name}</b>;
      },
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.markup).toContain('<b>good</b>');
    expect(rendered.markup).toContain('Between');
    expect(rendered.markup).toContain('After');
    expect(rendered.markup).toContain('data-local-host-reason="error"');
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: 'local.extension.render', severity: 'error' }),
    );
  });

  it('renders opted-in static external slots through the host or an inert placeholder', () => {
    const document = compileDocument('<external slot="notice" />\n\nAfter', {
      embedding: { allowExternalSlots: true, expressions: 'literal' },
    });
    expect(document).toMatchObject({ requiresRuntime: false, bindings: {} });
    expect(renderLocalStaticMarkup({ document })).toMatchObject({
      ok: true,
      markup: expect.stringContaining('data-rhm-external-slot="notice"'),
    });
    expect(
      renderLocalStaticMarkup({ document, renderExternalSlot: (slot) => <b>{slot.name}</b> }),
    ).toMatchObject({ ok: true, markup: expect.stringContaining('<b>notice</b>') });
    const resolver = vi.fn(() => () => <b>Deferred</b>);
    expect(renderLocalStaticMarkup({ document, resolveExternalSlot: resolver })).toMatchObject({
      ok: true,
      markup: expect.stringContaining('data-rhm-component-load="loading"'),
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('publishes literal source and locatable fallback nodes with no runtime dependencies', () => {
    const source =
      '# Hello {{ missing + }}\n\n![x][ref]\n\n[ref]: https://example.com/a.png\n\n<slider bind="n"/>\n\n<unmounted />\n\nSafe **text**';
    const options = {
      embedding: {
        expressions: 'literal',
        onUnsupported: 'fallback',
        allowImages: false,
        allowInteractive: false,
      },
    } as const;
    const result = compileLocal(source, options);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { document } = result;
    expect(document.requiresRuntime).toBe(false);
    expect(document.bindings).toEqual({});
    const fallback = [...walkLocalNodes(document.nodes)].filter((node) => node.type === 'fallback');
    expect(fallback.map((node) => node.fallback?.code)).toEqual([
      'local.embedding.image',
      'local.embedding.interactive',
      'local.component.unknown',
    ]);
    for (const node of fallback) {
      expect(source.slice(node.fallback?.range.start, node.fallback?.range.end)).toBe(node.value);
    }
    const markup = renderLocalStaticMarkup({ document });
    expect(markup).toMatchObject({ ok: true, markup: expect.stringContaining('{{ missing + }}') });
    if (markup.ok) {
      expect(markup.markup).toContain('&lt;unmounted /&gt;');
      expect(markup.markup).toContain('<strong>');
      expect(markup.markup).not.toContain('<img');
    }
    expect(
      compileLocal(source, { embedding: { ...options.embedding, onUnsupported: 'error' } }).ok,
    ).toBe(false);
    expect(localCompileOptionsKey({ embedding: { expressions: 'evaluate' } })).toBe(
      localCompileOptionsKey(),
    );
    expect(localCompileOptionsKey(options)).not.toBe(localCompileOptionsKey());
    const badAttribute = compileLocal('<slider min="bad" label="Range"/>\n\nAfter', {
      embedding: { onUnsupported: 'fallback' },
    });
    expect(badAttribute).toMatchObject({
      ok: true,
      diagnostics: [expect.objectContaining({ code: 'local.embedding.attribute' })],
      document: { requiresRuntime: false, bindings: {} },
    });
  });

  it('checks runtime capability and keeps compatible string attributes literal', () => {
    const dynamic = compileDocument('<slider bind="n" label="Value"/>\n\n{{ n }}');
    expect(dynamic.requiresRuntime).toBe(true);
    expect(renderLocalStaticMarkup({ document: dynamic })).toMatchObject({ ok: false });
    expect(
      renderLocalStaticMarkup({ document: { ...compileDocument('text'), requiresRuntime: undefined } }),
    ).toMatchObject({ ok: false });
    const conditional = compileDocument(
      '<if when="true">Visible</if>\n\n<if when="false">Hidden text</if>',
      { embedding: { expressions: 'literal' } },
    );
    const rendered = renderLocalStaticMarkup({ document: conditional });
    expect(rendered).toMatchObject({ ok: true, markup: expect.stringContaining('Visible') });
    if (rendered.ok) expect(rendered.markup).not.toContain('Hidden text');
    const source = '<alert title="{{ unknown }}">Body</alert>';
    const literal = compileDocument(source, { embedding: { expressions: 'literal' } });
    const runtime = createLocalRuntime(literal);
    try {
      expect(renderToString(<LocalDocumentView document={literal} runtime={runtime} />)).toContain(
        '{{ unknown }}',
      );
    } finally {
      runtime.dispose();
    }
  });

  it('reuses compatible active and idle runtimes until the last lease releases', () => {
    const pool = createLocalRuntimePool();
    const compiled = compileDocument('A document');
    const first = pool.acquire(compiled, { documentId: 'a' });
    const other = pool.acquire(compiled, { documentId: 'b' });
    first.release();
    const again = pool.acquire(compiled, { documentId: 'a' });
    expect(again.runtime).toBe(first.runtime);
    expect(other.runtime).not.toBe(first.runtime);
    const dispose = vi.spyOn(again.runtime, 'dispose');
    pool.dispose();
    expect(dispose).not.toHaveBeenCalled();
    expect(() => pool.acquire(compiled)).toThrow('disposed');
    first.release();
    again.release();
    other.release();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

function workerSlot(maxDocuments?: number) {
  const jobs: LocalCompileWorkerRequest[] = [];
  const scope = { onmessage: null, postMessage: (data: unknown) => worker.onmessage?.({ data }) };
  const worker: LocalCompileWorker = {
    postMessage: (request) => jobs.push(request),
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    terminate: () => control.dispose(),
  };
  const control = startLocalCompileWorker(scope, { maxDocuments });
  const answer = () =>
    (scope.onmessage as ((event: { data: unknown }) => void) | null)?.({ data: jobs.shift() });
  return { worker, jobs, answer };
}

describe('multi-document worker scheduling', () => {
  it('patches interleaved documents and rebuilds an evicted baseline from full source', async () => {
    for (const capacity of [1, 2]) {
      const slot = workerSlot(capacity);
      const traces: LocalTraceEvent[] = [];
      const pool = createLocalCompilePool({
        workers: 1,
        createWorker: () => slot.worker,
        observer: { onTrace: (event) => traces.push(event) },
      });
      try {
        const submit = async (documentId: string, revision: number, source: string) => {
          const outcome = pool.schedule({ documentId, revision, source });
          await Promise.resolve();
          const request = slot.jobs[0];
          slot.answer();
          return { request, outcome };
        };
        await (await submit('a', 0, 'A0')).outcome;
        await (await submit('b', 0, 'B0')).outcome;
        const { request, outcome } = await submit('a', 1, 'A1');
        expect(request).toMatchObject({ protocol: 'patch-v1', documentId: 'a', baseRevision: 0 });
        if (capacity === 1) {
          expect(slot.jobs[0]).toMatchObject({ documentId: 'a', revision: 1, source: 'A1' });
          slot.answer();
        }
        expect(await outcome).toMatchObject({
          mode: 'worker',
          documentId: 'a',
          revision: 1,
          result: { document: { source: 'A1' } },
        });
        expect(
          traces.find((event) => event.type === 'worker-response' && event.status === 'ok'),
        ).toMatchObject({
          parseMs: expect.any(Number),
          semanticMs: expect.any(Number),
          compiledBlocks: expect.any(Number),
        });
      } finally {
        pool.dispose();
      }
    }
  });

  it('delivers a queued final revision before a newer streaming snapshot', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({
      workers: 1,
      createWorker: () => slot.worker,
      streamingDelayMs: 0,
    });
    try {
      const final = pool
        .schedule({ documentId: 'a', revision: 1, source: 'Final' })
        .catch((error) => error);
      const streaming = pool.schedule({
        documentId: 'a',
        revision: 2,
        source: 'Streaming',
        sourcePhase: 'streaming',
      });
      await Promise.resolve();
      expect(slot.jobs[0]).toMatchObject({ revision: 1 });
      slot.answer();
      expect(await final).toMatchObject({ revision: 1, result: { ok: true } });
      expect(slot.jobs[0]).toMatchObject({ revision: 2 });
      slot.answer();
      expect(await streaming).toMatchObject({ revision: 2, result: { ok: true } });
    } finally {
      pool.dispose();
    }
  });

  it('ages bounded priorities and ignores priority updates for inactive documents', async () => {
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      const active = pool.schedule({ documentId: 'active', revision: 0, source: 'In flight' });
      await Promise.resolve();
      const waiting = pool.schedule({
        documentId: 'waiting',
        revision: 0,
        source: 'Waiting',
        priority: -Number.MAX_VALUE,
      });
      time = 2_100;
      pool.setPriority('future', Number.MAX_VALUE);
      const future = pool.schedule({ documentId: 'future', revision: 0, source: 'Future' });
      const newer = pool.schedule({
        documentId: 'newer',
        revision: 0,
        source: 'Newer',
        priority: Number.MAX_VALUE,
      });
      slot.answer();
      await active;
      await Promise.resolve();
      expect(slot.jobs[0]?.documentId).toBe('waiting');
      slot.answer();
      await waiting;
      await Promise.resolve();
      expect(slot.jobs[0]?.documentId).toBe('newer');
      slot.answer();
      await newer;
      await Promise.resolve();
      expect(slot.jobs[0]?.documentId).toBe('future');
      slot.answer();
      await future;
    } finally {
      pool.dispose();
      clock.mockRestore();
    }
  });

  it('isolates stale replies and compile inputs, then drops superseded revisions', async () => {
    const workers = [workerSlot(), workerSlot()];
    const traces: LocalTraceEvent[] = [];
    const pool = createLocalCompilePool({
      workers: 2,
      createWorker: (id) => workers[id - 1].worker,
      observer: { onTrace: (event) => traces.push(event) },
    });
    try {
      await pool.ready;
      const a1 = pool
        .schedule({ documentId: 'a', revision: 1, source: 'A1' })
        .catch((error) => error);
      const b1 = pool.schedule({ documentId: 'b', revision: 1, source: 'B1' });
      await Promise.resolve();
      const a2 = pool.schedule({
        documentId: 'a',
        revision: 2,
        source: '{{ literal }}',
        options: { embedding: { expressions: 'literal' } },
      });
      expect(await a1).toMatchObject({ kind: 'superseded' });
      workers[1].worker.onmessage?.({ data: { ...workers[1].jobs[0], documentId: 'a' } });
      workers[1].answer();
      expect(await b1).toMatchObject({
        documentId: 'b',
        revision: 1,
        source: 'B1',
        mode: 'worker',
      });
      workers[0].answer();
      await Promise.resolve();
      const latest = workers.find((slot) => slot.jobs.length)!;
      expect(latest.jobs[0]).toMatchObject({
        documentId: 'a',
        revision: 2,
        source: '{{ literal }}',
      });
      latest.answer();
      const result = await a2;
      expect(result).toMatchObject({
        documentId: 'a',
        revision: 2,
        mode: 'worker',
        result: { ok: true, document: { requiresRuntime: false } },
      });
      expect(traces).toContainEqual(
        expect.objectContaining({ type: 'worker-stale-response', documentId: 'b', workerId: 2 }),
      );
      expect(pool.getCounts().pendingTasks).toBe(0);
    } finally {
      pool.dispose();
    }
  });

  it('settles failed or cancelled work without contaminating other documents', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({
      workers: 1,
      createWorker: () => slot.worker,
      snapshotPolicy: 'all',
      maxPending: 2,
    });
    try {
      await pool.ready;
      const a = pool
        .schedule({ documentId: 'a', revision: 0, source: 'abandoned' })
        .catch((error) => error);
      const b = pool.schedule({ documentId: 'b', revision: 0, source: 'fallback text' });
      await expect(
        pool.schedule({ documentId: 'b', revision: 1, source: 'over limit' }),
      ).rejects.toMatchObject({ kind: 'backpressure' });
      pool.cancel('a');
      expect(await a).toMatchObject({ kind: 'cancelled' });
      slot.worker.onerror?.({});
      expect(await b).toMatchObject({
        documentId: 'b',
        source: 'fallback text',
        mode: 'fallback',
      });
    } finally {
      pool.dispose();
    }
  });
});

const embedCardDefinition = defineLocalComponent({
  protocol: LOCAL_COMPONENT_PROTOCOL,
  id: 'embed/test-card',
  name: 'test-card',
  version: '1.0.0',
  form: 'leaf',
  props: {},
  capabilities: { interactive: false, static: true, ssr: true, offline: true },
});
const embedCardComponent = defineReactComponent(embedCardDefinition, {
  render: () => <b>Loaded card</b>,
});

describe('component loading and preset packs', () => {
  it('composes shared pack components once and links scoped CSS to the derived manifests', () => {
    const host = createReactHost({ presets: [layoutPack, dataPack, visualsPack] });
    expect(host.config.registry.filter((item) => item.name === 'column')).toHaveLength(1);
    const onlyTable = deriveLocalReactPreset(dataPack, { include: ['data-table', 'column'] });
    const tableHost = createReactHost({ presets: [onlyTable] });
    expect(tableHost.config.registry.map((item) => item.name)).toEqual(
      onlyTable.components.map((item) => item.definition.name),
    );
    expect(tableHost.css).toContain('.local-visual-table');
    expect(tableHost.css).not.toMatch(/\.local-visual-(?:chart|plot|diagram)/);
    expect(tableHost.resources.map((item) => item.id)).toEqual([
      ...new Set(onlyTable.preset.components.flatMap((item) => item.styles ?? [])),
    ]);
  });

  it('keeps unsuccessful work and development mounts out of production totals', () => {
    const context = { traceId: 'trace-a', documentId: 'doc-a', sourceRevision: 5, timestamp: 1 };
    const report = createLocalPerformanceReport([
      { ...context, type: 'worker-request', workerId: 1 },
      {
        ...context,
        type: 'worker-response',
        workerId: 1,
        status: 'ok',
        durationMs: 9,
        queueMs: 2,
        reuseMs: 1,
        reusedBlocks: 3,
      },
      { ...context, type: 'worker-idle', workerId: 1, durationMs: 8 },
      { ...context, type: 'worker-response', status: 'budget-rejected', durationMs: 10 },
      { ...context, type: 'worker-cancel', status: 'superseded' },
      {
        ...context,
        type: 'render-mount',
        environment: 'development',
        sourcePhase: 'final',
        componentName: 'test-card',
      },
      {
        ...context,
        type: 'render-retained',
        environment: 'production',
        sourcePhase: 'final',
        componentName: 'test-card',
      },
    ]);
    expect(report.revisions[0]).toMatchObject({
      compile: { succeeded: 1, budgetRejected: 1, cancelled: 1, successfulMs: 9 },
      reuseMs: 1,
      reusedBlocks: 3,
      developmentMounts: 1,
      productionFinalMounts: 0,
      productionRetained: 1,
    });
    expect(report.revisions[0].parseMs).toBeUndefined();
    expect(report.workers[0]).toMatchObject({ attempts: 1, busyMs: 9, idleMs: 8, queueMs: 2 });
  });

  it('deduplicates requests, retries failure and aborts after the last subscriber leaves', async () => {
    const traces: LocalTraceEvent[] = [];
    const trace = {
      traceId: 'embedding-trace',
      documentId: 'demo',
      sourceRevision: 3,
      observer: { onTrace: (event: LocalTraceEvent) => traces.push(event) },
    };
    let finish!: (value: typeof embedCardComponent | null) => void;
    const resolver = vi.fn(
      ({ signal: _signal }: { signal: AbortSignal }) =>
        new Promise<typeof embedCardComponent | null>((resolve) => {
          finish = resolve;
        }),
    );
    const loader = new LocalComponentLoader(resolver);
    const first = loader.subscribe(embedCardDefinition, vi.fn(), trace);
    const listener = vi.fn();
    const second = loader.subscribe(embedCardDefinition, listener, trace);
    await Promise.resolve();
    expect(resolver).toHaveBeenCalledTimes(1);
    first();
    await Promise.resolve();
    expect(resolver.mock.calls[0][0].signal.aborted).toBe(false);
    finish(null);
    await vi.waitFor(() => expect(loader.snapshot(embedCardDefinition).status).toBe('failed'));
    loader.retry(embedCardDefinition, trace);
    await Promise.resolve();
    expect(resolver).toHaveBeenCalledTimes(2);
    second();
    await Promise.resolve();
    expect(resolver.mock.calls[1][0].signal.aborted).toBe(true);
    finish(embedCardComponent);
    expect(createDiagnosticReport('', { events: traces }).events).toContainEqual(
      expect.objectContaining({
        type: 'component-load-end',
        documentId: 'demo',
        sourceRevision: 3,
        status: 'failed',
        subscribers: 2,
      }),
    );
  });

  it('keeps resolver calls out of SSR and composes compatible React packs', () => {
    const config = createLocalConfig({ components: [embedCardDefinition] });
    const resolver = vi.fn(() => embedCardComponent);
    const reactConfig = createDeferredReactConfig(config, { components: [], resolver });
    const document = compileDocument('Before\n\n<test-card />\n\nAfter', { config });
    const runtime = createLocalRuntime(document);
    try {
      const html = renderToString(
        <LocalDocumentView document={document} runtime={runtime} reactConfig={reactConfig} />,
      );
      expect(html).toContain('data-rhm-component-load="loading"');
      expect(html).toContain('After');
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
    }
    const host = createReactHost({ presets: [dataPack, visualsPack] });
    expect(host.config.registry.map((item) => item.name)).toEqual(
      expect.arrayContaining(['table', 'chart']),
    );
    expect(
      host.resources.filter((item) => item.id === 'rhemlet/visual-base.css'),
    ).toHaveLength(1);
    expect(
      deriveLocalPreset(layoutPack.preset, { include: ['alert', 'text'] }).components.map(
        (item) => item.name,
      ),
    ).toEqual(['text', 'alert']);
    expect(() => deriveLocalPreset(layoutPack.preset, { include: ['alert', 'alert'] })).toThrow();
  });

  it('projects registered host components without a runtime and leaves asynchronous implementations for hydration', () => {
    const second = defineLocalComponent({
      ...embedCardDefinition,
      id: 'embed/other-card',
      name: 'other-card',
    });
    const config = createLocalConfig({ components: [embedCardDefinition, second] });
    const document = compileDocument('Before\n\n<test-card />\n\n<other-card />\n\nAfter', {
      config,
    });
    const resolver = vi.fn(() => null);
    const resolveSync = vi.fn(() => embedCardComponent); // Deliberately mismatched for other-card.
    const reactConfig = createDeferredReactConfig(config, {
      components: [],
      resolver,
      resolveSync,
    });
    expect(document.requiresRuntime).toBe(false);
    const rendered = renderLocalStaticMarkup({ document, reactConfig });
    expect(rendered).toMatchObject({
      ok: true,
      markup: expect.stringContaining('<b>Loaded card</b>'),
    });
    if (!rendered.ok) throw new Error('Static projection failed');
    expect(rendered.markup.match(/data-rhm-component-load="loading"/g)).toHaveLength(1);
    expect(rendered.markup).toContain('After');
    expect(resolveSync.mock.calls).toHaveLength(2);
    expect(resolver).not.toHaveBeenCalled();
    expect(
      renderLocalStaticMarkup({ document: { ...document, extensions: undefined }, reactConfig }),
    ).toMatchObject({ ok: false });
  });
});

/* ----------------------------------------------------- progressive roots */

function makeProgressiveEnv(doc: LocalDocument, root: unknown) {
  return {
    runtime: {},
    dependencies: new Map(Object.entries(doc.dependencies ?? {})),
    rootRef: { current: root },
  } as unknown as Parameters<typeof useProgressiveRoots>[0];
}

function makeFakeWindow() {
  const listeners = new Map<string, Set<EventListener>>();
  let nextFrame = 1;
  const frames = new Map<number, FrameRequestCallback>();
  let nextTimer = 1;
  const timers = new Map<number, () => void>();
  const observers: FakeObserver[] = [];

  class FakeObserver {
    observed: unknown[] = [];
    disconnected = false;
    constructor(public cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      observers.push(this);
    }
    observe(el: unknown) {
      this.observed.push(el);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const fakeWin = {
    innerHeight: 1000,
    scrollY: 0,
    location: { hash: '' },
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as Event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    frames,
    timers,
    observers,
    runNextFrame() {
      const entry = frames.entries().next().value;
      if (!entry) return false;
      frames.delete(entry[0]);
      entry[1](16);
      return true;
    },
    runNextTimer() {
      const entry = timers.entries().next().value;
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1]();
      return true;
    },
    FakeObserver,
  };

  vi.stubGlobal('window', fakeWin);
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  vi.stubGlobal('setTimeout', (cb: () => void) => {
    const id = nextTimer++;
    timers.set(id, cb);
    return id;
  });
  vi.stubGlobal('clearTimeout', (id: number) => {
    timers.delete(id);
  });

  return fakeWin;
}

function makeFakeRoot() {
  const listeners = new Map<string, Set<EventListener>>();
  const gap = { nodeName: 'DIV' };
  return {
    gap,
    querySelectorAll: () => [gap],
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event as Event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function compileSections(count: number): LocalDocument {
  return compileDocument(Array.from({ length: count }, (_, i) => `## Section ${i}`).join('\n\n'));
}

function mountProgressiveHook(doc: LocalDocument, root: ReturnType<typeof makeFakeRoot>) {
  const env = makeProgressiveEnv(doc, root);
  const harness: HarnessState = {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    stateCursor: 0,
    refCursor: 0,
    memoCursor: 0,
    effectCursor: 0,
    transitionCalls: 0,
    flushSyncCalls: 0,
    pendingRerender: false,
  };
  let lastResult: ReturnType<typeof useProgressiveRoots>;
  const renderOnce = () => {
    activeHarness = harness;
    try {
      harness.stateCursor = 0;
      harness.refCursor = 0;
      harness.memoCursor = 0;
      harness.effectCursor = 0;
      harness.pendingRerender = false;
      const prevCleanups = harness.effects.map((e) => e.cleanup);
      const prevFns = harness.effects.map((e) => e.fn);
      lastResult = useProgressiveRoots(env, doc, true);
      for (let i = 0; i < harness.effects.length; i++) {
        const eff = harness.effects[i];
        if (eff.fn !== prevFns[i]) {
          prevCleanups[i]?.();
          eff.cleanup = eff.fn() ?? undefined;
        }
      }
    } finally {
      activeHarness = null;
    }
  };
  const renderSettled = () => {
    let guard = 0;
    do {
      renderOnce();
      if (++guard > 10) throw new Error('Too many rerenders');
    } while (harness.pendingRerender);
  };
  const unmount = () => {
    activeHarness = harness;
    try {
      for (const eff of harness.effects) eff.cleanup?.();
    } finally {
      activeHarness = null;
    }
  };
  renderSettled();
  return {
    harness,
    result: () => lastResult,
    rerender: renderSettled,
    unmount,
  };
}

describe('useProgressiveRoots scheduling', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllGlobals();
  });

  it('observes deferred gaps immediately and transitions on the next animation frame without reading scrollY', () => {
    const win = makeFakeWindow();
    let scrollYRead = false;
    Object.defineProperty(win, 'scrollY', {
      get() {
        scrollYRead = true;
        return 0;
      },
    });
    const root = makeFakeRoot();
    const doc = compileSections(100);
    const mounted = mountProgressiveHook(doc, root);

    expect(scrollYRead).toBe(false);
    expect(mounted.result()).toBeTypeOf('function');
    expect(mounted.harness.transitionCalls).toBe(0);
    expect(win.observers).toHaveLength(1);
    expect(win.observers[0].observed).toEqual([root.gap]);
    expect(win.frames.size).toBe(1);
    expect(win.timers.size).toBe(0);

    activeHarness = mounted.harness;
    const ran = win.runNextFrame();
    activeHarness = null;
    expect(ran).toBe(true);
    mounted.rerender();
    expect(mounted.harness.transitionCalls).toBe(1);
    expect(mounted.result()).toBeUndefined();
    expect(win.timers.size).toBe(0);
  });

  it('completes large documents in one rAF transition without forcing layout on mount', () => {
    const win = makeFakeWindow();
    let scrollYRead = false;
    Object.defineProperty(win, 'scrollY', {
      get() {
        scrollYRead = true;
        return 0;
      },
    });
    const root = makeFakeRoot();
    const doc = compileSections(500);
    const mounted = mountProgressiveHook(doc, root);

    expect(scrollYRead).toBe(false);
    expect(mounted.result()).toBeTypeOf('function');
    expect(mounted.result()!(450)).not.toBeUndefined();

    activeHarness = mounted.harness;
    win.runNextFrame();
    activeHarness = null;
    mounted.rerender();
    expect(mounted.harness.transitionCalls).toBe(1);
    expect(mounted.result()).toBeUndefined();
  });

  it('completes immediately via finish() triggers and cancels pending frames and observers', () => {
    for (const trigger of ['rmd:reveal', 'beforeprint', 'hashchange', 'tab', 'io'] as const) {
      const win = makeFakeWindow();
      const root = makeFakeRoot();
      const doc = compileSections(300);
      const mounted = mountProgressiveHook(doc, root);

      expect(mounted.result()).toBeTypeOf('function');
      activeHarness = mounted.harness;
      try {
        if (trigger === 'io') {
          expect(win.observers[0].observed).toEqual([root.gap]);
          win.observers[0].cb([{ isIntersecting: true }]);
        } else if (trigger === 'rmd:reveal') {
          root.dispatch('rmd:reveal');
        } else if (trigger === 'tab') {
          root.dispatch('keydown', { key: 'Tab' });
        } else {
          win.dispatch(trigger);
        }
      } finally {
        activeHarness = null;
      }
      mounted.rerender();

      expect(mounted.harness.flushSyncCalls).toBe(1);
      expect(mounted.result()).toBeUndefined();
      expect(win.frames.size).toBe(0);
      expect(win.observers[0].disconnected).toBe(true);
      expect(win.listenerCount('beforeprint')).toBe(0);
      expect(win.listenerCount('hashchange')).toBe(0);
      expect(root.listenerCount('rmd:reveal')).toBe(0);
    }
  });

  it('cleans up rAF, observer, and listeners on unmount', () => {
    const win = makeFakeWindow();
    const root = makeFakeRoot();
    const doc = compileSections(300);
    const mounted = mountProgressiveHook(doc, root);

    expect(win.frames.size).toBe(1);
    mounted.unmount();
    expect(win.frames.size).toBe(0);
    expect(win.observers[0].disconnected).toBe(true);
    expect(win.listenerCount('beforeprint')).toBe(0);
  });
});

/* ----------------------------------------- translation-only worker trees */

function replayPatch(first: CompileSuccess, changed: CompileSuccess): CompileSuccess {
  const patch = encodeLocalResultPatch(first, changed)!;
  const wire = structuredClone(patch);
  const result = applySharedLocalResultPatch(first, wire);
  if (!result?.ok) throw new Error('expected a shared compile result');
  expect(result).toStrictEqual(changed);
  expect(wire).toStrictEqual(patch);
  return result;
}

const translatedFixtures = [
  '## Twin',
  '## Twin',
  '<slider bind="count" label="Count" initial="2" min="0" max="9">',
  'Result {{ count * 2 }}.',
  '## Value {{ count }}',
].join('\n\n');
const translatedOriginal = 'Opening sentence.\n\n' + translatedFixtures;
const translatedEdited =
  'Opening sentence with \u{1f680} and\na second line.\n\n' + translatedFixtures;

function renderWithSourceNavigate(result: CompileSuccess): string {
  const runtime = createLocalRuntime(result.document);
  try {
    return renderToStaticMarkup(
      <LocalDocumentView
        document={result.document}
        runtime={runtime}
        onSourceNavigate={() => {}}
      />,
    );
  } finally {
    runtime.dispose();
  }
}

describe('translation-only worker subtrees', () => {
  it('preserves the full IR, absolute UTF-16 locations and independent SSR markup', () => {
    for (const eol of ['\n', '\r\n']) {
      const initial = compileOk(translatedOriginal.replaceAll('\n', eol));
      const changed = compileOk(translatedEdited.replaceAll('\n', eol));
      const first = structuredClone(initial);
      const next = replayPatch(initial, changed);
      expect(initial).toStrictEqual(first);
      expect(hasRangeShift(next.document)).toBe(true);
      const [before, after] = [initial, next].map((result) => result.document.nodes[1]);
      expect(after).not.toBe(before);
      expect(sameRangeIdentity(before, after)).toBe(true);
      expect(sameRangeIdentity(before.children![0], after.children![0])).toBe(true);
      expect(next.document.source.slice(after.range.start, after.range.end)).toContain('Twin');
      expect(sameRangeIdentity(initial.document.nodes[0], next.document.nodes[0])).toBe(false);
      expect(renderWithSourceNavigate(next)).toBe(renderWithSourceNavigate(changed));
      expect(renderWithSourceNavigate(next)).toContain(
        'data-rhm-source-start="' + after.range.start + '"',
      );
      expect(sameRangeIdentity(before, replayPatch(next, first).document.nodes[1])).toBe(true);
      const ordinary = applyLocalResultPatch(initial, encodeLocalResultPatch(initial, changed)!);
      expect(ordinary).toStrictEqual(changed);
      expect(ordinary?.ok && sameRangeIdentity(before, ordinary.document.nodes[1])).toBe(false);
      expect(hasRangeShift(structuredClone(next.document))).toBe(false);
    }
  });

  it('reuses pure headings while preserving duplicates, changed bindings and explicit targets', () => {
    const base = compileOk(translatedOriginal);
    const lookup = createHeadingLookup();
    const before = createHeadingAnchors(base.document, 'scope');
    const view = lookup(before);
    const next = replayPatch(base, compileOk(translatedEdited));
    expect(
      sameAnchorProjection(projectAnchors(base.document), projectAnchors(next.document)),
    ).toBe(true);
    for (const [node, id] of createHeadingAnchors(next.document, 'scope').ids) {
      expect(view.ids.get(node)).toBe(id);
    }
    expect(view.resolve('#twin-1')).toBe('#scope-twin-1');
    for (const update of [
      translatedEdited.replace('## Twin', '## Other'),
      translatedEdited.replace('initial="2"', 'initial="3"'),
    ]) {
      const changed = replayPatch(next, compileOk(update));
      expect(
        sameAnchorProjection(projectAnchors(next.document), projectAnchors(changed.document)),
      ).toBe(false);
    }
    const explicit = '\n\n<anchor id="target">';
    const withId = compileOk(translatedOriginal + explicit);
    const translated = replayPatch(withId, compileOk(translatedEdited + explicit));
    expect(
      sameAnchorProjection(projectAnchors(withId.document), projectAnchors(translated.document)),
    ).toBe(false);
  });

  it('retains only anchor-independent stock subtrees when a heading changes its slug', () => {
    const source = [
      '# Objective',
      '## Twin',
      '## Twin',
      '[Reference](#twin-1)',
      'Plain **text**',
      '<slider bind="count" label="Count" initial="2" min="0" max="9">',
      '<panel title="Section">\n\n[Reference](#twin)\n\n</panel>',
      '<anchor id="target">',
      '<jump to="target">View</jump>',
    ].join('\n\n');
    const first = compileOk(source);
    const next = replayPatch(first, compileOk(source.replace('# Objective', '# Twin')));
    const reuse = createRangeReuse({
      implementations: defaultReactPreset.components,
    } as LocalReactConfig);
    const allowed = first.document.nodes.map((node, i) => reuse(node, next.document.nodes[i], true));
    expect(allowed).toEqual([false, false, false, false, true, true, false, false, false]);
    const slider = first.document.nodes[5];
    expect(reuse(slider, slider, true)).toBe(true);
    expect(reuse(slider, { ...slider }, true)).toBe(false);
    expect(reuse(first.document.nodes[3], next.document.nodes[3])).toBe(true);
  });

  it('reuses translated prose with error recovery but refreshes any subtree that can report a source error', () => {
    const options = { strict: false };
    const suffix = [
      'A **stable** paragraph.',
      '## Stable heading',
      '> - One\n> - Two',
      '<slider bind="count" label="Count" initial="1" min="0" max="2">',
      'Value {{ count }}.',
      'Formula $x^2$.',
    ].join('\n\n');
    const before = compileOk(`Hi\n\n${suffix}`, options);
    const next = replayPatch(before, compileOk(`A longer opening\n\n${suffix}`, options));
    const reuse = createRangeReuse({ implementations: defaultReactPreset.components } as LocalReactConfig, true);
    expect(before.document.nodes.map((node, i) => reuse(node, next.document.nodes[i])))
      .toEqual([false, true, true, true, false, false, false]);
    expect(reuse(before.document.nodes[2], next.document.nodes[2], true)).toBe(false);
  });

  it('never treats a user renderer sharing the default manifest as a stock view', () => {
    const base = compileOk(translatedOriginal);
    const next = replayPatch(base, compileOk(translatedEdited));
    const slider = (value: CompileSuccess) =>
      value.document.nodes.find((node) => node.name === 'slider')!;
    const stock = defaultReactPreset.components.find((view) => view.definition.name === 'slider')!;
    const allowed = (implementations: LocalReactConfig['implementations']) =>
      createRangeReuse({ implementations } as LocalReactConfig)(slider(base), slider(next));
    expect(allowed([stock])).toBe(true);
    expect(allowed([{ ...stock, render: (context) => context.instance.range.start }])).toBe(false);
    expect(allowed([])).toBe(false);
  });

  it('keeps the normal rendering path on diagnostics, incompatible edits and malformed nested ranges', () => {
    const source = compileOk(translatedOriginal);
    const shifted = compileOk(translatedEdited);
    const patch = encodeLocalResultPatch(source, shifted)!;
    const bad = (change: (wire: typeof patch, base: CompileSuccess) => void) => {
      const base = structuredClone(source);
      const wire = structuredClone(patch);
      change(wire, base);
      const applied = applySharedLocalResultPatch(base, wire);
      if (applied?.ok) {
        expect(sameRangeIdentity(base.document.nodes[1], applied.document.nodes[1])).toBe(false);
      }
    };
    bad((wire) => Object.assign(wire, { diagnostics: [{ message: 'warning' }] }));
    bad((wire) => Object.assign(wire.document, { source: { from: 0, to: 1, insert: 'a' } }));
    for (const offset of [-1, 0, 0.5, translatedOriginal.length + 1]) {
      bad((_wire, base) => {
        const node: LocalNode = base.document.nodes[1].children![0];
        Object.assign(node, { range: { start: offset, end: offset } });
      });
    }
  });
});

/* ----------------------------------------------------- raw body fixtures */

const RAW_CAPABILITIES = { interactive: true, static: true, ssr: true, offline: true } as const;

function rawDefinition(options: { min?: number; insertText?: string } = {}) {
  const { min = 0, insertText } = options;
  return defineLocalComponent({
    id: 'test/raw-box',
    name: 'raw-box',
    version: '1.0.0',
    protocol: LOCAL_COMPONENT_PROTOCOL,
    form: 'container',
    props: {},
    structure: { rule: 'raw-body', label: 'none', ...(min > 0 ? { min } : {}) },
    capabilities: RAW_CAPABILITIES,
    ...(insertText === undefined
      ? {}
      : { authoring: { title: { en: 'Raw box' }, category: 'content', insertText } }),
  });
}

function markdownDefinition() {
  return defineLocalComponent({
    id: 'test/markdown-box',
    name: 'markdown-box',
    version: '1.0.0',
    protocol: LOCAL_COMPONENT_PROTOCOL,
    form: 'container',
    props: {},
    structure: { rule: 'any' },
    capabilities: RAW_CAPABILITIES,
  });
}

function rawConfig(min = 0) {
  return createLocalConfig({ components: [rawDefinition({ min })] });
}

function rawOptions(min = 0, limits?: LocalCompileOptions['limits']): LocalCompileOptions {
  return { config: rawConfig(min), ...(limits ? { limits } : {}) };
}

function hostComponentNode(nodes: readonly LocalNode[]): LocalNode {
  const found = nodes[0];
  expect(found?.type).toBe('hostComponent');
  return found;
}

function flattenNodes(nodes: readonly LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children ?? [])]);
}

function rawBodyNode(node: LocalNode): LocalNode {
  expect(node.children).toHaveLength(1);
  const child = node.children![0];
  expect(child.type).toBe('rawBody');
  return child;
}

function rawChild(result: LocalCompileResult): LocalNode {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture did not compile');
  const stack = [...result.document.nodes];
  while (stack.length) {
    const node = stack.shift()!;
    if (node.type === 'hostComponent') {
      const child = node.children?.[0];
      expect(child?.type).toBe('rawBody');
      return child!;
    }
    if (node.children) stack.push(...node.children);
  }
  throw new Error('fixture has no raw-body component');
}

function rawManifest(overrides: Record<string, unknown>) {
  return {
    id: 'test/raw-box',
    name: 'raw-box',
    version: '1.0.0',
    protocol: LOCAL_COMPONENT_PROTOCOL,
    form: 'container',
    props: {},
    capabilities: RAW_CAPABILITIES,
    ...overrides,
  };
}

/** Incremental blocks rename node ids; compare everything else exactly. */
function canonicalResult(result: LocalCompileResult): unknown {
  const ids = new Map<string, string>();
  const visit = (nodes: readonly LocalNode[] | undefined) => {
    for (const node of nodes ?? []) {
      ids.set(node.id, `node-${ids.size}`);
      visit(node.children);
    }
  };
  if (result.ok) visit(result.document.nodes);
  return JSON.parse(
    JSON.stringify(result, (_key, value) => {
      if (typeof value === 'string') return ids.get(value) ?? value;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [ids.get(key) ?? key, item]),
        );
      }
      return value;
    }),
  );
}

/* --------------------------------------------------------- raw body core */

describe('raw-body manifest contract', () => {
  it('accepts a container raw-body structure and rejects leaf and inline forms', () => {
    const definition = readLocalComponentManifest(
      rawManifest({ structure: { rule: 'raw-body', label: 'optional', min: 1 } }),
    );
    expect(definition.structure).toEqual({ rule: 'raw-body', label: 'optional', min: 1 });
    expect(() =>
      readLocalComponentManifest(rawManifest({ form: 'leaf', structure: { rule: 'raw-body' } })),
    ).toThrow(/container/);
    expect(() =>
      readLocalComponentManifest(rawManifest({ form: 'inline', structure: { rule: 'raw-body' } })),
    ).toThrow(/container|inline/);
  });

  it('preserves raw-body in canonical, legacy and normalized structure views', () => {
    const definition = rawDefinition();
    const canonical = canonicalLocalComponent(definition) as { structure?: { rule?: string } };
    expect(canonical.structure?.rule).toBe('raw-body');
    expect(JSON.stringify(definition)).toContain('"rule":"raw-body"');
    const legacy = componentSchemaFromDefinition(definition);
    expect(legacy.structure?.rule).toBe('raw-body');
    expect(legacy.childRule).toBe('raw-body');
    const normalized = normalizedComponentFromDefinition(definition);
    expect(normalized.form).toBe('container');
    expect(normalized.structure.rule).toBe('raw-body');
  });
});

describe('host body option', () => {
  const host = (
    body?: 'markdown' | 'raw',
    form: 'leaf' | 'inline' | 'container' = 'container',
  ) => ({ name: 'host-box', form, props: {}, ...(body ? { body } : {}) }) as const;

  it('defaults to markdown and lowers raw to the internal raw-body rule', () => {
    const defaults = readLocalCompileOptions({ hostComponents: [host()] });
    expect(defaults.ok).toBe(true);
    if (!defaults.ok) return;
    expect(defaults.hostComponents[0].body).toBeUndefined();
    expect(defaults.schemaByName.get('host-box')?.structure.rule).toBe('any');

    const raw = readLocalCompileOptions({ hostComponents: [host('raw')] });
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;
    expect(raw.hostComponents[0].body).toBe('raw');
    expect(raw.schemaByName.get('host-box')?.structure.rule).toBe('raw-body');
  });

  it('rejects unknown body values and bodies on non-containers with a localized key', () => {
    for (const value of ['html', '', 1, null]) {
      const check = readLocalCompileOptions({
        hostComponents: [{ ...host(), body: value } as unknown as LocalHostComponentSchema],
      });
      expect(check.ok).toBe(false);
      if (check.ok) continue;
      expect(check.key).toBe('local.options.invalid.host-body');
    }
    const leaf = readLocalCompileOptions({ hostComponents: [host('raw', 'leaf')] });
    expect(leaf.ok).toBe(false);
    if (!leaf.ok) expect(leaf.key).toBe('local.options.invalid.host-body');

    const result = compileLocal('hello', {
      hostComponents: [
        {
          name: 'host-box',
          form: 'container',
          props: {},
          body: 'html',
        } as unknown as LocalHostComponentSchema,
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toEqual(
      expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.host-body',
      }),
    );
    expect(formatLocalDiagnostic(result.diagnostics[0], 'zh')).toMatch(/[㐀-鿿]/);
  });

  it('serializes body through portable options and the config lowering', () => {
    const portable = portableCompileOptions({
      hostComponents: [{ name: 'host-box', form: 'container', props: {}, body: 'raw' }],
    });
    expect(portable?.hostComponents?.[0]).toEqual({
      name: 'host-box',
      form: 'container',
      props: {},
      body: 'raw',
    });
    const snapshot = snapshotCompileOptions({
      hostComponents: [{ name: 'host-box', form: 'container', props: {}, body: 'raw' }],
    });
    expect(snapshot?.hostComponents?.[0]).toEqual(portable?.hostComponents?.[0]);
    const check = readLocalCompileOptions({ config: rawConfig() });
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.hostByName.get('raw-box')?.body).toBe('raw');
  });

  it('compiles a host-declared raw container end to end', () => {
    const result = compileLocal('<host-box>\nhello\n</host-box>', {
      hostComponents: [{ name: 'host-box', form: 'container', props: {}, body: 'raw' }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(rawBodyNode(hostComponentNode(result.document.nodes)).value).toBe('\nhello\n');
  });
});

describe('raw body options', () => {
  it('defaults to 100,000 and accepts up to 1,000,000', () => {
    const defaults = readLocalCompileOptions({});
    expect(defaults.ok && defaults.maxRawBodyChars).toBe(100_000);
    const maximum = readLocalCompileOptions({ limits: { maxRawBodyChars: 1_000_000 } });
    expect(maximum.ok && maximum.maxRawBodyChars).toBe(1_000_000);
    const over = readLocalCompileOptions({ limits: { maxRawBodyChars: 1_000_001 } });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.key).toBe('local.options.invalid.max-raw-body-chars');
    const result = compileLocal('hello', { limits: { maxRawBodyChars: 1_000_001 } });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toEqual(
      expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.max-raw-body-chars',
      }),
    );
  });

  it.each([0, -1, 1.5, NaN, Infinity, '10', null, true])(
    'rejects an invalid maxRawBodyChars value: %j',
    (value) => {
      const result = compileLocal('hello', {
        limits: { maxRawBodyChars: value },
      } as unknown as LocalCompileOptions);
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0]).toEqual(
        expect.objectContaining({
          code: 'local.options.invalid',
          messageKey: 'local.options.invalid.max-raw-body-chars',
        }),
      );
    },
  );

  it('keeps unknown limit keys rejected', () => {
    const result = compileLocal('hello', {
      limits: { maxRawBody: 10 },
    } as unknown as LocalCompileOptions);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toEqual(
      expect.objectContaining({
        messageKey: 'local.options.invalid.limits-unknown',
      }),
    );
  });

  it('round-trips maxRawBodyChars through portable options', () => {
    const portable = portableCompileOptions({ limits: { maxRawBodyChars: 50 } });
    expect(portable?.limits).toEqual({ maxRawBodyChars: 50 });
    expect(() => portableCompileOptions({ limits: { maxRawBodyChars: 1_000_001 } })).toThrow(
      TypeError,
    );
  });

  it('distinguishes body and limit changes in compile, worker and cache identities', () => {
    expect(localCompileOptionsKey({ limits: { maxRawBodyChars: 10 } })).not.toBe(
      localCompileOptionsKey({ limits: { maxRawBodyChars: 11 } }),
    );
    expect(localCompileOptionsKey({})).not.toBe(
      localCompileOptionsKey({ limits: { maxRawBodyChars: 100_000 } }),
    );
    expect(localWorkerOptionsKey({ limits: { maxRawBodyChars: 10 } })).not.toBe(
      localWorkerOptionsKey({ limits: { maxRawBodyChars: 11 } }),
    );

    const raw = {
      hostComponents: [
        { name: 'host-box', form: 'container' as const, props: {}, body: 'raw' as const },
      ],
    };
    const markdown = {
      hostComponents: [
        { name: 'host-box', form: 'container' as const, props: {}, body: 'markdown' as const },
      ],
    };
    const omitted = {
      hostComponents: [{ name: 'host-box', form: 'container' as const, props: {} }],
    };
    const keys = [raw, markdown, omitted].map((options) => localCompileOptionsKey(options));
    expect(new Set(keys).size).toBe(3);
  });
});

describe('raw body parsing', () => {
  it('keeps Markdown, entities, interpolation, escapes and fake tags literal', () => {
    const body = '\n*em* {{ count }} &lt; \\* <raw-box>fake</raw-box>\n<raw-box>\n\n</let>\n';
    const source = `<raw-box>${body}</raw-box>`;
    const result = compileLocal(source, rawOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const node = hostComponentNode(result.document.nodes);
    const raw = rawBodyNode(node);
    expect(raw.value).toBe(body);
    expect(raw.range).toEqual({ start: 9, end: 9 + body.length });
    expect(node.range).toEqual({ start: 0, end: source.length });
    expect(result.document.nodes).toHaveLength(1);
    expect(result.document.bindings).toEqual({});
  });

  it('closes only on a line whose first content is the exact close tag', () => {
    const source = '<raw-box>\nhello\n</raw-box> trailing\n</RAW-BOX>\n</raw-box>  \t\n';
    const result = compileLocal(source, rawOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = hostComponentNode(result.document.nodes);
    const raw = rawBodyNode(node);
    expect(raw.value).toBe('\nhello\n</raw-box> trailing\n</RAW-BOX>\n');
    expect(node.range.end).toBe(source.length - 1);
  });

  it('allows an indented close line and removes common indentation', () => {
    const source = '<raw-box>\n    alpha\n      beta\n    </raw-box>';
    const result = compileLocal(source, rawOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const raw = rawBodyNode(hostComponentNode(result.document.nodes));
    expect(raw.value).toBe('\nalpha\n  beta\n');
    expect(source.slice(raw.range.start, raw.range.end)).toBe('\n    alpha\n      beta\n');
  });

  it('preserves CRLF line endings and remaining whitespace', () => {
    const source = '<raw-box>\r\n  alpha\r\n    beta\r\n  </raw-box>';
    const result = compileLocal(source, rawOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const raw = rawBodyNode(hostComponentNode(result.document.nodes));
    expect(raw.value).toBe('\r\nalpha\r\n  beta\r\n');
  });

  it('emits exactly one rawBody node, including for an immediate or blank body', () => {
    const immediate = compileLocal('<raw-box></raw-box>', rawOptions());
    expect(immediate.ok).toBe(true);
    if (immediate.ok) {
      const raw = rawBodyNode(hostComponentNode(immediate.document.nodes));
      expect(raw.value).toBe('');
      expect(raw.range).toEqual({ start: 9, end: 9 });
    }

    const blank = compileLocal('<raw-box>\n \n</raw-box>', rawOptions());
    expect(blank.ok).toBe(true);
    if (blank.ok) {
      const raw = rawBodyNode(hostComponentNode(blank.document.nodes));
      expect((raw.value ?? '').trim()).toBe('');
      expect(raw.value).toBe('\n \n');
    }
  });

  it('reports the existing pair diagnostic for a strict unclosed body', () => {
    const result = compileLocal('<raw-box>\nhello', rawOptions());
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'local.tag.unclosed',
        messageKey: 'local.tag.unclosed.pair',
        range: { start: 0, end: 9 },
        params: { name: 'raw-box' },
      }),
    );
  });

  it('degrades an unclosed body through the loose recovery planner', () => {
    const source = '<raw-box>\nhello';
    const result = compileLocal(source, { ...rawOptions(), strict: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'local.recovery.unclosed',
        severity: 'warning',
      }),
    );
    expect(result.recoveries).toEqual([
      expect.objectContaining({
        code: 'local.recovery.unclosed',
        causeRange: { start: 0, end: 9 },
        boundary: 'eof',
      }),
    ]);
    expect(result.document.nodes[0].type).toBe('fallback');
  });

  it('keeps tag-shaped body lines out of the loose recovery planner', () => {
    const body = '\n<unknown-widget>\n# not a heading\n';
    const source = `<raw-box>${body}</raw-box>`;
    const result = compileLocal(source, { ...rawOptions(), strict: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(result.recoveries ?? []).toEqual([]);
    expect(rawBodyNode(hostComponentNode(result.document.nodes)).value).toBe(body);
  });

  it('renders an unfinished body to the snapshot end while streaming', () => {
    const tracked = compileLocalStreamingTracked('<raw-box>\nhello', rawOptions());
    expect(tracked.result.ok).toBe(true);
    if (!tracked.result.ok) return;
    expect(tracked.result.status).toBe('partial');
    expect(tracked.result.diagnostics).toEqual([]);
    const node = hostComponentNode(tracked.result.document.nodes);
    const raw = rawBodyNode(node);
    expect(raw.value).toBe('\nhello');
    expect(node.range.end).toBe('<raw-box>\nhello'.length);
  });

  it('keeps an unfinished loose streaming body raw to the snapshot end', () => {
    const source = '<raw-box>\nhello\n\nAfter **bold**';
    const tracked = compileLocalStreamingTracked(source, { ...rawOptions(), strict: false });
    expect(tracked.result.ok).toBe(true);
    if (!tracked.result.ok) return;
    expect(tracked.result.status).toBe('partial');
    expect(tracked.result.diagnostics).toEqual([]);
    const node = hostComponentNode(tracked.result.document.nodes);
    expect(rawBodyNode(node).value).toBe('\nhello\n\nAfter **bold**');
    expect(node.range.end).toBe(source.length);
  });

  it('does not resume Markdown after a loose streaming body inside a blockquote', () => {
    const source = '> <raw-box>\n> hello\n\nAfter **bold**';
    const tracked = compileLocalStreamingTracked(source, { ...rawOptions(), strict: false });
    expect(tracked.result.ok).toBe(true);
    if (!tracked.result.ok) return;
    const nodes = flattenNodes(tracked.result.document.nodes);
    expect(nodes.some((node) => node.type === 'strong')).toBe(false);
    const raw = nodes.find((node) => node.type === 'rawBody');
    expect(raw?.value).toContain('After **bold**');
    expect(raw?.range.end).toBe(source.length);
  });
});

describe('raw body budgets', () => {
  it.each(['streaming', 'final'] as const)(
    'keeps the length budget on unfinished loose %s bodies',
    (sourcePhase) => {
      const source = '<raw-box>\nhello';
      const options = { ...rawOptions(0, { maxRawBodyChars: 5 }), strict: false };
      const result =
        sourcePhase === 'streaming'
          ? compileLocalStreamingTracked(source, options).result
          : compileLocal(source, options);
      expect(result).toMatchObject({
        ok: false,
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: 'local.budget',
            messageKey: 'local.budget.raw',
            severity: 'error',
            params: { name: 'raw-box', limit: 5 },
          }),
        ]),
      });
    },
  );

  it('rejects an oversized body with local.budget.raw and no partial document', () => {
    const body = 'x'.repeat(10);
    const source = `<raw-box>\n${body}\n</raw-box>`;
    const result = compileLocal(source, rawOptions(0, { maxRawBodyChars: 11 }));
    expect(result.ok).toBe(false);
    expect('document' in result).toBe(false);
    const raw = result.diagnostics.find(
      (diagnostic) => diagnostic.messageKey === 'local.budget.raw',
    )!;
    expect(raw.code).toBe('local.budget');
    expect(raw.params).toEqual({ name: 'raw-box', limit: 11 });
    expect(raw.details).toEqual(
      expect.objectContaining({
        budget: 'maxRawBodyChars',
        unit: 'characters',
        limit: 11,
        actual: 12,
      }),
    );
    expect(formatLocalDiagnostic(raw, 'en')).toBe(raw.message);
    expect(formatLocalDiagnostic(raw, 'zh')).toContain('原始正文');
    expect(formatLocalDiagnostic(raw, 'zh')).toContain('11');
  });

  it('accepts a body exactly at the limit', () => {
    const body = 'x'.repeat(10);
    const source = `<raw-box>\n${body}\n</raw-box>`;
    const result = compileLocal(source, rawOptions(0, { maxRawBodyChars: 12 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(rawBodyNode(hostComponentNode(result.document.nodes)).value).toBe(`\n${body}\n`);
  });

  it('still bounds raw scanning with maxParseWork', () => {
    const source = `<raw-box>\n${'x'.repeat(10_000)}\n</raw-box>`;
    const result = compileLocal(
      source,
      rawOptions(0, { maxParseWork: source.length * 3 + 100 }),
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'local.budget',
        messageKey: 'local.budget.parse-work',
      }),
    );
  });

  it('charges a closed raw body scan once in loose mode', () => {
    const body = 'x'.repeat(100_000);
    const source = `<raw-box>\n${body}\n</raw-box>`;
    const limits = (maxParseWork: number) => ({ maxRawBodyChars: 1_000_000, maxParseWork });
    let low = 1;
    let high = source.length * 8;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (compileLocal(source, rawOptions(0, limits(mid))).ok) high = mid;
      else low = mid + 1;
    }
    const loose = compileLocal(source, {
      ...rawOptions(0, limits(low + source.length)),
      strict: false,
    });
    expect(loose.ok).toBe(true);
  });
});

describe('raw body structure validation and dependency boundary', () => {
  it('reports a required blank body with the children minimum template', () => {
    const result = compileLocal('<raw-box>\n   \n</raw-box>', rawOptions(1));
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'local.structure.children',
        messageKey: 'local.structure.children.minimum',
        params: { name: 'raw-box', min: 1, children: 'body block' },
      }),
    );
  });

  it('delivers an optional empty body without diagnostics', () => {
    const result = compileLocal('<raw-box>\n   \n</raw-box>', rawOptions());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(rawBodyNode(hostComponentNode(result.document.nodes)).value).toBe('\n   \n');
  });

  it('keeps parsing, structure and manifest modules free of React and DOM imports', () => {
    for (const file of [
      'src/compiler/core/syntax/document-region.ts',
      'src/compiler/core/syntax/document-parser.ts',
      'src/compiler/core/semantics/compiler-structure.ts',
      'src/sdk/manifest.ts',
      'src/contracts/component-kernel.ts',
    ]) {
      const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      expect(text, file).not.toMatch(/from\s+['"][^'"]*react/);
      expect(text, file).not.toMatch(/\bdocument\.createElement\b/);
    }
  });
});

/* ------------------------------------------------------ raw body surface */

describe('raw body authoring analysis', () => {
  const BODY = [
    '<number bind="n" label="N" initial="1">',
    '{{ n * 2 }} and *emphasis* and &lt;',
    '<let>nested</let>',
    'x </raw-box> stays text',
    '<!-- <raw-box> hidden -->',
    '',
  ].join('\n');
  const HEAD = '<raw-box>\n';
  const TAIL =
    '</raw-box>\n\n<number bind="count" label="Count" initial="2">\n\nOutside {{ count }}.\n\n<!-- outside note -->\n';
  const SOURCE = `${HEAD}${BODY}${TAIL}`;
  const BODY_START = HEAD.length - 1;
  const BODY_END = BODY_START + BODY.length + 1;

  it('produces no tag, attribute, interpolation, binding, comment or completion token inside the body', () => {
    const analysis = analyzeLocalSource(SOURCE, rawOptions());
    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.tokens.length).toBeGreaterThan(0);
    for (const token of analysis.tokens) {
      expect(
        token.range.start >= BODY_START && token.range.end <= BODY_END,
        JSON.stringify(token),
      ).toBe(false);
    }
    const slices = analysis.tokens.map((token) => SOURCE.slice(token.range.start, token.range.end));
    expect(slices).not.toContain('n');
    expect(slices).not.toContain('{{ n * 2 }}');
    expect(slices).not.toContain('let');
    expect(analysis.bindings.map((binding) => binding.name)).toEqual(['count']);
    expect(analysis.bindings[0].references).toEqual([
      { start: SOURCE.indexOf('{{ count }}') + 3, end: SOURCE.indexOf('{{ count }}') + 8 },
    ]);

    const outsideComment = SOURCE.lastIndexOf('<!-- outside note -->');
    expect(analysis.tokens).toContainEqual({
      kind: 'comment',
      range: { start: outsideComment, end: outsideComment + '<!-- outside note -->'.length },
    });
  });

  it('offers no completion and applies no rename or format edit inside the body', () => {
    for (const probe of ['<number', '{{ n', '<!-- <raw', '</raw-box> stays']) {
      const offset = SOURCE.indexOf(probe) + Math.min(probe.length, 4);
      expect(offset).toBeGreaterThan(BODY_START);
      expect(offset).toBeLessThan(BODY_END);
      expect(completeLocalSource(SOURCE, offset, rawOptions())).toEqual([]);
    }
    expect(completeLocalSource(SOURCE, BODY_START - 1, rawOptions()).length).toBeGreaterThan(0);

    const renamed = renameLocalBinding(SOURCE, 'count', 'total', rawOptions());
    expect(renamed.source.slice(BODY_START, BODY_END)).toBe(`\n${BODY}`);
    expect(renamed.source).toContain('Outside {{ total }}.');
    expect(() => renameLocalBinding(SOURCE, 'n', 'm', rawOptions())).toThrow(/not declared/);

    const formatSource = '<raw-box  >\n<number   bind="n">\n</raw-box>';
    expect(formatLocalSource(formatSource, rawOptions())).toBe(
      '<raw-box>\n<number   bind="n">\n</raw-box>',
    );
  });

  it('uses plain rendered text tokens outside the body and keeps a compiled document reusable', () => {
    const compiled = compileLocal(SOURCE, rawOptions());
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(
      analyzeLocalSource(SOURCE, rawOptions(), { document: compiled.document, diagnostics: false }),
    ).toEqual({ ...analyzeLocalSource(SOURCE, rawOptions()), diagnostics: [] });
  });
});

describe('raw body catalog metadata and insertion templates', () => {
  it('reports bodyKind from the manifest structure and defaults to markdown', () => {
    const optional = createLocalComponentCatalog(
      createLocalConfig({ components: [rawDefinition()] }),
      'en',
    ).find((entry) => entry.name === 'raw-box');
    expect(optional?.bodyKind).toBe('raw');
    expect(optional?.form).toBe('container');
    const required = createLocalComponentCatalog(
      createLocalConfig({ components: [rawDefinition({ min: 1 })] }),
      'en',
    ).find((entry) => entry.name === 'raw-box');
    expect(required?.bodyKind).toBe('raw');
    const markdown = createLocalComponentCatalog(
      createLocalConfig({ components: [markdownDefinition()] }),
      'en',
    ).find((entry) => entry.name === 'markdown-box');
    expect(markdown?.bodyKind).toBe('markdown');
    const panel = createLocalComponentCatalog(createLocalConfig(), 'en').find(
      (entry) => entry.name === 'panel',
    );
    expect(panel?.bodyKind).toBe('markdown');
  });

  it('synthesizes a raw-body template that compiles, including a required body', () => {
    const optionalConfig = createLocalConfig({ components: [rawDefinition()] });
    const optional = createLocalComponentCatalog(optionalConfig, 'en').find(
      (entry) => entry.name === 'raw-box',
    )!;
    expect(optional.insertText).toBe('<raw-box>\n\n</raw-box>');
    const optionalCompile = compileLocal(optional.insertText, { config: optionalConfig });
    expect(optionalCompile.ok).toBe(true);
    if (optionalCompile.ok) {
      expect(rawChild(optionalCompile as LocalCompileResult).value).toBe('\n\n');
    }

    const requiredConfig = createLocalConfig({ components: [rawDefinition({ min: 1 })] });
    const required = createLocalComponentCatalog(requiredConfig, 'en').find(
      (entry) => entry.name === 'raw-box',
    )!;
    expect(required.insertText).toBe('<raw-box>\n…\n</raw-box>');
    const requiredCompile = compileLocal(required.insertText, { config: requiredConfig });
    expect(requiredCompile.ok).toBe(true);
    expect(rawChild(requiredCompile).value).toBe('\n…\n');
  });

  it('keeps a supplied authoring.insertText unchanged', () => {
    const supplied = '<raw-box>\nPLAY {{ name }} </raw-box> is text\n</raw-box>';
    const config = createLocalConfig({ components: [rawDefinition({ insertText: supplied })] });
    const entry = createLocalComponentCatalog(config, 'en').find(
      (item) => item.name === 'raw-box',
    )!;
    expect(entry.insertText).toBe(supplied);
    const compiled = compileLocal(entry.insertText, { config });
    expect(compiled.ok).toBe(true);
    expect(rawChild(compiled).value).toBe('\nPLAY {{ name }} </raw-box> is text\n');
  });

  it('lowers a host body raw declaration to the same tag bodyKind', () => {
    const host = { name: 'host-raw', form: 'container' as const, props: {}, body: 'raw' as const };
    const lookup = createLocalAuthoringLookup({ hostComponents: [host] }, 'en');
    expect(lookup.tag('host-raw')?.bodyKind).toBe('raw');
    expect(lookup.tag('panel')?.bodyKind).toBe('markdown');
    const definition = rawDefinition();
    expect(
      createLocalAuthoringLookup({ config: createLocalConfig({ components: [definition] }) }, 'en')
        .tag('raw-box')?.bodyKind,
    ).toBe('raw');
  });

  it('changes the memoized catalog key when only the body kind changes', () => {
    const raw = createLocalConfig({ components: [rawDefinition()] });
    const markdown = createLocalConfig({ components: [markdownDefinition()] });
    const asMarkdown = createLocalConfig({
      components: [
        defineLocalComponent({
          id: 'test/raw-box',
          name: 'raw-box',
          version: '1.0.0',
          protocol: LOCAL_COMPONENT_PROTOCOL,
          form: 'container',
          props: {},
          structure: { rule: 'any' },
          capabilities: RAW_CAPABILITIES,
        }),
      ],
    });
    expect(localComponentCatalogKey({ config: raw }, 'en')).not.toBe(
      localComponentCatalogKey({ config: asMarkdown }, 'en'),
    );
    expect(localComponentCatalogKey({ config: markdown }, 'en')).toBe(
      localComponentCatalogKey({ config: markdown }, 'en'),
    );
  });
});

describe('raw body compile sessions and streaming cache isolation', () => {
  const docWithBody = (body: string) =>
    `<raw-box>\n${body}\n</raw-box>\n\nFirst paragraph.\n\nSecond paragraph.`;

  it('preserves raw body and paragraph IR across body edits', () => {
    const options = rawOptions();
    const session = createLocalCompileSession();
    try {
      const first = canonicalResult(session.compile(docWithBody('alpha'), options));
      expect(session.stats.mode).toBe('full');
      expect(session.stats.compiledCharacters).toBe(docWithBody('alpha').length);
      expect(canonicalResult(session.compile(docWithBody('alpha'), options))).toEqual(first);
      expect(session.stats.mode).toBe('cached');

      const edited = docWithBody('beta');
      const result = session.compile(edited, options);
      expect(canonicalResult(result)).toEqual(canonicalResult(compileLocal(edited, options)));
      expect(session.stats).toMatchObject({ mode: 'full', compiledCharacters: edited.length });
      expect(rawChild(result).value).toBe('\nbeta\n');
    } finally {
      session.dispose();
    }
  });

  it('keeps raw-looking text verbatim for an edit outside the raw block', () => {
    const options = rawOptions();
    const body = '# not a heading\n<fake bind="x">\n- not a list';
    const session = createLocalCompileSession();
    try {
      const before = docWithBody(body);
      session.compile(before, options);
      const after = before.replace('Second paragraph.', 'Second paragraph edited.');
      const result = session.compile(after, options);
      expect(canonicalResult(result)).toEqual(canonicalResult(compileLocal(after, options)));
      expect(session.stats).toMatchObject({ mode: 'full', compiledCharacters: after.length });
      expect(rawChild(result).value).toBe(`\n${body}\n`);
    } finally {
      session.dispose();
    }
  });

  it('shifts an unchanged raw block when an earlier paragraph grows', () => {
    const options = rawOptions();
    const source = (lead: string) =>
      `${lead}\n\n<raw-box>\nalpha\n</raw-box>\n\nTail paragraph.`;
    const session = createLocalCompileSession();
    try {
      session.compile(source('Lead.'), options);
      const after = source('Lead paragraph grows.');
      const result = session.compile(after, options);
      expect(canonicalResult(result)).toEqual(canonicalResult(compileLocal(after, options)));
      expect(session.stats).toMatchObject({ mode: 'full', compiledCharacters: after.length });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const block = '<raw-box>\nalpha\n</raw-box>';
      const start = after.indexOf(block);
      const raw = rawChild(result);
      expect(raw.value).toBe('\nalpha\n');
      expect(raw.range).toEqual({
        start: start + '<raw-box>'.length,
        end: start + '<raw-box>\nalpha\n'.length,
      });
      expect(result.document.nodes.map((node) => node.range.start)).toEqual([
        0,
        start,
        after.indexOf('Tail paragraph.'),
      ]);
    } finally {
      session.dispose();
    }
  });

  it('does not let streaming snapshots poison final session caches', () => {
    const options = rawOptions();
    const session = createLocalCompileSession();
    try {
      const open = '<raw-box>\nhello';
      const streaming = session.compileShared(open, options, 'streaming');
      expect(streaming.ok).toBe(true);
      expect(rawChild(streaming).value).toBe('\nhello');
      expect(session.stats.mode).toBe('streaming');

      const closed = '<raw-box>\nhello\n</raw-box>\n\nParagraph.';
      const full = canonicalResult(compileLocal(closed, options));
      expect(canonicalResult(session.compile(closed, options))).toEqual(full);
      expect(session.stats.mode).toBe('full');

      const provisional = session.compileShared(closed, options, 'streaming');
      expect(provisional.ok).toBe(true);
      expect(canonicalResult(session.compile(closed, options))).toEqual(full);
      expect(session.stats.mode).toBe('cached');
    } finally {
      session.dispose();
    }
  });
});

const HOST_RAW: LocalHostComponentSchema = {
  name: 'raw-box',
  form: 'container',
  props: {},
  body: 'raw',
};
const HOSTILE_BODY = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '&lt;',
  '{{ x }}',
  '*text*',
  'literal </raw-box> stays text',
  'literal </script> stays text',
].join('\n');
const HOSTILE_SOURCE = `<raw-box>\n${HOSTILE_BODY}\n</raw-box>`;

function hostileOptions(): LocalCompileOptions {
  return { hostComponents: [HOST_RAW] };
}

function hostileDocument(): { document: LocalDocument; markup: string } {
  const compiled = compileLocal(HOSTILE_SOURCE, hostileOptions());
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) throw new Error('hostile fixture did not compile');
  expect(rawChild(compiled).value).toBe(`\n${HOSTILE_BODY}\n`);
  const runtime = createLocalRuntime(compiled.document);
  try {
    const markup = renderToStaticMarkup(
      <LocalDocumentView
        document={compiled.document}
        runtime={runtime}
        hostRenderer={(_node, _data, ctx) => ctx.render()}
      />,
    );
    return { document: compiled.document, markup };
  } finally {
    runtime.dispose();
  }
}

function expectPlainText(markup: string): void {
  expect(markup).toContain('local-raw-body');
  expect(markup).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(markup).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(markup).toContain('&amp;lt;');
  expect(markup).toContain('{{ x }}');
  expect(markup).toContain('*text*');
  expect(markup).toContain('literal &lt;/raw-box&gt; stays text');
  expect(markup).toContain('literal &lt;/script&gt; stays text');
  expect(markup).not.toContain('<script');
  expect(markup).not.toContain('<img');
}

describe('raw body text-only rendering', () => {
  it('renders the value as escaped React text', () => {
    expectPlainText(hostileDocument().markup);
  });

  it('renders the same text in SSR markup', () => {
    const { document } = hostileDocument();
    const runtime = createLocalRuntime(document);
    try {
      const rendered = renderLocalStaticDocument({
        document,
        runtime,
        hostRenderer: (_node, _data, ctx) => ctx.render(),
      });
      expect(rendered.ok).toBe(true);
      if (!rendered.ok) return;
      expectPlainText(rendered.markup);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps static export and standalone output free of executable markup', () => {
    const { document, markup } = hostileDocument();
    const state = createLocalStateFile(document, {});
    const staticHtml = createShareableHtml({
      title: 'Raw body',
      source: HOSTILE_SOURCE,
      state,
      staticMarkup: markup,
      css: '.md-document{}',
      mode: 'static',
    });
    expect(staticHtml).not.toContain('<script');
    expect(staticHtml).not.toContain('<img');
    expect(staticHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const interactive = createShareableHtml({
      title: 'Raw body',
      source: HOSTILE_SOURCE,
      state,
      staticMarkup: markup,
      css: '.md-document{}',
      mode: 'interactive',
      runtimeScript: 'globalThis.__raw = true;',
      compileOptions: hostileOptions(),
    });
    expect((interactive.match(/<\/script>/g) ?? []).length).toBe(2);
    expect(interactive).toContain('\\u003cscript\\u003ealert(1)\\u003c/script\\u003e');
    expect(interactive).toContain('\\u003c/script\\u003e stays text');
    expect(interactive).not.toContain('</script> stays text');

    const prepared = prepareStandaloneDocument(
      HOSTILE_SOURCE,
      undefined,
      undefined,
      hostileOptions(),
    );
    expect(rawChild({ ok: true, document: prepared.document } as LocalCompileResult).value).toBe(
      `\n${HOSTILE_BODY}\n`,
    );
    const runtime = createLocalRuntime(prepared.document);
    try {
      const standaloneMarkup = renderToStaticMarkup(
        <LocalDocumentView
          document={prepared.document}
          runtime={runtime}
          hostRenderer={(_node, _data, ctx) => ctx.render()}
        />,
      );
      expectPlainText(standaloneMarkup);
    } finally {
      runtime.dispose();
    }
  });
});
