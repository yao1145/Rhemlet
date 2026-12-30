import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultLocalConfig, localComponentConfigKey } from '../src/assemblies/default-config';
import { localCompileOptionsKey } from '../src/assemblies/default-options';
import { getLocalComponentDefinition } from '../src/assemblies/default-registry';
import { CompilerConfigurationError, createCompiler } from '../src/compiler/index';
import * as sessionEntry from '../src/compiler/session';
import type { LocalIncrementalStats } from '../src/compiler/session';
import { createStandardCompiler } from '../src/compiler/standard';
import { createCompilerV2CompileSession } from '../src/compiler/v2';
import { createCompilerV3SessionWithModule } from '../src/compiler/v3-external';
import { plainCompiledData } from '../src/compiler/core/publication/compiled-data';
import { shareCompiledData } from '../src/compiler/core/publication/shared-data';
import { SharedCompileSession } from '../src/compiler/core/session/compile-session';
import { compileRevision, type CompilerFrontend } from '../src/compiler/core/session/compiler';
import {
  createCompilerV2CompileSession as createJsV2CompileSession,
  createLocalCompileSession as createJsCompileSession,
} from '../src/compiler/frontends/javascript/compile-session';
import {
  compileV2,
  createCompilerV2SharedSession,
  javascriptFrontend,
} from '../src/compiler/frontends/javascript/compiler';
import * as oneShot from '../src/compiler/frontends/wasm/one-shot';
import * as sdkOneShot from '../src/compiler/frontends/wasm/sdk-one-shot';
import { decodeFlatCompiledData, encodeFlatCompiledData } from '../src/compiler/transport/flat-compiled-data';
import {
  compileLocal,
  createLocalCompileSession,
  createLocalRuntime,
  localCompileCacheKey,
  type CompilerReport,
} from '../src/local';
import { compileLocalDocument } from '../src/local/compilation/compiler';
import {
  LocalCompileSession as ImplementationSession,
  createLocalCompileSession as implementationFactory,
} from '../src/local/compilation/dispatch';
import { formatLocalDiagnostic, localDiagnosticTemplate } from '../src/local/configuration/diagnostics';
import { createHeadingAnchors } from '../src/local/parsing/heading-anchors';
import { parseLocal } from '../src/local/parsing/parser';
import { analyzeLocalSource as implementationAnalyze } from '../src/local/source/authoring';
import { walkLocalNodes } from '../src/local/source/source-context';
import type { LocalCompileOptions, LocalCompileResult, LocalDocument, LocalNode } from '../src/local/types';
import { readOfflineIr, sealOfflineIr } from '../src/precompiled';
import { minimalPreset } from '../src/presets/minimal';
import { projectDocumentStructure, sameAnchorProjection } from '../src/react/rendering/document/view-revision';
import * as scanEntry from '../src/scan/index';
import type { AuthorAnalysis, AuthorBinding, AuthorToken } from '../src/scan/index';
import { createLocalConfig } from '../src/sdk/config';
import { defineLocalComponent } from '../src/sdk/manifest';
import type { LocalComponentDefinition } from '../src/sdk/types';

declare const __RHM_DEFAULT_COMPONENT_KEY__: string | undefined;

function flatten(nodes: readonly LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

function nodesOfType(document: { nodes: LocalNode[] }, type: string): LocalNode[] {
  return [...walkLocalNodes(document.nodes)].filter((node) => node.type === type);
}

/**
 * Node ids are parser allocation details. Map every `local-N` id, including
 * ids used as object keys or inside `nodeIds`, to document order so two
 * compilations of the same source compare semantically.
 */
function canonicalize(value: unknown): unknown {
  const ids = new Map<string, string>();
  const id = (key: string): string => {
    if (!/^local-\d+$/.test(key)) return key;
    let mapped = ids.get(key);
    if (mapped === undefined) {
      mapped = `node-${ids.size}`;
      ids.set(key, mapped);
    }
    return mapped;
  };
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') return id(input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input)) output[id(key)] = walk(item);
      return output;
    }
    return input;
  };
  return walk(value);
}

function expectPlainData(value: unknown, path = 'result', seen = new Set<object>()): void {
  expect(typeof value, path).not.toBe('function');
  expect(typeof value, path).not.toBe('symbol');
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  expect(Object.getPrototypeOf(value), path).toBe(Array.isArray(value) ? Array.prototype : Object.prototype);
  for (const [key, child] of Object.entries(value)) expectPlainData(child, `${path}.${key}`, seen);
}

function compileOk(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.document;
}

describe('shared compiler frontend contract', () => {
  const text = '# Shared grammar\n\n<slider bind="n" initial="2">\n\nValue: {{ n + 1 }}';

  it('keeps the selected session when a projection declines a revision', () => {
    const initial = vi.fn(() => undefined);
    class DecliningSession extends SharedCompileSession {
      protected readonly frontend: CompilerFrontend = {
        ...javascriptFrontend, backend: 'v3',
        projection: { initial, advance: () => undefined },
      };
    }

    const session = new DecliningSession();
    const expected = compileV2(text).result;
    try {
      expect(session.compile(text)).toStrictEqual(expected);
      expect(initial).toHaveBeenCalledTimes(1);
      expect(session.stats).toMatchObject({ backend: 'v3', route: 'js' });
      expect(session.compile(text)).toStrictEqual(expected);
      expect(session.stats).toMatchObject({ backend: 'v3', route: 'cached' });
      expect(initial).toHaveBeenCalledTimes(1);
      session.clear();
      expect(session.compile(text)).toStrictEqual(expected);
      expect(initial).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
    }
  });

  it('applies resource limits before attempting frontend projection', () => {
    const initial = vi.fn(() => undefined);
    const frontend: CompilerFrontend = {
      ...javascriptFrontend, backend: 'v3',
      projection: { initial, advance: () => undefined },
    };
    const options = { limits: { maxSyntaxNodes: 1 } };
    const actual = compileRevision(frontend, text, options).result;
    expect(actual.ok).toBe(false);
    expect(actual).toStrictEqual(compileV2(text, options).result);
    expect(initial).not.toHaveBeenCalled();
  });
});

describe('public compiler dispatch', () => {
  const source = '# Heading\n\n<slider label="Count" bind="n" initial="2">\n\nTotal {{ n + 1 }}';

  it('keeps single-pass diagnostics, limits, option validation and mutable plain output independent of the backend', () => {
    const reports: CompilerReport[] = [];
    const policy = { onBackend: (data: CompilerReport) => reports.push(data) };
    const first = compileLocal(source, undefined, policy);
    expect(first.ok).toBe(true);
    expect(reports).toStrictEqual([{ backend: 'v3', route: 'rust-blocks' }]);
    const js = { backend: 'v2' as const };
    if (first.ok) first.document.nodes.length = 0;
    for (const text of [source, '{{ missing }}', '## Greek α🚀\r\n\r\nMalformed {{ name', '<div>Text</div>']) {
      for (const options of [undefined, { strict: false }, { limits: { maxSyntaxNodes: 1 } },
        { sourcePhase: 'streaming' as const }, { sourcePhase: 'final' as const }, { enableExtendedHtml: true }]) {
        const actual = compileLocal(text, options, policy);
        expect(actual).toStrictEqual(compileLocal(text, options, js));
      }
    }
    expect(reports.some((report) => report.route === 'rust-index')).toBe(true);
    expect(compileLocal(source, undefined, { onBackend() { throw Error('ignored'); } }))
      .toStrictEqual(compileLocal(source, undefined, js));
  });

  it('keeps narrow capability sets, using only the lexical index', () => {
    for (const factory of [createCompiler, createStandardCompiler]) {
      const reports: CompilerReport[] = [];
      const compiler = factory(undefined, { onBackend: (data: CompilerReport) => reports.push(data) });
      const reference = factory(undefined, { backend: 'v2' });
      for (const text of ['# Heading', source, '{{ missing }}']) {
        expect(compiler.compile(text)).toStrictEqual(reference.compile(text));
      }
      expect(reports.map((r) => r.route)).toEqual(['rust-index', 'rust-index', 'rust-index']);
    }
  });

  it('distinguishes the selected backend from per-revision work, including cached and failed revisions', () => {
    const automatic = createLocalCompileSession();
    const js = createCompilerV2CompileSession();
    try {
      for (const text of [source, source, source.replace('Heading', 'Edit 🎯'), source.replace('n +', 'missing +'), source]) {
        expect(automatic.compile(text)).toStrictEqual(js.compile(text));
        expect(automatic.stats.backend).toBe('v3');
        expect(js.stats.backend).toBe('v2');
      }
      automatic.clear();
      automatic.compile(source);
      expect(automatic.stats.route).toBe('rust-blocks');
      automatic.compile(source);
      expect(automatic.stats.route).toBe('cached');
      automatic.compile(source + '...', undefined, 'streaming');
      expect(automatic.stats.route).toBe('rust-blocks');
      automatic.compile(source + '\n\n<card>unclosed', undefined, 'streaming');
      expect(automatic.stats.route).toBe('rust-index');
    } finally {
      automatic.dispose();
      js.dispose();
    }
    expect(() => automatic.compile(source)).toThrow(/disposed/);
  });

  it('falls back safely for a missing or invalid module and starts a fresh session after clear', () => {
    const wrongAbi = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    for (const module of [null, wrongAbi]) {
      const session = createCompilerV3SessionWithModule(module);
      for (const text of [source, '{{ missing }}', source + '!']) {
        session.clear();
        expect(session.compile(text)).toStrictEqual(compileLocal(text, undefined, { backend: 'v2' }));
        expect(session.stats).toMatchObject({ backend: 'v2', route: 'js', fallbackReason: module ? 'wasm-init' : 'wasm-load' });
      }
      session.dispose();
    }
  });

  it('does not accept author-supplied IR in an unpinned runtime', () => {
    const result = compileLocal(source);
    const artifact = sealOfflineIr(result, source);
    expect(artifact?.pin).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(readOfflineIr(artifact?.file, source)).toBeUndefined();
    expect(sealOfflineIr(result, 'different')).toBeUndefined();
    expect(sealOfflineIr(compileLocal('{{ missing }}'), '{{ missing }}')).toBeUndefined();
  });
});

