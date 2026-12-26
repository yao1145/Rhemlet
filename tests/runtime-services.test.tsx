import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { compileLocal } from '../src/local/compilation/compiler';
import { createLocalRuntime, updateLocalRuntime } from '../src/local/runtime/runtime';
import type { LocalDocument, LocalNode, LocalRuntime } from '../src/local/types';
import { resolveLocalComponentStateExport } from '../src/export/component-state';
import { createLocalConfig, defineLocalComponent } from '../src/sdk';
import {
  createReactConfig,
  defineReactComponent,
  type LocalComponentContext,
} from '../src/react/sdk';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { stableNodeKey } from '../src/react/rendering/document/stable-node-key';
import {
  classifySwipe,
  isEditableTarget,
  useComponentState,
  type UseComponentStateOptions,
  type UseComponentStateResult,
} from '../src/react/runtime';
import {
  LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
  LOCAL_COMPONENT_STATE_FORMAT,
  MAX_COMPONENT_STATE_BYTES,
  componentStateKey,
  createLocalComponentStateRegistry,
  createLocalScheduler,
  createRandom,
  deriveRandom,
  deriveSeed,
  localSourceDigest,
  nextRandom,
  normalizeRandomState,
  normalizeStateKey,
  parseLocalComponentStateDocument,
  randomInt,
  resolveComponentSeed,
  shuffleRandom,
  type LocalComponentStateDocument,
  type LocalSchedulerPorts,
} from '../src/runtime-services';
import {
  LOCAL_COMPONENT_STATE_STORAGE_PREFIX,
  createLocalBrowserStateStorage,
  flushComponentStateOnPageHide,
} from '../src/runtime-services/browser';

const PROTOCOL = 'rhemlet-component/v1';
const SOURCE_DIGEST = 'fnv1a32:12345678';

function stateRecord(
  key: string,
  data: unknown = { score: 1 },
  overrides: { component?: string; stateVersion?: number; documentId?: string } = {},
): Record<string, unknown> {
  return {
    format: LOCAL_COMPONENT_STATE_FORMAT,
    component: overrides.component ?? 'example/game',
    componentVersion: '1.0.0',
    stateVersion: overrides.stateVersion ?? 1,
    key,
    ...(overrides.documentId === undefined ? {} : { documentId: overrides.documentId }),
    data,
  };
}

function stateSidecar(records: Record<string, unknown>, configKey?: string): Record<string, unknown> {
  return {
    format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
    ...(configKey === undefined ? {} : { configKey }),
    records,
  };
}

function memoryStorage(initial: string | null = null) {
  return {
    value: initial,
    writes: 0,
    reads: 0,
    removes: 0,
    read(): string | null {
      this.reads += 1;
      return this.value;
    },
    write(document: LocalComponentStateDocument): void {
      this.writes += 1;
      this.value = JSON.stringify(document);
    },
    remove(): void {
      this.removes += 1;
      this.value = null;
    },
  };
}

function makeProbeDefinition(
  id = 'example/probe',
  name = 'probe',
  extraProps: Parameters<typeof defineLocalComponent>[0]['props'] = {},
) {
  return defineLocalComponent({
    id,
    name,
    version: '1.0.0',
    protocol: PROTOCOL,
    form: 'leaf',
    props: { 'state-key': { kind: 'string' }, ...extraProps },
    capabilities: { interactive: true, static: true, ssr: true, offline: true },
  });
}

function findNode(nodes: readonly LocalNode[], name: string): LocalNode {
  for (const node of nodes) {
    if (node.name === name) return node;
    const found = findNode(node.children ?? [], name);
    if (found) return found;
  }
  throw new Error(`missing ${name}`);
}

/* ------------------------------------------------------------------ */
/* Component state registry, parsing & persistence                    */
/* ------------------------------------------------------------------ */

