import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createRMD, defineReactComponentPackage } from '../src/lite';
import { createRMDCompiler } from '../src/lite-compiler';
import { startRMDWorker } from '../src/lite-worker';
import { renderLocalStaticDocument } from '../src/lite-server';
import { mountAll, type ConfiguredHost } from '../src/standalone/host';
import type { LocalCompileWorkerScope } from '../src/compiler/transport/worker-handler-core';
import type { LocalCompileResult } from '../src/local/types';
import { math } from '../src/plugins/math';
import { highlight } from '../src/plugins/highlight';
import { html } from '../src/plugins/html';
import { planner } from '../src/plugins/planner';
import { gfm } from '../src/plugins/gfm';
import { compilerV3 } from '../src/plugins/compiler-v3';
import { compilerV3WithModule } from '../src/plugins/compiler-v3-external';
import { compileLocal } from '../src/local/compilation/compiler';
import { createReactHost } from '../src/react/package';
import controls from '../src/components/packs/controls';
import layout from '../src/components/packs/layout';
import data from '../src/components/packs/data';
import visuals from '../src/components/packs/visuals';
import standard from '../src/components/plugins/standard';
import network from '../src/components/plugins/network';
import { minimalReactPresetPackage } from '../src/components/minimal-preset';

const slider = '<slider label="Count" bind="n" initial="2">';
const note = defineReactComponentPackage({
  id: 'demo/note', name: 'note', version: '1.0.0',
  capabilities: { interactive: true, static: true, ssr: true, offline: true },
  css: '.note { color: teal }',
  render: () => <strong className="note">From plugin</strong>,
});