describe('synchronous one-shot frontend', () => {
  const control = '<slider label="Volume" bind="n" initial="2">';
  const planned = Array.from({ length: 160 }, (_, i) =>
    '<slider label="Control" bind="n' + i + '" initial="2">\n\nValue {{ n' + i + ' + 1 }}').join('\n\n');

  afterEach(() => { vi.restoreAllMocks(); });

  it('shares flat projections with the cold compiler and keeps public snapshots independent', () => {
    const project = vi.spyOn(sdkOneShot, 'compileSdkOneShot');
    for (const text of ['# Plain\n\nText', planned, control + '\n\n{{ missing }}']) {
      project.mockClear();
      const reports: CompilerReport[] = [];
      const result = compileLocal(text, undefined, { onBackend: (report) => reports.push(report) });
      expect(project).toHaveBeenCalledTimes(1);
      expect(project.mock.results[0].value).toBeDefined();
      expect(reports).toEqual([{ backend: 'v3', route: 'rust-blocks' }]);
      const js = compileLocal(text, undefined, { backend: 'v2' });
      expect(result).toStrictEqual(js);
      const cached = compileLocal(text);
      expect(cached).toStrictEqual(js);
      if (cached.ok) cached.document.nodes.length = 0;
      cached.diagnostics.length = 0;
      expect(compileLocal(text)).toStrictEqual(js);
    }
  });

  it('keeps configured, observed, streaming, session and JS calls out of the default specialization', () => {
    const project = vi.spyOn(sdkOneShot, 'compileSdkOneShot');
    const traces: string[] = [];
    const observed = compileLocal(control, { observer: { onTrace: (event) => { traces.push(event.type); } } });
    expect(observed.ok).toBe(true);
    expect(traces).toEqual(['compile-start', 'compile-end']);
    for (const options of [{ strict: false }, { limits: { maxSyntaxNodes: 1 } },
      { sourcePhase: 'streaming' as const }, { enableJavaScript: true }, { embedding: { allowExternalSlots: true } }]) {
      const text = control + '\n\n{{ missing }}';
      expect(compileLocal(text, options)).toStrictEqual(compileLocal(text, options, { backend: 'v2' }));
    }
    const session = createLocalCompileSession();
    try {
      expect(session.compile(control).ok).toBe(true);
      expect(session.compile(control + '!').ok).toBe(true);
    } finally {
      session.dispose();
    }
    expect(compileLocal(control, undefined, { backend: 'v2' }).ok).toBe(true);
    expect(project).not.toHaveBeenCalled();
    const text = control + '\n\n{{ missing }}';
    expect(compileLocal(text, { markdownBreaks: true })).toStrictEqual(compileLocal(text, { markdownBreaks: true }, { backend: 'v2' }));
    expect(project).toHaveBeenCalledTimes(1);
  });

  it('activates the direct compiler with the build-time component key and matches V2', () => {
    const liveKey = getDefaultLocalConfig().key;
    expect(typeof __RHM_DEFAULT_COMPONENT_KEY__).toBe('string');
    expect(__RHM_DEFAULT_COMPONENT_KEY__).toBe(liveKey);
    expect(localComponentConfigKey()).toBe(liveKey);

    const publish = vi.spyOn(oneShot, 'publishOneShot');
    const sample = [
      '<panel title="Inputs">',
      '<slider bind="rate" label="Rate" initial="2" min="0" max="8">',
      '<input label="Place" bind="place" initial="Vienna">',
      '<toggle label="Enabled" initial="true" bind="enabled">',
      '<badge tone="success">Done</badge>',
      '</panel>',
      '',
      'Reading: {{ rate + 1 }}',
    ].join('\n\n');
    const actual = compileLocal(sample);
    const expected = compileLocal(sample, undefined, { backend: 'v2' });
    expect(publish).toHaveBeenCalledTimes(1);
    const product = publish.mock.results[0].value;
    expect(product).toBeDefined();
    expect(product?.strategy).toBe('direct');
    expect(product?.result.ok).toBe(true);
    expect(product?.result).toStrictEqual(expected);
    expect(actual).toStrictEqual(expected);
  });
});

function compatibilityResult(result: ReturnType<ReturnType<typeof createStandardCompiler>['compile']>): LocalCompileResult {
  const recoveries = result.recoveries.length ? { recoveries: [...result.recoveries] } : {};
  return result.ok
    ? { ok: true, document: result.document, diagnostics: result.diagnostics, ...recoveries }
    : { ok: false, diagnostics: result.diagnostics, ...recoveries };
}

const STRICT_CORPUS: string[] = [
  '# Heading\n\nA **bold** paragraph with a [link](https://example.com).',
  '<number bind="count" label="Count" min="0" max="10" initial="2">\n\nValue: {{ count }}',
  '<const name="rate" value="{{ 12.5 }}">\n<computed name="double" value="{{ rate * 2 }}">\n\nTotal: {{ double }}',
  '<toggle bind="on" label="On">\n\n<if when="{{ on }}">\nVisible\n</if>',
  '<theme name="paper">\n\n# Paper',
  '$$\n\\frac{a}{b}\n$$',
  ['$$', String.raw`\href{https://example.com}{x}`, '$$'].join('\n'),
  '<number bind="count" label="Count" max="{{ missing }}">',
  '<alert>\nUnclosed alert',
  '<number bind="count" label="Count">\n\n</toggle>',
];

describe('minimal compiler entry', () => {
  it('compiles plain Markdown without a default component preset', () => {
    const result = createCompiler().compile('# Title\n\nA **bold** word.');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodes = flatten(result.document.nodes);
    expect(nodes.some((node) => node.type === 'heading')).toBe(true);
    expect(nodes.some((node) => node.type === 'strong')).toBe(true);
    expect(result.document.theme).toBe('default');
  });

  it('keeps declarations and expressions but does not register default controls', () => {
    const compiler = createCompiler();
    const declarations = compiler.compile(
      '<const name="rate" value="{{ 12.5 }}">\n<computed name="double" value="{{ rate * 2 }}">\n\n# Total',
    );
    expect(declarations.ok).toBe(true);
    if (declarations.ok) {
      expect(declarations.document.computations?.rate).toMatchObject({ kind: 'const', type: 'number', value: 12.5 });
      expect(declarations.document.computations?.double).toMatchObject({ kind: 'computed', type: 'number' });
      expect(declarations.document.initialState).toEqual({});
    }

    const control = compiler.compile('<number bind="count" label="Count" />');
    expect(control.ok).toBe(true);
    expect(control.diagnostics.some((item) => item.code === 'local.component.unknown')).toBe(true);
    if (control.ok) expect(control.document.bindings).toEqual({});
  });

  it('reports expression errors through the old result shape', () => {
    const result = createCompiler().compile('<computed name="value" value="{{ missing }}">');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.some((item) => item.code.startsWith('local.computation'))).toBe(true);
    }
  });

  it('enforces the configured syntax budget', () => {
    expect(createCompiler({ limits: { maxSyntaxNodes: 1 } }).compile('hello').ok).toBe(false);
    expect(createCompiler({ limits: { maxSyntaxNodes: 2 } }).compile('hello').ok).toBe(true);
  });

  it('returns source errors instead of throwing', () => {
    const compiler = createCompiler();
    expect(() => compiler.compile('<number bind="count">')).not.toThrow();
    expect(compiler.compile('<number bind="count">').ok).toBe(false);
    const nonString = compiler.compile(42 as unknown as string);
    expect(nonString.ok).toBe(false);
    expect(nonString.diagnostics.length).toBeGreaterThan(0);
  });

  it('accepts a pure theme name declaration', () => {
    const result = createCompiler().compile('<theme name="paper">\n\n# Paper');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.document.theme).toBe('paper');
  });

  it('snapshots factory options and keeps compilations independent', () => {
    const limits = { maxSyntaxNodes: 2 };
    const options: LocalCompileOptions = { limits };
    const compiler = createCompiler(options);
    expect(compiler.compile('hello').ok).toBe(true);
    limits.maxSyntaxNodes = 1;
    expect(compiler.compile('hello').ok).toBe(true);

    const first = compiler.compile('# Same');
    const second = compiler.compile('# Same');
    expect(first.ok && second.ok).toBe(true);
    expect(first).not.toBe(second);
    if (first.ok && second.ok) {
      expect(first.document).not.toBe(second.document);
      first.document.nodes.length = 0;
      expect(second.document.nodes.length).toBeGreaterThan(0);
      expect(compiler.compile('# Same').ok).toBe(true);
    }
  });

  it('does not schedule timers while compiling', () => {
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      expect(createCompiler().compile('# Immediate').ok).toBe(true);
      expect(timeout).not.toHaveBeenCalled();
      expect(interval).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
      interval.mockRestore();
    }
  });

  it('throws CompilerConfigurationError for invalid factory options', () => {
    expect(() => createCompiler({ limits: { maxSyntaxNodes: 0 } })).toThrow(CompilerConfigurationError);
    expect(() => createCompiler(42 as unknown as LocalCompileOptions)).toThrow(CompilerConfigurationError);
    expect(() => createCompiler({ markdownBreaks: 'yes' } as unknown as LocalCompileOptions)).toThrow(CompilerConfigurationError);
    try {
      createCompiler({ limits: { maxSyntaxNodes: 0 } });
    } catch (error) {
      expect(error).toBeInstanceOf(CompilerConfigurationError);
      expect((error as Error).name).toBe('CompilerConfigurationError');
      expect((error as Error).message.length).toBeGreaterThan(0);
    }
  });
});