describe('component state registry', () => {
  it('checks the merged document budget and charges only net replacement bytes', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const initial = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [
      'n' + i, stateRecord('n' + i, 'a'.repeat(15_800)),
    ]));
    expect(registry.restore(stateSidecar(initial)).accepted).toHaveLength(16);
    const result = registry.restore(stateSidecar({
      n0: stateRecord('n0', 'b'.repeat(15_800)),
      extra: stateRecord('extra', 'c'.repeat(15_800)),
    }));
    expect(result.accepted).toEqual(['n0']);
    expect(result.skipped).toEqual(['extra']);
    expect(result.diagnostics).toMatchObject([{ code: 'local.runtime.state.total-size' }]);
    expect(registry.load('n0')?.data).toBe('b'.repeat(15_800));
    expect(registry.load('n1')?.data).toBe('a'.repeat(15_800));
    expect(registry.load('extra')).toBeNull();
    expect(Object.keys(registry.snapshot().records)).toHaveLength(16);

    expect(registry.restore(stateSidecar({ small: stateRecord('small', 1) })).accepted).toEqual(['small']);
    const partial = registry.restore(stateSidecar({
      small: stateRecord('small', 'x'.repeat(15_800)),
      next: stateRecord('next', 2),
    }));
    expect(partial.skipped).toEqual(['small']);
    expect(partial.accepted).toEqual(['next']);
    expect(registry.load('small')?.data).toBe(1);
    expect(registry.load('next')?.data).toBe(2);
  });

  it('does not charge rejected record bytes to a later small record in the same payload', () => {
    const large = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [
      'n' + i, stateRecord('n' + i, 'a'.repeat(15_800)),
    ]));
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const restored = registry.restore(stateSidecar({ ...large, small: stateRecord('small', 1) }));
    expect(restored.skipped).toEqual(['n16']);
    expect(registry.load('small')?.data).toBe(1);
  });

  it('bounds retained history without truncating restore details and keeps the newest warnings in order', () => {
    let attempts = 0;
    const registry = createLocalComponentStateRegistry({
      sourceDigest: SOURCE_DIGEST,
      storage: { read: () => null, remove: () => {}, write: () => {
        if (++attempts % 2 === 0) throw new Error('temporary storage failure ' + attempts);
      } },
    });
    const invalid = Object.fromEntries(Array.from({ length: 107 }, (_, i) => [
      'n' + i, stateRecord('wrong-key-' + i),
    ]));
    const result = registry.restore(stateSidecar(invalid));
    expect(result.skipped).toHaveLength(107);
    expect(result.diagnostics).toHaveLength(107);
    expect(registry.diagnostics()).toEqual(result.diagnostics.slice(-100));
    const handle = registry.handle({ nodeId: 'n', component: 'example/game', componentVersion: '1.0.0' });
    for (let i = 0; i < 400; i++) expect(handle.save(i).ok).toBe(true);
    const latest = registry.diagnostics();
    expect(latest).toHaveLength(100);
    expect(latest.map(item => item.message.split(' ').at(-1))).toEqual(
      Array.from({ length: 100 }, (_, i) => String(202 + i * 2)),
    );
    expect(latest.at(-1)).toMatchObject({ code: 'local.runtime.state.storage', severity: 'warning' });
    expect(result.diagnostics).toHaveLength(107);
  });

  it('saves, loads and snapshots one component', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateVersion: 1,
    });
    expect(handle.load()).toBeNull();
    const saved = handle.save({ score: 7, random: createRandom(9) }, { version: 1 });
    expect(saved.ok).toBe(true);
    expect(handle.load()?.data).toEqual({ score: 7, random: createRandom(9) });
    expect(registry.snapshot().format).toBe(LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT);
    expect(Object.keys(registry.snapshot().records)).toEqual([handle.key]);
  });

  it('restores valid records and skips invalid ones without failing the document', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const goodKey = registry.key({ nodeId: 'local-1' });
    const badKey = registry.key({ nodeId: 'local-2' });
    const result = registry.restore(stateSidecar({
      [goodKey]: stateRecord(goodKey, { score: 3 }),
      [badKey]: { ...stateRecord(badKey), data: { nested: undefined } },
    }));
    expect(result.accepted).toEqual([goodKey]);
    expect(result.skipped).toEqual([badKey]);
    expect(result.diagnostics.some((item) => item.code.startsWith('local.runtime.state'))).toBe(true);
    expect(registry.load(goodKey)?.data).toEqual({ score: 3 });
    expect(registry.load(badKey)).toBeNull();
  });

  it('rejects non-JSON data and oversized records', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    expect(handle.save({ value: Number.POSITIVE_INFINITY }).ok).toBe(false);
    expect(handle.save({ value: () => 1 }).ok).toBe(false);
    expect(handle.save(JSON.parse('{"__proto__":{"x":1}}')).ok).toBe(false);
    expect(handle.save({ value: 'x'.repeat(MAX_COMPONENT_STATE_BYTES) }).ok).toBe(false);
  });

  it('detects duplicate explicit state keys', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const first = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    const second = registry.handle({
      nodeId: 'local-2',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    expect(second.duplicate).toBe(true);
    expect(second.load()).toBeNull();
    const result = second.save({ score: 1 });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('local.runtime.state.duplicate-key');
    expect(first.save({ score: 2 }).ok).toBe(true);
    second.clear();
    expect(first.load()?.data).toEqual({ score: 2 });
  });

  it('skips records that do not match a component in the document', () => {
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      knownKeys: new Set(['doc:doc:state:known']),
    });
    const result = registry.restore(stateSidecar({
      'doc:doc:state:known': stateRecord('doc:doc:state:known', { score: 1 }),
      'doc:doc:state:missing': stateRecord('doc:doc:state:missing', { score: 2 }),
    }));
    expect(result.accepted).toEqual(['doc:doc:state:known']);
    expect(result.skipped).toEqual(['doc:doc:state:missing']);
    expect(result.diagnostics.some((item) => item.code === 'local.runtime.state.unknown-component')).toBe(true);
  });

  it('skips records that belong to another document', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const key = registry.key({ nodeId: 'local-1' });
    const result = registry.restore(stateSidecar({
      [key]: stateRecord(key, { score: 1 }, { documentId: 'other' }),
    }));
    expect(result.accepted).toEqual([]);
    expect(result.skipped).toEqual([key]);
    expect(result.diagnostics.some((item) => item.code === 'local.runtime.state.document-mismatch')).toBe(true);
  });

  it('re-evaluates known keys on each restore', () => {
    const known = new Set(['doc:doc:state:first']);
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      knownKeys: () => known,
    });
    const second = 'doc:doc:state:second';
    const payload = stateSidecar({
      'doc:doc:state:first': stateRecord('doc:doc:state:first', { score: 1 }),
      [second]: stateRecord(second, { score: 2 }),
    });
    expect(registry.restore(payload).accepted).toEqual(['doc:doc:state:first']);
    known.add(second);
    expect(registry.restore(payload).accepted).toEqual(['doc:doc:state:first', second]);
  });

  it('notifies subscribers on save and clear', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    let changes = 0;
    const unsubscribe = registry.subscribe(() => { changes += 1; });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    handle.save({ score: 1 });
    handle.save({ score: 2 });
    handle.clear();
    expect(changes).toBe(3);
    unsubscribe();
    handle.save({ score: 3 });
    expect(changes).toBe(3);
  });

  it('accepts a JSON string sidecar', () => {
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const key = registry.key({ nodeId: 'local-1' });
    const payload = JSON.stringify(stateSidecar({ [key]: stateRecord(key, { score: 1 }) }));
    expect(registry.restore(payload).accepted).toEqual([key]);
  });

  it('keeps explicit keys stable across node id changes', () => {
    const first = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const firstHandle = first.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    firstHandle.save({ score: 4 });
    const restored = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      initial: first.snapshot(),
    });
    const secondHandle = restored.handle({
      nodeId: 'local-99',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    expect(secondHandle.load()?.data).toEqual({ score: 4 });
  });

  it('writes the current config key into snapshots and restores its own sidecar', () => {
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
    });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    handle.save({ score: 5 });
    expect(registry.snapshot().configKey).toBe('rhm-current');

    const restored = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
      initial: registry.snapshot(),
    });
    expect(restored.load(handle.key)?.data).toEqual({ score: 5 });
    expect(restored.diagnostics()).toEqual([]);
  });

  it('accepts a sidecar that matches a legacy config key and re-stamps the current one', () => {
    const key = 'doc:doc:state:demo';
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
      legacyConfigKeys: ['rhm-legacy'],
    });
    const result = registry.restore(stateSidecar({ [key]: stateRecord(key, { score: 6 }) }, 'rhm-legacy'));
    expect(result.accepted).toEqual([key]);
    expect(result.diagnostics).toEqual([]);
    expect(registry.snapshot().configKey).toBe('rhm-current');
  });

  it('skips every record written by another configuration with one warning', () => {
    const key = 'doc:doc:state:demo';
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
    });
    const result = registry.restore(stateSidecar({ [key]: stateRecord(key, { score: 7 }) }, 'rhm-other'));
    expect(result.accepted).toEqual([]);
    expect(result.skipped).toEqual([key]);
    expect(result.diagnostics.filter((item) => item.code === 'local.runtime.state.config-mismatch')).toHaveLength(1);
    expect(result.diagnostics[0]?.severity).toBe('warning');
    expect(registry.load(key)).toBeNull();
  });

  it('keeps old sidecars without a config key readable', () => {
    const key = 'doc:doc:state:demo';
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
    });
    const result = registry.restore(stateSidecar({ [key]: stateRecord(key, { score: 8 }) }));
    expect(result.accepted).toEqual([key]);
    expect(result.diagnostics).toEqual([]);
    expect(registry.snapshot().configKey).toBe('rhm-current');
  });

  it('rejects a malformed config key in a sidecar document', () => {
    const parsed = parseLocalComponentStateDocument({
      format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
      configKey: 7,
      records: {},
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.diagnostics[0]?.code).toBe('local.runtime.state.config-key');
    }
  });
});

