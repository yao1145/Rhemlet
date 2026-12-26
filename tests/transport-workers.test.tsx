import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyLocalResultPatch,
  applySharedLocalResultPatch,
  applySourceEdit,
  cloneLocalCompileResult,
  diffSourceEdit,
  encodeLocalResultPatch,
  encodeLocalResultPatchWithCost,
  LOCAL_RESULT_PATCH_PROTOCOL,
  type LocalResultPatch,
  type ProsePatch,
} from '../src/compiler/transport/compile-patch';
import {
  decodeFlatCompiledData,
  encodeFlatCompiledData,
  FLAT_COMPILED_DATA_PROTOCOL,
  needsFlatCompileResult,
} from '../src/compiler/transport/flat-compiled-data';
import {
  LOCAL_COMPILE_DELAY_MS,
  LocalCompileScheduler,
  localWorkerOptionsKey,
  startLocalCompileWorker,
  type LocalCompileMode,
  type LocalCompileOutcome,
  type LocalCompileRequest,
  type LocalCompileResponse,
  type LocalCompileWorker,
  type LocalCompileWorkerControl,
  type LocalCompileWorkerRequest,
  type LocalCompileWorkerResponse,
  type LocalCompileWorkerScope,
} from '../src/compiler/transport/worker';
import { startLocalCompileWorker as startDefaultWorker } from '../src/compiler/transport/worker-default';
import { startLocalCompileWorkerWithSession } from '../src/compiler/transport/worker-handler';
import { analyzeResult } from '../src/compiler/transport/worker-job';
import { WorkerClientScheduler } from '../src/compiler/transport/worker-client-core';
import * as fallback from '../src/compiler/transport/worker-client-fallback';
import * as projection from '../src/compiler/transport/author-translation';
import { createLocalCompileSession, type LocalCompileSession } from '../src/compiler/frontends/javascript/compile-session';
import type { LocalIncrementalStats, LocalWorkerCompileSession } from '../src/compiler/core/session/worker-session';
import {
  LocalCompileScheduler as BrowserWorkerScheduler,
  localCompileOptionsKey as browserCompileKey,
  localWorkerOptionsKey as browserWorkerKey,
} from '../src/worker-client';
import { localCompileOptionsKey as sessionCompileKey } from '../src/compiler/session';
import { standardTransportKeys } from '../src/assemblies/standard-option-keys';
import { localCompileOptionsKey as rootCompileKey } from '../src/assemblies/default-options';
import { localWorkerOptionsKey as rootWorkerKey } from '../src/compiler/transport/worker-job';
import { sameControlRevision } from '../src/local/compilation/control-revision';
import { compileLocal } from '../src/local/compilation/compiler';
import {
  applyLocalStateRetention,
  createLocalRuntime,
  notifyLocalRuntime,
  planLocalStateRetention,
  updateLocalRuntime,
} from '../src/local';
import { analyzeLocalSource } from '../src/local/source/authoring';
import { createLocalCompilePool } from '../src/local/transport/worker-pool';
import { MAX_LOCAL_DOCUMENT_LENGTH } from '../src/contracts/limits';
import { createLocalConfig } from '../src/sdk/config';
import { defineLocalTheme } from '../src/sdk/theme';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { createReactHost } from '../src/react/package';
import * as preview from '../src/react/worker-render';
import type {
  LocalCompileOptions,
  LocalCompileResult,
  LocalDocument,
  LocalNode,
  LocalRecovery,
} from '../src/local/types';
import {
  FakeWorker,
  fullRequest,
  negotiatedResponse,
  okResult,
  patchRequest,
} from './fixtures/compile-worker';

// Record every options reference seen by analyzeLocalSource while delegating to
// the real implementation so all tests observe true authoring behavior.
const analyzeLocalSourceCalls = vi.hoisted(() => ({ options: [] as (LocalCompileOptions | undefined)[] }));
vi.mock('../src/local/source/authoring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/local/source/authoring')>();
  return {
    ...actual,
    analyzeLocalSource(
      source: string,
      options?: LocalCompileOptions,
      context?: Parameters<typeof actual.analyzeLocalSource>[2],
    ) {
      analyzeLocalSourceCalls.options.push(options);
      return actual.analyzeLocalSource(source, options, context);
    },
  };
});

type OkResult = Extract<LocalCompileResult, { ok: true }>;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function makeNode(id: string, start: number, value: string): LocalNode {
  const end = start + value.length;
  return {
    type: 'paragraph',
    id,
    range: { start, end },
    children: [{ type: 'text', id: `${id}-text`, range: { start, end }, value }],
  };
}

function shiftNode(node: LocalNode, delta: number): LocalNode {
  return {
    ...node,
    range: { start: node.range.start + delta, end: node.range.end + delta },
    ...(node.children ? { children: node.children.map((child) => shiftNode(child, delta)) } : {}),
  };
}

function makeResult(source: string, nodes: LocalNode[], extra: Partial<LocalDocument> = {}): OkResult {
  return {
    ok: true,
    document: { syntax: 'local', source, nodes, initialState: {}, bindings: {}, ...extra } as LocalDocument,
    diagnostics: [],
  };
}

function byteLength(value: unknown): number {
  return JSON.stringify(value).length;
}

function applyOrThrow(base: LocalCompileResult, patch: LocalResultPatch): OkResult {
  const applied = applyLocalResultPatch(base, patch);
  expect(applied).not.toBeNull();
  if (applied === null || !applied.ok) throw new Error('expected an applied ok result');
  return applied;
}

interface FakeScope extends LocalCompileWorkerScope {
  responses: LocalCompileWorkerResponse[];
}

function createScope(): FakeScope {
  const scope: FakeScope = {
    onmessage: null,
    responses: [],
    postMessage(message: LocalCompileWorkerResponse): void {
      scope.responses.push(message);
    },
  };
  return scope;
}

function requestEvent(data: unknown): MessageEvent<LocalCompileRequest> {
  return { data } as unknown as MessageEvent<LocalCompileRequest>;
}

/* ------------------------------------------------------------------ */
/* Compile patches & source edits                                     */
/* ------------------------------------------------------------------ */

describe('source edit transport', () => {
  it('encodes and reapplies a UTF-16 replacement', () => {
    const before = 'alpha 😀 beta';
    const after = 'alpha 😀 gamma beta';
    const edit = diffSourceEdit(before, after);
    expect(edit).not.toBeNull();
    expect(applySourceEdit(before, edit!)).toBe(after);
  });

  it('returns null for identical sources', () => {
    expect(diffSourceEdit('same', 'same')).toBeNull();
  });

  it('rejects edits that do not fit the source', () => {
    expect(applySourceEdit('short', { from: 0, to: 10, insert: 'x' })).toBeNull();
    expect(applySourceEdit('short', { from: 3, to: 1, insert: 'x' })).toBeNull();
    expect(applySourceEdit('short', { from: -1, to: 1, insert: 'x' })).toBeNull();
    expect(applySourceEdit('short', { from: 0, to: 0, insert: 3 as unknown as string })).toBeNull();
  });
});