describe('standard compiler entry', () => {
  it('validates and snapshots external component semantics for both factories', () => {
    const rating = defineLocalComponent({
      id: 'example/rating', name: 'rating', version: '1.0.0',
      protocol: 'rhemlet-component/v1', form: 'leaf',
      props: { max: { kind: 'number', default: 5, min: 1, max: 10, integer: true } },
      bindings: { value: {
        kind: 'number', family: 'number', bind: 'bind', initial: 'initial', initialRule: 'nearest-zero',
        constraints: { min: { literal: 0 }, max: { prop: 'max' }, step: { literal: 1 } },
      } },
      capabilities: { interactive: true, static: true, ssr: true, offline: true },
    });
    const config = createLocalConfig({ components: [rating] });
    const raw = JSON.parse(JSON.stringify(config));
    raw.key = 'forged';
    raw.registry = [];
    const minimal = createCompiler({ config: raw });
    const standard = createStandardCompiler({ config: raw });
    raw.components[0].props.max.default = 1;
    const source = '<rating bind="score" initial="3">\n\n{{ score }}';
    const result = minimal.compile(source);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.document.bindings.score).toMatchObject({ initial: 3, max: 5 });
    expect(compatibilityResult(standard.compile(source))).toEqual(compileLocal(source, { config }));
    expect(minimal.compile('<rating bind="score" initial="8">').ok).toBe(false);
  });

  it('keeps the minimal compiler on the Markdown path when CSS is enabled', () => {
    const minimal = createCompiler({ enableCss: true }).compile('## Hello');
    expect(minimal.ok).toBe(true);
    if (minimal.ok) expect(minimal.document.nodes[0].type).toBe('heading');
    expect(createStandardCompiler({ enableCss: true }).compile('<p>Hello</p>').ok).toBe(true);
  });

  it('uses the same semantic identity with or without host theme assets', () => {
    const config = createLocalConfig();
    const source = '<number bind="count" label="Count" initial="2">';
    const ordinary = createStandardCompiler({ config }).compile(source);
    expect(ordinary.ok).toBe(true);
    const themed = createStandardCompiler({ config: {
      ...config,
      themes: [{ id: 'host-only', css: 'host-owned resource' }],
    } as unknown as typeof config }).compile(source);
    expect(themed).toEqual(ordinary);
    expect(compatibilityResult(ordinary)).toEqual(compileLocal(source, { config }));
  });

  it('keys the minimal assembly independently of the standard preset', () => {
    const config = createLocalConfig();
    const minimal = createCompiler().compile('# Title');
    const configured = createCompiler({ config }).compile('# Title');
    const standard = createStandardCompiler({ config }).compile('# Title');
    expect(minimal.ok && configured.ok && standard.ok).toBe(true);
    if (minimal.ok && configured.ok && standard.ok) {
      expect(configured.document.componentConfigKey).toBe(standard.document.componentConfigKey);
      expect(configured.document.componentConfigKey).not.toBe(minimal.document.componentConfigKey);
    }
  });

  it('treats an unmounted leaf tag the same way in both entries for one minimal config', () => {
    const config = createLocalConfig({ presets: [minimalPreset] });
    const source = '<counter label="Extra">\n\nAfter';
    const minimal = createCompiler({ config }).compile(source);
    const standard = createStandardCompiler({ config }).compile(source);
    for (const result of [minimal, standard]) {
      expect(result.ok).toBe(true);
      expect(result.diagnostics.filter((item) => item.code === 'local.component.unknown')).toHaveLength(1);
      expect(result.diagnostics.some((item) => item.code === 'local.tag.unclosed')).toBe(false);
      if (result.ok) {
        expect(flatten(result.document.nodes).some((node) => node.type === 'fallback'
          && node.value?.includes('<counter'))).toBe(true);
      }
    }
  });

  it('keeps the bare entry’s unknown-tag behavior unchanged', () => {
    const withoutPreset = createCompiler().compile('<counter label="Extra">');
    expect(withoutPreset.ok).toBe(false);
    expect(withoutPreset.diagnostics.some((item) => item.code === 'local.tag.unclosed')).toBe(true);
    expect(createStandardCompiler().compile('<counter label="Extra">').ok).toBe(true);
  });

  it('registers the default components and keeps the math precheck', () => {
    const compiler = createStandardCompiler();
    const control = compiler.compile('<number bind="count" label="Count" min="0" max="5" initial="2">');
    expect(control.ok).toBe(true);
    if (control.ok) {
      expect(control.document.bindings.count).toMatchObject({ type: 'number', initial: 2, min: 0, max: 5 });
      expect(flatten(control.document.nodes).some((node) => node.name === 'number')).toBe(true);
    }

    const display = compiler.compile(['$$', String.raw`\href{https://example.com}{x}`, '$$'].join('\n'));
    expect(display.ok).toBe(true);
    expect(display.diagnostics.some((item) => item.code === 'local.math.display' && item.severity === 'warning')).toBe(true);

    const validMath = compiler.compile(['$$', String.raw`\frac{a}{b}`, '$$'].join('\n'));
    expect(validMath.ok).toBe(true);
    expect(validMath.diagnostics.some((item) => item.code === 'local.math.display')).toBe(false);
  });

  it('throws CompilerConfigurationError for invalid factory options', () => {
    expect(() => createStandardCompiler({ limits: { maxSyntaxNodes: 0 } })).toThrow(CompilerConfigurationError);
    expect(() => createStandardCompiler({ enableCss: 'yes' } as unknown as LocalCompileOptions)).toThrow(CompilerConfigurationError);
  });

  it('matches compileLocal on the strict corpus, ignoring node ids', () => {
    const compiler = createStandardCompiler();
    for (const source of STRICT_CORPUS) {
      const expected = canonicalize(compileLocal(source));
      const actual = canonicalize(compatibilityResult(compiler.compile(source)));
      expect(actual).toEqual(expected);
    }
  });
});

describe('narrow compile session entry', () => {
  const REUSABLE_SOURCE = [
    '<number bind="count" label="Count" initial="1">',
    '',
    'Total: {{ count }}',
    '',
    'A second paragraph keeps the block index reusable.',
  ].join('\n');

  it('re-exports the canonical session, its explicit JS backend and option keys', () => {
    expect(Object.keys(sessionEntry).sort()).toEqual([
      'LocalCompileSession',
      'createCompilerV2CompileSession',
      'createLocalCompileSession',
      'localCompileCacheKey',
      'localCompileOptionsKey',
    ]);
    expect(sessionEntry.createLocalCompileSession).toBe(implementationFactory);
    const compatibility: sessionEntry.LocalCompileSession = sessionEntry.createCompilerV2CompileSession();
    expect(compatibility).toBeInstanceOf(sessionEntry.LocalCompileSession);
    expect(compatibility.stats.backend).toBe('v2');
    compatibility.dispose();
    expect(sessionEntry.createCompilerV2CompileSession).not.toBe(sessionEntry.createLocalCompileSession);
    expect(sessionEntry.LocalCompileSession).toBe(ImplementationSession);
    expect(sessionEntry.localCompileOptionsKey).toBe(localCompileOptionsKey);
  });

  it('compiles, reuses and disposes one session per document', () => {
    const session = sessionEntry.createLocalCompileSession();
    expect(session).toBeInstanceOf(ImplementationSession);
    try {
      const first = session.compile(REUSABLE_SOURCE, undefined, 'final');
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.status).toBe('valid');
      expect(first.document.bindings.count).toMatchObject({ initial: 1 });
      const firstStats: LocalIncrementalStats = session.stats;
      expect(firstStats.mode).toBe('full');

      const repeated = session.compile(REUSABLE_SOURCE, undefined, 'final');
      expect(repeated.ok).toBe(true);
      const repeatedStats: LocalIncrementalStats = session.stats;
      expect(repeatedStats.mode).toBe('cached');
      expect(repeatedStats.reusedBlocks).toBe(firstStats.totalBlocks);

      const edited = session.compile(`${REUSABLE_SOURCE}\n\nAnother clause.`, undefined, 'final');
      expect(edited.ok).toBe(true);
      expect(edited.status).toBe('valid');
    } finally {
      session.dispose();
    }
    expect(() => session.compile(REUSABLE_SOURCE)).toThrow(/disposed/);
  });

  it('exposes the canonical compile option identity', () => {
    expect(sessionEntry.localCompileOptionsKey({ strict: false })).toBe(localCompileOptionsKey({ strict: false }));
    expect(sessionEntry.localCompileOptionsKey({ strict: false })).not.toBe(sessionEntry.localCompileOptionsKey());
  });

  it('keys the exact source, effective phase, compiler entry, policy and host schemas', () => {
    const source = '<host-widget kind="a" ref="b" />';
    const options = { hostComponents: [{ name: 'host-widget', form: 'leaf',
      props: { kind: { kind: 'string' }, ref: { kind: 'string' } } }] } as const;
    const key = localCompileCacheKey(source, options);
    const finalKey = localCompileCacheKey(source, options, { sourcePhase: 'final' });
    expect(sessionEntry.localCompileCacheKey(source, structuredClone(options))).toBe(key);
    expect(localCompileCacheKey(source, { ...options, sourcePhase: 'streaming' }, { sourcePhase: 'final' })).toBe(finalKey);
    expect(new Set([
      key,
      finalKey,
      localCompileCacheKey(source + '\n', options),
      localCompileCacheKey(source, { ...options, enableCss: false }),
      localCompileCacheKey(source, { ...options, sourcePhase: 'streaming' }),
      localCompileCacheKey(source, options, { entry: 'local' }),
      localCompileCacheKey(source, options, { entry: 'minimal' }),
      localCompileCacheKey(source, options, { policyVersion: '2' }),
      localCompileCacheKey(source),
    ]).size).toBe(9);
    expect(localCompileCacheKey('\ud800')).not.toBe(localCompileCacheKey('\ufffd'));
  });
});