describe('RMD Lite', () => {
  it('renders a Worker snapshot with the installed components and view services', async () => {
    const host = createRMD({ plugins: [note, gfm, math] });
    const replies: LocalCompileResult[] = [];
    const scope: LocalCompileWorkerScope = {
      onmessage: null,
      postMessage(frame) {
        if (frame.ok && 'result' in frame) replies.push(structuredClone(frame.result));
      },
    };
    const worker = startRMDWorker(scope, { plugins: [gfm, math] });
    try {
      scope.onmessage!({ data: {
        id: 1, source: '<note>\n\n~~old~~ $x$', options: structuredClone(host.compileOptions),
        includeAuthorAnalysis: true,
      } });
      const result = replies[0];
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const { document } = result;
      const runtime = host.createRuntime(document);
      try {
        const markup = renderToStaticMarkup(<host.DocumentView document={document} runtime={runtime} />);
        expect(markup).toContain('From plugin');
        expect(markup).toContain('<del>');
        expect(markup).toContain('data-local-math="katex"');
        const ssr = await renderLocalStaticDocument({
          document, runtime, reactConfig: host.reactConfig, resources: host.resources, views: {},
        });
        expect(ssr).toMatchObject({ ok: true, markup: expect.stringContaining('data-local-math="fallback"') });
      } finally { runtime.dispose(); }
    } finally { worker.dispose(); }
  });

  it('distinguishes a real SSR placeholder from text quoting its class', async () => {
    const marker = defineReactComponentPackage({
      id: 'test/marker', name: 'marker', version: '1.0.0',
      capabilities: { interactive: true, static: true, ssr: true, offline: true },
      render: () => <span className="local-sdk-unavailable" data-local-host-component="marker" />,
    });
    const host = createRMD({ plugins: [marker] });
    for (const [source, valid] of [['The class is `local-sdk-unavailable`.', true], ['<marker>', false]] as const) {
      const compiled = host.compile(source);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) continue;
      const runtime = host.createRuntime(compiled.document);
      try {
        const output = await renderLocalStaticDocument({ document: compiled.document, runtime,
          reactConfig: host.reactConfig, views: host.views, resources: host.resources });
        expect(output.ok).toBe(valid);
        if (!valid) expect(output.diagnostics).toContainEqual(expect.objectContaining({ code: 'local.extension.ssr-render' }));
      } finally { runtime.dispose(); }
    }
  });

  it('keeps existing display-only math plugins valid without implicitly granting plot semantics', () => {
    const { plotMath: _plot, ...displayOnly } = math;
    const host = createRMD({ plugins: [displayOnly] });
    expect(host.views.math?.plotMath).toBeUndefined();
    expect(renderToStaticMarkup(<host.Document source="$x$" />)).toContain('data-local-math="katex"');
  });

  it('requires math for plot semantics in both normal and recovery compilation', () => {
    const source = '<plot min="-6" max="6" label="Curve">\n$$ y = x^2 $$\n</plot>';
    for (const strict of [true, false]) {
      const plain = createRMD({ plugins: [standard] }).compile(source, { strict });
      expect(plain.diagnostics.map(item => item.code)).toContain('local.capability.plot');
      const enabled = createRMD({ plugins: [standard, math] }).compile(source, { strict });
      expect(enabled).toMatchObject({ ok: true, diagnostics: [] });
    }
  });

  it('starts empty alongside Standard and preserves the kernel language', () => {
    const lite = createRMD();
    expect(lite.config.registry).toEqual([]);
    expect(lite.config.presets).toEqual([]);
    expect(lite.reactConfig.implementations).toEqual([]);
    expect(lite.resources).toEqual([]);
    const source = '<const name="base" value="{{ 2 }}">\n\n# Result {{ base + 3 }}';
    const html = renderToStaticMarkup(<lite.Document source={source} />);
    expect(html).toContain('<h1');
    expect(html).toContain('5');
    expect(lite.compile(slider).ok).toBe(false);
    expect(compileLocal(slider).ok).toBe(true);
    expect(lite.compile(slider).ok).toBe(false);
  });

  it('binds packages and individual implementations to the same registry as the renderer', () => {
    const plugins = [note];
    const lite = createRMD({ plugins });
    plugins.length = 0;
    expect(lite.config.registry.map(def => def.name)).toEqual(['note']);
    expect(lite.css).toContain('color: teal');
    expect(lite.compile('<note>').ok).toBe(true);
    expect(renderToStaticMarkup(<lite.Document source="<note>" mode="static" />)).toContain('From plugin');
    const raw = createRMD({ plugins: note.components, resources: note.resources });
    expect(raw.config.key).toBe(lite.config.key);
    expect(() => createRMD({ plugins: [note, note] })).toThrow();
    expect(() => lite.compile(slider, { ...createReactHost().compileOptions, strict: true })).toThrow(/plugins/);
  });

  it('assembles the complete Standard registry from the four public groups', () => {
    const baseline = createReactHost();
    const all = createRMD({ plugins: [standard] });
    const grouped = createRMD({ plugins: [controls, layout, data, visuals] });
    expect(all.config.key).toBe(baseline.config.key);
    expect(all.config.registry).toEqual(baseline.config.registry);
    expect(grouped.config.registry).toHaveLength(baseline.config.registry.length);
    for (const view of baseline.reactConfig.implementations) {
      const selected = grouped.reactConfig.implementations.find(item => item.definition.id === view.definition.id);
      expect(selected?.render).toBe(view.render);
      expect({ ...selected?.definition, styles: undefined }).toEqual({ ...view.definition, styles: undefined });
    }
    expect(all.compile(slider)).toMatchObject({ ok: true, document: { componentConfigKey: baseline.config.key } });
    expect(() => createRMD({ plugins: [visuals] })).toThrow(/default-data/);
    expect(createRMD({ plugins: [network] }).config.registry.map(def => def.name)).toEqual(['submit-button']);
    expect(createRMD({ plugins: [minimalReactPresetPackage] }).config.registry).toHaveLength(19);
  });

  it.each(['v2', 'auto'] as const)('isolates sessions and snapshots on %s', backend => {
    const app = createRMD({ plugins: [controls, note] });
    const session = app.createSession({ backend });
    try {
      const result = session.compile(slider);
      expect(result.ok).toBe(true);
      expect(session.compile(slider)).toEqual(result);
      expect(session.stats.mode).toBe('cached');
      const next = slider + '\n\n<note>\n\nValue {{ n + 1 }}';
      expect(session.compile(next)).toEqual(app.compile(next, {}, { backend }));
      const html = renderToStaticMarkup(<app.Document source={next} compilerBackend={backend} />);
      expect(html).toContain('From plugin');
      expect(html).toContain('3');
      expect(session.compile('<card>Missing</card>')).toMatchObject({
        diagnostics: [{ code: 'local.component.unknown' }],
        document: { usedComponents: [], nodes: [{ type: 'fallback' }] },
      });
      expect(session.compile('<note', undefined, 'streaming').ok).toBe(true);
      expect(session.compile(slider, undefined, 'final').ok).toBe(true);
    } finally {
      session.dispose();
    }
    expect(() => session.compile(slider)).toThrow(/disposed/);
  });
});