describe('result patches', () => {
  it('measures escaped Unicode payloads as JSON UTF-8 bytes without serializing them', () => {
    const base = makeResult('before', [makeNode('old', 0, 'before')]);
    const source = ('中文🙂\\"\n\t\u0000\ud800').repeat(500);
    const next = makeResult(source, [makeNode('new', 0, source)]);
    const encoded = encodeLocalResultPatchWithCost(base, next)!;
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    expect(encoded.cost.patchBytes).toBe(bytes(encoded.patch));
    expect(encoded.cost.fullBytes).toBe(bytes(next));
    expect(applyLocalResultPatch(base, encoded.patch)).toEqual(next);
  });

  it('preserves an explicit phase status on patched results', () => {
    const base = { ...makeResult('a', [makeNode('a', 0, 'a')]), status: 'valid' as const };
    const next = { ...makeResult('ab', [makeNode('ab', 0, 'ab')]), status: 'valid' as const };
    const applied = applyOrThrow(base, encodeLocalResultPatch(base, next)!);
    expect(applied.status).toBe('valid');

    const legacyBase = makeResult('a', [makeNode('a', 0, 'a')]);
    const legacyNext = makeResult('ab', [makeNode('ab', 0, 'ab')]);
    const legacy = applyOrThrow(legacyBase, encodeLocalResultPatch(legacyBase, legacyNext)!);
    expect(Object.hasOwn(legacy, 'status')).toBe(false);
  });

  it('recovers a presentation-only control revision from the existing wire patch', () => {
    const source = '<slider bind="v1" label="Amount">\n<slider bind="v2" label="Other">';
    const base = compileLocal(source);
    const next = compileLocal(source.replace('Amount', 'Longer amount'));
    if (!base.ok || !next.ok) throw new Error('Invalid control fixtures');
    const patch = structuredClone(encodeLocalResultPatch(base, next)!);
    const shared = applySharedLocalResultPatch(base, patch);
    expect(shared).toEqual(next);
    if (!shared?.ok) throw new Error('Could not apply control patch');
    expect(sameControlRevision(base.document, shared.document)).toBe(true);
    expect(shared.document.nodes[1].attrs).toBe(base.document.nodes[1].attrs);

    const shifted = patch.document.nodes![1];
    const altered = { ...patch, document: { ...patch.document, nodes: [patch.document.nodes![0], { ...shifted, shift: 1 }] } };
    const regular = applySharedLocalResultPatch(base, altered);
    expect(regular).toEqual(applyLocalResultPatch(base, altered));
    if (!regular?.ok) throw new Error('Regular patch did not apply');
    expect(sameControlRevision(base.document, regular.document)).toBe(false);
  });

  it('sends only changed nodes and reuses untouched baseline objects', () => {
    const texts = Array.from({ length: 120 }, (_, index) => `paragraph ${index}`);
    const source = texts.join('\n\n');
    let offset = 0;
    const nodes = texts.map((text, index) => {
      const node = makeNode(`block-${index}`, offset, text);
      offset += text.length + 2;
      return node;
    });
    const base = deepFreeze(makeResult(source, nodes));

    const changedText = 'changed paragraph';
    const nextSource = source.replace(texts[60], changedText);
    const nextNodes = base.document.nodes.map((node) => (
      node.id === 'block-60' ? makeNode('block-60', node.range.start, changedText) : node
    ));
    const next = makeResult(nextSource, nextNodes);

    const patch = encodeLocalResultPatch(base, next);
    expect(patch).not.toBeNull();
    expect(patch!.protocol).toBe(LOCAL_RESULT_PATCH_PROTOCOL);
    expect(byteLength(patch)).toBeLessThan(byteLength(next) / 5);

    const applied = applyOrThrow(base, patch!);
    expect(applied).toEqual(next);
    expect(applied.document.nodes[10]).toBe(base.document.nodes[10]);
    expect(applied.document.nodes[60]).not.toBe(base.document.nodes[60]);
    expect(base.document.nodes[60].children?.[0].value).toBe(texts[60]);
  });

  it('encodes a uniform range shift without resending subtrees', () => {
    const texts = Array.from({ length: 30 }, (_, index) => `block ${index}`);
    const source = texts.join('\n\n');
    let offset = 0;
    const nodes = texts.map((text, index) => {
      const node = makeNode(`block-${index}`, offset, text);
      offset += text.length + 2;
      return node;
    });
    const base = makeResult(source, nodes);
    const next = makeResult(`XX${source}`, nodes.map((node) => shiftNode(node, 2)));

    const patch = encodeLocalResultPatch(base, next);
    expect(patch).not.toBeNull();
    expect(patch!.document.source).toEqual({ from: 0, to: 0, insert: 'XX' });
    expect(patch!.document.nodes).toHaveLength(30);
    expect(patch!.document.nodes?.every((entry) => entry.subtree === true && entry.shift === 2)).toBe(true);
    expect(byteLength(patch)).toBeLessThan(byteLength(next) / 2);

    const applied = applyOrThrow(base, patch!);
    expect(applied).toEqual(next);
    expect(applied.document.nodes[0]).not.toBe(base.document.nodes[0]);
  });

  it('retains stationary rows and encodes shifted rows alongside an edited row', () => {
    const source = 'one\ntwo\nthree\nfour';
    const rows = [
      makeNode('one', 0, 'one'),
      makeNode('two', 4, 'two'),
      makeNode('three', 8, 'three'),
      makeNode('four', 14, 'four'),
    ];
    const list: LocalNode = { type: 'list', id: 'list', range: { start: 0, end: source.length }, children: rows };
    const base = deepFreeze(makeResult(source, [list]));
    const nextSource = 'one\ntwo!\nthree\nfour';
    const next = makeResult(nextSource, [{
      ...list,
      range: { start: 0, end: nextSource.length },
      children: [rows[0], makeNode('two', 4, 'two!'), shiftNode(rows[2], 1), shiftNode(rows[3], 1)],
    }]);

    const patch = encodeLocalResultPatch(base, next)!;
    const records = patch.document.nodes ?? [];
    expect(records).not.toContainEqual(expect.objectContaining({ id: 'one' }));
    expect(records.filter(entry => entry.subtree)).toEqual([
      { id: 'three', shift: 1, subtree: true },
      { id: 'four', shift: 1, subtree: true },
    ]);
    const applied = applyOrThrow(base, patch);
    expect(applied).toEqual(next);
    expect(applied.document.nodes[0].children?.[0]).toBe(rows[0]);
  });

  it('differs record metadata and keeps unchanged entries shared', () => {
    const base = makeResult('x', [makeNode('a', 0, 'x')], {
      initialState: { first: 'one', keep: 'same' },
      bindings: { keep: { name: 'keep', nodeIds: ['a'], type: 'string', initial: 'same' } },
    });
    const next = makeResult('x', [makeNode('a', 0, 'x')], {
      initialState: { first: 'two', keep: 'same' },
      bindings: { keep: { name: 'keep', nodeIds: ['a'], type: 'string', initial: 'same' } },
    });

    const patch = encodeLocalResultPatch(base, next);
    expect(patch).not.toBeNull();
    expect(patch!.document.records?.initialState).toEqual({ set: { first: 'two' } });
    expect(patch!.document.records?.bindings).toBeUndefined();
    expect(patch!.document.nodes).toBeUndefined();

    const applied = applyOrThrow(base, patch!);
    expect(applied).toEqual(next);
    expect(applied.document.bindings).toBe(base.document.bindings);
    expect((applied.document.initialState as Record<string, unknown>).keep).toBe('same');
  });

  it('applies a descendant change through unchanged ancestor ids', () => {
    const base = makeResult('outer', [
      { type: 'section', id: 'section', range: { start: 0, end: 5 }, children: [makeNode('inner', 0, 'outer')] },
    ]);
    const next = makeResult('outer!', [
      { type: 'section', id: 'section', range: { start: 0, end: 6 }, children: [makeNode('inner', 0, 'outer!')] },
    ]);
    const applied = applyOrThrow(base, encodeLocalResultPatch(base, next)!);
    expect(applied).toEqual(next);
    expect((applied.document.nodes[0].children?.[0].children?.[0] as LocalNode).value).toBe('outer!');
  });

  it('never mutates the baseline when applying malformed or stale patches', () => {
    const base = deepFreeze(makeResult('one', [makeNode('a', 0, 'one')]));
    const serialized = JSON.stringify(base);

    expect(applyLocalResultPatch(base, null as unknown as LocalResultPatch)).toBeNull();
    expect(applyLocalResultPatch(base, {
      kind: 'result-patch',
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      document: { roots: ['missing'] },
    })).toBeNull();
    expect(applyLocalResultPatch(base, {
      kind: 'result-patch',
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      document: {
        nodes: [{ id: 'a', data: { type: 'paragraph', id: 'other', range: { start: 0, end: 1 } } }],
        roots: ['a'],
      },
    })).toBeNull();
    expect(applyLocalResultPatch(base, {
      kind: 'result-patch',
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      document: { source: { from: 0, to: 99, insert: 'x' } },
    })).toBeNull();
    expect(JSON.stringify(base)).toBe(serialized);
  });

  it('clones incoming patch data so later message mutation cannot reach the result', () => {
    const base = makeResult('one', [makeNode('a', 0, 'one')]);
    const next = makeResult('two', [makeNode('a', 0, 'two')]);
    const patch = encodeLocalResultPatch(base, next)!;
    const applied = applyOrThrow(base, patch);
    const record = patch.document.nodes?.find((entry) => entry.data !== undefined);
    expect(record).toBeDefined();
    (record!.data as unknown as { range: { start: number } }).range.start = 999;
    expect(applied.document.nodes[0].range.start).toBe(0);
  });

  it('clones results independently of frozen internal values', () => {
    const source = deepFreeze(makeResult('x', [makeNode('a', 0, 'x')]));
    const copy = cloneLocalCompileResult(source);
    expect(copy).toEqual(source);
    expect(copy).not.toBe(source);
    if (!copy.ok || !source.ok) return;
    expect(copy.document.nodes[0]).not.toBe(source.document.nodes[0]);
    expect(Object.isFrozen(copy)).toBe(false);
    copy.document.source = 'mutated';
    expect(source.document.source).toBe('x');
  });
});