describe('narrow scan entry', () => {
  it('exposes only the read-only analysis API', () => {
    expect(Object.keys(scanEntry)).toEqual(['analyzeLocalSource']);
    expect(scanEntry.analyzeLocalSource).toBe(implementationAnalyze);
    for (const name of [
      'completeLocalSource',
      'renameLocalBinding',
      'formatLocalSource',
      'insertTemplate',
      'insertLocalComponent',
      'createLocalComponentCatalog',
      'getNativeComponentCatalog',
    ]) {
      expect(name in scanEntry).toBe(false);
    }
  });

  it('reports tags, attributes, interpolations, bindings and UTF-16 ranges', () => {
    const source = '<number bind="count" label="Count" initial="1">\n\nTotal: {{ count }}';
    const analysis: AuthorAnalysis = scanEntry.analyzeLocalSource(source);
    expect(analysis.tokens.some((token) => token.kind === 'tag' && token.range.start === 1)).toBe(true);
    expect(analysis.tokens.some((token) => token.kind === 'attribute')).toBe(true);
    const expression: AuthorToken | undefined = analysis.tokens.find((token) => token.kind === 'expression');
    expect(expression).toBeDefined();
    if (expression) expect(expression.range).toEqual({ start: source.indexOf('{{ count }}'), end: source.length });
    const binding: AuthorBinding | undefined = analysis.bindings.find((item) => item.name === 'count');
    expect(binding).toBeDefined();
    if (binding) {
      expect(source.slice(binding.declarations[0].start, binding.declarations[0].end)).toBe('count');
      expect(source.slice(binding.references[0].start, binding.references[0].end)).toBe('count');
    }
    expect(analysis.diagnostics).toEqual([]);
  });

  it('keeps UTF-16 offsets in the presence of astral characters', () => {
    const source = '# 😀\n\n<number bind="count" label="Count">\n\n{{ count }}';
    const analysis = scanEntry.analyzeLocalSource(source);
    const expression = analysis.tokens.find((token) => token.kind === 'expression');
    expect(expression?.range.start).toBe(source.indexOf('{{ count }}'));
  });

  it('returns compiler diagnostics unless the host opts out', () => {
    const failing = scanEntry.analyzeLocalSource('<number bind="count">');
    expect(failing.diagnostics.some((diagnostic) => diagnostic.code === 'local.label.required')).toBe(true);
    const quiet = scanEntry.analyzeLocalSource('<number bind="count">', undefined, { diagnostics: false });
    expect(quiet.diagnostics).toEqual([]);
  });
});

describe('narrow entry source boundaries', () => {
  it('imports implementation modules without the root or authoring entries', () => {
    for (const path of ['../src/compiler/session.ts', '../src/scan/index.ts']) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from\s+['"]@rhemlet\/engine/);
      expect(source).not.toMatch(/from\s+['"][^'"]*authoring\/index/);
      expect(source).not.toMatch(/from\s+['"][^'"]*\/compiler\/(?:index|standard)/);
      expect(source).not.toMatch(/from\s+['"][^'"]*\/index['"]/);
    }
  });

  it('keeps the chat-session example on the two narrow entries', () => {
    const source = readFileSync(
      new URL('../examples/integration/chat-session/index.mjs', import.meta.url),
      'utf8',
    );
    const specifiers = [...source.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]);
    expect(specifiers.sort()).toEqual(['@rhemlet/engine/compiler/session', '@rhemlet/engine/scan']);
  });
});

const STRUCTURE_CONTRACT_CASES = {
  checklist: '<checklist bind="tasks" label="Tasks">\n- [x] First\n- [ ] Second\n</checklist>',
  'checklist mixed body': '<checklist bind="tasks" label="Tasks">\nExtra\n\n- [x] First\n  - [ ] Nested\n- Ordinary\n</checklist>',
  choices: '<choices bind="choice" label="Choice">\n<option value="a">Alpha</option>\n<option value="b">Beta</option>\n</choices>',
  'choices invalid children': '<choices bind="choice" label="Choice">\nText\n<option value="a">Alpha</option>\n<option value="a">Duplicate</option>\n<option>Missing</option>\n<badge>Unexpected</badge>\n</choices>',
  'quiz choice': '<quiz label="Question" answer="b">\n<option value="a">Alpha</option>\n<option value="b">Beta</option>\n</quiz>',
  'quiz invalid answer': '<quiz label="Question" answer="missing">\n<option value="a">Alpha</option>\n<option value="a">Duplicate</option>\n</quiz>',
  'quiz numeric body': '<quiz label="Question" type="number" answer="bad" tolerance="-1">\nUnexpected\n</quiz>',
  diagram: '<diagram bind="selected" label="Graph">\n<node id="a" label="Alpha"></node>\n<node id="b" label="Beta"></node>\n<edge from="a" to="b">\n</diagram>',
  'diagram invalid references': '<diagram bind="selected" label="Graph">\n<node id="a" label="Alpha"></node>\n<node id="a" label="Duplicate"></node>\n<edge from="missing" to="a">\n<edge from="missing" to="a">\nUnexpected\n</diagram>',
  tabs: '<tabs bind="tab" label="Tabs">\n<tab label="First">One</tab>\n<tab label="Second" value="second">Two</tab>\n</tabs>',
  'tabs duplicate values': '<tabs bind="tab" label="Tabs">\n<tab label="First" value="same">One</tab>\n<tab label="Second" value="same">Two</tab>\nUnexpected\n</tabs>',
  'grid invalid children': '<grid>\nText\n<panel title="Unexpected">Body</panel>\n</grid>',
};

describe.each([true, false])('component structure contract, strict=%s', (strict) => {
  it.each(Object.entries(STRUCTURE_CONTRACT_CASES))('%s', (name, source) => {
    const result = createStandardCompiler({ strict }).compile(source);
    expect(result.ok).toBe(['checklist', 'choices', 'quiz choice', 'diagram', 'tabs'].includes(name));
    expect(canonicalize({
      ok: result.ok,
      status: result.status,
      diagnostics: result.diagnostics,
      recoveries: result.recoveries,
      ...(result.ok ? {
        bindings: result.document.bindings,
        initialState: result.document.initialState,
        componentConfigKey: result.document.componentConfigKey,
        kernel: result.document.kernel,
        extensions: result.document.extensions,
      } : {}),
    })).toMatchSnapshot();
  });
});

describe('compiler refactor regressions', () => {
  function component(input: Pick<LocalComponentDefinition, 'name' | 'form' | 'props'> & Partial<LocalComponentDefinition>) {
    return defineLocalComponent({
      id: `test/${input.name}`, version: '1.0.0', protocol: 'rhemlet-component/v1',
      capabilities: { interactive: true, static: true, ssr: true, offline: true },
      ...input,
    });
  }

  it.each([
    '```\n' + '> '.repeat(30) + 'code\n```',
    '    ' + '> '.repeat(30) + 'code',
    '<!--\n' + '> '.repeat(30) + 'comment\n-->',
    '> ```\n> ' + '> '.repeat(30) + 'code\n> ```',
  ])('excludes literal content from minimal Markdown depth: %s', (source) => {
    expect(createCompiler({ limits: { maxMarkdownDepth: 4 } }).compile(source).diagnostics).toEqual([]);
  });

  it('keeps the minimal Markdown depth limit inclusive for actual containers', () => {
    const compiler = createCompiler({ limits: { maxMarkdownDepth: 4 } });
    for (const marker of ['> ', '- ', '> - ']) {
      const count = marker === '> - ' ? 2 : 4;
      expect(compiler.compile(marker.repeat(count) + 'text').ok).toBe(true);
      expect(compiler.compile(marker.repeat(count + 1) + 'text').diagnostics).toContainEqual(
        expect.objectContaining({ messageKey: 'local.budget.markdown-depth' }),
      );
    }
  });

  it('preserves the default child policy for inline SDK manifests', () => {
    const outer = component({ name: 'outer', form: 'inline', props: {} });
    const explicit = component({ name: 'explicit', form: 'inline', props: {}, structure: { rule: 'inline' } });
    const compiler = createStandardCompiler({ config: createLocalConfig({ components: [outer, explicit] }) });
    expect(compiler.compile('<outer>hello <badge>there</badge></outer>').ok).toBe(true);
    expect(compiler.compile('<explicit>hello <badge>there</badge></explicit>').ok).toBe(false);
  });

  it.each([
    '<data-table label="Rows" rows="{{ [1] }}" key="{{ item }}"></data-table>',
    '<data-table label="Rows" rows="{{ [1] }}" key="{{ item }}"><panel></panel></data-table>',
    '<text><badge>nested</badge></text>',
  ])('keeps structural errors readable in both languages: %s', (source) => {
    const result = createStandardCompiler().compile(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.message).not.toBe('');
      expect(localDiagnosticTemplate(diagnostic.messageKey!)).toBeDefined();
      expect(formatLocalDiagnostic(diagnostic)).toBe(diagnostic.message);
      expect(formatLocalDiagnostic(diagnostic, 'zh')).toMatch(/[㐀-鿿]/);
    }
  });

  it('formats structural rules for external component names', () => {
    const group = component({ name: 'group', form: 'container', props: {},
      rules: [{ kind: 'only-children', children: ['badge'], min: 2 }] });
    const sequence = component({ name: 'sequence', form: 'container', props: {},
      rules: [{ kind: 'value-sequence', child: 'badge', valueAttribute: 'value', min: 1, unique: true, generatedPrefix: 'item-' }] });
    const compiler = createStandardCompiler({ config: createLocalConfig({ components: [group, sequence] }) });
    for (const source of ['<group></group>', '<group><panel></panel></group>', '<sequence></sequence>', '<sequence><panel></panel></sequence>']) {
      const result = compiler.compile(source);
      expect(result.ok).toBe(false);
      for (const diagnostic of result.diagnostics) {
        expect(diagnostic.message).not.toBe('');
        expect(localDiagnosticTemplate(diagnostic.messageKey!)).toBeDefined();
        expect(formatLocalDiagnostic(diagnostic, 'zh')).toMatch(/[㐀-鿿]/);
      }
    }
    expect(compiler.compile('<group></group>').diagnostics[0].message).toContain('at least 2 <badge>');
  });

  it.each([
    ['array', 'not-json', undefined],
    ['array', '1', undefined],
    ['array', '[1]', undefined],
    ['number-array', '["bad"]', undefined],
    ['array', '["a","b"]', 1],
  ] as const)('keeps collection initial errors readable: %s %s', (kind, initial, maxItems) => {
    const collection = component({ name: 'collection', form: 'leaf', props: {}, bindings: { value: {
      kind, family: 'collection', bind: 'bind', initial: 'initial', initialRule: 'empty-array',
      ...(maxItems === undefined ? {} : { maxItems: { literal: maxItems } }),
    } } });
    const compiler = createCompiler({ config: createLocalConfig({ components: [collection] }) });
    const result = compiler.compile(`<collection bind="items" initial='${initial}'>`);
    expect(result.ok).toBe(false);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.message).not.toBe('');
      expect(localDiagnosticTemplate(diagnostic.messageKey!)).toBeDefined();
      expect(formatLocalDiagnostic(diagnostic, 'zh')).toMatch(/[㐀-鿿]/);
    }
  });

  it('names the actual component and attribute in a full-interpolation error', () => {
    const result = createStandardCompiler().compile(
      '<data-table label="Rows" rows="{{ [1] }}" key="{{ item }}"><column label="C" value="literal"></data-table>',
    );
    const diagnostic = result.diagnostics.find((item) => item.code === 'local.attribute.interpolation')!;
    expect(diagnostic.message).toContain('<column>');
    expect(diagnostic.message).toContain('value');
    expect(diagnostic.message).not.toContain('boolean');
    expect(formatLocalDiagnostic(diagnostic, 'zh')).toContain('<column>');
    expect(formatLocalDiagnostic(diagnostic, 'zh')).toContain('value');
  });

  it.each(['<number bind="count">', '<number bind="count" label="">'])(
    'retains component names in label diagnostics: %s', (source) => {
      const diagnostic = createStandardCompiler().compile(source).diagnostics.find((item) => item.code === 'local.label.required')!;
      expect(diagnostic.message).toContain('<number>');
      expect(formatLocalDiagnostic(diagnostic, 'zh')).toContain('<number>');
    },
  );
});

