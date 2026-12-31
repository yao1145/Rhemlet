import { createElement } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  compileLocal,
  createLocalCompileSession,
  createLocalRuntime,
  createLocalStateFile,
  createShareableHtml,
  readLocalPrecompiled,
  serializeLocalPrecompiled,
  startLocalCompileWorker,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalCompileResponse,
  type LocalCompileWorkerScope,
  type LocalNode,
} from '../src';
import { captureLocalMacroState, LOCAL_STATE_FORMAT, serializeLocalState } from '../src/local/runtime/state';
import { restoreLocalRuntimeValues } from '../src/local/runtime/runtime';
import { portableCompileOptions } from '../src/local/configuration/portable-options';
import { analyzeLocalSource } from '../src/local/source/authoring';
import { sanitizeLocalHtmlDocument } from '../src/local/html/html';
import {
  EXPORT_ASSETS_PROTOCOL,
  listExportAssets,
  readExportAsset,
  resolveExportAsset,
  type ExportAssetId,
} from '../src/export-assets/index';
import { escapeInlineScript, inspectShareableExport, resolveLocalStateBaseline, serializeForScript } from '../src/shareable';
import { createLocalShareableHtml } from '../src/export';
import { findUnavailableExtensionMarkup, unavailableExtensionMessage } from '../src/export/render-markup';
import { prepareLocalPrintHtml, waitForLocalPrintImages } from '../src/export/print-document';
import { checkLocalPdfSupport, renderLocalPdf, type LocalPlaywrightApi } from '../src/pdf';
import { RhemletMountError } from '../src/standalone/diagnostics';
import { parseMountPayload } from '../src/standalone/payload';
import { prepareStandaloneDocument } from '../src/standalone/prepare';
import { buildLocalStandaloneScript } from '../src/build/vite';
import { OFFLINE_IR_PIN, sealOfflineIr } from '../src/precompiled';
import { applyLocalResultPatch } from '../src/compiler/transport/compile-patch';
import type { LocalCompilePatchResponse } from '../src/compiler/transport/worker';
import {
  LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
  LOCAL_COMPONENT_STATE_FORMAT,
} from '../src/runtime-services/component-state';
import { componentStateKey, localSourceDigest } from '../src/runtime-services/identity';
import { LocalDocumentView } from '../src/react';
import { LocalReactiveDocument } from '../src/react/rendering/document/LocalDocumentView';
import { indexProgressiveRoots } from '../src/react/rendering/document/progressive-index';
import { renderLocalStaticDocument } from '../src/react/server';
import { createLocalConfig } from '../src/sdk/config';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const RECOVERED_SOURCE = '<card>\n正文\n\n## 后续\n\n后文 **粗体**';
const SHAREABLE_SOURCE = [
  '<panel title="Settings">',
  '<slider bind="people" label="People" initial="2" min="1" max="20">',
  '</panel>',
  '',
  'There are {{ people }} people.',
].join('\n');

function compileResult(source: string, options?: LocalCompileOptions) {
  const result = compileLocal(source, options);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('; '));
  return result;
}

function compileDocument(source: string, options?: LocalCompileOptions) {
  return compileResult(source, options).document;
}

function findComponent(nodes: LocalNode[], name: string): LocalNode {
  for (const node of nodes) {
    if (node.type === 'component' && node.name === name) return node;
    const found = findComponent(node.children ?? [], name);
    if (found) return found;
  }
  throw new Error(`Missing component ${name}`);
}

function shareableFixture() {
  const document = compileDocument(SHAREABLE_SOURCE);
  const runtime = createLocalRuntime(document);
  runtime.set(findComponent(document.nodes, 'slider'), 7);
  const file = createLocalStateFile(document, runtime.snapshot().state, { name: 'test', version: '1.0.0' });
  return { document, runtime, file };
}

function stateFixture() {
  const { document, runtime, file } = shareableFixture();
  runtime.dispose();
  return { document, file };
}

/* ------------------------------------------------------------------ */
/* Export asset manifest                                              */
/* ------------------------------------------------------------------ */

describe('adaptive offline and simplified export planning', () => {
  const plan = (source: string, compileOptions?: LocalCompileOptions) =>
    inspectShareableExport({ source, compiled: compileLocal(source, compileOptions), compileOptions });
  it('keeps built-in controls on basic playback; pure prose and static math need no runtime', () => {
    expect(plan('# Title\n\nHello')).toMatchObject({ assembly: 'static', hasMath: false });
    expect(plan('# Title\n\n$x^2$')).toMatchObject({ assembly: 'static', hasMath: true });
    expect(plan(SHAREABLE_SOURCE)).toMatchObject({ assembly: 'basic', hasMath: false });
    expect(plan(SHAREABLE_SOURCE + '\n\n$x^2$')).toMatchObject({ assembly: 'basic', hasMath: true });
  });
  it('fails closed for rich components, syntax highlighting, macros, grants, hosts and unrecognized IR', () => {
    for (const source of ['```ts\nconst x = 1;\n```',
      '<diagram>\n<node id="a" label="A">\na\n</node>\n</diagram>',
      '<macro name="greeting">\nHello\n</macro>\n\n<use macro="greeting">']) {
      expect(plan(source).assembly).toBe('standard');
    }
    expect(plan('Hello', { enableJavaScript: true }).assembly).toBe('standard');
    const compiled = compileResult('Hello');
    expect(inspectShareableExport({ compiled, source: 'Hello', restoration: {} }).assembly).toBe('standard');
    expect(inspectShareableExport({ compiled, source: 'Different' }).assembly).toBe('standard');
    expect(inspectShareableExport({ compiled: { ...compiled, document: { ...compiled.document,
      nodes: [{ id:'unknown', type:'future-node', range:{ start:0, end:5 } }] } }, source: 'Hello' }).assembly).toBe('standard');
  });
  it('gives hosts a typed full-runtime retry signal and does not replace custom notices', () => {
    const compiled = compileResult('# Note');
    const base = { title:'Note', source:'# Note', compiled, state:createLocalStateFile(compiled.document, {}),
      staticMarkup:'<h1>Note</h1>', css:'body{}', profile:'simplify' as const };
    expect(() => createShareableHtml(base)).toThrow(expect.objectContaining({ code:'RHEMLET_FULL_RUNTIME_REQUIRED' }));
    const selection = vi.fn();
    const html = createShareableHtml({ ...base, notices:'User supplied notice', onProfileResolved:selection,
      simplifyAssets: { runtimeScript:'', css:'body{color:red}' } });
    expect(selection).toHaveBeenCalledWith(expect.objectContaining({ assembly:'static', requiresNetwork:false }));
    expect(html).toContain('User supplied notice');
    expect(html).toContain('body{color:red}');
    expect(html).not.toMatch(/<script|<link rel="stylesheet"/);
  });
});

describe('export asset manifest', () => {
  it('publishes one frozen, versioned manifest', () => {
    const manifest = listExportAssets();
    expect(manifest.protocol).toBe(EXPORT_ASSETS_PROTOCOL);
    expect(manifest.protocol).toBe('rhemlet-export-assets/v1');
    expect(listExportAssets()).toBe(manifest);
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.assets)).toBe(true);
    expect(manifest.assets.every(asset => Object.isFrozen(asset))).toBe(true);
    expect(manifest.assets.map(asset => asset.id)).toEqual([
      'base-css',
      'print-css',
      'notices',
      'package-json',
      'runtime', 'simplify-runtime', 'adaptive-notices', 'offline-math-css', 'core-css',
    ]);
  });

  it('maps every id to a public specifier that resolves to a file URL', () => {
    for (const asset of listExportAssets().assets) {
      expect(asset.specifier.startsWith('@rhemlet/engine/')).toBe(true);
      const url = resolveExportAsset(asset.id);
      expect(url).toBeInstanceOf(URL);
      expect(url.protocol).toBe('file:');
    }
  });

  it('reads the notices file without a built dist', () => {
    expect(readExportAsset('notices')).toContain('Third-party notices');
  });

  it('rejects unknown ids with a TypeError', () => {
    expect(() => resolveExportAsset('missing' as ExportAssetId)).toThrow(TypeError);
    expect(() => readExportAsset('missing' as ExportAssetId)).toThrow(/Unknown rhemlet export asset: missing/);
  });
});

/* ------------------------------------------------------------------ */
/* Shareable HTML envelope                                            */
/* ------------------------------------------------------------------ */