describe('result patch cost', () => {
  it('proves large Unicode range patches cheaper and replays the unchanged wire format', () => {
    const text = '汉🙂\\"\n\t\u0000\ud800';
    const source = text.repeat(180);
    const nodes = Array.from({ length: 180 }, (_, i) => makeNode('段🙂"' + i, i * text.length, text));
    const base = makeResult(source, nodes);
    const next = makeResult('x' + source, nodes.map(node => shiftNode(node, 1)));
    const { patch, cost } = encodeLocalResultPatchWithCost(base, next)!;
    expect(cost.patchBytes).toBe(new TextEncoder().encode(JSON.stringify(patch)).length);
    expect(cost.patchBytes).toBeGreaterThan(Math.max(4096, next.document.source.length));
    expect(cost.fullBytes).toBeUndefined();
    expect(cost.preferFull).toBe(false);
    expect(applySharedLocalResultPatch(base, structuredClone(patch))).toStrictEqual(next);
    expect(applyOrThrow(base, structuredClone(patch))).toStrictEqual(next);
  });

  it('retains the exact byte tie-break and the independent node threshold', () => {
    const stable = makeNode('stable', 0, 'first');
    const added = Array.from({ length: 90 }, (_, i) => makeNode('new-' + i, i + 5, 'n'));
    const measure = (padding: number) => {
      const initialState = { pad: 'a'.repeat(padding) };
      const base = makeResult('first', [stable], { initialState });
      const next = makeResult('first' + 'n'.repeat(added.length), [stable, ...added], { initialState });
      return encodeLocalResultPatchWithCost(base, next)!.cost;
    };
    const sample = measure(0);
    const tie = sample.patchBytes - sample.fullBytes!;
    expect(tie).toBeGreaterThan(0);
    for (const offset of [-1, 0, 1]) {
      const cost = measure(tie + offset);
      expect(cost.fullBytes).toBe(cost.patchBytes + offset);
      expect(cost.preferFull).toBe(offset <= 0);
    }
  });

  it('falls back to a full measurement for sparse, uncountable and oversized subtrees', () => {
    const invalid = { ...makeNode('bad', 0, 'x'), range: { start: NaN, end: Infinity } };
    const sparse = new Array<LocalNode>(8192);
    sparse[1] = invalid;
    for (const children of [[invalid], sparse]) {
      const root = { ...makeNode('root', 0, 'x'), children };
      const base = makeResult('x', [root]);
      const next = makeResult('x', [root], { initialState: { note: 'x'.repeat(5000) } });
      const { cost } = encodeLocalResultPatchWithCost(base, next)!;
      expect(cost.fullBytes).toBe(byteLength(next));
      expect(cost.preferFull).toBe(cost.patchBytes >= cost.fullBytes!);
    }
  });

  it('keeps own record keys without accidentally invoking an inherited setter', () => {
    const base = makeResult('x', [makeNode('n', 0, 'x')], { initialState: { constructor: 'a' } });
    const initialState = { ['__proto__']: 'b', constructor: 'changed' };
    const next = makeResult('x', base.document.nodes, { initialState });
    const patch = encodeLocalResultPatch(base, next)!;
    const applied = applyOrThrow(base, structuredClone(patch));
    expect(applied).toStrictEqual(next);
    expect(Object.getPrototypeOf(applied.document.initialState)).toBe(Object.prototype);
    expect(Object.hasOwn(applied.document.initialState, '__proto__')).toBe(true);
  });

  it('keeps a small patch and skips measuring the complete result', () => {
    const texts = Array.from({ length: 120 }, (_, index) => `paragraph ${index}`);
    const source = texts.join('\n\n');
    let offset = 0;
    const nodes = texts.map((text, index) => {
      const node = makeNode(`block-${index}`, offset, text);
      offset += text.length + 2;
      return node;
    });
    const base = deepFreeze(makeResult(source, nodes));
    const nextNodes = base.document.nodes.map((node) => (
      node.id === 'block-60' ? makeNode('block-60', node.range.start, 'changed paragraph') : node
    ));
    const next = makeResult(source.replace(texts[60], 'changed paragraph'), nextNodes);

    const spy = vi.spyOn(JSON, 'stringify');
    let encoding: ReturnType<typeof encodeLocalResultPatchWithCost> = null;
    try {
      encoding = encodeLocalResultPatchWithCost(base, next);
      expect(spy.mock.calls.some((call) => call[0] === next || call[0] === next.document)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    expect(encoding).not.toBeNull();
    const cost = encoding!.cost;
    expect(cost.preferFull).toBe(false);
    expect(cost.reason).toBeUndefined();
    expect(cost.patchBytes).toBeLessThanOrEqual(next.document.source.length);
    expect(cost.fullBytes).toBeUndefined();
    expect(cost.fullNodes).toBeUndefined();
    expect(cost.patchNodes).toBe(2);
    expect(encoding!.patch).toEqual(encodeLocalResultPatch(base, next));
    expect(applyOrThrow(base, encoding!.patch)).toEqual(next);
  });

  it('prefers the complete result for a wholesale rewrite without serializing it', () => {
    const baseTexts = Array.from({ length: 80 }, (_, index) => `alpha paragraph ${index} with a deliberately long value`);
    const baseSource = baseTexts.join('\n\n');
    let baseOffset = 0;
    const baseNodes = baseTexts.map((text, index) => {
      const node = makeNode(`alpha-${index}`, baseOffset, text);
      baseOffset += text.length + 2;
      return node;
    });
    const base = deepFreeze(makeResult(baseSource, baseNodes));

    const nextTexts = Array.from({ length: 80 }, (_, index) => `omega paragraph ${index} with a deliberately long value`);
    const nextSource = nextTexts.join('\n\n');
    let nextOffset = 0;
    const nextNodes = nextTexts.map((text, index) => {
      const node = makeNode(`omega-${index}`, nextOffset, text);
      nextOffset += text.length + 2;
      return node;
    });
    const next = makeResult(nextSource, nextNodes);

    const spy = vi.spyOn(JSON, 'stringify');
    let encoding: ReturnType<typeof encodeLocalResultPatchWithCost> = null;
    try {
      encoding = encodeLocalResultPatchWithCost(base, next);
      expect(spy.mock.calls.some((call) => call[0] === next || call[0] === next.document)).toBe(false);
      expect(spy.mock.calls.some((call) => call[0] === base || call[0] === base.document)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    expect(encoding).not.toBeNull();
    const cost = encoding!.cost;
    expect(cost.preferFull).toBe(true);
    expect(cost.reason).toBe('bytes');
    expect(cost.fullBytes).toBeTypeOf('number');
    expect(cost.patchBytes).toBeGreaterThanOrEqual(cost.fullBytes!);
    expect(cost.patchNodes).toBe(80);
    expect(cost.fullNodes).toBe(160);
    expect(applyOrThrow(base, encoding!.patch)).toEqual(next);
    expect(encodeLocalResultPatch(base, next)).toEqual(encoding!.patch);
    expect(base.document.source).toBe(baseSource);
  });

  it('reports a node-dominated patch even when its bytes are smaller', () => {
    const baseTexts = Array.from({ length: 40 }, (_, index) => `block ${index}`);
    let baseOffset = 0;
    const baseNodes = baseTexts.map((text, index) => {
      const node = makeNode(`node-${index}`, baseOffset, text);
      baseOffset += text.length + 2;
      return node;
    });
    const initialState: Record<string, string> = {};
    for (let index = 0; index < 500; index += 1) initialState[`key-${index}`] = `value-${index}`;
    const base = deepFreeze(makeResult(baseTexts.join('\n\n'), baseNodes, { initialState }));

    const nextTexts = Array.from({ length: 40 }, (_, index) => `x${index}`);
    let nextOffset = 0;
    const nextNodes = nextTexts.map((text, index) => {
      const node = makeNode(`fresh-${index}`, nextOffset, text);
      nextOffset += text.length + 2;
      return node;
    });
    const next = makeResult(nextTexts.join('\n\n'), nextNodes, { initialState });

    const encoding = encodeLocalResultPatchWithCost(base, next);
    expect(encoding).not.toBeNull();
    const cost = encoding!.cost;
    expect(cost.fullBytes).toBeTypeOf('number');
    expect(cost.fullNodes).toBe(80);
    expect(cost.patchBytes).toBeLessThan(cost.fullBytes!);
    expect(cost.reason).toBe('nodes');
    expect(cost.preferFull).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Strict/loose transport, recoveries & flat frames                   */
/* ------------------------------------------------------------------ */

const RECOVERY: LocalRecovery = {
  code: 'local.recovery.test',
  causeRange: { start: 0, end: 2 },
  affectedRange: { start: 0, end: 4 },
  action: 'html-repair',
  boundary: 'fragment',
};

const RECOVERED_SOURCE = '<card>\n正文\n\n## 后续\n\n后文 **粗体**';

function expectSingleRecovery(result: LocalCompileResult): LocalRecovery {
  if (!result.ok || !result.recoveries || result.recoveries.length !== 1) {
    throw new Error('expected exactly one recovery from the recovered source');
  }
  return result.recoveries[0];
}

function warningsFor(result: LocalCompileResult, recovery: LocalRecovery) {
  return result.diagnostics.filter((diagnostic) => diagnostic.code === recovery.code
    && diagnostic.severity === 'warning'
    && diagnostic.range.start === recovery.causeRange.start
    && diagnostic.range.end === recovery.causeRange.end);
}

function deepNode(id: string, source: string, depth = 101): LocalNode {
  let current: LocalNode = { type: 'text', id: `${id}-leaf`, range: { start: 0, end: source.length }, value: source };
  for (let index = 0; index < depth; index += 1) {
    current = { type: 'paragraph', id: `${id}-${index}`, range: { start: 0, end: source.length }, children: [current] };
  }
  return current;
}

function failedResult(recoveries?: LocalRecovery[]): LocalCompileResult {
  return {
    ok: false,
    diagnostics: [{
      code: 'local.test.failure',
      message: 'failed',
      severity: 'error',
      range: { start: 0, end: 0 },
      line: 1,
      column: 1,
    }],
    ...(recoveries === undefined ? {} : { recoveries }),
  };
}

function fakeSession(compile: (source: string, options?: LocalCompileOptions) => LocalCompileResult): LocalCompileSession {
  return {
    compile,
    compileShared: compile,
    stats: { mode: 'full', totalBlocks: 0, compiledBlocks: 0, reusedBlocks: 0, compiledCharacters: 0 },
    clear() {},
    dispose() {},
    get hasPendingPreparation() { return false; },
    prepare() { return false; },
  } as unknown as LocalCompileSession;
}

function fullResponse(scope: FakeScope, index: number): Extract<LocalCompileResponse, { ok: true }> {
  const response = scope.responses[index];
  if (!response.ok || !('result' in response)) throw new Error('expected a complete result frame');
  return response;
}

describe('result patch recoveries', () => {
  it('adds, keeps, replaces and removes recovery records without baseline residue', () => {
    const plain = okResult('alpha', undefined, [makeNode('p', 0, 'alpha')]);
    const recovered = okResult('alpha', [RECOVERY], [makeNode('p', 0, 'alpha')]);

    const added = encodeLocalResultPatch(plain, recovered)!;
    expect(added.recoveries).toEqual([RECOVERY]);
    expect(applyLocalResultPatch(plain, added)).toEqual(recovered);

    const unchanged = encodeLocalResultPatch(recovered, okResult('alpha', [RECOVERY], [makeNode('p', 0, 'alpha')]))!;
    expect('recoveries' in unchanged).toBe(false);
    expect(applyLocalResultPatch(recovered, unchanged)).toEqual(recovered);

    const emptied = encodeLocalResultPatch(recovered, okResult('alpha', [], [makeNode('p', 0, 'alpha')]))!;
    expect(emptied.recoveries).toEqual([]);
    expect(applyLocalResultPatch(recovered, emptied)!.recoveries).toEqual([]);

    const cleared = encodeLocalResultPatch(recovered, plain)!;
    expect(cleared.recoveries).toBeNull();
    expect('recoveries' in applyLocalResultPatch(recovered, cleared)!).toBe(false);
  });

  it('keeps synthetic node provenance through a patch', () => {
    const base = okResult('x', undefined, [makeNode('p', 0, 'x')]);
    const synthetic: LocalNode = {
      type: 'htmlDocument',
      id: 'p',
      range: { start: 0, end: 1 },
      synthetic: true,
      syntheticBoundary: { start: 0, end: 1 },
    };
    const next = okResult('x', [RECOVERY], [synthetic]);
    expect(applyLocalResultPatch(base, encodeLocalResultPatch(base, next)!)).toEqual(next);
  });

  it('rejects a malformed recoveries field before it can reach a baseline', () => {
    const patch = {
      kind: 'result-patch',
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      document: {},
      recoveries: 'not-a-list',
    } as unknown as LocalResultPatch;
    expect(applyLocalResultPatch(okResult('x'), patch)).toBeNull();
  });
});

describe('flat full frames', () => {
  it('round trips recovery records and synthetic provenance', () => {
    const result = okResult('deep', [RECOVERY], [deepNode('root', 'deep')]);
    expect(needsFlatCompileResult(result)).toBe(true);
    expect(decodeFlatCompiledData(structuredClone(encodeFlatCompiledData(result)))).toEqual(result);
  });
});

describe('loose sessions', () => {
  it('reuses an unaffected paragraph in a clean loose revision', () => {
    const session = createLocalCompileSession();
    const options: LocalCompileOptions = { strict: false };
    let source = 'first\n\nsecond **bold**';
    expect(session.compile(source, options)).toEqual(compileLocal(source, options));
    expect(session.stats).toMatchObject({ mode: 'full', reusedBlocks: 0, compiledCharacters: source.length });

    source = 'first\n\nsecond **bold** edited';
    expect(session.compile(source, options)).toEqual(compileLocal(source, options));
    expect(session.stats).toMatchObject({ mode: 'incremental', reusedBlocks: 1 });
    expect(session.stats.compiledCharacters).toBeLessThan(source.length);
    session.dispose();
  });

  it('does not answer a strict/loose switch from the other strategy', () => {
    const session = createLocalCompileSession();
    const source = 'alpha\n\nbeta\n\ngamma';
    expect(session.compile(source)).toEqual(compileLocal(source));

    const loose = session.compile(source, { strict: false });
    expect(session.stats.mode).toBe('full');
    expect(loose).toEqual(compileLocal(source, { strict: false }));

    const restored = session.compile(source, { strict: true });
    expect(session.stats.mode).toBe('full');
    expect(restored).toEqual(compileLocal(source, { strict: true }));
    session.dispose();
  });

  it('does not append an empty recoveries list to strict results or patches', () => {
    const session = createLocalCompileSession();
    const result = session.compile('alpha\n\nbeta');
    const fresh = compileLocal('alpha\n\nbeta');
    expect('recoveries' in result).toBe(false);
    expect('recoveries' in fresh).toBe(false);
    expect('recoveries' in encodeLocalResultPatch(fresh, result)!).toBe(false);
    session.dispose();
  });
});

describe('worker strict transport', () => {
  it('gives the compile and authoring analysis the same options snapshot', () => {
    analyzeLocalSourceCalls.options.length = 0;
    const seen: (LocalCompileOptions | undefined)[] = [];
    const scope = createScope();
    startLocalCompileWorkerWithSession(scope, {}, () => fakeSession((source, options) => {
      seen.push(options);
      return okResult(source);
    }));

    scope.onmessage!(requestEvent({
      id: 1,
      source: 'alpha',
      options: { strict: false },
      includeAuthorAnalysis: true,
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      revision: 1,
    }));

    expect(fullResponse(scope, 0).result).toEqual(okResult('alpha'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ strict: false });
    expect(analyzeLocalSourceCalls.options).toHaveLength(1);
    expect(analyzeLocalSourceCalls.options[0]).toBe(seen[0]);
  });

  it('forwards an invalid strict value to the compiler for validation', () => {
    const scope = createScope();
    startLocalCompileWorker(scope);
    scope.onmessage!(requestEvent({
      id: 1,
      source: 'alpha',
      options: { strict: 'yes' } as unknown as LocalCompileOptions,
    }));
    const response = fullResponse(scope, 0);
    expect(response.result.ok).toBe(false);
    expect(response.result.diagnostics).toEqual([
      expect.objectContaining({ messageKey: 'local.options.invalid.strict' }),
    ]);
    expect('recoveries' in response.result).toBe(false);
  });

  it('keeps recoveries in a complete frame, including a failed revision', () => {
    const scope = createScope();
    const failure = failedResult([RECOVERY]);
    startLocalCompileWorkerWithSession(scope, {}, () => fakeSession(() => failure));
    scope.onmessage!(requestEvent({ id: 1, source: 'broken', protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1 }));
    expect(fullResponse(scope, 0).result).toEqual(failure);
  });

  it('carries recovery removal through a result patch', () => {
    const baseSource = '<alert>open';
    const fixedSource = '<alert>open</alert>';
    const base = okResult(baseSource, [RECOVERY], [makeNode('p', 0, baseSource)]);
    const fixed = okResult(fixedSource, undefined, [makeNode('p', 0, fixedSource)]);
    const scope = createScope();
    startLocalCompileWorkerWithSession(scope, {}, () => fakeSession((source) => source === fixedSource ? fixed : base));

    scope.onmessage!(requestEvent({ id: 1, source: baseSource, protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1 }));
    const first = fullResponse(scope, 0).result;
    expect(first).toEqual(base);

    scope.onmessage!(requestEvent({
      id: 2,
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      baseRevision: 1,
      revision: 2,
      edit: { from: baseSource.length, to: baseSource.length, insert: '</alert>' },
      targetLength: fixedSource.length,
    }));
    const patchResponse = scope.responses[1];
    expect(patchResponse.ok && 'patch' in patchResponse).toBe(true);
    if (!patchResponse.ok || !('patch' in patchResponse)) return;
    expect(patchResponse.patch.recoveries).toBeNull();
    expect(applyLocalResultPatch(first, patchResponse.patch)).toEqual(fixed);
  });

  it('adds recovery records back when a later patch reintroduces damage', () => {
    const baseSource = 'alpha';
    const damagedSource = 'alpha<alert>';
    const base = okResult(baseSource, undefined, [makeNode('p', 0, baseSource)]);
    const damaged = okResult(damagedSource, [RECOVERY], [makeNode('p', 0, damagedSource)]);
    const scope = createScope();
    startLocalCompileWorkerWithSession(scope, {}, () => fakeSession((source) => source === damagedSource ? damaged : base));

    scope.onmessage!(requestEvent({ id: 1, source: baseSource, protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1 }));
    const first = fullResponse(scope, 0).result;
    scope.onmessage!(requestEvent({
      id: 2,
      protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      baseRevision: 1,
      revision: 2,
      edit: { from: baseSource.length, to: baseSource.length, insert: '<alert>' },
      targetLength: damagedSource.length,
    }));
    const patchResponse = scope.responses[1];
    expect(patchResponse.ok && 'patch' in patchResponse).toBe(true);
    if (!patchResponse.ok || !('patch' in patchResponse)) return;
    expect(patchResponse.patch.recoveries).toEqual([RECOVERY]);
    expect(applyLocalResultPatch(first, patchResponse.patch)).toEqual(damaged);
  });

  it('keeps recoveries in a flat full frame', () => {
    const source = 'deep';
    const result = okResult(source, [RECOVERY], [deepNode('root', source)]);
    const scope = createScope();
    startLocalCompileWorkerWithSession(scope, {}, () => fakeSession(() => result));
    scope.onmessage!(requestEvent({
      id: 1, source, protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1, flatResults: FLAT_COMPILED_DATA_PROTOCOL,
    }));
    const response = scope.responses[0];
    expect(response.ok && 'flatResult' in response).toBe(true);
    if (!response.ok || !('flatResult' in response)) return;
    expect(decodeFlatCompiledData(structuredClone(response.flatResult))).toEqual(result);
  });
});

describe('recovered warning transport', () => {
  const options: LocalCompileOptions = { strict: false };

  it('carries recovered warnings through the complete compile session', () => {
    const reference = compileLocal(RECOVERED_SOURCE, options);
    expect(reference.ok).toBe(true);
    const recovery = expectSingleRecovery(reference);
    const warnings = warningsFor(reference, recovery);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: recovery.code, severity: 'warning', range: recovery.causeRange });
    expect(reference.diagnostics.some((item) => item.severity === 'error')).toBe(false);

    const session = createLocalCompileSession();
    try {
      expect(session.compile(RECOVERED_SOURCE, options)).toEqual(reference);
    } finally {
      session.dispose();
    }
  });

  it('returns recovered warnings unchanged in a full worker frame', () => {
    const reference = compileLocal(RECOVERED_SOURCE, options);
    expect(reference.ok).toBe(true);
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage!(requestEvent({
        id: 1, source: RECOVERED_SOURCE, options: { strict: false },
        protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: 1,
      }));
      const response = fullResponse(scope, 0);
      expect(response.result.ok).toBe(true);
      expect(response.result.diagnostics).toEqual(reference.diagnostics);
      expect(response.result.recoveries).toEqual(reference.recoveries);
    } finally {
      control.dispose();
    }
  });

  it('carries recovered warnings through a result patch', () => {
    const base = compileLocal('alpha', options);
    const next = compileLocal(RECOVERED_SOURCE, options);
    expect(base.ok).toBe(true);
    expect(next.ok).toBe(true);
    expect(warningsFor(next, expectSingleRecovery(next))).toHaveLength(1);

    const patch = encodeLocalResultPatch(base, next)!;
    expect(patch.diagnostics).toEqual(next.diagnostics);
    const applied = applyLocalResultPatch(base, patch)!;
    expect(applied.ok).toBe(true);
    expect(applied.recoveries).toEqual(next.recoveries);
    expect(applied.diagnostics).toEqual(next.diagnostics);
    expect(applied).toEqual(next);
  });

  it('round trips recovered warnings in a flat frame', () => {
    const compiled = compileLocal(RECOVERED_SOURCE, options);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error('expected recovered source to compile');
    expectSingleRecovery(compiled);
    const deep: LocalCompileResult = {
      ...compiled,
      document: { ...compiled.document, nodes: [deepNode('recovered-root', RECOVERED_SOURCE)] },
    };
    expect(needsFlatCompileResult(deep)).toBe(true);
    const decoded = decodeFlatCompiledData(structuredClone(encodeFlatCompiledData(deep))) as LocalCompileResult;
    expect(decoded).toEqual(deep);
    expect(decoded.diagnostics).toEqual(compiled.diagnostics);
    expect(decoded.recoveries).toEqual(compiled.recoveries);
  });

  it('keeps strict as the default and still fails the same source', () => {
    const strict = compileLocal(RECOVERED_SOURCE);
    expect(strict.ok).toBe(false);
    expect('recoveries' in strict).toBe(false);
    expect(strict.diagnostics.some((item) => item.severity === 'error')).toBe(true);
    expect(compileLocal(RECOVERED_SOURCE, options).ok).toBe(true);
  });

  it('keeps semantic errors failed in loose mode', () => {
    const failed = compileLocal('<counter bind="1bad" label="Count" initial="1">', options);
    expect(failed.ok).toBe(false);
    expect(failed.diagnostics.some((item) => item.severity === 'error')).toBe(true);
  });
});

describe('scheduler strict transport', () => {
  function setupScheduler() {
    const worker = new FakeWorker();
    const results: LocalCompileOutcome[] = [];
    const modes: { mode: LocalCompileMode; detail?: string }[] = [];
    const fallbackCompile = vi.fn((source: string, _options?: LocalCompileOptions) => okResult(source));
    const scheduler = new LocalCompileScheduler({
      createWorker: () => worker,
      fallbackCompile,
      onResult: (outcome) => results.push(outcome),
      onModeChange: (mode, detail) => modes.push({ mode, detail }),
      delay: LOCAL_COMPILE_DELAY_MS,
    });
    return { worker, results, modes, fallbackCompile, scheduler };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('snapshots the raw strict value and keeps loose identity separate', () => {
    const { worker, scheduler } = setupScheduler();
    const options: LocalCompileOptions = { strict: false };
    scheduler.schedule('alpha', options);
    (options as { strict?: boolean }).strict = true;
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);

    expect(fullRequest(worker.requests[0]).options).toEqual({ strict: false });
    const strictIdentity = localWorkerOptionsKey({});
    expect(localWorkerOptionsKey({ strict: true })).toBe(strictIdentity);
    expect(localWorkerOptionsKey({ strict: undefined })).toBe(strictIdentity);
    expect(localWorkerOptionsKey({ strict: false })).not.toBe(strictIdentity);
    scheduler.dispose();
  });

  it('forwards an invalid strict value unchanged', () => {
    const { worker, scheduler } = setupScheduler();
    scheduler.schedule('alpha', { strict: 'yes' } as unknown as LocalCompileOptions);
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    expect(fullRequest(worker.requests[0]).options).toEqual({ strict: 'yes' });
    scheduler.dispose();
  });

  it('switches modes with a complete frame and carries recoveries through later patches', () => {
    const { worker, results, scheduler } = setupScheduler();
    scheduler.schedule('base');
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const first = fullRequest(worker.requests[0]);
    worker.receive(negotiatedResponse(first, okResult('base', [RECOVERY], [makeNode('p', 0, 'base')])));
    expect(results[0].result.recoveries).toEqual([RECOVERY]);

    scheduler.schedule('base!', { strict: false });
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const second = fullRequest(worker.requests[1]);
    expect(second.options).toEqual({ strict: false });
    const fixed = okResult('base!', undefined, [makeNode('p', 0, 'base!')]);
    worker.receive(negotiatedResponse(second, fixed));
    expect('recoveries' in results[1].result).toBe(false);

    scheduler.schedule('base!!', { strict: false });
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const third = patchRequest(worker.requests[2]);
    expect(third.optionsKey).toBe(localWorkerOptionsKey({ strict: false }));
    const repaired = okResult('base!!', [RECOVERY], [makeNode('p', 0, 'base!!')]);
    worker.receive({
      id: third.id, ok: true, protocol: LOCAL_RESULT_PATCH_PROTOCOL,
      baseRevision: third.baseRevision, revision: third.revision,
      patch: encodeLocalResultPatch(fixed, repaired)!, duration: 1,
    });
    expect(results[2].result.recoveries).toEqual([RECOVERY]);
    expect(results[2].result).toEqual(repaired);
    scheduler.dispose();
  });

  it('delivers a failed revision with its recoveries instead of the old success', () => {
    const { worker, results, scheduler } = setupScheduler();
    scheduler.schedule('good');
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const first = fullRequest(worker.requests[0]);
    worker.receive(negotiatedResponse(first, okResult('good', [RECOVERY], [makeNode('p', 0, 'good')])));

    scheduler.schedule('bad');
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const second = patchRequest(worker.requests[1]);
    const failure = failedResult([RECOVERY]);
    worker.receive({
      id: second.id, ok: true, result: failure, duration: 1,
      protocol: LOCAL_RESULT_PATCH_PROTOCOL, revision: second.revision,
    });
    expect(results[1].result).toEqual(failure);

    scheduler.schedule('next');
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    expect(fullRequest(worker.requests[2]).source).toBe('next');
    scheduler.dispose();
  });

  it('discards an in-flight strict result when the next job is loose', () => {
    const { worker, results, scheduler } = setupScheduler();
    scheduler.schedule('same');
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    const first = fullRequest(worker.requests[0]);

    scheduler.schedule('same', { strict: false });
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    worker.receive(negotiatedResponse(first, okResult('same', [RECOVERY])));

    expect(results).toHaveLength(0);
    expect(worker.requests).toHaveLength(2);
    expect(fullRequest(worker.requests[1]).options).toEqual({ strict: false });
    scheduler.dispose();
  });

  it('passes the same snapshot to a fallback compile', () => {
    const { worker, results, fallbackCompile, scheduler } = setupScheduler();
    scheduler.schedule('running', { strict: false });
    vi.advanceTimersByTime(LOCAL_COMPILE_DELAY_MS);
    worker.fail('worker crashed');

    expect(fallbackCompile).toHaveBeenCalledWith('running', { strict: false });
    expect(results[0].options).toBe(fallbackCompile.mock.calls[0][1]);
    expect(results[0].options).toEqual({ strict: false });
    scheduler.dispose();
  });
});

/* ------------------------------------------------------------------ */
/* Standard browser Worker client                                     */
/* ------------------------------------------------------------------ */

describe('Standard browser Worker client', () => {
  const noWorker = (): never => { throw new Error('Worker not available'); };

  function gate() {
    let resolve!: (module: typeof fallback) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<typeof fallback>((r, j) => { resolve = r; reject = j; });
    return { load: vi.fn(() => promise), resolve, reject };
  }

  it('keeps the healthy worker independent of the main-thread fallback', () => {
    const worker = new FakeWorker(), backend = gate();
    const scheduler = new WorkerClientScheduler({ createWorker: () => worker, onResult: vi.fn() }, backend.load, standardTransportKeys);
    scheduler.schedule('hello', undefined, undefined, 'final');
    expect(backend.load).not.toHaveBeenCalled();
    expect(worker.requests[0]).toMatchObject({ source: 'hello', sourcePhase: 'final' });
    scheduler.dispose();
  });

  it('retains only the latest job during a delayed fallback import and reports author analysis', async () => {
    const backend = gate(), outcomes: LocalCompileOutcome[] = [], pending: boolean[] = [];
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, includeAuthorAnalysis: true,
      onResult: result => outcomes.push(result), onPendingChange: state => pending.push(state) }, backend.load, standardTransportKeys);
    scheduler.schedule('obsolete', undefined, undefined, 'final');
    scheduler.schedule('latest', undefined, undefined, 'final');
    expect(outcomes).toEqual([]);
    expect(backend.load).toHaveBeenCalledTimes(1);
    backend.resolve(fallback);
    await Promise.resolve();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ source: 'latest', mode: 'fallback', result: { ok: true }, analysis: expect.any(Object) });
    expect(pending).toEqual([true, false]);
    scheduler.dispose();
  });

  it('replays the newest request once when a previously healthy worker crashes', async () => {
    const backend = gate(), worker = new FakeWorker(), outcomes: LocalCompileOutcome[] = [];
    const scheduler = new WorkerClientScheduler({ createWorker: () => worker, onResult: result => outcomes.push(result) }, backend.load, standardTransportKeys);
    scheduler.schedule('in flight', undefined, undefined, 'final');
    worker.fail('worker crashed');
    scheduler.schedule('replacement', undefined, undefined, 'final');
    expect(backend.load).toHaveBeenCalledTimes(1);
    backend.resolve(fallback);
    await Promise.resolve();
    expect(outcomes.map(x => [x.source, x.mode, x.result.ok])).toEqual([['replacement', 'fallback', true]]);
    scheduler.dispose();
  });

  it.each(['cancel', 'dispose'] as const)('does not publish a stale result after %s during a download', async (method) => {
    const backend = gate(), onResult = vi.fn();
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, onResult }, backend.load, standardTransportKeys);
    scheduler.schedule('old', undefined, undefined, 'final');
    scheduler[method]();
    backend.resolve(fallback);
    await Promise.resolve();
    expect(onResult).not.toHaveBeenCalled();
    if (method === 'cancel') {
      scheduler.schedule('new', undefined, undefined, 'final');
      expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: 'new', result: expect.objectContaining({ ok: true }) }));
    }
    scheduler.dispose();
  });

  it('reports failure and may retry the backend on a subsequent job', async () => {
    const first = gate(), next = gate(), outcomes: LocalCompileOutcome[] = [];
    const loader = vi.fn().mockImplementationOnce(first.load).mockImplementationOnce(next.load);
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, onResult: result => outcomes.push(result) }, loader, standardTransportKeys);
    scheduler.schedule('first', undefined, undefined, 'final');
    first.reject(new Error('chunk unavailable'));
    await Promise.resolve();
    expect(outcomes[0]).toMatchObject({ source: 'first', mode: 'fallback', result: { ok: false } });
    scheduler.schedule('second', undefined, undefined, 'final');
    next.resolve(fallback);
    await Promise.resolve();
    expect(outcomes[1]).toMatchObject({ source: 'second', result: { ok: true } });
    scheduler.dispose();
  });

  it('delivers a custom synchronous fallback without importing any built-in backend', () => {
    const backend = gate(), onResult = vi.fn();
    const scheduler = new WorkerClientScheduler({ createWorker: noWorker, fallbackCompile: src => okResult(src), onResult }, backend.load, standardTransportKeys);
    scheduler.schedule('local', undefined, undefined, 'final');
    expect(onResult).toHaveBeenCalledOnce();
    expect(backend.load).not.toHaveBeenCalled();
    scheduler.dispose();
  });

  it('exposes a real dynamic no-Worker fallback and bit-identical option keys', async () => {
    const outcome = new Promise<LocalCompileOutcome>((resolve) => {
      const scheduler = new BrowserWorkerScheduler({ createWorker: noWorker, onResult: result => { resolve(result); scheduler.dispose(); } });
      scheduler.schedule('hello', undefined, undefined, 'final');
    });
    expect(await outcome).toMatchObject({ mode: 'fallback', result: { ok: true, document: { source: 'hello' } } });
    for (const opts of [undefined, { strict: false }, { limits: { maxRawBodyChars: 128 } }]) {
      expect(browserCompileKey(opts)).toBe(rootCompileKey(opts));
      expect(sessionCompileKey(opts)).toBe(rootCompileKey(opts));
      expect(browserWorkerKey(opts)).toBe(rootWorkerKey(opts));
    }
  });
});