describe('embedding profile regressions', () => {
  it('keeps parser fallback warnings non-fatal when only external slots are enabled', () => {
    const result = compileLocal('Hello\n\n<unmounted />', { embedding: { allowExternalSlots: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: 'local.component.unknown', severity: 'warning' }),
    ]);
    const fallback = nodesOfType(result.document, 'fallback');
    expect(fallback).toHaveLength(1);
    expect(fallback[0].fallback).toMatchObject({ code: 'local.component.unknown' });
  });

  it('still converts valid external slots when external slots are enabled', () => {
    const result = compileLocal('<external slot="notice" />\n\nAfter', { embedding: { allowExternalSlots: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    expect(nodesOfType(result.document, 'externalSlot')).toEqual([
      expect.objectContaining({ name: 'notice' }),
    ]);
  });

  it('keeps parser fallbacks fatal for restrictive profiles that opt into external slots', () => {
    const result = compileLocal('Hello\n\n<unmounted />', {
      embedding: { allowExternalSlots: true, allowImages: false },
    });
    expect(result.ok).toBe(false);
  });

  it('prunes a rejected validation rule before the declaration budget is reported', () => {
    const numeric = '<number bind="n" label="N" initial="0" min="0" max="100">';
    const rule = '<validation when="{{ n > 0 }}" message="m" fields="n">';
    const invalidRule = '<validation when="{{ n > 0 }}" message="m" fields="missing">';
    const source = [numeric, invalidRule, ...Array.from({ length: 100 }, () => rule)].join('\n');
    const result = compileLocal(source, { embedding: { onUnsupported: 'fallback' } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.map((item) => item.code)).toEqual(['local.embedding.attribute']);
    expect(result.document.validations).toHaveLength(100);
  });

  it.each([
    ['<plot>Missing formula</plot>', 'local.structure.children'],
    ['<plot>\n$$x + 1$$\n</plot>', 'local.math.formula'],
    ['<table>\n\n| Name | Name |\n| --- | --- |\n| A | B |\n\n</table>', 'local.table.header'],
    ['<jump to="missing">Go</jump>', 'local.jump.target'],
  ])('degrades only the invalid node in %s', (invalid, code) => {
    const source = `${invalid}\n\n<number bind="keep" label="Keep" initial="0">`;
    expect(compileLocal(source)).toMatchObject({ ok: false, diagnostics: expect.arrayContaining([expect.objectContaining({ code })]) });
    const result = compileLocal(source, { embedding: { onUnsupported: 'fallback' } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const range = { start: 0, end: invalid.length };
    expect(nodesOfType(result.document, 'fallback')).toMatchObject([{ value: invalid, range, fallback: { code, range } }]);
    expect(result.diagnostics).toMatchObject([{ code, severity: 'warning' }]);
    expect(Object.keys(result.document.bindings)).toEqual(['keep']);
  });

  it('drops metadata for rejected tables and rechecks components that used their binding', () => {
    const invalid = '<table key="Missing" bind="picked" label="Choices">\n\n| Name |\n| --- |\n| A |\n\n</table>';
    const dependent = '<number bind="other" label="{{ picked }}" initial="0">';
    const last = '{{ other }}';
    const result = compileLocal(`${invalid}\n\n${dependent}\n\n${last}\n\n<number bind="keep" label="Keep" initial="0">`, {
      embedding: { onUnsupported: 'fallback' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(nodesOfType(result.document, 'fallback').map((node) => node.value)).toEqual([invalid, dependent, last]);
    expect(Object.keys(result.document.bindings)).toEqual(['keep']);
    expect(result.document.tableShapes).toBeUndefined();
  });

  it('keeps a valid anchor when a later anchor repeats its ID', () => {
    const result = compileLocal('<anchor id="target">\n\n<anchor id="target">\n\n<jump to="target">Go</jump>', {
      embedding: { onUnsupported: 'fallback' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(nodesOfType(result.document, 'component').map((node) => node.name)).toEqual(['anchor', 'jump']);
    expect(nodesOfType(result.document, 'fallback')).toMatchObject([{ fallback: { code: 'local.anchor.duplicate' } }]);
  });

  it('keeps a plot curve budget failure global in fallback mode', () => {
    const formulas = Array.from({ length: 17 }, () => '$$y = x$$').join('\n\n');
    const result = compileLocal(`<plot>\n${formulas}\n</plot>`, { embedding: { onUnsupported: 'fallback' } });
    expect(result).toMatchObject({ ok: false, diagnostics: expect.arrayContaining([expect.objectContaining({
      code: 'local.budget.plot.curves', severity: 'error',
    })]) });
  });

  it('preserves an HTML budget error when the fragment is also disabled by the embedding profile', () => {
    const result = compileLocal('<dl><dt>A</dt><dd>B</dd><dd><button>C</button></dd></dl>', {
      enableExtendedHtml: true, limits: { maxSyntaxNodes: 4 },
      embedding: { allowInteractive: false, onUnsupported: 'fallback' },
    });
    expect(result).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({
      code: 'local.budget', messageKey: 'local.budget.nodes', severity: 'error',
    })] });
  });
});

describe('mixed generated-component scopes', () => {
  function generatedFixture(): string {
    const pieces = [
      '<number bind="item" label="Global item" initial="7">',
      '<number bind="tariff" label="Tariff" initial="3">',
      ...Array.from({ length: 24 }, (_, i) => '<slider bind="amount' + i + '" label="Amount ' + i + '" initial="2">'),
      '<const name="amounts" value="{{ [1, 2] }}">',
      '<const name="months" value="{{ [\'Jan\', \'Feb\'] }}">',
    ];
    for (const kind of ['string', 'number', 'string', 'number']) {
      const rows = kind === 'number' ? 'amounts' : 'months';
      const price = kind === 'number' ? 'tariff * (item + index)' : 'tariff * (len(item) + index)';
      const columns = [
        '<column label="Item" value="{{ item }}">',
        '<column label="Price" value="{{ ' + price + ' }}">',
      ].join('\n');
      pieces.push('<data-table label="Rows" rows="{{ ' + rows + ' }}" key="{{ item }}" max-rows="2">\n' + columns + '\n</data-table>');
      pieces.push('<chart kind="bar" title="Rows chart" rows="{{ ' + rows + ' }}" x="Item" y="Price" max-rows="2">\n' + columns + '\n</chart>');
    }
    return pieces.join('\n\n');
  }

  it('keeps both row types, global reads and item shadowing through the V2 worker entry', () => {
    const source = generatedFixture();
    const expected = compileLocal(source);
    expect(expected.diagnostics).toEqual([]);
    expect(expected.ok).toBe(true);
    if (!expected.ok) return;
    expect(expected.document.usedComponents).toEqual(expect.arrayContaining(['number', 'slider', 'data-table', 'chart']));
    expect(expected.document.initialState.item).toBe(7);

    const session = createJsV2CompileSession();
    try {
      expect(session.compileShared(source)).toStrictEqual(expected);
      const edited = source.replace('<number bind="tariff" label="Tariff" initial="3">',
        '<input bind="tariff" label="Tariff" initial="three">');
      const editedResult = compileLocal(edited);
      expect(editedResult.ok).toBe(false);
      expect(session.compileShared(edited)).toStrictEqual(editedResult);
    } finally {
      session.dispose();
    }
  });

  it('still suggests a global name for an undeclared generated-column dependency', () => {
    const source = generatedFixture().replace('tariff * (len(item) + index)', 'tarif * (len(item) + index)');
    const expected = compileLocal(source);
    expect(expected.ok).toBe(false);
    const unknown = expected.diagnostics.find((item) => item.code === 'local.binding.unknown');
    expect(unknown?.message).toContain('Did you mean tariff?');
    expect(unknown?.range.start).toBeGreaterThan(source.indexOf('<column label="Price"'));
    expect(unknown?.range.end).toBeLessThan(source.indexOf('</data-table>'));
    const session = createJsV2CompileSession();
    try {
      expect(session.compileShared(source)).toStrictEqual(expected);
    } finally {
      session.dispose();
    }
  });
});

describe('public compiled data for React Server Components', () => {
  const source = `<slider bind="n" label="Number" initial="2" min="0" max="10">
<coordinate bind-x="px" bind-y="py" label="Point" initial-x="1" initial-y="2">
<const name="offset" value="{{ 1 }}">
<computed name="total" value="{{ n + offset }}">

<div data-note="test">Total: {{ total }}</div>

<table label="Values">
| Name | Value |
| --- | --- |
| First | {{ n }} |
</table>`;

  it('reuses only certified frozen dependency indexes and isolates mutable transport copies', () => {
    const result = compileLocal(source);
    if (!result.ok) throw Error('expected successful compilation');
    const dependencies = result.document.dependencies!;
    expect(Object.isFrozen(dependencies)).toBe(true);
    expect(Object.getPrototypeOf(dependencies)).toBe(Object.prototype);
    expect(plainCompiledData(result).document.dependencies).toBe(dependencies);
    const mutable = plainCompiledData(result, false).document.dependencies!;
    expect(mutable).toStrictEqual(dependencies);
    expect(mutable).not.toBe(dependencies);
    for (const [key, array] of Object.entries(dependencies)) {
      if (!array) continue;
      expect(Object.isFrozen(array)).toBe(true);
      expect(mutable[key]).not.toBe(array);
      expect(Object.isFrozen(mutable[key])).toBe(false);
    }
    const untrusted = Object.freeze({ dependencies: ['a'] });
    expect(plainCompiledData(untrusted).dependencies).not.toBe(untrusted.dependencies);
  });

  it.each([
    '# A heading\n\nA **static** paragraph.',
    '<slider bind="gain" label="Amount" initial="1" min="0" max="10">\n\nValue {{ gain }}',
  ])('publishes immutable dependency indexes on the one-shot path: %s', (text) => {
    const direct = compileLocal(text, undefined, { backend: 'v3' });
    if (!direct.ok) throw Error('expected successful compilation');
    const index = direct.document.dependencies!;
    expect(Object.isFrozen(index)).toBe(true);
    expect(Object.getPrototypeOf(index)).toBe(Object.prototype);
    for (const reads of Object.values(index)) if (reads) expect(Object.isFrozen(reads)).toBe(true);
    expect(plainCompiledData(direct).document.dependencies).toBe(index);
    const copy = plainCompiledData(direct, false);
    expect(copy.document.dependencies).not.toBe(index);
    expect(copy).toStrictEqual(direct);
    expect(compileLocal(text)).toStrictEqual(direct);
  });

  it('reuses immutable component manifests and copies them for mutable transport snapshots', () => {
    const definition = getLocalComponentDefinition('chart')!;
    const output = plainCompiledData({ definition });
    expectPlainData(output);
    expect(output.definition).toBe(definition);
    expect(Object.isFrozen(output.definition.props)).toBe(true);
    const mutable = plainCompiledData(output, false);
    expect(mutable.definition).not.toBe(definition);
    expect(Object.isFrozen(mutable.definition.props)).toBe(false);
  });

  it('returns only ordinary records and arrays at every depth', () => {
    const result = compileLocal(source);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expectPlainData(result);
    if (!result.ok) return;
    expect(Object.isFrozen(result.document.dependencies)).toBe(true);
    for (const value of Object.values(result.document.dependencies!)) if (value) expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(result.document.tableShapes)).toBe(true);
    const runtime = createLocalRuntime(result.document);
    try {
      expect(runtime.evaluate('total')).toBe(3);
      runtime.setParameter('n', 4);
      expect(runtime.evaluate('total')).toBe(5);
    } finally { runtime.dispose(); }
    expectPlainData(result);
    const restored = JSON.parse(JSON.stringify(result.document));
    const restoredRuntime = createLocalRuntime(restored);
    try { expect(restoredRuntime.evaluate('total')).toBe(3); } finally { restoredRuntime.dispose(); }
  });

  it('publishes fresh checkpoint nodes without leaking mutable copies or shared kernel rules', () => {
    const text = [
      '<panel title="Measurements">',
      '',
      '<range-slider bind-start="low" bind-end="high" label="Range">',
      '<date bind="day" label="Date">',
      '',
      '<table label="Values">',
      '| Name | Value |',
      '| --- | --- |',
      '| Range start | {{ low }} |',
      '</table>',
      '',
      '</panel>',
    ].join('\n');
    const options = { strict: true };
    const v2 = createJsV2CompileSession();
    const other = createJsV2CompileSession();
    const reference = createJsCompileSession();
    try {
      const canonical = reference.compile(text, options, 'final');
      const first = v2.compileShared(text, options, 'final');
      expect(first).toStrictEqual(canonical);
      expectPlainData(first);
      if (!first.ok || !canonical.ok) throw new Error('Expected a successful checkpoint compile');
      expect(Object.isFrozen(first.document.dependencies)).toBe(true);
      expect(Object.keys(first.document.dependencies!)).toEqual(Object.keys(canonical.document.dependencies!));
      expect(first.document.bindingSlots).toBeDefined();
      expect(first.document.tableShapes).toBeDefined();

      const publicResult = v2.compile(text, options, 'final');
      if (!publicResult.ok) throw new Error('Expected a mutable public result');
      publicResult.document.nodes[0].attrs!.title = 'Changed';
      publicResult.document.nodes[0].children!.pop();
      expect(v2.compileShared(text, options, 'final')).toStrictEqual(canonical);

      const date = first.document.nodes[0].children!.find((node) => node.name === 'date')!;
      const rules = first.document.kernel!.valueRules[date.id];
      const dateRule = rules.find((rule) => rule.kind === 'date');
      expect(dateRule).toBeDefined();
      if (dateRule?.kind === 'date') dateRule.min = 'changed';
      expect(other.compileShared(text, options, 'final')).toStrictEqual(canonical);
    } finally {
      v2.dispose();
      other.dispose();
      reference.dispose();
    }
  });

  it.each([
    ['~~~reactive-md\nold state config\n~~~', 'local.legacy'],
    ['<else>\n\nOtherwise.\n\n</else>', 'local.else'],
    [String.raw`Unrenderable $x\tag{A}$.`, 'local.math.display'],
  ])('retains the original diagnostic on an indexed checkpoint: %s', (suffix, code) => {
    const text = '<slider bind="n" label="Number">\n\n' + suffix;
    const result = createCompilerV2SharedSession(text).compile();
    expect(result.work.scope).toBeUndefined();
    expect(result.result).toStrictEqual(compileLocal(text));
    expect(result.result.diagnostics.map((item) => item.code)).toContain(code);
  });

  it('forwards compileLocalDocument to compileLocal with the same result', () => {
    expect(compileLocalDocument(source)).toEqual(compileLocal(source));
    expect(compileLocalDocument(source, { markdownBreaks: true }))
      .toEqual(compileLocal(source, { markdownBreaks: true }));
  });

  it('keeps repeated default compiles independent of changes made by a caller', () => {
    const first = compileLocal(source);
    if (!first.ok) throw new Error(JSON.stringify(first.diagnostics));
    first.document.initialState.n = 99;
    first.document.nodes[0].attrs!.label = 'Changed';
    first.document.nodes.pop();
    first.diagnostics.push({ code: 'test', message: 'Changed', severity: 'warning', range: { start: 0, end: 0 }, line: 1, column: 1 });

    const next = compileLocal(source);
    expect(next).toEqual(compileLocal(source, {}));
    if (!next.ok) throw new Error(JSON.stringify(next.diagnostics));
    expect(next.document.initialState.n).toBe(2);
    expect(next.document.nodes[0].attrs?.label).toBe('Number');
    expect(next.diagnostics).toEqual([]);
  });

  it('normalizes native HTML and failed results as well', () => {
    expectPlainData(compileLocal('<p>Native</p>', { enableCss: true }));
    const failed = compileLocal('<slider bind="__proto__" label="Bad">');
    expect(failed.ok).toBe(false);
    expectPlainData(failed);
    expectPlainData(compileLocal('{{ missing }}'));
    expectPlainData(compileLocal('text', { markdownBreaks: 'bad' } as any));
  });

  it('keeps hostile keys as data without mutating Object.prototype', () => {
    const before = Object.getOwnPropertyNames(Object.prototype);
    expectPlainData(compileLocal('<span data-__proto__="x" data-constructor="y">Text</span>'));
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before);
  });

  it('preserves own special keys, undefined and shared frozen data without JSON coercion', () => {
    const record = Object.create(null);
    record.__proto__ = { sourceValue: true };
    record.constructor = 'source';
    record.optional = undefined;
    const output = plainCompiledData({ first: record, second: record, frozen: Object.freeze([record]) });
    expectPlainData(output);
    expect(Object.hasOwn(output.first, '__proto__')).toBe(true);
    expect(output.first.__proto__).toEqual({ sourceValue: true });
    expect(output.first.constructor).toBe('source');
    expect(Object.hasOwn(output.first, 'optional')).toBe(true);
    expect(output.first.optional).toBeUndefined();
    expect(output.first).toBe(output.second);
    expect(output.first).toBe(output.frozen[0]);
    expect(Object.isFrozen(output.frozen)).toBe(true);
    expect(Object.getPrototypeOf(record)).toBeNull();
    expect(({} as any).sourceValue).toBeUndefined();
  });
});

describe('flat compiler transport', () => {
  it('round trips 6000 levels and aliases through a shallow structured clone', () => {
    const shared = { missing: undefined, value: 'leaf' };
    let root: any = shared;
    for (let i = 0; i < 6000; i++) root = { children: [root] };
    const wire = encodeFlatCompiledData({ root, shared, alias: shared });
    const result = decodeFlatCompiledData(structuredClone(wire)) as any;
    expect(result.shared).toBe(result.alias);
    for (let i = 0; i < 6000; i++) result.root = result.root.children[0];
    expect(result.root).toBe(result.shared);
    expect(Object.hasOwn(result.shared, 'missing')).toBe(true);
  });

  it('keeps prototype-named keys as own data and sparse array lengths', () => {
    const array = new Array(5);
    array[2] = 'two';
    const source = Object.fromEntries([['__proto__', { safe: true }], ['array', array]]);
    const result = decodeFlatCompiledData(encodeFlatCompiledData(source)) as any;
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(result.__proto__.safe).toBe(true);
    expect(result.array.length).toBe(5);
    expect(0 in result.array).toBe(false);
  });

  it('rejects malformed references, cycles, duplicate keys and invalid lengths', () => {
    for (const records of [
      [[2, [['x', 1]]]],
      [[2, [['x', 0]]]],
      [[2, [['x', 1], ['x', 1]]], [0, 1]],
      [[1, -1, []]],
      [[1, 2, [['length', 1]]], [0, 1]],
      [[0, {}]],
    ]) {
      expect(decodeFlatCompiledData({ version: 'flat-v1', records })).toBe(null);
    }
  });
});

describe('persistent compiled-data publication', () => {
  it('retains unchanged subtrees without mutating older snapshots', () => {
    const first = { nodes: [{ id: 'a', range: { start: 0, end: 3 }, value: 'one' }, { id: 'b', range: { start: 5, end: 8 }, value: 'two' }], source: 'one\n\ntwo' };
    const second = shareCompiledData(first, { nodes: [{ id: 'a', range: { start: 0, end: 3 }, value: 'one' }, { id: 'b', range: { start: 5, end: 8 }, value: 'new' }], source: 'one\n\nnew' });
    expect(second.value.nodes[0]).toBe(first.nodes[0]);
    expect(second.value.nodes[1]).not.toBe(first.nodes[1]);
    expect(first.nodes[1].value).toBe('two');
  });

  it('preserves prototype-named data keys and frozen metadata', () => {
    const value = Object.fromEntries([['__proto__', Object.freeze({ safe: true })]]);
    const result = shareCompiledData(undefined, value).value;
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.isFrozen(result.__proto__)).toBe(true);
  });
});

describe('shared anchor and footnote projection', () => {
  it('keeps anchor and footnote order within nested containers', () => {
    const document = compileOk([
      '# Repeated',
      '> ## Repeated',
      '> Note[^nested].',
      'End[^last].',
      '[^last]: Last.',
      '[^nested]: Nested.',
    ].join('\n\n'));
    const structure = projectDocumentStructure(document);
    expect(structure.anchors.nodes.map((node) => node.type)).toEqual(['heading', 'heading']);
    expect(structure.footnotes.nodes.map((node) => node.type)).toEqual([
      'footnoteReference', 'footnoteReference', 'footnoteDefinition', 'footnoteDefinition',
    ]);
    const a = createHeadingAnchors(document, 'x');
    const b = createHeadingAnchors(document, 'x', true, undefined, structure.anchors.nodes);
    expect([...b.ids.values()]).toEqual([...a.ids.values()]);
  });

  it('does not invalidate literal heading projection on unrelated reactive values', () => {
    const document = compileOk('# Fixed\n\n<slider bind="source" label="Source" initial="2">\n');
    const updated = { ...document, initialState: { ...document.initialState, source: 3 } };
    expect(sameAnchorProjection(projectDocumentStructure(document).anchors, projectDocumentStructure(updated).anchors)).toBe(true);
  });

  it('still invalidates heading text whose nested interpolation reads initial values', () => {
    const document = compileOk('# Result **{{ source }}**\n\n<slider bind="source" label="Source" initial="2">\n');
    const updated = { ...document, initialState: { ...document.initialState, source: 3 } };
    expect(sameAnchorProjection(projectDocumentStructure(document).anchors, projectDocumentStructure(updated).anchors)).toBe(false);
    expect([...createHeadingAnchors(updated, 'x').ids.values()]).toEqual(['x-result-3']);
  });
});

describe('per-call syntax-node budgets', () => {
  it('accepts the exact creation budget and rejects the next node with a source position', () => {
    expect(compileLocal('hello', { limits: { maxSyntaxNodes: 2 } }).ok).toBe(true);
    const result = compileLocal('hello', { limits: { maxSyntaxNodes: 1 } });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'local.budget',
      message: 'Syntax nodes exceed the limit of 1.',
      line: 1,
      column: 1,
      range: { start: 0, end: 5 },
    })]);
  });

  it('can raise the default 10,000-node limit without changing subsequent calls', () => {
    const source = 'paragraph\n\n'.repeat(5_001);
    const raised = compileLocal(source, { limits: { maxSyntaxNodes: 10_002 } });
    expect(raised.ok).toBe(true);
    if (raised.ok) expect(raised.document.nodes).toHaveLength(5_001);
    const defaultResult = compileLocal(source);
    expect(defaultResult.ok).toBe(false);
    expect(defaultResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget', message: 'Syntax nodes exceed the limit of 10000.',
    }));
    expect(compileLocal('hello').ok).toBe(true);
  });

  it('applies the option to parsing and the internal compiler alias', () => {
    const options: LocalCompileOptions = { limits: { maxSyntaxNodes: 1 } };
    expect(parseLocal('hello', options).nodes).toEqual([]);
    expect(compileLocalDocument('hello', options).ok).toBe(false);
  });

  it.each([undefined, {}, { limits: {} }, { limits: { maxSyntaxNodes: undefined } }])(
    'keeps existing behavior when the node budget is omitted: %j', (options) => {
      expect(compileLocal('hello', options).ok).toBe(true);
    },
  );

  it.each([0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '100', null, true])(
    'rejects an invalid node budget instead of disabling the limit: %j', (value) => {
      const options = { limits: { maxSyntaxNodes: value } } as unknown as LocalCompileOptions;
      const result = compileLocal('hello', options);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        message: expect.stringContaining('maxSyntaxNodes'),
      })]);
      expect(parseLocal('hello', options).nodes).toEqual([]);
    },
  );

  it.each([null, [], 'options', { limits: null }, { limits: [] }, { limits: 'limits' }].map((value) => ({ value })))(
    'rejects malformed options containers without throwing: $value', ({ value }) => {
      const result = compileLocal('hello', value as unknown as LocalCompileOptions);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'local.options.invalid' })]);
    },
  );

  it('does not mutate host options or make a lower budget persist', () => {
    const options = Object.freeze({ limits: Object.freeze({ maxSyntaxNodes: 1 }) });
    expect(compileLocal('hello', options).ok).toBe(false);
    expect(options.limits.maxSyntaxNodes).toBe(1);
    expect(compileLocal('hello').ok).toBe(true);
  });

  it('accepts the largest safe integer while keeping the source-length budget independent', () => {
    const options: LocalCompileOptions = { limits: { maxSyntaxNodes: Number.MAX_SAFE_INTEGER } };
    expect(compileLocal('hello', options).ok).toBe(true);
    const result = compileLocal('x'.repeat(1_000_001), options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.budget', message: 'Document exceeds the 1000000-character limit.',
    }));
  });
});