describe('component state sidecar parsing', () => {
  it('returns a normalized document and reports skipped records', () => {
    const parsed = parseLocalComponentStateDocument(stateSidecar({
      good: stateRecord('good', { score: 2 }),
      bad: { ...stateRecord('bad'), data: undefined },
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.keys(parsed.document.records)).toEqual(['good']);
    expect(parsed.skipped).toEqual(['bad']);
    expect(parsed.diagnostics.length).toBeGreaterThan(0);
  });

  it('rejects payloads that are not a component state document', () => {
    expect(parseLocalComponentStateDocument({ format: 'other', records: {} }).ok).toBe(false);
    expect(parseLocalComponentStateDocument('not json').ok).toBe(false);
  });
});

describe('component state persistence port', () => {
  it('restores at creation and persists saves and clears', () => {
    const storage = memoryStorage();
    const registry = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST, storage });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    expect(storage.reads).toBe(1);
    expect(handle.load()).toBeNull();

    handle.save({ score: 3 });
    expect(storage.writes).toBe(1);
    expect(JSON.parse(storage.value ?? '{}').records[handle.key].data).toEqual({ score: 3 });

    handle.clear();
    expect(storage.removes).toBe(1);
    expect(storage.value).toBeNull();
  });

  it('coalesces rapid saves into one write when a delay is configured', () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const registry = createLocalComponentStateRegistry({
        documentId: 'doc',
        sourceDigest: SOURCE_DIGEST,
        storage,
        writeDelayMs: 200,
      });
      const handle = registry.handle({
        nodeId: 'local-1',
        component: 'example/game',
        componentVersion: '1.0.0',
      });
      handle.save({ score: 1 });
      handle.save({ score: 2 });
      handle.save({ score: 3 });
      expect(handle.load()?.data).toEqual({ score: 3 });
      expect(storage.writes).toBe(0);

      vi.advanceTimersByTime(199);
      expect(storage.writes).toBe(0);
      vi.advanceTimersByTime(1);
      expect(storage.writes).toBe(1);
      expect(JSON.parse(storage.value ?? '{}').records[handle.key].data).toEqual({ score: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes pending writes immediately and coalesces clears', () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const registry = createLocalComponentStateRegistry({
        documentId: 'doc',
        sourceDigest: SOURCE_DIGEST,
        storage,
        writeDelayMs: 200,
      });
      const handle = registry.handle({
        nodeId: 'local-1',
        component: 'example/game',
        componentVersion: '1.0.0',
      });
      handle.save({ score: 1 });
      registry.flush();
      expect(storage.writes).toBe(1);
      vi.advanceTimersByTime(200);
      expect(storage.writes).toBe(1);
      expect(registry.flush()).toBeUndefined();

      handle.save({ score: 2 });
      handle.clear();
      expect(storage.removes).toBe(0);
      vi.advanceTimersByTime(200);
      expect(storage.removes).toBe(1);
      expect(storage.value).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed write on the next flush', () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      let writes = 0;
      const values = new Map<string, string>();
      const storage = {
        read: () => null,
        write(document: LocalComponentStateDocument): void {
          writes += 1;
          if (fail) throw new Error('quota exceeded');
          values.set('sidecar', JSON.stringify(document));
        },
        remove(): void {
          values.delete('sidecar');
        },
      };
      const registry = createLocalComponentStateRegistry({
        documentId: 'doc',
        sourceDigest: SOURCE_DIGEST,
        storage,
        writeDelayMs: 200,
      });
      const handle = registry.handle({
        nodeId: 'local-1',
        component: 'example/game',
        componentVersion: '1.0.0',
      });
      handle.save({ score: 1 });
      vi.advanceTimersByTime(200);
      expect(writes).toBe(1);
      expect(values.size).toBe(0);

      fail = false;
      registry.flush();
      expect(writes).toBe(2);
      expect(JSON.parse(values.get('sidecar') ?? '{}').records[handle.key].data).toEqual({ score: 1 });
      registry.flush();
      expect(writes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists a save before notifying subscribers', () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const registry = createLocalComponentStateRegistry({
        documentId: 'doc',
        sourceDigest: SOURCE_DIGEST,
        storage,
        writeDelayMs: 200,
      });
      const handle = registry.handle({
        nodeId: 'local-1',
        component: 'example/game',
        componentVersion: '1.0.0',
      });
      let restoredData: unknown;
      registry.subscribe(() => {
        registry.flush();
        restoredData = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST, storage })
          .load(handle.key)?.data;
      });

      handle.save({ score: 2 });
      expect(storage.writes).toBe(1);
      expect(restoredData).toEqual({ score: 2 });
      vi.advanceTimersByTime(200);
      expect(storage.writes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects an invalid write delay', () => {
    for (const writeDelayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, '200']) {
      expect(() => createLocalComponentStateRegistry({
        documentId: 'doc',
        sourceDigest: SOURCE_DIGEST,
        writeDelayMs: writeDelayMs as unknown as number,
      })).toThrow(/writeDelayMs/);
    }
  });

  it('persists the current config key with every save', () => {
    const storage = memoryStorage();
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      configKey: 'rhm-current',
      storage,
    });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    handle.save({ score: 4 });
    expect(JSON.parse(storage.value ?? '{}').configKey).toBe('rhm-current');
  });

  it('restores a stored sidecar before the first render', () => {
    const seed = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const handle = seed.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    handle.save({ score: 9 });

    const storage = memoryStorage(JSON.stringify(seed.snapshot()));
    const restored = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST, storage });
    expect(restored.load(handle.key)?.data).toEqual({ score: 9 });
    expect(storage.writes).toBe(0);
    expect(storage.removes).toBe(0);
  });

  it('lets an explicit sidecar win over storage', () => {
    const seed = createLocalComponentStateRegistry({ documentId: 'doc', sourceDigest: SOURCE_DIGEST });
    const handle = seed.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
      stateKey: 'demo',
    });
    handle.save({ score: 9 });

    const storage = memoryStorage(JSON.stringify(seed.snapshot()));
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      storage,
      initial: stateSidecar({ [handle.key]: stateRecord(handle.key, { score: 1 }) }),
    });
    expect(storage.reads).toBe(0);
    expect(registry.load(handle.key)?.data).toEqual({ score: 1 });
  });

  it('keeps in-memory state when the backend fails and reports a warning', () => {
    let writes = 0;
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      storage: {
        read: () => null,
        write() {
          writes += 1;
          throw new Error('quota exceeded');
        },
        remove() {},
      },
    });
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    expect(handle.save({ score: 1 }).ok).toBe(true);
    expect(handle.load()?.data).toEqual({ score: 1 });
    expect(writes).toBe(1);
    const diagnostics = registry.diagnostics().filter((item) => item.code === 'local.runtime.state.storage');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].severity).toBe('warning');
  });

  it('reports a read failure without blocking the document', () => {
    const registry = createLocalComponentStateRegistry({
      documentId: 'doc',
      sourceDigest: SOURCE_DIGEST,
      storage: {
        read() { throw new Error('denied'); },
        write() {},
        remove() {},
      },
    });
    expect(registry.diagnostics().some((item) => item.code === 'local.runtime.state.storage')).toBe(true);
    const handle = registry.handle({
      nodeId: 'local-1',
      component: 'example/game',
      componentVersion: '1.0.0',
    });
    expect(handle.save({ score: 1 }).ok).toBe(true);
  });

  it('flushes a coalesced save when the runtime is disposed', () => {
    vi.useFakeTimers();
    try {
      const compiled = compileLocal('<counter label="N">');
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
      const storage = memoryStorage();
      const runtime = createLocalRuntime(compiled.document, {
        componentStateStorage: storage,
        componentStateWriteDelayMs: 200,
      });
      const state = runtime.services?.state;
      if (!state) throw new Error('Expected runtime services');
      const handle = state.handle({
        nodeId: 'local-1',
        component: 'example/game',
        componentVersion: '1.0.0',
      });
      handle.save({ score: 1 });
      expect(storage.writes).toBe(0);

      runtime.dispose();
      expect(storage.writes).toBe(1);
      expect(JSON.parse(storage.value ?? '{}').records[handle.key].data).toEqual({ score: 1 });
      vi.advanceTimersByTime(200);
      expect(storage.writes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Component state export resolution                                  */
/* ------------------------------------------------------------------ */

describe('component state export resolution', () => {
  const exportConfig = () => createLocalConfig({ components: [makeProbeDefinition()] });

  function compileProbe(source = '<probe state-key="demo">') {
    const result = compileLocal(source, { config: exportConfig() });
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('; '));
    return result.document;
  }

  function probeRecord(key: string, documentId?: string, data: unknown = { score: 1 }) {
    return stateRecord(key, data, { component: 'example/probe', stateVersion: 0, documentId });
  }

  it('keeps records that match the default identity and a live component', () => {
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(document, stateSidecar({ [key]: probeRecord(key, documentId) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(Object.keys(result.componentState.records)).toEqual([key]);
    expect(result.componentState.records[key].data).toEqual({ score: 1 });
  });

  it('uses a host document identity when one is supplied', () => {
    const document = compileProbe();
    const sourceDigest = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId: 'stable-doc',
      sourceDigest,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const payload = stateSidecar({ [key]: probeRecord(key, 'stable-doc') });

    expect(resolveLocalComponentStateExport(document, payload, { documentId: 'stable-doc' }))
      .toMatchObject({ ok: true, diagnostics: [] });
    const mismatch = resolveLocalComponentStateExport(document, payload);
    expect(mismatch.ok).toBe(true);
    if (mismatch.ok) {
      expect(mismatch.diagnostics[0].code).toBe('local.runtime.state.document-mismatch');
      expect(Object.keys(mismatch.componentState.records)).toEqual([]);
    }
  });

  it('drops records for changed components and other documents with warnings', () => {
    const document = compileProbe();
    const sourceDigest = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId: sourceDigest,
      sourceDigest,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(document, stateSidecar({
      'doc:other:state:gone': probeRecord('doc:other:state:gone', sourceDigest),
      [key]: probeRecord(key, 'another-document'),
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.map((item) => item.code).sort()).toEqual([
      'local.runtime.state.document-mismatch',
      'local.runtime.state.unknown-component',
    ]);
    expect(result.diagnostics.every((item) => item.severity === 'warning')).toBe(true);
    expect(result.componentState.records).toEqual({});
  });

  it('reports invalid records as errors but still returns valid ones', () => {
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(document, stateSidecar({
      [key]: probeRecord(key, documentId),
      broken: { ...probeRecord('broken', documentId), data: { value: Number.POSITIVE_INFINITY } },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.componentState.records)).toEqual([key]);
    expect(result.diagnostics.some((item) => item.severity === 'error')).toBe(true);
  });

  it('rejects payloads that are not a component state document', () => {
    const document = compileProbe();
    expect(resolveLocalComponentStateExport(document, '{"format":"nope"}').ok).toBe(false);
    expect(resolveLocalComponentStateExport(document, 'not json').ok).toBe(false);
  });

  it('stamps the current config key onto an old sidecar', () => {
    const config = exportConfig();
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(
      document,
      stateSidecar({ [key]: probeRecord(key, documentId) }),
      { configKey: config.key },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(result.componentState.configKey).toBe(config.key);
    expect(Object.keys(result.componentState.records)).toEqual([key]);
  });

  it('accepts a legacy config key and re-stamps the current one', () => {
    const config = exportConfig();
    const legacy = config.legacyKeys[0]?.key;
    expect(legacy).toBeDefined();
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(
      document,
      stateSidecar({ [key]: probeRecord(key, documentId) }, legacy),
      { configKey: config.key, legacyConfigKeys: [legacy as string] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(result.componentState.configKey).toBe(config.key);
    expect(Object.keys(result.componentState.records)).toEqual([key]);
  });

  it('drops every record written by another configuration with a warning', () => {
    const config = exportConfig();
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(
      document,
      stateSidecar({ [key]: probeRecord(key, documentId) }, 'rhm-other'),
      { configKey: config.key },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.componentState.records).toEqual({});
    expect(result.componentState.configKey).toBe(config.key);
    expect(result.diagnostics.map((item) => item.code)).toEqual(['local.runtime.state.config-mismatch']);
    expect(result.diagnostics[0]?.severity).toBe('warning');
  });

  it('preserves the sidecar config key when no current key is supplied', () => {
    const document = compileProbe();
    const documentId = localSourceDigest(document.source);
    const key = componentStateKey({
      documentId,
      sourceDigest: documentId,
      nodeId: findNode(document.nodes, 'probe').id,
      stateKey: 'demo',
    });
    const result = resolveLocalComponentStateExport(
      document,
      stateSidecar({ [key]: probeRecord(key, documentId) }, 'rhm-saved'),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.componentState.configKey).toBe('rhm-saved');
    expect(Object.keys(result.componentState.records)).toEqual([key]);
  });
});

/* ------------------------------------------------------------------ */
/* Component state lifecycle across live document revisions           */
/* ------------------------------------------------------------------ */

describe('component state on live document revisions', () => {
  const probe = makeProbeDefinition('example/state-probe', 'state-probe');
  const config = createLocalConfig({ components: [probe] });

  function compileBlocks(...blocks: string[]): LocalDocument {
    const source = blocks.map(key => key.startsWith('#') ? key
      : key ? `<state-probe state-key="${key}">` : '<state-probe>').join('\n\n');
    const result = compileLocal(source, { config, strict: true });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return result.document;
  }

  function handleFor(runtime: LocalRuntime, stateKey: string | undefined, index = 0, definition = probe) {
    const node = runtime.document.nodes.filter(n => n.attrs?.['state-key'] === stateKey)[index];
    if (!node) throw new Error('Missing keyed component');
    return runtime.services!.state.handle({
      nodeId: node.id, component: definition.id, componentVersion: definition.version, stateKey,
    });
  }

  it('isolates positional and ambiguous React slots when switching runtimes', () => {
    const document = compileBlocks('same', 'same', '');
    const first = createLocalRuntime(document);
    const second = createLocalRuntime(document);
    try {
      const slots = document.nodes.map((node, i) => stableNodeKey(first, node, i));
      expect(new Set(slots).size).toBe(slots.length);
      for (const [i, node] of document.nodes.entries()) {
        expect(stableNodeKey(first, node, i)).toBe(slots[i]);
        expect(stableNodeKey(second, node, i)).not.toBe(slots[i]);
      }
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('restores unkeyed slots separately and never lets a duplicate borrow or clear saved progress', () => {
    const document = compileBlocks('same', 'same', '', '');
    const runtime = createLocalRuntime(document, { documentId: 'game' });
    try {
      expect(handleFor(runtime, 'same').save('keyed').ok).toBe(true);
      expect(handleFor(runtime, undefined).save('left').ok).toBe(true);
      expect(handleFor(runtime, undefined, 1).save('right').ok).toBe(true);
      const restored = createLocalRuntime(document, {
        documentId: 'game', componentState: runtime.services!.state.snapshot(),
      });
      try {
        expect(handleFor(restored, 'same').load()?.data).toBe('keyed');
        expect(handleFor(restored, 'same', 1).load()).toBeNull();
        handleFor(restored, 'same', 1).clear();
        expect(handleFor(restored, 'same').load()?.data).toBe('keyed');
        expect(handleFor(restored, undefined).load()?.data).toBe('left');
        expect(handleFor(restored, undefined, 1).load()?.data).toBe('right');
      } finally {
        restored.dispose();
      }
    } finally {
      runtime.dispose();
    }
  });

  it('isolates another contract reusing the same tag, key and serial id', () => {
    const previous = compileBlocks('one');
    const runtime = createLocalRuntime(previous, { documentId: 'game' });
    try {
      const first = handleFor(runtime, 'one');
      const slot = stableNodeKey(runtime, previous.nodes[0], 0);
      runtime.reset(previous.nodes[0]);
      expect(first.save(7).ok).toBe(true);
      const saved = runtime.services!.state.snapshot();
      for (const definition of [
        defineLocalComponent({ ...probe, id: 'example/second' }),
        defineLocalComponent({ ...probe, version: '2.0.0' }),
        defineLocalComponent({ ...probe, props: { ...probe.props, title: { kind: 'string' } } }),
      ]) {
        const result = compileLocal(previous.source, { config: createLocalConfig({ components: [definition] }) });
        if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
        expect(updateLocalRuntime(runtime, result.document).ok).toBe(true);
        expect(stableNodeKey(runtime, runtime.document.nodes[0], 0)).not.toBe(slot);
        expect(runtime.resetToken(runtime.document.nodes[0])).toBe(0);
        expect(first.save(15).ok).toBe(false);
        const current = handleFor(runtime, 'one', 0, definition);
        expect(current.load()).toBeNull();
        current.clear();
        expect(runtime.services!.state.snapshot()).toEqual(saved);
        const reloaded = createLocalRuntime(result.document, { documentId: 'game', componentState: saved });
        try {
          expect(handleFor(reloaded, 'one', 0, definition).load()).toBeNull();
        } finally {
          reloaded.dispose();
        }
      }
      expect(updateLocalRuntime(runtime, previous).ok).toBe(true);
      expect(handleFor(runtime, 'one').load()?.data).toBe(7);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps reset epochs with explicit identities rather than reused serial ids', () => {
    const runtime = createLocalRuntime(compileBlocks('one', 'two'));
    try {
      runtime.reset(runtime.document.nodes[0]);
      expect(runtime.resetToken(runtime.document.nodes[0])).toBe(1);
      expect(updateLocalRuntime(runtime, compileBlocks('two', 'one')).ok).toBe(true);
      expect(runtime.resetToken(runtime.document.nodes[0])).toBe(0);
      expect(runtime.resetToken(runtime.document.nodes[1])).toBe(1);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps independent saves writable after insertions, reorders, deletion and undo', () => {
    const runtime = createLocalRuntime(compileBlocks('one', 'two'), { documentId: 'doc' });
    try {
      const first = handleFor(runtime, 'one');
      expect(first.save(1).ok).toBe(true);
      expect(handleFor(runtime, 'two').save(2).ok).toBe(true);

      expect(updateLocalRuntime(runtime, compileBlocks('# Intro', 'one', 'two')).ok).toBe(true);
      const shifted = handleFor(runtime, 'one');
      expect(shifted.duplicate).toBe(false);
      expect(shifted.load()?.data).toBe(1);
      expect(shifted.save(3).ok).toBe(true);
      expect(handleFor(runtime, 'two').save(4).ok).toBe(true);

      expect(updateLocalRuntime(runtime, compileBlocks('# Intro', 'two', 'one')).ok).toBe(true);
      const reordered = handleFor(runtime, 'one');
      expect(reordered.save(5).ok).toBe(true);
      expect(handleFor(runtime, 'two').load()?.data).toBe(4);
      expect(shifted.save(99).ok).toBe(false);
      shifted.clear();
      expect(reordered.load()?.data).toBe(5);

      expect(updateLocalRuntime(runtime, compileBlocks('# Intro', 'two')).ok).toBe(true);
      expect(reordered.save(99).ok).toBe(false);
      expect(updateLocalRuntime(runtime, compileBlocks('# Intro', 'two', 'one')).ok).toBe(true);
      expect(reordered.load()).toBeNull();
      const restored = handleFor(runtime, 'one');
      expect(restored.load()?.data).toBe(5);
      expect(restored.save(6).ok).toBe(true);
      expect(runtime.services!.state.diagnostics()).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  it('preserves active claims on a rejected revision and rejects actual duplicate writers', () => {
    const runtime = createLocalRuntime(compileBlocks('one', 'one'), { documentId: 'doc' });
    try {
      const first = handleFor(runtime, 'one');
      const duplicate = handleFor(runtime, 'one', 1);
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.save(4).ok).toBe(false);
      expect(first.save(3).ok).toBe(true);
      const invalid = { ...compileBlocks('two'), syntax: 'remote' } as unknown as LocalDocument;
      expect(updateLocalRuntime(runtime, invalid).ok).toBe(false);
      expect(first.load()?.data).toBe(3);
      expect(updateLocalRuntime(runtime, compileBlocks('# Intro', 'one')).ok).toBe(true);
      expect(handleFor(runtime, 'one').save(5).ok).toBe(true);
      expect(duplicate.save(10).ok).toBe(false);
    } finally {
      runtime.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Browser storage & pagehide lifecycle                               */
/* ------------------------------------------------------------------ */

describe('browser component state storage', () => {
  function fakeStorage(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    return {
      values,
      getItem: (key: string): string | null => values.get(key) ?? null,
      setItem: (key: string, value: string): void => { values.set(key, value); },
      removeItem: (key: string): void => { values.delete(key); },
    };
  }

  function documentFixture(): LocalComponentStateDocument {
    const key = 'doc:doc:state:demo';
    return {
      format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
      records: {
        [key]: {
          format: LOCAL_COMPONENT_STATE_FORMAT,
          component: 'example/game',
          componentVersion: '1.0.0',
          stateVersion: 1,
          key,
          documentId: 'doc',
          data: { score: 4 },
        },
      },
    };
  }

  it('scopes the key by documentId and persists JSON text', () => {
    const storage = fakeStorage();
    const backend = createLocalBrowserStateStorage({ documentId: 'doc', storage });
    expect(backend.key).toBe(`${LOCAL_COMPONENT_STATE_STORAGE_PREFIX}doc`);
    expect(backend.read()).toBeNull();

    backend.write(documentFixture());
    const text = storage.getItem(backend.key);
    expect(typeof text).toBe('string');
    expect(JSON.parse(text ?? '{}').records['doc:doc:state:demo'].data).toEqual({ score: 4 });
    expect(backend.read()).toBe(text);

    backend.remove();
    expect(backend.read()).toBeNull();
  });

  it('accepts a custom prefix and keeps it bounded', () => {
    const storage = fakeStorage();
    const backend = createLocalBrowserStateStorage({ documentId: 'doc', storage, keyPrefix: 'test:' });
    expect(backend.key).toBe('test:doc');
    expect(() => createLocalBrowserStateStorage({ documentId: 'doc', storage, keyPrefix: '' })).toThrow(/keyPrefix/);
    expect(() => createLocalBrowserStateStorage({ documentId: 'doc', storage, keyPrefix: 'x'.repeat(129) }))
      .toThrow(/keyPrefix/);
  });

  it('rejects invalid document identities', () => {
    const storage = fakeStorage();
    for (const documentId of ['', '   ', 'bad\u0000id', 'x'.repeat(257), 7, null]) {
      expect(() => createLocalBrowserStateStorage({ documentId: documentId as unknown as string, storage }))
        .toThrow(/documentId/);
    }
  });

  it('leaves an unavailable default storage to the caller', () => {
    expect(() => createLocalBrowserStateStorage({ documentId: 'doc' }))
      .toThrow(/localStorage is unavailable/);
  });

  it('clears both generations even when the current save shadows the old one', () => {
    const old = 'reactive-md:component-state:v1:doc';
    const storage = fakeStorage({ [old]: 'old', 'rhemlet:component-state:v1:doc': 'current' });
    const backend = createLocalBrowserStateStorage({ documentId: 'doc', storage });
    expect(backend.read()).toBe('current');
    backend.remove();
    expect(backend.read()).toBeNull();
    expect(storage.getItem(old)).toBeNull();
  });

  it('parses historical pre-rename component state documents and migrates legacy browser storage keys', () => {
    const key = 'doc:doc:state:demo';
    const legacyPayload = {
      format: 'reactive-md-component-state-document/v1',
      records: {
        [key]: {
          format: 'reactive-md-component-state/v1',
          component: 'example/game',
          componentVersion: '1.0.0',
          stateVersion: 1,
          key,
          documentId: 'doc',
          data: { score: 9 },
        },
      },
    };
    const parsed = parseLocalComponentStateDocument(legacyPayload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.format).toBe(LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT);
      expect(parsed.records[key].format).toBe(LOCAL_COMPONENT_STATE_FORMAT);
      expect(parsed.records[key].data).toEqual({ score: 9 });
    }

    const legacyKey = 'reactive-md:component-state:v1:doc';
    const serialized = JSON.stringify(legacyPayload);
    const storage = fakeStorage({ [legacyKey]: serialized });
    const backend = createLocalBrowserStateStorage({ documentId: 'doc', storage });
    expect(backend.read()).toBe(serialized);
    expect(storage.getItem(backend.key)).toBe(serialized);
    expect(storage.getItem(legacyKey)).toBeNull();
  });
});

describe('component state page lifecycle', () => {
  function lifecycleTarget(initialVisibility = 'visible') {
    const listeners = new Map<string, Set<() => void>>();
    return {
      visibilityState: initialVisibility,
      addEventListener(type: string, listener: () => void): void {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void): void {
        listeners.get(type)?.delete(listener);
      },
      dispatch(type: string): void {
        for (const listener of listeners.get(type) ?? []) listener();
      },
      count: (type: string): number => listeners.get(type)?.size ?? 0,
    };
  }

  it('flushes on pagehide and when the page becomes hidden', () => {
    const page = lifecycleTarget();
    const document = lifecycleTarget();
    let flushes = 0;
    const dispose = flushComponentStateOnPageHide({ flush: () => { flushes += 1; } }, { page, document });

    page.dispatch('pagehide');
    expect(flushes).toBe(1);

    document.visibilityState = 'visible';
    document.dispatch('visibilitychange');
    expect(flushes).toBe(1);
    document.visibilityState = 'hidden';
    document.dispatch('visibilitychange');
    expect(flushes).toBe(2);

    dispose();
    page.dispatch('pagehide');
    document.dispatch('visibilitychange');
    expect(flushes).toBe(2);
    expect(page.count('pagehide')).toBe(0);
    expect(document.count('visibilitychange')).toBe(0);
    dispose();
  });

  it('does nothing without a browser document', () => {
    const dispose = flushComponentStateOnPageHide({ flush: () => {} });
    expect(typeof dispose).toBe('function');
    dispose();
  });
});

/* ------------------------------------------------------------------ */
/* Public component runtime service context                           */
/* ------------------------------------------------------------------ */

describe('component runtime services in the public context', () => {
  const probeDef = () => makeProbeDefinition('example/probe', 'probe', { seed: { kind: 'number', dynamic: true } });

  function mountProbe(
    source: string,
    options?: { documentId?: string; randomSeed?: number; componentState?: unknown },
  ): { html: string; runtime: ReturnType<typeof createLocalRuntime>; context: LocalComponentContext } {
    let captured: LocalComponentContext | null = null;
    const Probe = defineReactComponent(probeDef(), {
      render: (context: LocalComponentContext) => {
        captured = context;
        return (
          <span data-seed={String(context.services.random.seed)} data-state-key={context.services.state.key}>
            probe
          </span>
        );
      },
    });
    const config = createLocalConfig({ components: [probeDef()] });
    const reactConfig = createReactConfig(config, { components: [Probe] });
    const result = compileLocal(source, { config });
    if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('; '));
    const runtime = createLocalRuntime(result.document, options);
    onTestFinished(() => runtime.dispose());
    const html = renderToStaticMarkup(
      <LocalDocumentView document={result.document} runtime={runtime} reactConfig={reactConfig} mode="static" />,
    );
    if (captured === null) throw new Error('probe did not render');
    return { html, runtime, context: captured };
  }

  it('resolves explicit seeds and stable state keys', () => {
    const { context } = mountProbe('<probe state-key="demo" seed="123">');
    expect(context.services.random.seed).toBe(123);
    expect(context.services.state.key).toContain('state:demo');
    expect(context.services.state.component).toBe('example/probe');
    expect(typeof context.services.scheduler.every).toBe('function');
  });

  it('derives a distinct seed per component instance without explicit seeds', () => {
    const config = createLocalConfig({ components: [probeDef()] });
    const result = compileLocal('<probe state-key="one">\n<probe state-key="two">', { config });
    if (!result.ok) throw new Error('compile failed');
    const runtime = createLocalRuntime(result.document, { documentId: 'doc', randomSeed: 5 });
    const seeds: number[] = [];
    const probe = defineReactComponent(probeDef(), {
      render: (context: LocalComponentContext) => {
        seeds.push(context.services.random.seed);
        return <span>{context.services.state.key}</span>;
      },
    });
    const reactConfig = createReactConfig(config, { components: [probe] });
    try {
      renderToStaticMarkup(
        <LocalDocumentView document={result.document} runtime={runtime} reactConfig={reactConfig} mode="static" />,
      );
    } finally {
      runtime.dispose();
    }
    expect(seeds).toHaveLength(2);
    expect(seeds[0]).not.toBe(seeds[1]);
  });

  it('exposes explicit save and restore through the runtime registry', () => {
    const first = mountProbe('<probe state-key="demo">', { documentId: 'doc', randomSeed: 1 });
    const key = first.context.services.state.key;
    expect(first.context.services.state.load()).toBeNull();
    expect(first.context.services.state.save({ score: 5 }).ok).toBe(true);
    const snapshot = first.runtime.services?.state.snapshot();
    expect(snapshot?.records[key]?.data).toEqual({ score: 5 });

    first.runtime.dispose();
    expect(first.context.services.state.save({ score: 99 })).toMatchObject({
      ok: false, diagnostics: [{ code: 'local.runtime.state.stale-handle' }],
    });
    first.context.services.state.clear();
    expect(first.runtime.services?.state.snapshot()).toEqual(snapshot);

    const second = mountProbe('<probe state-key="demo">', {
      documentId: 'doc',
      randomSeed: 1,
      componentState: snapshot,
    });
    expect(second.context.services.state.load()?.data).toEqual({ score: 5 });
  });
});

/* ------------------------------------------------------------------ */
/* Runtime service identity & seeded randomness                       */
/* ------------------------------------------------------------------ */

describe('runtime service identity', () => {
  it('keeps the state-file digest shape', () => {
    expect(localSourceDigest('')).toMatch(/^fnv1a32:[0-9a-f]{8}$/);
    expect(localSourceDigest('same')).toBe(localSourceDigest('same'));
    expect(localSourceDigest('same')).not.toBe(localSourceDigest('other'));
  });

  it('uses explicit state keys across edits and node ids otherwise', () => {
    const withKey = componentStateKey({
      documentId: 'workshop',
      sourceDigest: 'fnv1a32:00000000',
      nodeId: 'local-1',
      stateKey: 'demo',
    });
    expect(withKey).toContain('state:demo');
    expect(withKey).not.toContain('local-1');

    const withoutKey = componentStateKey({
      documentId: 'workshop',
      sourceDigest: 'fnv1a32:00000000',
      nodeId: 'local-1',
    });
    expect(withoutKey).toContain('node:local-1');
  });

  it('keeps long document ids inside the state-key budget', () => {
    const input = {
      documentId: '中'.repeat(256),
      sourceDigest: 'fnv1a32:00000000',
      nodeId: 'local-1',
      stateKey: 'demo',
    };
    const first = componentStateKey(input);
    expect(first.length).toBeLessThanOrEqual(512);
    expect(first).toBe(componentStateKey(input));
  });

  it('normalizes only conservative state-key spellings', () => {
    expect(normalizeStateKey('demo')).toBe('demo');
    expect(normalizeStateKey(' demo ')).toBe('demo');
    expect(normalizeStateKey('demo-2')).toBe('demo-2');
    expect(normalizeStateKey('has space')).toBeUndefined();
    expect(normalizeStateKey('')).toBeUndefined();
    expect(normalizeStateKey(undefined)).toBeUndefined();
  });

  it('derives stable, independent seeds without call-order dependence', () => {
    const a = deriveSeed(7, 'left');
    const b = deriveSeed(7, 'right');
    expect(a).not.toBe(b);
    expect(deriveSeed(7, 'left')).toBe(a);
    expect(deriveRandom(7, 'left').state).toBe(a);
    expect(resolveComponentSeed({
      documentSeed: 7,
      componentId: 'example/game',
      nodeId: 'local-1',
      stateKey: 'demo',
    })).toBe(resolveComponentSeed({
      documentSeed: 7,
      componentId: 'example/game',
      nodeId: 'local-9',
      stateKey: 'demo',
    }));
  });

  it('lets an explicit component seed win', () => {
    expect(resolveComponentSeed({
      explicitSeed: 42,
      documentSeed: 1,
      componentId: 'example/game',
      nodeId: 'local-1',
    })).toBe(42);
  });
});

describe('seeded randomness', () => {
  it('is a pure state machine', () => {
    const start = createRandom(7);
    const first = nextRandom(start);
    const again = nextRandom(start);
    expect(first.value).toBe(again.value);
    expect(first.state).toEqual(again.state);
    expect(first.value).toBeGreaterThanOrEqual(0);
    expect(first.value).toBeLessThan(1);
  });

  it('produces the same sequence for the same seed', () => {
    const sequence = (seed: number): number[] => {
      let state = createRandom(seed);
      const values: number[] = [];
      for (let index = 0; index < 8; index += 1) {
        const step = nextRandom(state);
        values.push(step.value);
        state = step.state;
      }
      return values;
    };
    expect(sequence(7)).toEqual(sequence(7));
    expect(sequence(7)).not.toEqual(sequence(8));
  });

  it('returns inclusive integers and shuffles a copy', () => {
    let state = createRandom(11);
    const values = new Set<number>();
    for (let index = 0; index < 100; index += 1) {
      const step = randomInt(state, 3, 5);
      values.add(step.value);
      state = step.state;
    }
    expect([...values].sort()).toEqual([3, 4, 5]);
    expect(randomInt(createRandom(1), Number.NaN, 5).value).toBe(0);

    const input = [1, 2, 3, 4, 5];
    const shuffled = shuffleRandom(createRandom(3), input);
    expect(input).toEqual([1, 2, 3, 4, 5]);
    expect(shuffled.items.slice().sort()).toEqual(input);
  });

  it('validates saved random state', () => {
    const state = createRandom(9);
    expect(normalizeRandomState(state)).toEqual(state);
    expect(normalizeRandomState({ ...state, state: -1 })).toBeNull();
    expect(normalizeRandomState({ ...state, algorithm: 'other' })).toBeNull();
    expect(normalizeRandomState({ ...state, version: 2 })).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Local scheduler                                                    */
/* ------------------------------------------------------------------ */

class ManualPorts implements LocalSchedulerPorts {
  time = 0;
  hidden = false;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; run: () => void }>();
  private readonly listeners = new Set<(hidden: boolean) => void>();

  now = (): number => this.time;

  setTimeout = (run: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, run });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  isHidden = (): boolean => this.hidden;

  subscribeVisibility = (listener: (hidden: boolean) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const listener of this.listeners) listener(hidden);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (timer.at < nextAt || (timer.at === nextAt && (nextId === null || id < nextId)))) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const timer = this.timers.get(nextId);
      this.timers.delete(nextId);
      if (timer === undefined) continue;
      this.time = timer.at;
      timer.run();
    }
    this.time = target;
  }

  get pending(): number {
    return this.timers.size;
  }
}

describe('local scheduler', () => {
  it('runs intervals and stops on cancel', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    const cancel = scheduler.every(100, () => { calls += 1; });
    ports.advance(350);
    expect(calls).toBe(3);
    cancel();
    ports.advance(500);
    expect(calls).toBe(3);
    scheduler.dispose();
  });

  it('pauses intervals without catch-up and resumes with the remaining delay', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.every(100, () => { calls += 1; });
    ports.advance(150);
    expect(calls).toBe(1);
    scheduler.suspend();
    ports.advance(1000);
    expect(calls).toBe(1);
    scheduler.resume();
    ports.advance(49);
    expect(calls).toBe(1);
    ports.advance(1);
    expect(calls).toBe(2);
    scheduler.dispose();
  });

  it('does not fire early after repeated suspend/resume cycles', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.every(100, () => { calls += 1; });
    ports.advance(150);
    expect(calls).toBe(1);
    scheduler.suspend();
    ports.advance(1000);
    scheduler.resume();
    ports.advance(1);
    scheduler.suspend();
    scheduler.resume();
    ports.advance(48);
    expect(calls).toBe(1);
    ports.advance(1);
    expect(calls).toBe(2);
    scheduler.dispose();
  });

  it('settles wall-clock work once on resume', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.after(100, () => { calls += 1; }, { background: 'wall-clock' });
    ports.advance(50);
    scheduler.suspend();
    ports.advance(500);
    scheduler.resume();
    expect(calls).toBe(1);
    ports.advance(1000);
    expect(calls).toBe(1);
    scheduler.dispose();
  });

  it('keeps paused after callbacks for their remaining delay', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.after(100, () => { calls += 1; }, { background: 'pause' });
    ports.advance(30);
    scheduler.suspend();
    ports.advance(500);
    scheduler.resume();
    expect(calls).toBe(0);
    ports.advance(69);
    expect(calls).toBe(0);
    ports.advance(1);
    expect(calls).toBe(1);
    scheduler.dispose();
  });

  it('reacts to page visibility through the injected port', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.every(100, () => { calls += 1; });
    ports.advance(100);
    expect(calls).toBe(1);
    ports.setHidden(true);
    ports.advance(1000);
    expect(calls).toBe(1);
    ports.setHidden(false);
    ports.advance(100);
    expect(calls).toBe(2);
    scheduler.dispose();
  });

  it('does not consume hidden time for activeNow', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    ports.advance(100);
    scheduler.suspend();
    ports.advance(500);
    scheduler.resume();
    ports.advance(100);
    expect(scheduler.now()).toBe(700);
    expect(scheduler.activeNow()).toBe(200);
    scheduler.dispose();
  });

  it('enforces subscription and interval budgets', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, maxSubscriptions: 1, minIntervalMs: 20 });
    scheduler.every(1, () => {});
    expect(() => scheduler.every(1, () => {})).toThrow(RangeError);
    scheduler.dispose();
  });

  it('stops all work after dispose', () => {
    const ports = new ManualPorts();
    const scheduler = createLocalScheduler({ ports, minIntervalMs: 1 });
    let calls = 0;
    scheduler.every(20, () => { calls += 1; });
    ports.advance(20);
    expect(calls).toBe(1);
    scheduler.dispose();
    ports.advance(1000);
    expect(calls).toBe(1);
    expect(ports.pending).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* React runtime hooks & swipe classification                         */
/* ------------------------------------------------------------------ */

interface GameState {
  score: number;
}

function isGameState(value: unknown): value is GameState {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).score === 'number';
}

describe('swipe classification', () => {
  it('requires the threshold and respects the axis lock', () => {
    expect(classifySwipe(5, 5, 'both', 24)).toBeNull();
    expect(classifySwipe(-30, 8, 'both', 24)).toBe('left');
    expect(classifySwipe(30, 8, 'horizontal', 24)).toBe('right');
    expect(classifySwipe(8, 30, 'horizontal', 24)).toBeNull();
    expect(classifySwipe(8, -30, 'vertical', 24)).toBe('up');
    expect(classifySwipe(8, 30, 'vertical', 24)).toBe('down');
  });

  it('handles non-element targets without a DOM', () => {
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe('useComponentState', () => {
  const definition = () => makeProbeDefinition('example/state-probe', 'state-probe');

  function mountStateHook(
    initial: unknown,
    options?: Partial<UseComponentStateOptions<GameState>>,
  ): { result: UseComponentStateResult<GameState>; runtime: ReturnType<typeof createLocalRuntime> } {
    let captured: UseComponentStateResult<GameState> | null = null;
    const Probe = defineReactComponent(definition(), {
      render: (context: LocalComponentContext) => {
        captured = useComponentState<GameState>(context, {
          initial: () => ({ score: 0 }),
          validate: isGameState,
          version: options?.version ?? 1,
          ...options,
        });
        return <span>{captured.value.score}</span>;
      },
    });
    const config = createLocalConfig({ components: [definition()] });
    const reactConfig = createReactConfig(config, { components: [Probe] });
    const compiled = compileLocal('<state-probe state-key="demo">', { config });
    if (!compiled.ok) throw new Error('compile failed');
    const runtime = createLocalRuntime(compiled.document, {
      documentId: 'doc',
      componentState: initial,
    });
    onTestFinished(() => runtime.dispose());
    renderToStaticMarkup(
      <LocalDocumentView document={compiled.document} runtime={runtime} reactConfig={reactConfig} mode="static" />,
    );
    if (captured === null) throw new Error('probe did not render');
    return { result: captured, runtime };
  }

  function hookSidecar(key: string, data: unknown, stateVersion = 1): unknown {
    return stateSidecar({
      [key]: stateRecord(key, data, { component: 'example/state-probe', stateVersion }),
    });
  }

  it('restores valid state and saves explicitly', () => {
    const stateKey = 'doc:doc:state:demo';
    const first = mountStateHook(hookSidecar(stateKey, { score: 3 }));
    expect(first.result.loaded).toBe(true);
    expect(first.result.value).toEqual({ score: 3 });
    expect(first.result.error).toBeNull();
    expect(first.result.save().ok).toBe(true);
    expect(first.runtime.services?.state.snapshot().records[stateKey]?.data).toEqual({ score: 3 });
    first.result.clear();
    expect(first.runtime.services?.state.snapshot().records[stateKey]).toBeUndefined();

    first.runtime.dispose();
    expect(first.result.save({ score: 9 })).toMatchObject({
      ok: false, diagnostics: [{ code: 'local.runtime.state.stale-handle' }],
    });
    expect(first.runtime.services?.state.snapshot().records[stateKey]).toBeUndefined();
  });

  it('falls back when the saved version or shape is invalid', () => {
    const invalid = mountStateHook(undefined, { version: NaN });
    expect(invalid.result.save().ok).toBe(false);
    const version = mountStateHook(hookSidecar('doc:doc:state:demo', { score: 9 }, 2));
    expect(version.result.loaded).toBe(false);
    expect(version.result.value).toEqual({ score: 0 });
    expect(version.result.error).toMatch(/version/);

    const shape = mountStateHook(hookSidecar('doc:doc:state:demo', { score: 'nine' }));
    expect(shape.result.loaded).toBe(false);
    expect(shape.result.value).toEqual({ score: 0 });
    expect(shape.result.error).toMatch(/shape/);
  });

  it('only migrates older matching state, validates the result and never writes during SSR', () => {
    const key = 'doc:doc:state:demo';
    const onLifecycle = vi.fn();
    const migrate = vi.fn((data: unknown, from: number) =>
      from === 1 && typeof data === 'number' ? { score: data } : undefined);
    const migrated = mountStateHook(hookSidecar(key, 8), { version: 2, migrate, onLifecycle });
    expect(migrated.result).toMatchObject({ loaded: true, error: null, value: { score: 8 } });
    expect(onLifecycle).not.toHaveBeenCalled();
    expect(migrated.runtime.services!.state.snapshot().records[key]).toMatchObject({ stateVersion: 1, data: 8 });
    expect(migrated.result.save().record).toMatchObject({ stateVersion: 2, data: { score: 8 } });
    expect(mountStateHook(hookSidecar(key, 2, 3), { version: 2, migrate }).result.error).toMatch(/version/);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(mountStateHook(hookSidecar(key, 2), { version: 2, migrate: () => undefined }).result.error).toMatch(/version/);
    expect(mountStateHook(hookSidecar(key, 2), { version: 2, migrate: () => ({ score: 'bad' } as unknown as GameState) }).result.error).toMatch(/shape/);
    expect(mountStateHook(hookSidecar(key, 2), { version: 2, migrate: () => { throw new Error('secret'); } }).result.error)
      .toBe('The component could not migrate the saved state.');
    expect(mountStateHook(hookSidecar(key, 2), { validate: (_data: unknown): _data is GameState => {
      throw new Error('bad');
    } }).result.loaded).toBe(false);
  });

  it('infers validated scalar props without narrowing the dynamic failure value', () => {
    const props = {
      title: { kind: 'string' }, count: { kind: 'number', default: 1 }, locked: { kind: 'boolean' },
      tone: { kind: 'enum', enum: ['quiet', 'bold'] },
      width: { kind: 'enum', enum: ['auto'], allowPositiveNumber: true },
    } as const;
    const manifest = defineLocalComponent<typeof props>({ ...definition(), props });
    const component = defineReactComponent(manifest, {
      render: context => {
        expectTypeOf(context.props.title).toEqualTypeOf<string | null>();
        expectTypeOf(context.props.count).toEqualTypeOf<number | null>();
        expectTypeOf(context.props.locked).toEqualTypeOf<boolean | null>();
        expectTypeOf(context.props.tone).toEqualTypeOf<'quiet' | 'bold' | null>();
        expectTypeOf(context.props.width).toEqualTypeOf<string | null>();
        return null;
      },
      renderStatic: context => {
        expectTypeOf(context.props.count).toEqualTypeOf<number | null>();
        return null;
      },
    });
    expect(component.definition).toEqual(defineLocalComponent({ ...definition(), props }));
    expect(structuredClone(manifest)).toEqual(manifest);
  });
});