/* ------------------------------------------------------------------ */
/* Worker pool regressions                                            */
/* ------------------------------------------------------------------ */

function workerSlot() {
  const jobs: LocalCompileWorkerRequest[] = [];
  const scope: LocalCompileWorkerScope = {
    onmessage: null,
    postMessage: data => { worker.onmessage?.({ data }); },
  };
  const worker: LocalCompileWorker = {
    postMessage: request => { jobs.push(request); },
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    terminate: () => control.dispose(),
  };
  const control = startLocalCompileWorker(scope);
  const answer = () => (scope.onmessage as ((event: { data: unknown }) => void) | null)?.({ data: jobs.shift() });
  return { worker, jobs, answer, control };
}

describe('worker pool result status', () => {
  it('derives a patched result status from its own recoveries, not the baseline', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      const first = pool.schedule({ documentId: 'doc', revision: 0, source: 'Text', options: { strict: false } });
      await Promise.resolve();
      slot.answer();
      const baseline = await first;
      expect(baseline.result).toMatchObject({ ok: true, status: 'valid' });
      expect('recoveries' in baseline.result).toBe(false);

      const damaged = '<card>\nopen\n\n## Later\n\nAfter **bold**';
      const patched = pool.schedule({ documentId: 'doc', revision: 1, source: damaged, options: { strict: false } });
      await Promise.resolve();
      expect(slot.jobs[0]).toMatchObject({ protocol: 'patch-v1', documentId: 'doc', baseRevision: 0, revision: 1 });
      slot.answer();
      const outcome = await patched;
      expect(outcome.mode).toBe('worker');
      expect(outcome.result).toMatchObject({ ok: true, status: 'recovered' });
      if (!outcome.result.ok) return;
      expect(outcome.result.recoveries?.length).toBeGreaterThan(0);
      expect(outcome.result.document.source).toBe(damaged);
    } finally {
      pool.dispose();
    }
  });
});