describe('shareable HTML envelope', () => {
  it('keeps a range ordered when resetting an exported macro with a private endpoint', () => {
    const source = [
      '<!-- rhemlet: v1 + macros -->',
      '<macro name="interval" outputs="lo">',
      '<panel title="Range">',
      '<range-slider label="Interval" min="0" max="10" bind-start="lo" initial-start="1" initial-end="3">',
      '</panel>',
      '</macro>',
      '<use macro="interval" bind-lo="lo">',
      '<number label="Unrelated" bind="count" min="0" max="10" initial="1">',
    ].join('\n');
    const document = compileDocument(source);
    const runtime = createLocalRuntime(document);
    try {
      const range = findComponent(document.nodes, 'range-slider');
      expect(runtime.setMany(range, { start: 7, end: 9 })).toEqual([]);
      expect(runtime.setParameter('count', 5)).toEqual([]);
      const state = createLocalStateFile(document, runtime.snapshot().state);
      const macroState = captureLocalMacroState(runtime);
      runtime.reset(document.nodes[0]);
      expect([runtime.get(range, 'start'), runtime.get(range, 'end')]).toEqual([1, 3]);

      const prepared = prepareStandaloneDocument(source, state, undefined, undefined, undefined, false, macroState);
      const restored = createLocalRuntime(prepared.document);
      try {
        const restoredRange = findComponent(prepared.document.nodes, 'range-slider');
        expect(restoreLocalRuntimeValues(restored, prepared.restoredValues!)).toEqual([]);
        expect([restored.get(restoredRange, 'start'), restored.get(restoredRange, 'end')]).toEqual([7, 9]);
        restored.reset(prepared.document.nodes[0]);
        expect([restored.get(restoredRange, 'start'), restored.get(restoredRange, 'end')]).toEqual([1, 3]);
        restored.reset(prepared.document.nodes[1]);
        expect(restored.getParameter('count')).toBe(5);
      } finally {
        restored.dispose();
      }
    } finally {
      runtime.dispose();
    }
  });

  it('carries exact macro state only in interactive HTML and preserves private reset defaults', () => {
    const source = [
      '<!-- rhemlet: v1 + macros -->',
      '<macro name="counter">',
      '<panel>',
      '<number bind="count" label="Count" initial="1">',
      '</panel>',
      '</macro>',
      '<use macro="counter">',
    ].join('\n');
    const document = compileDocument(source);
    const runtime = createLocalRuntime(document);
    try {
      expect(runtime.set(findComponent(document.nodes, 'number'), 5)).toEqual([]);
      const state = createLocalStateFile(document, runtime.snapshot().state);
      const macroState = captureLocalMacroState(runtime);
      const options = { title: 'Counter', source, state, macroState, staticMarkup: '<p>Counter</p>', css: 'body{}' };
      const html = createShareableHtml({ ...options, mode: 'interactive', runtimeScript: 'void 0;' });
      const payload = parseMountPayload(JSON.parse(html.match(/application\/rhemlet\+json"[^>]*>([^<]+)/)![1]));
      expect(payload).toMatchObject({ ok: true, payload: { macroState, hydrate: true } });
      if (!payload.ok) throw new Error(JSON.stringify(payload.diagnostics));
      const prepared = prepareStandaloneDocument(
        source, state, undefined, payload.payload.compileOptions, undefined, false, payload.payload.macroState,
      );
      const restored = createLocalRuntime(prepared.document);
      try {
        const control = findComponent(prepared.document.nodes, 'number');
        expect(restored.get(control)).toBe(1);
        expect(restoreLocalRuntimeValues(restored, prepared.restoredValues!)).toEqual([]);
        expect(restored.get(control)).toBe(5);
        restored.reset(prepared.document.nodes[0]);
        expect(restored.get(control)).toBe(1);
      } finally {
        restored.dispose();
      }
      expect(createShareableHtml({ ...options, mode: 'static' })).not.toContain(macroState.sourceDigest);
      expect(() => createShareableHtml({
        ...options, macroState: { ...macroState, sourceDigest: 'sha256:' + '0'.repeat(64) },
        mode: 'interactive', runtimeScript: 'void 0;',
      })).toThrow(/different source/);
    } finally {
      runtime.dispose();
    }
  });

  it('produces static HTML without scripts and records generator/state metadata', () => {
    const { runtime, file } = shareableFixture();
    try {
      const html = createShareableHtml({
        title: 'A <title> & "quotes"',
        source: runtime.document.source,
        state: file,
        staticMarkup: '<article class="md-document"><p>There are 7 people.</p></article>',
        css: '.md-document { color: black; }',
        mode: 'static',
        generator: { name: '@rhemlet/engine', version: '0.4.0' },
        notices: 'MIT <third-party>',
      });
      expect(html).toContain('<!doctype html>');
      expect(html).toContain('There are 7 people.');
      expect(html).toContain('rhemlet-html/v1');
      expect(html).toContain('content="static"');
      expect(html).toContain('v1');
      expect(html).toContain('@rhemlet/engine 0.4.0');
      expect(html).toContain('<title>A &lt;title&gt; &amp; "quotes"</title>');
      expect(html).toContain('default-src &#39;none&#39;');
      expect(html).toContain('img-src data:');
      expect(html).not.toContain('connect-src');
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('application/rhemlet+json');
      expect(html).toContain('&lt;third-party&gt;');
    } finally {
      runtime.dispose();
    }
  });

  it('escapes JSON, runtime and notices so script elements cannot be terminated', () => {
    const { runtime } = shareableFixture();
    try {
      const marker = '</script><script>alert("x")</script>\u2028';
      const html = createShareableHtml({
        title: 'Share',
        source: `${runtime.document.source}\n${marker}`,
        state: createLocalStateFile(
          { ...runtime.document, source: `${runtime.document.source}\n${marker}` },
          runtime.snapshot().state,
        ),
        staticMarkup: '<article class="md-document"></article>',
        css: 'body { color: black; }',
        mode: 'interactive',
        runtimeScript: `globalThis.x = "</script><script>alert(1)</script>";`,
        notices: '</template><script>alert(2)</script>',
      });
      expect((html.match(/<\/script>/g) ?? []).length).toBe(2);
      expect(html).toContain('\\u003c/script');
      expect(html).toContain('\\u2028');
      expect(html).not.toContain('</template><script>alert(2)</script>');
      expect(html).toContain('application/rhemlet+json');
    } finally {
      runtime.dispose();
    }
  });

  it('compresses large standalone runtimes losslessly and deterministically without changing the export policy', () => {
    const { runtime, file } = shareableFixture();
    try {
      const runtimeScript = `globalThis.marker = "</script>汉字😀";
/*${'same content '.repeat(40000)}*/`;
      const options = {
        title: 'Compressed', source: runtime.document.source, state: file,
        staticMarkup: '<article>Visible before hydration.</article>', css: 'body{}',
        mode: 'interactive' as const, runtimeScript, notices: 'Original notice <kept>',
      };
      const html = createShareableHtml(options);
      const payload = html.match(/<script type="application\/rhemlet\+gzip" data-rhemlet-runtime>([A-Za-z0-9+/=]+)<\/script>/)?.[1];
      expect(payload).toBeDefined();
      expect(gunzipSync(Buffer.from(payload!, 'base64')).toString('utf8')).toBe(runtimeScript);
      expect(html).toBe(createShareableHtml(options));
      expect(html).toContain('Visible before hydration.');
      expect(html).toContain('Original notice &lt;kept&gt;');
      expect(html).toContain('MIT License');
      expect(html).not.toContain('globalThis.marker =');
      expect(html).not.toContain('unsafe-eval');
      const plain = createShareableHtml({ ...options, runtimeEncoding: 'plain' });
      expect(plain).not.toContain('application/rhemlet+gzip');
      expect(plain).toContain('globalThis.marker =');
      expect(html.length).toBeLessThan(plain.length / 4);
      const staticHtml = createShareableHtml({ ...options, mode: 'static' });
      expect(staticHtml).not.toMatch(/<script\b/i);
    } finally { runtime.dispose(); }
  });

  it('embeds only verified raster data URLs in the auto-mount payload', () => {
    const { runtime, file } = shareableFixture();
    try {
      const html = createShareableHtml({
        title: 'Share',
        source: runtime.document.source,
        state: file,
        staticMarkup: '<article class="md-document"></article>',
        css: 'body{}',
        mode: 'interactive',
        runtimeScript: 'globalThis.mounted = true;',
        images: { 'images/chart.png': 'data:image/png;base64,AAAA' },
      });
      expect(html).toContain('"images":{"images/chart.png":"data:image/png;base64,AAAA"}');
      expect(html).toContain('rhemlet-image-count" content="1"');
      expect(() => createShareableHtml({
        title: 'Share',
        source: runtime.document.source,
        state: file,
        staticMarkup: '<article class="md-document"></article>',
        css: 'body{}',
        mode: 'interactive',
        runtimeScript: 'globalThis.mounted = true;',
        images: { 'images/chart.png': 'javascript:alert(1)' },
      })).toThrow(/base64 PNG/);
    } finally {
      runtime.dispose();
    }
  });

  it('embeds document identity and a validated component state sidecar', () => {
    const { runtime, file } = shareableFixture();
    const key = 'doc:doc:state:demo';
    const componentState = {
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
    const base = {
      title: 'Share',
      source: runtime.document.source,
      state: file,
      staticMarkup: '<article class="md-document"></article>',
      css: 'body{}',
      mode: 'interactive' as const,
      runtimeScript: 'globalThis.mounted = true;',
    };
    try {
      const html = createShareableHtml({ ...base, documentId: 'doc', randomSeed: 7, componentState });
      expect(html).toContain('"documentId":"doc"');
      expect(html).toContain('"randomSeed":7');
      expect(html).toContain('"componentState":{"format":"rhemlet-component-state-document/v1"');
      expect(() => createShareableHtml({ ...base, documentId: 'bad\u0000id' })).toThrow(/documentId/);
      expect(() => createShareableHtml({ ...base, randomSeed: -1 })).toThrow(/randomSeed/);
      expect(() => createShareableHtml({ ...base, componentState: { format: 'nope', records: {} } as never }))
        .toThrow(/invalid component state/);
    } finally {
      runtime.dispose();
    }
  });

  it('rejects state files from another source and missing interactive runtime code', () => {
    const { runtime, file } = shareableFixture();
    try {
      expect(() => createShareableHtml({
        title: 'Share',
        source: `${runtime.document.source}\nchanged`,
        state: file,
        staticMarkup: '<article></article>',
        css: 'body{}',
        mode: 'static',
      })).toThrow(/does not belong/);
      expect(() => createShareableHtml({
        title: 'Share',
        source: runtime.document.source,
        state: file,
        staticMarkup: '<article></article>',
        css: 'body{}',
        mode: 'interactive',
      })).toThrow(/requires the standalone runtime/);
    } finally {
      runtime.dispose();
    }
  });

  it('rebases exported state into the reset baseline', () => {
    const { document, runtime, file } = shareableFixture();
    try {
      const outcome = resolveLocalStateBaseline(document, file);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.baseline.document.bindings.people.initial).toBe(7);
      expect(outcome.baseline.document.initialState.people).toBe(7);
      const replay = createLocalRuntime(outcome.baseline.document);
      try {
        expect(replay.snapshot().state.people).toBe(7);
        const slider = findComponent(outcome.baseline.document.nodes, 'slider');
        replay.set(slider, 9);
        replay.reset(slider);
        expect(replay.snapshot().state.people).toBe(7);
      } finally {
        replay.dispose();
      }
      expect(JSON.parse(serializeLocalState(file))).toMatchObject({
        format: LOCAL_STATE_FORMAT,
        parameters: { people: 7 },
      });
    } finally {
      runtime.dispose();
    }
  });

  it('serializes inline JSON without HTML-sensitive characters', () => {
    const serialized = serializeForScript({ text: '</script><!--&\u2028\u2029' });
    expect(serialized).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(serialized)).toEqual({ text: '</script><!--&\u2028\u2029' });
  });

  it('escapes inline scripts without breaking strings, templates or unicode regexes', () => {
    const source = [
      'const closing = "</script><!--<script>";',
      'const template = `</script><!--<script>`;',
      'const htmlComment = /<!--/u.test("<!--");',
      'const scriptTag = /<script\\b/u.test("<script ");',
      'return [closing, template, htmlComment, scriptTag];',
    ].join('\n');
    const escaped = escapeInlineScript(source);
    expect(escaped).not.toMatch(/<\/script/i);
    expect(escaped).not.toContain('<!--');
    expect(escaped).not.toMatch(/<script/i);
    const run = new Function(escaped) as () => unknown[];
    expect(run()).toEqual(['</script><!--<script>', '</script><!--<script>', true, true]);
  });

  it('keeps the runtime script executable inside the envelope', () => {
    const { runtime, file } = shareableFixture();
    try {
      const html = createShareableHtml({
        title: 'Share',
        source: runtime.document.source,
        state: file,
        staticMarkup: '<article class="md-document"></article>',
        css: 'body{}',
        mode: 'interactive',
        runtimeScript: [
          'const closing = "</script><!--<script>";',
          'globalThis.__rhemletInlineCheck = [closing, /<!--/u.test("<!--"), /<script\\b/u.test("<script ")];',
        ].join('\n'),
      });
      expect(html).not.toContain('<!--');
      const runtimeScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)?.[1];
      expect(runtimeScript).toBeDefined();
      expect(runtimeScript).not.toMatch(/<\/script/i);
      expect(runtimeScript).not.toContain('<!--');
      expect(runtimeScript).not.toMatch(/<script/i);
      new Function(runtimeScript!)();
      expect((globalThis as { __rhemletInlineCheck?: unknown }).__rhemletInlineCheck)
        .toEqual(['</script><!--<script>', true, true]);
    } finally {
      delete (globalThis as { __rhemletInlineCheck?: unknown }).__rhemletInlineCheck;
      runtime.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Strict export & unavailable extension marker detection             */
/* ------------------------------------------------------------------ */

describe('unavailable extension markup detection', () => {
  it('ignores the marker strings in prose, code and attribute-like text', () => {
    const cases = [
      '<p>Set local-sdk-unavailable on the span.</p>',
      '<pre><code>data-rhm-extension-error="true"</code></pre>',
      '<p>&lt;span data-rhm-extension-error="x"&gt;broken&lt;/span&gt;</p>',
      '<p><code>class="local-sdk-unavailable"</code></p>',
      '<p title="local-sdk-unavailable">An attribute value, not a class.</p>',
      '<span class="local-sdk-unavailable">Author class without the host marker.</span>',
      '<p>local-sdk-unavailable</p>',
      '<!-- <div data-rhm-extension-error="quoted"></div> -->',
      '<iframe srcdoc="&lt;span class=&quot;local-sdk-unavailable&quot;&gt;&lt;/span&gt;"></iframe>',
    ];
    for (const markup of cases) {
      expect(findUnavailableExtensionMarkup(markup), markup).toBeNull();
    }
  });

  it('finds real renderer markers regardless of quoting or class order', () => {
    expect(findUnavailableExtensionMarkup('<div data-rhm-extension-error="Extended components are unavailable."></div>'))
      .toMatchObject({ reason: 'extension-error', detail: 'Extended components are unavailable.' });
    expect(findUnavailableExtensionMarkup("<div data-rhm-extension-error='single quoted'></div>"))
      .toMatchObject({ reason: 'extension-error', detail: 'single quoted' });
    expect(findUnavailableExtensionMarkup('<div data-rhm-extension-error></div>'))
      .toMatchObject({ reason: 'extension-error' });
    expect(findUnavailableExtensionMarkup('<div data-rhm-extension-error=unquoted></div>'))
      .toMatchObject({ reason: 'extension-error', detail: 'unquoted' });
    expect(findUnavailableExtensionMarkup('<DIV DATA-RHM-EXTENSION-ERROR="upper"></DIV>'))
      .toMatchObject({ reason: 'extension-error', detail: 'upper' });
    expect(findUnavailableExtensionMarkup('<div data-local-extension-error=""></div>'))
      .toMatchObject({ reason: 'extension-error' });
    expect(findUnavailableExtensionMarkup(
      '<span class="local-host-component local-sdk-unavailable" data-local-host-component="note"></span>',
    )).toMatchObject({ reason: 'sdk-unavailable', component: 'note' });
    expect(findUnavailableExtensionMarkup(
      '<span data-local-host-component=card class=md-other></span><span class=local-sdk-unavailable></span>',
    )).toBeNull();
    expect(findUnavailableExtensionMarkup(
      '<span class=" md-other local-sdk-unavailable " data-local-host-component="note">x</span>',
    )).toMatchObject({ reason: 'sdk-unavailable' });
    expect(findUnavailableExtensionMarkup(
      '<template><span class="local-sdk-unavailable" data-local-host-component="card"></span></template>',
    )).toMatchObject({ reason: 'sdk-unavailable', component: 'card' });
  });
});

describe('strict static rendering and export ignore marker text', () => {
  const SOURCE = '# Markers\n\nProse mentions local-sdk-unavailable.\n\n'
    + '`data-rhm-extension-error="true"`\n\n```html\n<span class="local-sdk-unavailable"></span>\n```\n';

  it('renders static markup that only quotes the marker names', () => {
    const document = compileDocument(SOURCE);
    const runtime = createLocalRuntime(document);
    try {
      const rendered = renderLocalStaticDocument({ document, runtime });
      expect(rendered.diagnostics.filter(item => item.code === 'local.extension.ssr-render')).toEqual([]);
      expect(rendered.ok).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('still reports renderer markers instead of trusting the string check', () => {
    const marker = findUnavailableExtensionMarkup('<div data-rhm-extension-error="Extended components are unavailable."></div>');
    expect(marker?.reason).toBe('extension-error');
    if (marker) expect(unavailableExtensionMessage(marker)).toContain('Extended components are unavailable.');
    const placeholder = findUnavailableExtensionMarkup(
      '<span class="local-sdk-unavailable" data-local-host-component="note"></span>',
    );
    expect(placeholder).toMatchObject({ reason: 'sdk-unavailable', component: 'note' });
    if (placeholder) expect(unavailableExtensionMessage(placeholder)).toContain('<note>');
  });

  it('exports markup that quotes marker names and rejects a real marker', () => {
    const config = createLocalConfig();
    const document = compileDocument(SOURCE, { config });
    const state = createLocalStateFile(document, {});
    const quoted = '<article><p>Prose mentions local-sdk-unavailable.</p>'
      + '<pre><code>data-rhm-extension-error="true"</code></pre></article>';
    expect(() => createLocalShareableHtml({
      document, config, source: SOURCE, state, title: 'Markers',
      staticMarkup: quoted, css: '.md-document{}', mode: 'static',
    })).not.toThrow();
    expect(() => createLocalShareableHtml({
      document, config, source: SOURCE, state, title: 'Markers',
      staticMarkup: '<article><span class="local-sdk-unavailable" data-local-host-component="note"></span></article>',
      css: '.md-document{}', mode: 'static',
    })).toThrow(/unavailable/);
  });
});

describe('portable strict semantics', () => {
  it('retains the selected mode in normalized and standalone payload options', () => {
    const options = { strict: false } as LocalCompileOptions;
    expect(portableCompileOptions(options)).toMatchObject({ strict: false });
    const document = compileDocument('# Title');
    const state = createLocalStateFile(document, {});
    const parsed = parseMountPayload({ version: 1, target: 'document', source: '# Title', state, compileOptions: options });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.payload.compileOptions).toMatchObject({ strict: false });
    const html = createShareableHtml({
      source: '# Title', state, title: 'Title', staticMarkup: '<article>Title</article>',
      css: '.md-document{}', mode: 'interactive', runtimeScript: 'void 0;', compileOptions: options,
    });
    expect(html).toContain('"strict":false');
  });

  it('rejects non-boolean strict instead of losing it during serialization', () => {
    expect(() => portableCompileOptions({ strict: 'false' } as unknown as LocalCompileOptions)).toThrow();
  });

  it('replays recovered source in standalone and keeps authoring inert', () => {
    const source = '<alert>\n<const name="hidden" value="{{ 1 }}">\n{{ missing }}\n\n## Next\n\n<counter bind="n" label="Count" initial="2">';
    const options = { strict: false } as LocalCompileOptions;
    const prepared = prepareStandaloneDocument(source, undefined, undefined, options);
    expect(prepared.document.bindings.n?.initial).toBe(2);
    expect(prepared.document.computations?.hidden).toBeUndefined();
    const analysis = analyzeLocalSource(source, options);
    expect(analysis.bindings.some(binding => binding.name === 'hidden' || binding.name === 'missing')).toBe(false);
    expect(analysis.diagnostics.some(diagnostic => diagnostic.severity === 'error')).toBe(false);
    expect(() => prepareStandaloneDocument(source)).toThrow();
  });
});

describe('recovered warning export', () => {
  const options: LocalCompileOptions = { strict: false };

  it('replays recovered source in standalone without turning warnings into failure', () => {
    const compiled = compileResult(RECOVERED_SOURCE, options);
    expect(compiled.recoveries).toHaveLength(1);
    const recovery = compiled.recoveries?.[0];
    if (!recovery) return;
    const warning = compiled.diagnostics.find(item => item.code === recovery.code);
    expect(warning).toMatchObject({ severity: 'warning', range: recovery.causeRange });
    expect(compiled.diagnostics.some(item => item.severity === 'error')).toBe(false);

    const prepared = prepareStandaloneDocument(RECOVERED_SOURCE, undefined, undefined, options);
    expect(prepared.document.source).toBe(RECOVERED_SOURCE);
    expect(prepared.diagnostics).toEqual(compiled.diagnostics);
    expect(prepared.document.nodes.length).toBeGreaterThan(0);
    expect(() => prepareStandaloneDocument(RECOVERED_SOURCE)).toThrow();
  });

  it('keeps recovered compile options in the HTML payload and replays them', () => {
    expect(portableCompileOptions(options)).toMatchObject({ strict: false });
    const compiled = compileResult(RECOVERED_SOURCE, options);
    const state = createLocalStateFile(compiled.document, {});
    const html = createShareableHtml({
      source: RECOVERED_SOURCE,
      state,
      title: 'Recovered',
      staticMarkup: '<article>Recovered</article>',
      css: '.md-document{}',
      mode: 'interactive',
      runtimeScript: 'void 0;',
      compileOptions: options,
    });
    expect(html).toContain('"strict":false');

    const script = /<script type="application\/rhemlet\+json" data-rhemlet-auto>([\s\S]*?)<\/script>/.exec(html);
    expect(script).not.toBeNull();
    if (!script) return;
    const parsed = parseMountPayload(JSON.parse(script[1]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.source).toBe(RECOVERED_SOURCE);
    expect(parsed.payload.compileOptions).toMatchObject({ strict: false });

    const replay = prepareStandaloneDocument(parsed.payload.source, undefined, undefined, parsed.payload.compileOptions);
    expect(replay.document.source).toBe(RECOVERED_SOURCE);
    expect(replay.diagnostics.some(item => item.severity === 'error')).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Print HTML preparation, PDF rendering & print CSS                  */
/* ------------------------------------------------------------------ */

describe('prepareLocalPrintHtml', () => {
  function nativeEnvelope(source: string): string {
    const document = { ...compileDocument(''), source };
    const { markup } = sanitizeLocalHtmlDocument(source, {
      enableCss: true, enableJavaScript: false, enableExtendedHtml: false,
    }, 1_000);
    const escaped = markup.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return createShareableHtml({
      title: 'Print',
      source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: `<div class="rhemlet-native-document"><iframe class="rhemlet-native-frame" sandbox="" srcdoc="${escaped}"></iframe></div>`,
      css: 'body { color: black; }',
      mode: 'static',
      compileOptions: { enableCss: true },
    });
  }

  it('lifts a static native srcdoc body and its styles to the top-level page', () => {
    const source = '<!doctype html><html><head><style>.card{color:red}</style></head>'
      + '<body class="printable"><div class="card"><p>First</p><p>Second</p></div></body></html>';
    const html = nativeEnvelope(source);
    expect(html).toContain('rhemlet-native-frame');
    const prepared = prepareLocalPrintHtml(html);
    expect(prepared).toContain('First');
    expect(prepared).toContain('Second');
    expect(prepared).toContain('.card{color:red}');
    expect(prepared).not.toContain('rhemlet-native-frame');
    expect(prepared).not.toContain('srcdoc=');
    expect(prepared).toContain('<body class="printable">');
    expect(prepared).toContain('body { color: black; }');
  });

  it('returns ordinary HTML and non-engine frames byte-for-byte', () => {
    const document = compileDocument('There are {{ 2 }} people.');
    const staticHtml = createShareableHtml({
      title: 'Markdown',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: '<article class="md-document"><p>There are 2 people.</p></article>',
      css: 'body { color: black; }',
      mode: 'static',
    });
    expect(prepareLocalPrintHtml(staticHtml)).toBe(staticHtml);

    const example = '<!doctype html><html><head></head><body><div class="rhemlet-native-document">'
      + '<iframe class="rhemlet-native-frame" sandbox="" srcdoc="<p>Example</p>"></iframe></div></body></html>';
    expect(prepareLocalPrintHtml(example)).toBe(example);

    const html = nativeEnvelope('<!doctype html><html><body><p>Keep</p></body></html>');
    const nested = html.replace(
      '<div class="rhemlet-native-document">',
      '<div class="rhemlet-native-document"><p>Author sibling</p>',
    );
    expect(prepareLocalPrintHtml(nested)).toBe(nested);
  });

  it('drops scripts and remote resources that were never safe to print', () => {
    const shell = '<!doctype html><html><head><meta charset="utf-8">'
      + '<meta name="rhemlet-html-format" content="rhemlet-html/v1">'
      + '<meta name="rhemlet-output" content="static"></head><body>'
      + '<div id="doc" class="rhemlet-export-root">'
      + '<div class="rhemlet-native-document">'
      + '<iframe class="rhemlet-native-frame" sandbox="" srcdoc="&lt;!doctype html&gt;&lt;html&gt;&lt;head&gt;'
      + '&lt;meta charset=&quot;utf-8&quot;&gt;&lt;meta http-equiv=&quot;Content-Security-Policy&quot; content=&quot;default-src &apos;none&apos;&quot;&gt;'
      + '&lt;style&gt;.kept{color:blue}&lt;/style&gt;&lt;/head&gt;&lt;body&gt;'
      + '&lt;p class=&quot;kept&quot;&gt;Visible&lt;/p&gt;&lt;script&gt;window.ran=true&lt;/script&gt;'
      + '&lt;link rel=&quot;stylesheet&quot; href=&quot;https://example.test/a.css&quot;&gt;'
      + '&lt;img src=&quot;https://example.test/a.png&quot; alt=&quot;Remote&quot;&gt;'
      + '&lt;img src=&quot;data:image/png;base64,AAAA&quot; alt=&quot;Inline&quot;&gt;'
      + '&lt;/body&gt;&lt;/html&gt;"></iframe></div></div></body></html>';
    const prepared = prepareLocalPrintHtml(shell);
    expect(prepared).toContain('Visible');
    expect(prepared).toContain('.kept{color:blue}');
    expect(prepared).toContain('base64,AAAA');
    expect(prepared).not.toContain('<script');
    expect(prepared).not.toContain('example.test');
    expect(prepared).not.toContain('srcdoc');
  });

  it('removes engine diagnostic and status chrome while preserving body and author alerts', () => {
    const document = compileDocument('# Clean title\n\nBody copy');
    const mismatched = { ...document, componentConfigKey: 'different-config-key' };
    const runtime = createLocalRuntime(mismatched);
    let rendered: string;
    try {
      rendered = renderToString(createElement(LocalDocumentView, { document: mismatched, runtime, mode: 'static' }));
    } finally {
      runtime.dispose();
    }
    expect(rendered).toContain('local-extension-error');
    expect(rendered).toContain('Body copy');

    const diagnosticChrome = [
      '<p class="local-extension-error" role="alert">Only a static alert</p>',
      '<div class="local-inactive md-document" role="alert"><p class="local-inactive-title">The document contains syntax errors</p><ul class="local-inactive-list"><li>1:2</li></ul></div>',
      '<pre data-local-fallback="">{{ broken }}</pre>',
      '<span class="local-error" role="alert">Cannot compute</span>',
      '<span class="component-error">Unknown component "x"</span>',
      '<span class="local-host-component local-host-unavailable" data-local-host-component="x">Component unavailable</span>',
      '<span class="local-component-loading" data-rhm-component-load="loading">Loading component…</span>',
      '<span data-rhm-external-slot="slot">Content unavailable</span>',
      '<span class="field-error" role="alert">Enter a valid number</span>',
      '<span class="local-validation-hint" data-local-validation="failed" role="status">Validation failed.</span>',
      '<div class="local-inactive rhemlet-standalone-error" data-rhemlet-error="">Standalone failed</div>',
    ].join('');
    const html = createShareableHtml({
      title: 'Clean PDF',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: `${rendered}${diagnosticChrome}<div class="md-alert" role="alert">Author callout</div>`,
      css: 'body { color: black; }',
      mode: 'static',
    });
    const prepared = prepareLocalPrintHtml(html);
    expect(prepared).toContain('Clean title');
    expect(prepared).toContain('Body copy');
    expect(prepared).toContain('Author callout');
    for (const text of [
      'The document compiler configuration differs',
      'Only a static alert',
      'The document contains syntax errors',
      '{{ broken }}',
      'Cannot compute',
      'Unknown component',
      'Component unavailable',
      'Loading component…',
      'Content unavailable',
      'Enter a valid number',
      'Validation failed.',
      'Standalone failed',
    ]) {
      expect(prepared).not.toContain(text);
    }
  });

  it('removes diagnostic chrome promoted from native srcdoc frames and keeps marker names in prose', () => {
    const source = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body><article class="md-document">'
      + '<p>Notes about local-sdk-unavailable and data-rhm-extension-error=</p>'
      + '<div class="local-extension-error" data-rhm-extension-error="secret detail">Recompile with the same host.config</div>'
      + '<p>Ending paragraph</p></article></body></html>';
    const escaped = source.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const document = compileDocument('Prose');
    const html = createShareableHtml({
      title: 'Print',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: `<div class="rhemlet-native-document"><iframe class="rhemlet-native-frame" sandbox="" srcdoc="${escaped}"></iframe></div>`,
      css: 'body { color: black; }',
      mode: 'static',
    });
    const prepared = prepareLocalPrintHtml(html);
    expect(prepared).toContain('Notes about local-sdk-unavailable and data-rhm-extension-error=');
    expect(prepared).toContain('Ending paragraph');
    expect(prepared).not.toContain('Recompile with the same host.config');
    expect(prepared).not.toContain('data-rhm-extension-error="secret detail"');
    expect(prepared).not.toContain('secret detail');

    const proseOnly = '<!doctype html><html><head></head><body><p>Explain local-error, field-error and data-local-fallback=</p></body></html>';
    expect(prepareLocalPrintHtml(proseOnly)).toBe(proseOnly);
  });

  it('passes diagnostic-free HTML to Playwright even when print styles are omitted', async () => {
    let setContentHtml = '';
    const driver: LocalPlaywrightApi = {
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            route: async () => {},
            newPage: async () => ({
              emulateMedia: async () => {},
              setContent: async (html: string) => { setContentHtml = html; },
              evaluate: async () => [],
              pdf: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
            }),
          }),
          close: async () => {},
        }),
      },
    };
    await renderLocalPdf(
      '<!doctype html><html><head></head><body><div class="md-document">'
      + '<div class="local-extension-error" role="alert"><p>Configuration differs</p></div>'
      + '<h1>Real heading</h1></div></body></html>',
      { playwright: driver },
    );
    expect(setContentHtml).toContain('Real heading');
    expect(setContentHtml).not.toContain('Configuration differs');
    expect(setContentHtml).not.toContain('local-extension-error');
  });
});

describe('waitForLocalPrintImages', () => {
  const fakeDocument = (images: { alt: string; decode: () => Promise<void> }[]) =>
    ({ images, fonts: { ready: Promise.resolve() } }) as unknown as Document;

  it('returns alt text for broken images and indices for empty alt', async () => {
    const broken = await waitForLocalPrintImages(fakeDocument([
      { alt: 'Revenue chart', decode: () => Promise.reject(new Error('broken')) },
      { alt: '', decode: () => Promise.resolve() },
      { alt: '', decode: () => Promise.reject(new Error('broken')) },
      { alt: 'data:image/png;base64,AAAA', decode: () => Promise.reject(new Error('broken')) },
      { alt: 'Second chart', decode: () => Promise.reject(new Error('broken')) },
    ]));
    expect(broken).toEqual(['Revenue chart', '#3', '#4', 'Second chart']);
  });

  it('returns nothing when every image decodes', async () => {
    expect(await waitForLocalPrintImages(fakeDocument([
      { alt: 'ok', decode: () => Promise.resolve() },
    ]))).toEqual([]);
  });

  it('never yields a source and stays usable without a document', async () => {
    expect(await waitForLocalPrintImages(undefined)).toEqual([]);
    const labeled = await waitForLocalPrintImages(fakeDocument([
      { alt: 'x'.repeat(400), decode: () => Promise.reject(new Error('broken')) },
    ]));
    expect(labeled).toHaveLength(1);
    expect(labeled[0].length).toBeLessThanOrEqual(120);
    expect(labeled[0].endsWith('...')).toBe(true);
  });
});

describe('checkLocalPdfSupport', () => {
  it('reports missing custom executablePath without throwing', async () => {
    const missingPath = 'Z:/nonexistent-rhm-path/chromium.exe';
    const report = await checkLocalPdfSupport({ executablePath: missingPath });
    expect(report.available).toBe(false);
    expect(report.chromiumAvailable).toBe(false);
    expect(report.reason).toBeTruthy();
    expect(report.installHint).toBeTruthy();
    if (report.playwrightInstalled) expect(report.executablePath).toBe(missingPath);
  });

  it('returns a consistent report for the default environment', async () => {
    const report = await checkLocalPdfSupport();
    expect(typeof report.available).toBe('boolean');
    expect(typeof report.playwrightInstalled).toBe('boolean');
    expect(typeof report.chromiumAvailable).toBe('boolean');
    expect(report.available).toBe(report.playwrightInstalled && report.chromiumAvailable);
    if (report.available) {
      expect(report.executablePath).toBeTruthy();
      expect(existsSync(report.executablePath!)).toBe(true);
    } else {
      expect(report.reason).toBeTruthy();
      expect(report.installHint).toBeTruthy();
    }
  });

  it('accepts an injected playwright driver or async loader with custom executablePath', async () => {
    const driverWithoutExecutablePath: LocalPlaywrightApi = {
      chromium: { launch: async () => { throw new Error('not called'); } },
    };
    expect(await checkLocalPdfSupport({
      playwright: driverWithoutExecutablePath,
      executablePath: process.execPath,
    })).toEqual({
      available: true,
      playwrightInstalled: true,
      chromiumAvailable: true,
      executablePath: process.execPath,
    });

    const fallbackReport = await checkLocalPdfSupport({
      playwright: async () => ({
        chromium: {
          launch: async () => { throw new Error('not called'); },
          executablePath: () => 'Z:/nonexistent-default-chromium/chrome.exe',
        },
      }),
      executablePath: process.execPath,
    });
    expect(fallbackReport.available).toBe(true);
    expect(fallbackReport.executablePath).toBe(process.execPath);

    const missingMethodReport = await checkLocalPdfSupport({ playwright: driverWithoutExecutablePath });
    expect(missingMethodReport.available).toBe(false);
    expect(missingMethodReport.playwrightInstalled).toBe(true);
    expect(missingMethodReport.chromiumAvailable).toBe(false);
    expect(missingMethodReport.reason).toMatch(/executablePath/);
  });

  it('reports invalid or failing injected playwright sources without throwing', async () => {
    const throwingReport = await checkLocalPdfSupport({
      playwright: async () => { throw new Error('bundle driver unavailable'); },
    });
    expect(throwingReport.available).toBe(false);
    expect(throwingReport.playwrightInstalled).toBe(false);
    expect(throwingReport.chromiumAvailable).toBe(false);
    expect(throwingReport.reason).toContain('bundle driver unavailable');

    const invalidReport = await checkLocalPdfSupport({ playwright: {} as LocalPlaywrightApi });
    expect(invalidReport.available).toBe(false);
    expect(invalidReport.playwrightInstalled).toBe(false);
    expect(invalidReport.reason).toMatch(/chromium\.launch/);
  });

  it('renders PDF bytes via an injected playwright source and forwards executablePath', async () => {
    const launchCalls: unknown[] = [];
    const pdfCalls: unknown[] = [];
    let closed = false;
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const driver: LocalPlaywrightApi = {
      chromium: {
        launch: async (opts) => {
          launchCalls.push(opts);
          return {
            newContext: async () => ({
              route: async () => {},
              newPage: async () => ({
                emulateMedia: async () => {},
                setContent: async () => {},
                evaluate: async () => [],
                pdf: async (opts: unknown) => {
                  pdfCalls.push(opts);
                  return pdfBytes;
                },
              }),
            }),
            close: async () => { closed = true; },
          };
        },
      },
    };
    const result = await renderLocalPdf('<!doctype html><html><body><p>Hello</p></body></html>', {
      playwright: async () => driver,
      executablePath: `  ${process.execPath}  `,
    });
    expect(result).toBe(pdfBytes);
    expect(launchCalls).toEqual([{ headless: true, executablePath: process.execPath }]);
    expect(pdfCalls).toEqual([expect.objectContaining({ displayHeaderFooter: false })]);
    expect(closed).toBe(true);

    await expect(renderLocalPdf('<!doctype html><html><body></body></html>', {
      playwright: async () => { throw new Error('missing injected driver'); },
    })).rejects.toThrow(/missing injected driver/);
  });
});

describe('print stylesheet contract', () => {
  const printCss = readFileSync(new URL('../src/print.css', import.meta.url), 'utf8');

  it('suppresses browser headers and footers with empty @page margin boxes', () => {
    const pageBlock = /@page\s*\{([\s\S]*?)\n\}/.exec(printCss)?.[1] ?? '';
    for (const box of ['@top-left', '@top-center', '@top-right', '@bottom-left', '@bottom-center', '@bottom-right']) {
      expect(pageBlock).toMatch(new RegExp(`${box}\\s*\\{\\s*content:\\s*"";\\s*\\}`));
    }
  });

  it('preserves KaTeX SVG geometry in print media', () => {
    const svgHeightRule = /\.md-document\s+svg:not\(([\s\S]*?)\)\s*\{([\s\S]*?)\}/.exec(printCss);
    expect(svgHeightRule).not.toBeNull();
    expect(svgHeightRule?.[1]).toContain('.katex svg');
    expect(svgHeightRule?.[1]).toContain('.local-chevron');
    expect(svgHeightRule?.[2]).toContain('height: auto !important;');
    expect(printCss).toMatch(/\.md-document\s+\.katex\s+svg\s*\{[^}]*max-width:\s*none\s*!important;/);
  });

  it('preserves card, alert, legend, table, and task checkbox parity in print', () => {
    expect(printCss).toContain('--control-selected: #1f5ae8 !important;');
    expect(printCss).toContain('--surface-subtle: #faf9f7 !important;');
    expect(printCss).toContain('--info-line: #cad9f9 !important;');

    const cardRule = /\.md-document\s+:is\(\.md-card,\s*\.md-panel,\s*\.md-alert[\s\S]*?\)\s*\{([\s\S]*?)\}/.exec(printCss);
    expect(cardRule).not.toBeNull();
    expect(cardRule?.[1]).not.toMatch(/background:\s*#ffffff\s*!important/);
    expect(cardRule?.[1]).toContain('print-color-adjust: exact;');

    expect(printCss).toMatch(/\.md-document\s+\.local-visual-sort-button\s*\{[^}]*display:\s*inline\s*!important;/);
    expect(printCss).toMatch(/\.md-document\s+\.local-visual-legend-item\s*\{[^}]*display:\s*inline-flex\s*!important;/);
    expect(printCss).toMatch(/\.md-document\s+\.local-visual-swatch\s*\{[^}]*print-color-adjust:\s*exact;/);
    expect(printCss).toMatch(/\.md-document\s+\.md-table\s+thead\s+th\s*\{[^}]*background:\s*var\(--surface-subtle\)\s*!important;/);
    expect(printCss).toMatch(/\.md-document\s+\.md-table\s+th,\s*\.md-document\s+\.md-table\s+td\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*word-break:\s*normal;/);
    expect(printCss).toMatch(/\.md-document\s+\.md-inline-code\s*\{[^}]*border:\s*0;/);
    expect(printCss).toMatch(/\.md-document\s+\.md-task-checkbox\s*\{[^}]*accent-color:\s*var\(--control-selected\);/);
  });

  it('prevents document-level overflow-wrap: anywhere from shrinking table min-content column widths', () => {
    const dataDisplayCss = readFileSync(new URL('../src/styles/primitives/data-display.css', import.meta.url), 'utf8');
    const feedbackCss = readFileSync(new URL('../src/styles/components/feedback.css', import.meta.url), 'utf8');
    const visualsCss = readFileSync(new URL('../src/components/shared/visuals.css', import.meta.url), 'utf8');

    expect(dataDisplayCss).toMatch(/:where\(\.md-document\s+\.md-table:not\(\[data-rhm-appearance="custom"\]\)\)\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*word-break:\s*normal;/);
    expect(dataDisplayCss).toMatch(/:where\(\.md-document\s+:is\(table,\s*\.md-table\)\s+th:not\(\[data-rhm-appearance="custom"\]\)\)\s*\{[^}]*word-break:\s*keep-all;/);
    expect(feedbackCss).toMatch(/\.md-document\s+table,\s*\.md-document\s+\.md-table\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*word-break:\s*normal;/);
    expect(feedbackCss).toMatch(/\.md-document\s+:is\(table,\s*\.md-table\)\s+th\s*\{[^}]*word-break:\s*keep-all;/);
    expect(visualsCss).toMatch(/table\.local-visual-table:where\(\.md-document,\s*\.md-document\s+\*\)\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*word-break:\s*normal;/);
  });

  it('prints the static choice indicator in its original color', () => {
    const css = readFileSync(new URL('../src/components/controls/controls.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.local-static-control\s+\.local-choice-list::before\s*\{[^}]*print-color-adjust:\s*exact;/);
  });

  it('hides engine diagnostic and status nodes in print media', () => {
    const hideRule = /\.md-document\.local-inactive[\s\S]*?display:\s*none !important;/.exec(printCss)?.[0] ?? '';
    expect(hideRule).not.toBe('');
    for (const selector of [
      '.local-extension-error', '[data-local-extension-error]', '[data-rhm-extension-error]',
      '[data-local-fallback]', '.local-error', '.component-error', '.local-host-unavailable',
      '.local-component-loading', '[data-rhm-component-load]', '[data-rhm-external-slot]',
      '.field-error', '.local-validation-hint',
    ]) {
      expect(hideRule).toContain(selector);
    }
  });

  it('preserves syntax highlight colors in code-block print styles', () => {
    const codeBlockCss = readFileSync(new URL('../src/react/rendering/code/code-block.css', import.meta.url), 'utf8');
    const printBlock = /@media print\s*\{([\s\S]*)\}\s*\}/.exec(codeBlockCss)?.[1] ?? '';
    expect(printBlock).toContain('print-color-adjust: exact;');
    expect(printBlock).not.toContain('color: var(--code-ink) !important');
    expect(printBlock).toMatch(/\.md-document\s+\.md-code-block\s+\.hljs[\s\S]*print-color-adjust:\s*exact;/);
  });
});

/* ------------------------------------------------------------------ */
/* Standalone mount payload, preparation & host browser safety        */
/* ------------------------------------------------------------------ */

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    target: 'rhemlet-document',
    source: SHAREABLE_SOURCE,
    state: stateFixture().file,
    locale: 'en',
    colorScheme: 'auto',
    hydrate: true,
    ...overrides,
  };
}

describe('standalone mount payload', () => {
  it('reopens legacy native, legacy Rhemlet and versioned mixed source separately', () => {
    const source = '# People\n\n<slider bind="people" label="People" initial="2">';
    const mixed = compileDocument(source);
    const generator = { name: 'test', version: '1.0.0' };
    const open = (options: Record<string, unknown>, legacyNative = false) => {
      const state = createLocalStateFile(
        legacyNative ? { ...mixed, bindings: {}, initialState: {} } : mixed,
        legacyNative ? {} : { people: 7 },
        generator,
      );
      const result = parseMountPayload(validPayload({ source, state, ...options }));
      if (!result.ok) throw new Error(result.diagnostics.map(item => item.message).join('\n'));
      const { payload } = result;
      return prepareStandaloneDocument(payload.source, payload.state, undefined, payload.compileOptions, undefined,
        payload.sourceSemantics === undefined).document;
    };
    const oldRmd = open({});
    const oldHtml = open({ compileOptions: { enableCss: true, enableJavaScript: false, enableExtendedHtml: false } }, true);
    const current = open({
      sourceSemantics: 'mixed-rmd-v1',
      compileOptions: { enableCss: true, enableJavaScript: false, enableExtendedHtml: false },
    });
    expect(oldRmd.initialState.people).toBe(7);
    expect(oldHtml.nodes.map(node => node.type)).toEqual(['htmlDocument']);
    expect(oldHtml.bindings).toEqual({});
    expect(current.initialState.people).toBe(7);
    expect(current.nodes.map(node => node.type)).toContain('heading');
    expect(parseMountPayload(validPayload({ sourceSemantics: 'future' })).ok).toBe(false);
  });

  it('accepts the shareable payload and keeps only known fields', () => {
    const result = parseMountPayload({ ...validPayload(), ignored: '<script>alert(1)</script>' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      version: 1, target: 'rhemlet-document', source: SHAREABLE_SOURCE,
      locale: 'en', colorScheme: 'auto', hydrate: true,
    });
    expect('ignored' in result.payload).toBe(false);
  });

  it('defaults optional presentation fields', () => {
    const result = parseMountPayload({ version: 1, target: 'doc', source: '# Title', state: {} });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({ locale: 'en', colorScheme: 'auto', hydrate: false });
    expect(result.payload.images).toBeUndefined();
  });

  it('accepts only verified raster image mappings', () => {
    const accepted = parseMountPayload(validPayload({
      images: { 'media/chart.png': 'data:image/png;base64,AAAA' },
    }));
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.payload.images).toEqual({ 'media/chart.png': 'data:image/png;base64,AAAA' });

    expect(parseMountPayload(validPayload({ images: { 'media/chart.png': 'javascript:alert(1)' } })).ok).toBe(false);
    expect(parseMountPayload(validPayload({ images: { 'bad\u0000key': 'data:image/png;base64,AAAA' } })).ok).toBe(false);
  });

  it('rejects selector and markup injection in target', () => {
    for (const target of ['', '#doc', 'a b', 'a"]', 'doc<script>', 'doc:first-child', 7, null]) {
      expect(parseMountPayload(validPayload({ target })).ok).toBe(false);
    }
    expect(parseMountPayload(validPayload({ target: `a${'b'.repeat(256)}` })).ok).toBe(false);
    expect(parseMountPayload(validPayload({ target: 'A-safe_id-2' })).ok).toBe(true);
  });

  it('validates version, source, state and presentation flags', () => {
    for (const payload of [
      validPayload({ version: 2 }), validPayload({ version: '1' }),
      validPayload({ source: 42 }), validPayload({ source: null }),
      validPayload({ state: [] }), validPayload({ state: null }),
      validPayload({ locale: 'fr' }), validPayload({ colorScheme: 'sepia' }),
      validPayload({ hydrate: 'yes' }),
    ]) {
      expect(parseMountPayload(payload).ok).toBe(false);
    }
    expect(parseMountPayload(null).ok).toBe(false);
    expect(parseMountPayload('{"version":1}').ok).toBe(false);
  });

  it('accepts document identity and a validated component state sidecar', () => {
    const key = 'doc:doc:state:demo';
    const result = parseMountPayload(validPayload({
      documentId: 'doc',
      randomSeed: 7,
      componentState: {
        format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
        configKey: 'rhm-current',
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
      },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.documentId).toBe('doc');
    expect(result.payload.randomSeed).toBe(7);
    expect(result.payload.componentState?.configKey).toBe('rhm-current');
    expect(result.payload.componentState?.records[key].data).toEqual({ score: 4 });
  });

  it('rejects invalid identity and component state fields', () => {
    for (const payload of [
      validPayload({ documentId: ' doc' }),
      validPayload({ documentId: '' }),
      validPayload({ documentId: 7 }),
      validPayload({ randomSeed: -1 }),
      validPayload({ randomSeed: 4294967296 }),
      validPayload({ randomSeed: 1.5 }),
      validPayload({ componentState: '{"format":"nope"}' }),
      validPayload({ componentState: { format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT, records: { bad: {} } } }),
      validPayload({ componentState: { format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT, configKey: 7, records: {} } }),
      validPayload({ componentState: { format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT, configKey: '', records: {} } }),
      validPayload({ componentState: { format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT, configKey: `rhm-${'a'.repeat(125)}`, records: {} } }),
    ]) {
      expect(parseMountPayload(payload).ok).toBe(false);
    }
  });

  it('never executes or rewrites source text', () => {
    const source = '</script><script>globalThis.__reactive_md_pwned = true</script>\n# Title';
    const result = parseMountPayload(validPayload({ source }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.source).toBe(source);
    expect((globalThis as unknown as { __reactive_md_pwned?: boolean }).__reactive_md_pwned).toBeUndefined();
  });

  it('turns hostile getters into diagnostics instead of throwing', () => {
    const payload = validPayload();
    Object.defineProperty(payload, 'source', { get() { throw new Error('boom'); } });
    const result = parseMountPayload(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.diagnostics[0].code).toBe('standalone.payload.invalid');
  });
});

describe('standalone runtime component state identity', () => {
  it('skips a sidecar from another configuration and restores a matching one', () => {
    const document = compileDocument(SHAREABLE_SOURCE);
    const documentId = localSourceDigest(document.source);
    const node = findComponent(document.nodes, 'slider');
    const key = componentStateKey({ documentId, sourceDigest: documentId, nodeId: node.id });
    const componentRecord = {
      format: LOCAL_COMPONENT_STATE_FORMAT,
      component: 'example/game',
      componentVersion: '1.0.0',
      stateVersion: 1,
      key,
      data: { score: 1 },
    };

    const mismatched = createLocalRuntime(document, {
      configKey: 'rhm-current',
      componentState: {
        format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
        configKey: 'rhm-other',
        records: { [key]: componentRecord },
      },
    });
    try {
      expect(mismatched.services?.state.load(key)).toBeNull();
      expect(mismatched.services?.state.diagnostics()
        .some((item) => item.code === 'local.runtime.state.config-mismatch')).toBe(true);
    } finally {
      mismatched.dispose();
    }

    const matching = createLocalRuntime(document, {
      configKey: 'rhm-current',
      componentState: {
        format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
        configKey: 'rhm-current',
        records: { [key]: componentRecord },
      },
    });
    try {
      expect(matching.services?.state.load(key)?.data).toEqual({ score: 1 });
    } finally {
      matching.dispose();
    }
  });
});

describe('standalone document preparation', () => {
  it('uses the exported state as the runtime baseline for render and reset', () => {
    const { file } = stateFixture();
    const prepared = prepareStandaloneDocument(SHAREABLE_SOURCE, file);
    expect(prepared.document.source).toBe(SHAREABLE_SOURCE);
    expect(prepared.document.bindings.people.initial).toBe(7);
    expect(prepared.document.initialState.people).toBe(7);

    const runtime = createLocalRuntime(prepared.document);
    try {
      expect(runtime.snapshot().state.people).toBe(7);
      runtime.set(findComponent(prepared.document.nodes, 'slider'), 12);
      expect(runtime.snapshot().state.people).toBe(12);
      runtime.reset(findComponent(prepared.document.nodes, 'slider'));
      expect(runtime.snapshot().state.people).toBe(7);
    } finally {
      runtime.dispose();
    }
  });

  it('accepts serialized state and rejects mismatched documents', () => {
    const { file } = stateFixture();
    const prepared = prepareStandaloneDocument(SHAREABLE_SOURCE, JSON.stringify(file));
    expect(prepared.document.bindings.people.initial).toBe(7);
    expect(() => prepareStandaloneDocument(`${SHAREABLE_SOURCE}\n\nExtra`, file))
      .toThrowError(/does not match this source/);
  });

  it('rejects invalid state and invalid source before mounting anything', () => {
    expect(() => prepareStandaloneDocument(SHAREABLE_SOURCE, '{"format":"nope"}'))
      .toThrowError(RhemletMountError);

    const duplicate = [
      '<slider bind="a" label="A" initial="1" min="0" max="10">',
      '<slider bind="a" label="B" initial="2" min="0" max="10">',
    ].join('\n');
    try {
      prepareStandaloneDocument(duplicate);
      throw new Error('expected a mount error');
    } catch (error) {
      expect(error).toBeInstanceOf(RhemletMountError);
      expect((error as RhemletMountError).diagnostics.length).toBeGreaterThan(0);
    }
  });

  it('applies a host theme override without losing source or baseline state', () => {
    const { file } = stateFixture();
    const prepared = prepareStandaloneDocument(SHAREABLE_SOURCE, file, 'midnight');
    expect(prepared.document.theme).toBe('midnight');
    expect(prepared.document.themeRange).toBeUndefined();
    expect(prepared.document.source).toBe(SHAREABLE_SOURCE);
    expect(prepared.document.bindings.people.initial).toBe(7);
  });
});

describe('standalone host browser safety', () => {
  const CONFIG_KEY = 'rhm-0123456789abcdef';

  async function buildHost(lines: readonly string[]): Promise<{ script: string | null; diagnostics: Diagnostic[] }> {
    const dir = await mkdtemp(path.join(tmpdir(), 'rhemlet-host-'));
    const host = path.join(dir, 'host.mjs');
    await writeFile(host, lines.join('\n'));
    try {
      const diagnostics: Diagnostic[] = [];
      const vite = await import('vite');
      const script = await buildLocalStandaloneScript({ root: REPO_ROOT, hostEntry: host, configKey: CONFIG_KEY }, vite, diagnostics);
      return { script, diagnostics };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('rejects Node built-in modules with a host-browser diagnostic', async () => {
    const { script, diagnostics } = await buildHost([
      "import { fileURLToPath } from 'node:url';",
      'export const config = {};',
      'export const reactConfig = {};',
      'export const root = fileURLToPath(new URL(".", import.meta.url));',
    ]);
    expect(script).toBeNull();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe('local.build.host-browser');
    expect(diagnostics[0]?.message).toContain('"node:url"');
    expect(diagnostics[0]?.message).toContain('new URL');
  });

  it('accepts the documented import.meta.url root', async () => {
    const { script, diagnostics } = await buildHost([
      'export const config = {};',
      'export const reactConfig = {};',
      'export const root = new URL(".", import.meta.url);',
    ]);
    expect(diagnostics).toEqual([]);
    expect(script?.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* Portable precompiled IR, progressive rendering & phase persistence */
/* ------------------------------------------------------------------ */

const PRECOMPILED_SOURCE = [
  '# First {{ total }}',
  '<computed name="total" value="{{ qty * 2 }}">',
  ...Array.from({ length: 85 }, (_, i) => '## Section ' + i),
  '<panel title="Control">\n<slider bind="qty" label="Quantity" min="0" max="10" initial="3">\n</panel>',
].join('\n\n');

describe('portable published IR', () => {
  it('reads a draft-4 header and document without changing its source or bypassing the checksum', async () => {
    const source = '<!-- rhemlet: local-draft-4 -->\n' + PRECOMPILED_SOURCE;
    const result = compileResult(source);
    const legacy = { ...result, document: { ...result.document, syntaxVersion: 'local-draft-4' as const } };
    const [header, payload] = (await serializeLocalPrecompiled(legacy)).split('\n');
    expect(JSON.parse(header).syntax).toBe('v1');
    const file = JSON.stringify({ ...JSON.parse(header), syntax: 'local-draft-4' }) + '\n' + payload;
    const read = await readLocalPrecompiled(file, source);
    if (!read.ok) throw new Error(read.reason);
    const runtime = createLocalRuntime(read.result.document);
    try { expect(runtime.evaluate('total')).toBe(6); } finally { runtime.dispose(); }
    expect(await readLocalPrecompiled(file + ' ', source)).toEqual({ ok: false, reason: 'corrupt' });
  });

  it('round trips the full public result, including recovered diagnostics and exact UTF-16', async () => {
    for (const input of [PRECOMPILED_SOURCE, 'A\r\n\r\n\ud800😀', '<panel title="Test">\nbody']) {
      const options = { strict: false };
      const result = compileResult(input, options);
      const file = await serializeLocalPrecompiled(result, options);
      expect(await readLocalPrecompiled(file, input, options)).toStrictEqual({ ok: true, result });
    }
  });

  it('rechecks source, permissions, strictness, budgets, registry and content', async () => {
    const file = await serializeLocalPrecompiled(compileResult(PRECOMPILED_SOURCE));
    for (const options of [{ enableJavaScript: true }, { strict: false }, { limits: { maxSyntaxNodes: 5 } }, { markdownBreaks: true }]) {
      expect(await readLocalPrecompiled(file, PRECOMPILED_SOURCE, options)).toMatchObject({ ok: false, reason: 'options' });
    }
    expect(await readLocalPrecompiled(file, PRECOMPILED_SOURCE + '!')).toMatchObject({ ok: false, reason: 'source' });
    expect(await readLocalPrecompiled(file, PRECOMPILED_SOURCE, { config: createLocalConfig({ presets: [] }) }))
      .toMatchObject({ ok: false, reason: 'registry' });
    await expect(serializeLocalPrecompiled(compileResult(PRECOMPILED_SOURCE), { sourcePhase: 'streaming' })).rejects.toThrow();
    for (const [key, reason] of [['engine', 'version'], ['format', 'version'], ['syntax', 'version'], ['registryDigest', 'registry']]) {
      const [header, payload] = file.split('\n');
      const altered = JSON.stringify({ ...JSON.parse(header), [key]: 'other' }) + '\n' + payload;
      expect(await readLocalPrecompiled(altered, PRECOMPILED_SOURCE)).toMatchObject({ ok: false, reason });
    }
    for (const input of ['not a file', file.slice(0, -2), file + ' ', file.replace('Section 6', 'Section 9')]) {
      expect(await readLocalPrecompiled(input, PRECOMPILED_SOURCE)).toMatchObject({ ok: false, reason: 'corrupt' });
    }
  });

  it('opens the real runtime with the same bindings and activates the forward dependency outside page one', async () => {
    const file = await serializeLocalPrecompiled(compileResult(PRECOMPILED_SOURCE));
    const read = await readLocalPrecompiled(file, PRECOMPILED_SOURCE);
    if (!read.ok) throw new Error(read.reason);
    const doc = read.result.document;
    const deps = new Map(Object.entries(doc.dependencies!));
    const plan = indexProgressiveRoots(doc, deps);
    expect(plan.first?.has(0)).toBe(true);
    expect(plan.first?.has(doc.nodes.length - 1)).toBe(true);
    expect(plan.first?.has(46)).toBe(false);
    const runtime = createLocalRuntime(doc);
    expect(runtime.evaluate('total')).toBe(6);
    runtime.dispose();
    deps.set(doc.nodes[0].id, null);
    expect(indexProgressiveRoots(doc, deps).first).toBeNull();
  });

  it('restores one Worker baseline, re-analyzes it and recompiles corrupted artifacts', async () => {
    const result = compileResult(PRECOMPILED_SOURCE);
    const valid = await serializeLocalPrecompiled(result);
    for (const file of [valid, valid.slice(0, -2)]) {
      const responses: LocalCompileResponse[] = [];
      const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: r => responses.push(r) };
      const worker = startLocalCompileWorker(scope, { loadPrecompiled: () => file });
      scope.onmessage!({ data: { id: 1, source: PRECOMPILED_SOURCE, documentId: 'example', revision: 1, includeAuthorAnalysis: true } });
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      const response = responses[0];
      if (!response.ok) throw new Error(response.message);
      expect(response.result).toEqual(result);
      expect(response.analysis?.tokens.length).toBeGreaterThan(0);
      expect(response.metrics?.precompiledMs !== undefined).toBe(file === valid);
      const insert = '\n\n## Newly edited';
      scope.onmessage!({ data: {
        id: 2, documentId: 'example', protocol: 'patch-v1', baseRevision: 1, revision: 2,
        edit: { from: PRECOMPILED_SOURCE.length, to: PRECOMPILED_SOURCE.length, insert },
      } });
      const next = responses[1] as LocalCompileResponse | LocalCompilePatchResponse;
      if (!next.ok) throw new Error(next.message);
      const edited = 'patch' in next ? applyLocalResultPatch(response.result, next.patch) : next.result;
      expect(edited).toEqual(compileResult(PRECOMPILED_SOURCE + insert));
      worker.dispose();
    }
  });
});

describe('progressive rendering boundaries', () => {
  it('estimates the visual cost of nested panels and resolves a distant control', () => {
    const panel = '<panel title="Rows">\n' + Array.from({ length: 8 }, (_, i) =>
      '<input bind="field' + i + '" label="Field ' + i + '">').join('\n\n') + '\n</panel>';
    const doc = compileDocument(['# Count {{ qty }}', panel, ...Array.from({ length: 68 }, (_, i) =>
      '## Section ' + i), '<slider bind="qty" label="Quantity" min="0" max="10" initial="3">'].join('\n\n'));
    const deps = new Map(Object.entries(doc.dependencies!));
    const first = indexProgressiveRoots(doc, deps, 720).first!;
    expect(first.has(0)).toBe(true);
    expect(first.has(1)).toBe(true);
    expect(first.has(10)).toBe(false);
    expect(first.has(doc.nodes.length - 1)).toBe(true);
    expect(indexProgressiveRoots(doc, deps, 1440).first!.has(10)).toBe(true);
  });

  it.each([
    ['paragraph', Array.from({ length: 60 }, () => '多行  ').join('\n')],
    ['code', ['~~~ts', ...Array.from({ length: 60 }, () => 'let x = 1;'), '~~~'].join('\n')],
    ['table', ['| key |', '| --- |', ...Array.from({ length: 60 }, () => '| value |')].join('\n')],
    ['list', Array.from({ length: 60 }, () => '- entry').join('\n')],
  ])('bounds the opening batch when one %s fills the viewport', (type, block) => {
    const doc = compileDocument(['# Title', block, ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect(doc.nodes[1].type).toBe(type);
    const deps = new Map(Object.entries(doc.dependencies!));
    expect([...indexProgressiveRoots(doc, deps, 720).first!]).toEqual([0, 1]);
  });

  it('estimates wrapped lines for long CJK and ASCII paragraphs without counting link URLs', () => {
    const depsFor = (doc: ReturnType<typeof compileDocument>) => new Map(Object.entries(doc.dependencies!));

    const cjkDoc = compileDocument(['# Title', '文'.repeat(2000), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect([...indexProgressiveRoots(cjkDoc, depsFor(cjkDoc), 1000).first!]).toEqual([0, 1]);

    const asciiShortDoc = compileDocument(['# Title', 'a'.repeat(1200), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    const cjkSameLenDoc = compileDocument(['# Title', '文'.repeat(1200), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect(indexProgressiveRoots(cjkSameLenDoc, depsFor(cjkSameLenDoc), 1000).first!.size)
      .toBeLessThan(indexProgressiveRoots(asciiShortDoc, depsFor(asciiShortDoc), 1000).first!.size);

    const asciiLongDoc = compileDocument(['# Title', 'a'.repeat(4000), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect([...indexProgressiveRoots(asciiLongDoc, depsFor(asciiLongDoc), 1000).first!]).toEqual([0, 1]);

    const linkDoc = compileDocument([
      '# Title',
      `[short](https://example.com/${'x'.repeat(4000)})`,
      ...Array.from({ length: 60 }, (_, i) => '## Section ' + i),
    ].join('\n\n'));
    expect(indexProgressiveRoots(linkDoc, depsFor(linkDoc), 1000).first!.size).toBeGreaterThan(20);
  });

  it('estimates wrapped lines inside blockquotes and list items', () => {
    const depsFor = (doc: ReturnType<typeof compileDocument>) => new Map(Object.entries(doc.dependencies!));
    const quoteDoc = compileDocument(['# Title', '> ' + '文'.repeat(2000), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect([...indexProgressiveRoots(quoteDoc, depsFor(quoteDoc), 720).first!]).toEqual([0, 1]);

    const listDoc = compileDocument(['# Title', '- ' + '文'.repeat(2000), ...Array.from({ length: 60 }, (_, i) => '## Section ' + i)].join('\n\n'));
    expect([...indexProgressiveRoots(listDoc, depsFor(listDoc), 720).first!]).toEqual([0, 1]);
  });

  it('estimates long plain paragraphs without trusting source attributes or changing print output', () => {
    const long = '文'.repeat(1024);
    const source = ['# Title', long, 'short', ...Array.from({ length: 220 }, () => 'ordinary')].join('\n\n');
    const view = (mode: 'interactive' | 'static') =>
      renderToStaticMarkup(createElement(LocalReactiveDocument, { source, mode, progressive: true }));
    const html = view('interactive');
    expect(html.match(/data-rhm-prose-lines="\d+"/g)).toEqual(['data-rhm-prose-lines="32"']);
    expect(view('static')).not.toContain('data-rhm-prose-lines');
  });

  it('keeps full static and server trees even when progression is requested', () => {
    for (const mode of ['static', 'interactive'] as const) {
      const markup = (progressive: boolean) =>
        renderToStaticMarkup(createElement(LocalReactiveDocument, { source: PRECOMPILED_SOURCE, mode, progressive }));
      const actual = markup(true);
      expect(actual).toBe(markup(false));
      expect(actual).toContain('Section 84');
      expect(actual).not.toContain('data-rhm-deferred');
    }
  });

  it('does not publish a stale artifact after a scope is evicted', async () => {
    let resolve!: (value: string) => void;
    const wait = new Promise<string>(done => { resolve = done; });
    const file = await serializeLocalPrecompiled(compileResult(PRECOMPILED_SOURCE));
    const responses: LocalCompileResponse[] = [];
    const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: r => responses.push(r) };
    const worker = startLocalCompileWorker(scope, {
      maxDocuments: 1, loadPrecompiled: id => id === 'old' ? wait : undefined,
    });
    scope.onmessage!({ data: { id: 1, source: PRECOMPILED_SOURCE, documentId: 'old', revision: 1 } });
    scope.onmessage!({ data: { id: 2, source: '# New', documentId: 'active', revision: 1 } });
    resolve(file);
    await vi.waitFor(() => expect(responses.map(r => r.id)).toEqual([2]));
    worker.dispose();
  });
});

describe('final result persistence', () => {
  const phaseSource = '# Final\n\nA sentence';

  for (const sourcePhase of [undefined, 'final'] as const) {
    for (const entry of ['single', 'session'] as const) {
      it(entry + ' / ' + (sourcePhase ?? 'implicit') + ': preserve the result and offline seal', async () => {
        const opts: LocalCompileOptions = sourcePhase ? { sourcePhase } : {};
        const session = createLocalCompileSession();
        try {
          const result = entry === 'single' ? compileLocal(phaseSource, opts) : session.compile(phaseSource, opts);
          if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
          expect(result.status).toBe(entry === 'session' && sourcePhase ? 'valid' : undefined);
          const file = await serializeLocalPrecompiled(result, opts);
          expect(await readLocalPrecompiled(file, phaseSource, opts)).toStrictEqual({ ok: true, result });
          expect(await readLocalPrecompiled(file, phaseSource, { ...opts, markdownBreaks: true }))
            .toEqual({ ok: false, reason: 'options' });
          const html = createShareableHtml({
            title: 'Final', source: phaseSource, compiled: result, compileOptions: opts,
            state: createLocalStateFile(result.document, result.document.initialState),
            css: 'body{}', staticMarkup: '<h1>Final</h1>', runtimeScript: OFFLINE_IR_PIN,
          });
          const payload = JSON.parse(html.split('data-rhemlet-auto>')[1].split('</script>')[0]);
          expect(payload.compileOptions.sourcePhase).toBe(sourcePhase);
          const seal = sealOfflineIr(result, phaseSource, payload.compileOptions);
          expect(seal).toBeDefined();
          expect(payload.precompiled).toEqual(seal!.file);
          expect(html).toContain(seal!.pin);
        } finally {
          session.dispose();
        }
      });
    }
  }

  it('restores one-shot final IR in a Worker without losing explicit phase status', async () => {
    const opts = { sourcePhase: 'final' } as const;
    const single = compileResult(phaseSource, opts);
    const file = await serializeLocalPrecompiled(single, opts);
    const responses: LocalCompileResponse[] = [];
    const scope: LocalCompileWorkerScope = { onmessage: null, postMessage: r => responses.push(r) };
    const loadPrecompiled = vi.fn(() => file);
    const worker = startLocalCompileWorker(scope, { loadPrecompiled });
    try {
      scope.onmessage!({ data: { id: 1, source: phaseSource, documentId: 'final', revision: 1, options: opts } });
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      const response = responses[0];
      if (!response.ok) throw new Error(response.message);
      expect(response.metrics?.precompiledMs).toBeDefined();
      expect(response.result).toStrictEqual({ ...single, status: 'valid' });
      scope.onmessage!({ data: { id: 2, source: phaseSource, documentId: 'live', revision: 1, sourcePhase: 'streaming' } });
      await vi.waitFor(() => expect(responses).toHaveLength(2));
      expect(loadPrecompiled).toHaveBeenCalledTimes(1);
    } finally {
      worker.dispose();
    }
  });

  it('never upgrades a partial or streaming snapshot to a trusted final result', async () => {
    const good = compileResult(phaseSource);
    const partial = { ...good, status: 'partial' as const };
    await expect(serializeLocalPrecompiled(partial, { sourcePhase: 'final' })).rejects.toThrow();
    await expect(serializeLocalPrecompiled(good, { sourcePhase: 'streaming' })).rejects.toThrow();
    expect(sealOfflineIr(partial, phaseSource, { sourcePhase: 'final' })).toBeUndefined();
    expect(sealOfflineIr(good, phaseSource, { sourcePhase: 'streaming' })).toBeUndefined();
    const html = createShareableHtml({
      title: 'Stream', source: phaseSource, compiled: good, compileOptions: { sourcePhase: 'streaming' },
      state: createLocalStateFile(good.document, good.document.initialState),
      css: 'body{}', staticMarkup: '<h1>Stream</h1>', runtimeScript: OFFLINE_IR_PIN,
    });
    expect(html).not.toContain('"precompiled":');
  });
});