describe('Lite engine plugins', () => {
  const table = '| A | B |\n| --- | --- |\n| x | y |';
  const rich = [math, html, highlight, planner, gfm, compilerV3] as const;
  const code = '```js\nconst answer = "<script>";\n```';

  it('snapshots capabilities per host and rejects ambiguous installations', () => {
    const plugins = [highlight];
    const app = createRMD({ plugins });
    plugins.length = 0;
    const bare = createRMD();
    const plain = renderToStaticMarkup(<bare.Document source={code} />);
    expect(plain).toContain('&lt;script&gt;');
    expect(plain).not.toContain('hljs-keyword');
    expect(renderToStaticMarkup(<app.Document source={code} />)).toContain('hljs-keyword');
    expect(() => createRMD({ plugins: [math, math] })).toThrow(/Duplicate.*math/);
    expect(() => createRMD({ plugins: [compilerV3, compilerV3WithModule(null)] })).toThrow(/Duplicate/);
    expect(() => createRMD({ plugins: [{ engine: 'math' } as typeof math] })).toThrow(/Invalid/);
  });

  it('couples math inspection to typesetting and keeps literal formulas readable', () => {
    const plain = createRMD();
    const typeset = createRMD({ plugins: [math] });
    const invalid = '$\\unknowncommand$';
    expect(plain.compile(invalid).diagnostics).toEqual([]);
    expect(typeset.compile(invalid).diagnostics).toContainEqual(expect.objectContaining({
      code: 'local.math.display', range: { start: 1, end: invalid.length - 1 },
    }));
    expect(renderToStaticMarkup(<plain.Document source="$x^2$" />)).toContain('data-local-math="fallback"');
    expect(renderToStaticMarkup(<typeset.Document source="$x^2$" />)).toContain('data-local-math="katex"');
    expect(renderToStaticMarkup(<plain.Document source="{{ 2 + 3 }}" />)).toContain('5');
  });

  it.each(['v2', 'v3'] as const)('keeps optional syntax isolated in edits and recovery on %s', backend => {
    const plugins = backend === 'v2' ? [] : [compilerV3];
    const bare = createRMD({ plugins });
    const enabled = createRMD({ plugins: [...plugins, gfm, html] });
    const session = bare.createSession();
    try {
      for (const [source, marker] of [
        [table, '<table'], [table + '\n\n~~gone~~', '<del>'], ['- [x] done', 'type="checkbox"'],
        ['<div>raw</div>', '<div><p>'], ['Text <mark>raw</mark>', '<mark>'],
      ]) {
        const edited = session.compile(source);
        expect(edited).toEqual(bare.compile(source));
        expect(session.stats.backend).toBe(backend);
        const literal = renderToStaticMarkup(<bare.Document source={source} />);
        expect(literal).not.toContain(marker);
        expect(renderToStaticMarkup(<enabled.Document source={source} />)).toContain(marker);
      }
      for (const strict of [true, false]) {
        expect(session.compile(table, { strict }, 'final')).toMatchObject({ document: { nodes: [{ type: 'paragraph' }] } });
        expect(enabled.compile(table, { strict })).toMatchObject({ document: { nodes: [{ type: 'table' }] } });
      }
      expect(session.compile('Text <mark>', undefined, 'streaming').ok).toBe(true);
      expect(session.compile('Text <mark>raw</mark>', undefined, 'final').diagnostics[0]?.code).toBe('local.html.fallback');
    } finally {
      session.dispose();
    }
  });

  it('enforces HTML grants independently of the installed parser', () => {
    const source = '<dl><dt>Term</dt><dd>Definition</dd></dl>';
    const app = createRMD({ plugins: [html] });
    const bare = createRMD();
    const allow = { enableExtendedHtml: true };
    expect(renderToStaticMarkup(<bare.Document source={source} compileOptions={allow} />)).toContain('&lt;dl&gt;');
    expect(renderToStaticMarkup(<app.Document source={source} compileOptions={allow} />)).toContain('data-extended-html="direct"');
    expect(renderToStaticMarkup(<app.Document source={source} compileOptions={allow}
      capabilityGrants={{ enableExtendedHtml: false }} />)).toContain('&lt;dl&gt;');
  });

  it('uses the same compiler in the React-free entry and matches Standard with all plugins', () => {
    const app = createRMD({ plugins: [standard, ...rich] });
    const compiler = createRMDCompiler({ config: app.config, plugins: [math, html, gfm, planner, compilerV3] });
    for (const source of [slider, table, 'Hello ~~world~~ $x^2$', 'A <mark>word</mark>']) {
      const result = app.compile(source);
      expect(compiler.compile(source)).toEqual(result);
      expect(result).toEqual(compileLocal(source));
    }
    const fallback = createRMDCompiler({ plugins: [compilerV3WithModule(null)] }).createSession();
    try {
      expect(fallback.compile('hello').ok).toBe(true);
      expect(fallback.stats).toMatchObject({ backend: 'v2', fallbackReason: 'wasm-load' });
    } finally {
      fallback.dispose();
    }
  });

  it('rejects view-only highlight plugins in compiler and worker entries at runtime', () => {
    const scope: LocalCompileWorkerScope = { onmessage: null, postMessage() {} };
    expect(() => createRMDCompiler({ plugins: [highlight as any] })).toThrow(TypeError);
    expect(() => startRMDWorker(scope, { plugins: [highlight as any] })).toThrow(TypeError);
  });

  it('rejects invalid host inputs in lite standalone mountAll', () => {
    const app = createRMD();
    expect(() => mountAll(undefined, undefined as unknown as ConfiguredHost)).toThrow(TypeError);
    expect(() => mountAll(undefined, null as unknown as ConfiguredHost)).toThrow(TypeError);
    expect(() => mountAll(undefined, {} as ConfiguredHost)).toThrow(TypeError);
    expect(() => mountAll(undefined, { reactConfig: app.reactConfig } as ConfiguredHost)).toThrow(TypeError);
    expect(() => mountAll(undefined, { reactConfig: app.reactConfig, views: null as unknown as ConfiguredHost['views'] })).toThrow(TypeError);
  });
});