describe('worker pool document state', () => {
  it('rejects an oversized source before it reaches the queue', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      await expect(pool.schedule({
        documentId: 'doc', revision: 0, source: 'x'.repeat(MAX_LOCAL_DOCUMENT_LENGTH + 1),
      })).rejects.toMatchObject({ kind: 'source-too-large' });
      await Promise.resolve();
      expect(slot.jobs).toHaveLength(0);

      const accepted = pool.schedule({ documentId: 'doc', revision: 0, source: 'ok' });
      await Promise.resolve();
      slot.answer();
      expect((await accepted).result.ok).toBe(true);
    } finally {
      pool.dispose();
    }
  });

  it('releases a closed document and its pending tasks', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      const first = pool.schedule({ documentId: 'doc', revision: 5, source: 'One' });
      await Promise.resolve();
      slot.answer();
      await first;
      await expect(pool.schedule({ documentId: 'doc', revision: 5, source: 'Again' }))
        .rejects.toMatchObject({ kind: 'invalid-revision' });

      const pending = pool.schedule({ documentId: 'doc', revision: 6, source: 'Pending' });
      pool.release('doc');
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' });

      const fresh = pool.schedule({ documentId: 'doc', revision: 0, source: 'Fresh' });
      await Promise.resolve();
      slot.answer();
      const outcome = await fresh;
      expect(outcome.revision).toBe(0);
      expect(outcome.result.ok).toBe(true);
    } finally {
      pool.dispose();
    }
  });
});