describe('markdownBreaks soft line breaks', () => {
  const source = 'first\nsecond\nthird';

  it.each([undefined, { markdownBreaks: false }, { markdownBreaks: undefined }])(
    'keeps the historical soft-break tree and ranges when the option is %j',
    (options) => {
      const parsed = parseLocal(source, options as LocalCompileOptions);
      const texts = flatten(parsed.nodes).filter((node) => node.type === 'text');
      expect(flatten(parsed.nodes).filter((node) => node.type === 'break')).toEqual([]);
      expect(texts.map((node) => node.value)).toEqual([source]);
      expect(texts[0].range).toEqual({ start: 0, end: source.length });
    },
  );

  it('turns each source soft break into one break node with original offsets', () => {
    const result = compileLocal(source, { markdownBreaks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const paragraph = result.document.nodes[0];
    expect(paragraph.type).toBe('paragraph');
    expect((paragraph.children ?? []).map((node) => [node.type, node.value, node.range])).toEqual([
      ['text', 'first', { start: 0, end: 5 }],
      ['break', undefined, { start: 5, end: 6 }],
      ['text', 'second', { start: 6, end: 12 }],
      ['break', undefined, { start: 12, end: 13 }],
      ['text', 'third', { start: 13, end: 18 }],
    ]);
    expect(result.document.source).toBe(source);
    for (const node of paragraph.children ?? []) {
      if (node.type === 'text') {
        expect(source.slice(node.range.start, node.range.end)).toBe(node.value);
      }
    }
  });

  it('keeps CRLF offsets aligned without normalizing the source', () => {
    const crlf = 'first\r\nsecond';
    const result = compileLocal(crlf, { markdownBreaks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.source).toBe(crlf);
    const children = result.document.nodes[0].children ?? [];
    expect(children.map((node) => node.type)).toEqual(['text', 'break', 'text']);
    expect(children[0].range).toEqual({ start: 0, end: 5 });
    expect(children[1].range).toEqual({ start: 5, end: 7 });
    expect(children[2].range).toEqual({ start: 7, end: 13 });
    expect(children[0].value).toBe('first');
    expect(children[2].value).toBe('second');
  });

  it('does not duplicate an existing hard break', () => {
    const mixed = 'first\nsecond  \nthird';
    const result = compileLocal(mixed, { markdownBreaks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const children = result.document.nodes[0].children ?? [];
    expect(children.filter((node) => node.type === 'break')).toHaveLength(2);
    expect(children.map((node) => node.type)).toEqual(['text', 'break', 'text', 'break', 'text']);
    expect(children.filter((node) => node.type === 'text').map((node) => node.value))
      .toEqual(['first', 'second', 'third']);
  });

  it('keeps blockquote markers out of the split text ranges', () => {
    const blockquote = '> first\n> second';
    const result = compileLocal(blockquote, { markdownBreaks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const texts = flatten(result.document.nodes).filter((node) => node.type === 'text');
    expect(texts.map((node) => node.value)).toEqual(['first', 'second']);
    for (const text of texts) {
      expect(blockquote.slice(text.range.start, text.range.end)).toBe(text.value);
    }
  });

  it('leaves literal <br>, code, formulas and native HTML content untouched', () => {
    const html = '<pre>a\nb</pre>';
    const result = compileLocal(
      `a<br>b\n\n\`code\nline\`\n\n${html}\n\n$$x +\ny$$\n\nInline $x$`,
      { markdownBreaks: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodes = flatten(result.document.nodes);
    expect(nodes.filter((node) => node.type === 'break')).toHaveLength(1);
    expect(nodes.filter((node) => node.type === 'inlineCode')).toHaveLength(1);
    expect(nodes.filter((node) => node.type === 'code').map((node) => node.value)).toEqual(['a\nb']);
    expect(nodes.filter((node) => node.type === 'math').map((node) => node.value)).toEqual(['x +\ny']);
    expect(nodes.filter((node) => node.type === 'inlineMath').map((node) => node.value)).toEqual(['x']);
  });

  it.each(['yes', 1, 0, null, {}])('rejects a non-boolean option value: %j', (value) => {
    const options = { markdownBreaks: value } as unknown as LocalCompileOptions;
    const result = compileLocal('a\nb', options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([expect.objectContaining({
      code: 'local.options.invalid',
      messageKey: 'local.options.invalid.markdown-breaks',
      message: 'Compile option markdownBreaks must be a boolean.',
    })]);
    expect(parseLocal('a\nb', options).nodes).toEqual([]);
  });

  it('changes the canonical options key so caches and schedulers recompile', () => {
    const off = localCompileOptionsKey(undefined);
    const explicitOff = localCompileOptionsKey({ markdownBreaks: false });
    const on = localCompileOptionsKey({ markdownBreaks: true });
    const invalid = localCompileOptionsKey({ markdownBreaks: 'yes' } as unknown as LocalCompileOptions);
    expect(off).not.toBe(on);
    expect(explicitOff).not.toBe(on);
    expect(invalid).not.toBe(off);
    expect(invalid).not.toBe(on);
    expect(localCompileOptionsKey({ markdownBreaks: true })).toBe(on);
  });

  it('rejects an unknown source phase and keeps phases out of the option identity', () => {
    expect(compileLocal('hello', { sourcePhase: 'streaming' }).ok).toBe(true);
    expect(compileLocal('hello', { sourcePhase: 'final' }).ok).toBe(true);
    for (const value of ['partial', '', null, 1, true]) {
      const options = { sourcePhase: value } as unknown as LocalCompileOptions;
      const result = compileLocal('hello', options);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([expect.objectContaining({
        code: 'local.options.invalid',
        messageKey: 'local.options.invalid.source-phase',
      })]);
      expect(parseLocal('hello', options).nodes).toEqual([]);
    }
    const legacy = localCompileOptionsKey(undefined);
    expect(localCompileOptionsKey({ sourcePhase: 'streaming' })).toBe(legacy);
    expect(localCompileOptionsKey({ sourcePhase: 'final' })).toBe(legacy);
  });

  it('charges the split nodes against the syntax-node budget', () => {
    const result = compileLocal('a\nb', { markdownBreaks: true, limits: { maxSyntaxNodes: 3 } });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.budget' }));
  });
});

describe('embedded Wasm bootstrap', () => {
  const nativeDecoder = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  const useTypedDecoder = (value?: (base64: string) => Uint8Array) => {
    Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, value });
  };
  const loadBackend = () => import('../src/local/compilation/backend');

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (nativeDecoder) Object.defineProperty(Uint8Array, 'fromBase64', nativeDecoder);
    else Reflect.deleteProperty(Uint8Array, 'fromBase64');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('uses the native typed-array decoder when available', async () => {
    const { compilerModule } = await loadBackend();
    const decode = vi.fn((text: string) => Uint8Array.from(Buffer.from(text, 'base64')));
    useTypedDecoder(decode);
    expect(compilerModule({ backend: 'v2' })).toBeNull();
    expect(decode).not.toHaveBeenCalled();
    const module = compilerModule();
    expect(module).toBeInstanceOf(WebAssembly.Module);
    expect(compilerModule()).toBe(module);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('uses Node Buffer when the typed-array decoder is absent', async () => {
    const { compilerModule } = await loadBackend();
    useTypedDecoder();
    const atob = vi.spyOn(globalThis, 'atob').mockImplementation(() => { throw new Error('Unexpected text decode'); });
    expect(compilerModule()).toBeInstanceOf(WebAssembly.Module);
    expect(atob).not.toHaveBeenCalled();
  });

  it('keeps the atob route for hosts without either native decoder', async () => {
    const { compilerModule } = await loadBackend();
    useTypedDecoder();
    const atob = vi.spyOn(globalThis, 'atob');
    vi.stubGlobal('Buffer', undefined);
    expect(compilerModule()).toBeInstanceOf(WebAssembly.Module);
    expect(atob).toHaveBeenCalledTimes(1);
  });
});