describe('worker pool lifecycle', () => {
  it('holds new work while an in-flight job completes, then drains in priority order', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, maxPending: 2, createWorker: () => slot.worker });
    try {
      const first = pool.schedule({ documentId: 'active', revision: 0, source: 'first' });
      await Promise.resolve();
      pool.hold();
      pool.hold();
      const older = pool.schedule({ documentId: 'low', revision: 1, source: 'old' }).catch(error => error);
      const low = pool.schedule({ documentId: 'low', revision: 2, source: 'low' });
      expect(await older).toMatchObject({ kind: 'superseded' });
      await expect(pool.schedule({ documentId: 'high', revision: 0, source: 'high' }))
        .rejects.toMatchObject({ kind: 'backpressure' });
      slot.answer();
      await first;
      const high = pool.schedule({ documentId: 'high', revision: 0, source: 'high', priority: 100 });
      await Promise.resolve();
      expect(slot.jobs).toHaveLength(0);
      expect(pool.getCounts()).toMatchObject({ queuedDocuments: 2, inFlightWorkers: 0 });
      pool.resume();
      pool.resume();
      await Promise.resolve();
      expect(slot.jobs[0]?.documentId).toBe('high');
      slot.answer();
      await high;
      expect(slot.jobs[0]?.documentId).toBe('low');
      slot.answer();
      await low;
    } finally {
      pool.dispose();
    }
  });

  it('defers both a full retry and a fallback compile while held', async () => {
    const slot = workerSlot();
    const fallbackCompile = vi.fn(() => ({ ok: false as const, diagnostics: [] }));
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker, fallbackCompile });
    try {
      const first = pool.schedule({ documentId: 'doc', revision: 0, source: 'first' });
      await Promise.resolve();
      slot.answer();
      await first;
      const second = pool.schedule({ documentId: 'doc', revision: 1, source: 'second' });
      await Promise.resolve();
      const patch = slot.jobs.shift()!;
      expect(patch).toHaveProperty('baseRevision');
      pool.hold();
      slot.worker.onmessage?.({ data: { id: patch.id, documentId: 'doc', revision: 1, ok: false,
        protocol: 'patch-v1', retryFull: true, message: 'missing baseline' } });
      await Promise.resolve();
      expect(slot.jobs).toHaveLength(0);
      pool.resume();
      await Promise.resolve();
      expect(slot.jobs[0]).toHaveProperty('source', 'second');
      pool.hold();
      slot.worker.onerror?.(new Error('worker failed'));
      await Promise.resolve();
      expect(fallbackCompile).not.toHaveBeenCalled();
      pool.resume();
      await expect(second).resolves.toMatchObject({ mode: 'fallback', revision: 1 });
      expect(fallbackCompile).toHaveBeenCalledOnce();
    } finally {
      pool.dispose();
    }
  });

  it('keeps component usage current across full and patched responses', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      const before = pool.schedule({ documentId: 'doc', revision: 0, source: '<card>Card</card>\n\nText' });
      await Promise.resolve();
      slot.answer();
      await expect(before).resolves.toMatchObject({ result: { document: { usedComponents: ['card'] } } });
      const after = pool.schedule({ documentId: 'doc', revision: 1, source: '<alert>Alert</alert>\n\nText' });
      await Promise.resolve();
      expect(slot.jobs[0]).toHaveProperty('baseRevision', 0);
      slot.answer();
      await expect(after).resolves.toMatchObject({ mode: 'worker', result: { document: { usedComponents: ['alert'] } } });
    } finally {
      pool.dispose();
    }
  });

  it('warms one worker and reports readiness', async () => {
    const slot = workerSlot();
    const onReady = vi.fn();
    const pool = createLocalCompilePool({ workers: 1, warmup: true, createWorker: () => slot.worker, onReady });
    try {
      const ready = pool.ready;
      await Promise.resolve();
      expect(slot.jobs[0]).toMatchObject({ documentId: '', revision: 0, source: '' });
      slot.answer();
      await expect(ready).resolves.toMatchObject({ status: 'ready', availableWorkers: 1, failedWorkers: 0 });
      await Promise.resolve();
      expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ status: 'ready' }));
    } finally {
      pool.dispose();
    }
  });

  it('recycles idle workers through maxIdle and idleDisposeMs', async () => {
    const zero = workerSlot();
    const zeroTerminate = vi.spyOn(zero.worker, 'terminate');
    const zeroPool = createLocalCompilePool({ workers: 1, maxIdle: 0, createWorker: () => zero.worker });
    try {
      const job = zeroPool.schedule({ documentId: 'doc', revision: 0, source: 'text' });
      await Promise.resolve();
      zero.answer();
      await job;
      await Promise.resolve();
      expect(zeroTerminate).toHaveBeenCalledTimes(1);
    } finally {
      zeroPool.dispose();
    }

    const timed = workerSlot();
    const timedTerminate = vi.spyOn(timed.worker, 'terminate');
    const timedPool = createLocalCompilePool({
      workers: 1, maxIdle: 1, idleDisposeMs: 5, createWorker: () => timed.worker,
    });
    try {
      const job = timedPool.schedule({ documentId: 'doc', revision: 0, source: 'text' });
      await Promise.resolve();
      timed.answer();
      await job;
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(timedTerminate).toHaveBeenCalledTimes(1);
    } finally {
      timedPool.dispose();
    }
  });

  it('disposes queued and in-flight tasks', async () => {
    const slot = workerSlot();
    const terminate = vi.spyOn(slot.worker, 'terminate');
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    const inFlight = pool.schedule({ documentId: 'a', revision: 0, source: 'in flight' });
    await Promise.resolve();
    const queued = pool.schedule({ documentId: 'b', revision: 0, source: 'queued' });
    pool.dispose();
    await expect(inFlight).rejects.toMatchObject({ kind: 'disposed' });
    await expect(queued).rejects.toMatchObject({ kind: 'disposed' });
    expect(terminate).toHaveBeenCalledTimes(1);
    await expect(pool.schedule({ documentId: 'c', revision: 0, source: 'later' }))
      .rejects.toMatchObject({ kind: 'disposed' });
  });

  it('lets a newer queued final replace an older final', async () => {
    const slot = workerSlot();
    const pool = createLocalCompilePool({ workers: 1, createWorker: () => slot.worker });
    try {
      const other = pool.schedule({ documentId: 'other', revision: 0, source: 'other' });
      await Promise.resolve();
      const older = pool.schedule({ documentId: 'doc', revision: 1, source: 'old' }).catch(error => error);
      const newer = pool.schedule({ documentId: 'doc', revision: 2, source: 'new' });
      expect(await older).toMatchObject({ kind: 'superseded' });
      slot.answer();
      await other;
      await Promise.resolve();
      expect(slot.jobs[0]).toMatchObject({ documentId: 'doc', revision: 2, source: 'new' });
      slot.answer();
      expect(await newer).toMatchObject({ documentId: 'doc', revision: 2, result: { ok: true } });
    } finally {
      pool.dispose();
    }
  });
});

describe('worker router revisions', () => {
  it('serves a document-scoped request that omits the optional revision', () => {
    const scope = createScope();
    const control = startLocalCompileWorker(scope);
    try {
      scope.onmessage?.({ data: { id: 1, documentId: 'doc', source: 'text' } });
      expect(scope.responses).toHaveLength(1);
      const response = scope.responses[0];
      expect(response).toMatchObject({ id: 1, documentId: 'doc', ok: true });
      if (response.ok && 'result' in response) {
        expect(response.result).toMatchObject({ ok: true, document: { source: 'text' } });
      }
      scope.onmessage?.({ data: { id: 2, documentId: 'doc', source: 'text', revision: -1 } });
      expect(scope.responses[1]).toMatchObject({ id: 2, ok: false });
    } finally {
      control.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Worker idle preparation                                            */
/* ------------------------------------------------------------------ */

describe('worker idle preparation', () => {
  interface PreparationCall {
    signal: { readonly aborted: boolean };
    yieldTask?: () => Promise<void>;
    resolve(value: boolean): void;
  }

  class FakePrepSession {
    readonly stats: Readonly<LocalIncrementalStats> = {
      mode: 'full', totalBlocks: 0, compiledBlocks: 0, reusedBlocks: 0, compiledCharacters: 0,
    };
    readonly compiled: string[] = [];
    readonly preparations: PreparationCall[] = [];
    disposed = false;

    compile(source: string): LocalCompileResult {
      this.compiled.push(source);
      return okResult(source);
    }

    prepareAsync(signal: { readonly aborted: boolean } = { aborted: false }, yieldTask?: () => Promise<void>): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        this.preparations.push({ signal, yieldTask, resolve });
      });
    }

    dispose(): void {
      this.disposed = true;
    }
  }

  function setupPrep(delay = 30) {
    const scope = createScope();
    const session = new FakePrepSession();
    const control: LocalCompileWorkerControl = startLocalCompileWorkerWithSession(
      scope, { preparationDelay: delay }, () => session as unknown as LocalWorkerCompileSession,
    );
    return { scope, session, control };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not schedule work for the default V2 session after synchronous checkpointing', () => {
    const scope = createScope();
    const control = startDefaultWorker(scope);
    scope.onmessage!(requestEvent({ id: 1, source: '<slider bind="n" label="Value" initial="2">' }));
    expect(scope.responses[0]?.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    control.dispose();
  });

  it('waits for a short idle delay before calling prepareAsync', () => {
    const { scope, session, control } = setupPrep(30);
    scope.onmessage!(requestEvent({ id: 1, source: 'first' }));
    expect(scope.responses).toHaveLength(1);
    expect(session.preparations).toHaveLength(0);

    vi.advanceTimersByTime(29);
    expect(session.preparations).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(session.preparations).toHaveLength(1);
    expect(session.preparations[0].signal.aborted).toBe(false);
    expect(session.preparations[0].yieldTask).toBeTypeOf('function');
    control.dispose();
  });

  it('aborts a running preparation when a new edit arrives', () => {
    const { scope, session, control } = setupPrep();
    scope.onmessage!(requestEvent({ id: 1, source: 'first' }));
    vi.advanceTimersByTime(30);
    expect(session.preparations).toHaveLength(1);
    const firstSignal = session.preparations[0].signal;

    scope.onmessage!(requestEvent({ id: 2, source: 'first edit' }));
    expect(firstSignal.aborted).toBe(true);
    expect(session.compiled).toEqual(['first', 'first edit']);

    vi.advanceTimersByTime(30);
    expect(session.preparations).toHaveLength(2);
    expect(session.preparations[1].signal.aborted).toBe(false);
    control.dispose();
  });

  it('aborts preparation and stops the timer on option changes', () => {
    const { scope, session, control } = setupPrep();
    scope.onmessage!(requestEvent({ id: 1, source: 'first' }));
    vi.advanceTimersByTime(30);
    const signal = session.preparations[0].signal;

    scope.onmessage!(requestEvent({ id: 2, source: 'first', options: { markdownBreaks: true } }));
    expect(signal.aborted).toBe(true);
    control.dispose();
  });

  it('cancels a scheduled preparation without compiling again', () => {
    const { scope, session, control } = setupPrep();
    scope.onmessage!(requestEvent({ id: 1, source: 'first' }));
    vi.advanceTimersByTime(10);
    control.cancelPreparation();
    vi.advanceTimersByTime(100);
    expect(session.preparations).toHaveLength(0);
    expect(session.compiled).toEqual(['first']);
    control.dispose();
  });

  it('cleans up from a dispose control message and aborts active work', () => {
    const { scope, session, control } = setupPrep();
    const handler = scope.onmessage!;
    handler(requestEvent({ id: 1, source: 'first' }));
    vi.advanceTimersByTime(30);
    expect(session.preparations).toHaveLength(1);
    const signal = session.preparations[0].signal;

    handler(requestEvent({ control: 'dispose' }));
    expect(signal.aborted).toBe(true);
    expect(session.disposed).toBe(true);
    expect(control.disposed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(session.preparations).toHaveLength(1);
  });

  it('ignores a preparation that resolves after cancellation', async () => {
    const { scope, session, control } = setupPrep();
    scope.onmessage!(requestEvent({ id: 1, source: 'first' }));
    vi.advanceTimersByTime(30);
    expect(session.preparations).toHaveLength(1);

    control.cancelPreparation();
    session.preparations[0].resolve(true);
    await Promise.resolve();
    expect(session.preparations[0].signal.aborted).toBe(true);
    control.dispose();
  });
});

/* ------------------------------------------------------------------ */
/* Worker-owned author span translation                               */
/* ------------------------------------------------------------------ */

describe('worker-owned author spans', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const tail = [
    '<slider bind="gain" label="读数 😀" initial="2" min="0" max="100">',
    'Result {{ gain * 5 }}.',
    'See [docs][ref].',
    '[ref]: /a "First"',
    ...Array.from({ length: 25 }, (_, i) => '## Run ' + i + '\n\nNote **' + i + '** {{ gain }}'),
  ].join('\n\n');
  const body = (p: string) => '# Objective\n\n' + p + '\n\n' + tail;

  function harness(backend: 'v2' | 'v3' = 'v3', options?: LocalCompileOptions) {
    const scope = createScope();
    const control = startLocalCompileWorker(scope, { backend });
    let id = 0;
    const send = (data: object) => {
      scope.onmessage!({ data: { includeAuthorAnalysis: true, protocol: LOCAL_RESULT_PATCH_PROTOCOL, id: ++id, ...data } });
      return scope.responses.at(-1)!;
    };
    const stream = (documentId: string, first: string) => {
      let current: LocalCompileResult;
      let source = first;
      let revision = 0;
      return (text = first, extra: object = {}) => {
        const payload = revision ? { edit: diffSourceEdit(source, text), baseRevision: revision,
          optionsKey: localWorkerOptionsKey(options), targetLength: text.length } : { source: text, options };
        const reply = send({ ...payload, documentId, revision: ++revision, ...extra });
        if (!reply.ok || 'flatResult' in reply) throw new Error(JSON.stringify(reply).slice(0, 300));
        current = 'patch' in reply ? applyLocalResultPatch(current, reply.patch)! : reply.result;
        source = text;
        expect(reply.documentId).toBe(documentId);
        expect(reply.revision).toBe(revision);
        expect(reply.analysis).toStrictEqual(analyzeResult(text, options, current));
        if (current.ok) {
          expect(current.document.source).toBe(text);
          expect(reply.analysis).toStrictEqual(analyzeLocalSource(text, options, {
            document: current.document, diagnostics: false,
          }));
        }
        return reply;
      };
    };
    return { control, send, stream };
  }

  it('negotiates a compact paragraph, checks every suffix ID and preserves previous snapshots', () => {
    const { control, send } = harness();
    let source = body('First sample');
    const first = send({ documentId: 'A', revision: 1, source });
    if (!first.ok || !('result' in first) || !first.result.ok) throw new Error('expected full result');
    let current: LocalCompileResult = structuredClone(first.result);
    const runtime = createLocalRuntime(current.document);
    try {
      let revision = 1;
      for (const word of ['First sampleA', 'First sampleAB', 'First sample', '中文样本', '中文样本😀']) {
        const next = body(word);
        const reply = send({ documentId: 'A', baseRevision: revision, revision: ++revision,
          edit: diffSourceEdit(source, next), compactProse: true, optionsKey: localWorkerOptionsKey(undefined) });
        if (!reply.ok || !('patch' in reply)) throw new Error('expected patch');
        const wire = structuredClone(reply.patch) as ProsePatch;
        expect(wire.document.prose?.ids.length).toBeGreaterThan(10);
        const damaged = structuredClone(wire);
        damaged.document.prose!.ids = ['wrong'];
        expect(applySharedLocalResultPatch(current, damaged)).toBeNull();
        expect(applyLocalResultPatch(current, damaged)).toBeNull();
        expect(applyLocalResultPatch(current, { ...wire, diagnostics: [] })).toBeNull();
        expect(applyLocalResultPatch(current, wire)).toStrictEqual(compileLocal(next));
        const applied = applySharedLocalResultPatch(current, wire);
        if (!applied?.ok) throw new Error('expected valid patch');
        expect(applied).toStrictEqual(compileLocal(next));
        expect(updateLocalRuntime(runtime, applied.document).ok).toBe(true);
        expect(runtime.document).toStrictEqual(applied.document);
        expect(current.ok && current.document.source).toBe(source);
        current = applied;
        source = next;
      }
    } finally {
      runtime.dispose();
      control.dispose();
    }
  });

  it.each(['\n', '\r\n'])('agrees with exact author analysis through IME, ABA, undo, references and errors (%j)', eol => {
    const translate = vi.spyOn(projection, 'translateAuthorAnalysis');
    const { control, stream } = harness();
    const doc = (s: string) => body(s).replaceAll('\n', eol);
    const normal = doc('First sample');
    try {
      const a = stream('A', normal), b = stream('B', normal);
      const first = a();
      b();
      first.analysis!.tokens[0].range.start = 123456;
      for (const word of ['First sampleA', 'First sampleAB', 'First sampleA', 'First sample', '中文样本', '中文样本😀', '中文样本', 'First sample']) {
        a(doc(word));
      }
      for (const text of [
        normal.replace('/a "First"', '/other "Second"'),
        normal.replace('[ref]:', '[other]:'),
        normal + eol + eol + '[ref]: /b',
        normal.replaceAll('gain', 'signal'),
        normal.replace('gain * 5', 'missing * 5'),
        normal.replace('gain * 5', 'gain +'),
        normal.replace('First sample', 'First <!-- comment --> sample'),
        normal.replace('First sample', 'First' + eol + eol + 'sample'),
      ]) { a(text); a(normal); a(doc('First sampleA')); a(normal); }
      b(doc('First sampleQ'));
      expect(translate.mock.results.filter(row => row.value != null).length).toBeGreaterThan(2);
    } finally {
      control.dispose();
    }
  });

  it('does not reuse a different document, stale base, or changed registry', () => {
    const translate = vi.spyOn(projection, 'translateAuthorAnalysis');
    const { control, stream, send } = harness();
    try {
      const source = body('First sample');
      stream('A', source)();
      const edit = diffSourceEdit(source, body('First sampleQ'));
      for (const fields of [{ documentId: 'B' }, { baseRevision: 0 }, { optionsKey: 'other' }]) {
        const message = send({ edit, revision: 2, documentId: 'A', baseRevision: 1,
          optionsKey: localWorkerOptionsKey(undefined), ...fields });
        expect(message.ok).toBe(false);
      }
      expect(translate).not.toHaveBeenCalled();
    } finally {
      control.dispose();
    }
  });

  it('shifts only active scopes after an untouched, registered theme', () => {
    const theme = defineLocalTheme({
      id: 'example/paper', name: 'paper', version: '1.0.0',
      css: [{ id: 'tokens', css: '[data-rhm-theme="paper"] { --ink: #111111; }' }],
    });
    const options = { config: createLocalConfig({ themes: [theme] }), strict: true, markdownBreaks: true };
    const translate = vi.spyOn(projection, 'translateAuthorAnalysis');
    const { control, stream } = harness('v3', options);
    const src = (value: string) => '<theme name="paper">\n\n' + body(value);
    try {
      const enter = stream('theme', src('First sample'));
      const initial = enter();
      expect(initial.analysis?.theme).toBe('paper');
      const baseline = structuredClone(initial.analysis);
      for (const value of ['A', 'AB', 'ABC', 'AB', 'A', '']) enter(src('First sample' + value));
      expect(initial.analysis).toStrictEqual(baseline);
      expect(translate.mock.results.filter(row => row.value != null).length).toBeGreaterThan(2);
      enter(src('First sample').replace('paper', 'unregistered'));
      enter(src('First sample'));
    } finally {
      control.dispose();
    }
  });

  it('refuses diagnostics, oversized maps, macros, and function syntax', () => {
    const { control, stream } = harness();
    try {
      const first = stream('A', body('First sample'))();
      if (!('result' in first) || !first.analysis) throw new Error('expected complete analysis');
      const a = first.analysis;
      expect(projection.cacheAuthorAnalysis(first.result, a)).toStrictEqual(a);
      for (const extra of [
        { tokens: Array(8193).fill(a.tokens[0]) }, { bindings: Array(513).fill(a.bindings[0]) },
        { diagnostics: Array(1).fill(null) }, { macros: [] }, { functions: [] },
      ]) {
        expect(projection.cacheAuthorAnalysis(first.result, { ...a, ...extra })).toBeUndefined();
      }
    } finally {
      control.dispose();
    }
  });

  it('leaves explicit JS on its original analysis path', () => {
    const translate = vi.spyOn(projection, 'translateAuthorAnalysis');
    const { control, stream } = harness('v2');
    try {
      const issue = stream('JS', body('First sample'));
      issue();
      issue(body('First sampleQ'));
      expect(translate).not.toHaveBeenCalled();
    } finally {
      control.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Worker render facade                                               */
/* ------------------------------------------------------------------ */

describe('worker render facade', () => {
  it('preserves Standard method identity and renders an existing Worker-shaped document', () => {
    expect(preview.LocalDocumentView).toBe(LocalDocumentView);
    expect(preview.createReactHost).toBe(createReactHost);
    expect(preview.createLocalRuntime).toBe(createLocalRuntime);
    expect(preview.updateLocalRuntime).toBe(updateLocalRuntime);
    expect(preview.notifyLocalRuntime).toBe(notifyLocalRuntime);
    expect(preview.planLocalStateRetention).toBe(planLocalStateRetention);
    expect(preview.applyLocalStateRetention).toBe(applyLocalStateRetention);
    const result = compileLocal('# Worker heading\n\nA **visible** paragraph and $x^2$.');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture did not compile');
    const doc = structuredClone(result.document);
    const runtime = preview.createLocalRuntime(doc);
    const markup = renderToStaticMarkup(<preview.LocalDocumentView document={doc} runtime={runtime} />);
    expect(markup).toBe(renderToStaticMarkup(<LocalDocumentView document={doc} runtime={runtime} />));
    expect(markup).toContain('Worker heading');
    expect(markup).toContain('visible');
    runtime.dispose();
  });
});
