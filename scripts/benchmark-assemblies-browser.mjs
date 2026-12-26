import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const distLibDir = resolve(repoRoot, 'dist-library');
const pkgJson = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));

const { values: cli } = parseArgs({
  options: {
    samples: { type: 'string', default: '9' },
    sections: { type: 'string', default: '60' },
    output: { type: 'string', default: 'artifacts/benchmark-assemblies-browser.json' },
  },
});

const samples = Number(cli.samples);
const sections = Number(cli.sections);
assert.ok(Number.isSafeInteger(samples) && samples >= 3 && samples <= 30, '--samples must be an integer between 3 and 30');
assert.ok(Number.isSafeInteger(sections) && sections >= 5 && sections <= 500, '--sections must be an integer between 5 and 500');

const outputPath = resolve(repoRoot, cli.output);
const tmpRoot = resolve(repoRoot, 'artifacts/.tmp-assemblies-bench');

const channel = process.env.PLAYWRIGHT_CHANNEL !== undefined
  ? (process.env.PLAYWRIGHT_CHANNEL || undefined)
  : (process.platform === 'win32' ? 'msedge' : undefined);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExportAliases() {
  const entries = [];
  for (const [subpath, spec] of Object.entries(pkgJson.exports ?? {})) {
    if (subpath === './package.json' || subpath === './notices') continue;
    const target = typeof spec === 'string' ? spec : spec?.import;
    if (typeof target !== 'string') continue;
    const fullName = subpath === '.' ? '@rhemlet/engine' : `rhemlet/${subpath.slice(2)}`;
    if (fullName.includes('*')) {
      const pattern = `^${escapeRegExp(fullName).replace('\\*', '(.+)')}$`;
      const replacement = resolve(repoRoot, target).replace(/\\/g, '/').replace('*', '$1');
      entries.push({ length: fullName.length, exact: false, find: new RegExp(pattern), replacement });
    } else {
      entries.push({
        length: fullName.length,
        exact: true,
        find: new RegExp(`^${escapeRegExp(fullName)}$`),
        replacement: resolve(repoRoot, target),
      });
    }
  }
  entries.sort((a, b) => Number(b.exact) - Number(a.exact) || b.length - a.length);
  return entries.map(({ find, replacement }) => ({ find, replacement }));
}

function makePlainArticle(count) {
  const head = [
    '<const name="n" value="{{ 2 }}">',
    '<const name="k" value="{{ 1 }}">',
    '',
    '# Assemblies benchmark (plain)',
    '',
    'Interactive check value: {{ n + k * 10 }}.',
    '',
  ].join('\n');
  const body = Array.from({ length: count }, (_, index) => {
    const i = index + 1;
    return [
      `## Section ${i}`,
      '',
      `Plain reactive paragraph ${i} with **bold**, *italic*, and computed value {{ n * ${i} + k }}.`,
      '',
      '- First item',
      '- Second item',
      '',
    ].join('\n');
  }).join('\n');
  return `${head}\n${body}`;
}

function makeInteractiveArticle(count) {
  const head = [
    '<slider bind="n" label="Parameter" initial="2" min="0" max="100">',
    '<number bind="k" label="Offset" initial="1" min="0" max="50">',
    '<toggle bind="enabled" label="Show details" initial="true">',
    '',
    '# Assemblies benchmark',
    '',
    'Interactive check value: {{ n + k * 10 }}.',
    '',
  ].join('\n');
  const body = Array.from({ length: count }, (_, index) => {
    const i = index + 1;
    const extras = [];
    if (i % 10 === 1) {
      extras.push(
        '| Metric | Value | Status |',
        '| --- | ---: | --- |',
        `| Load ${i} | {{ n * ${i} }} | ok |`,
        `| Offset ${i} | {{ k + ${i} }} | active |`,
        '',
      );
    }
    if (i % 15 === 1) {
      extras.push(
        `<panel title="Details ${i}">`,
        '',
        `Panel body ${i} with mass-energy relation $E = mc^2$ and value {{ n + k + ${i} }}.`,
        '',
        '</panel>',
        '',
      );
    }
    if (i % 20 === 1) {
      extras.push(
        '```js',
        `export function compute_${i}(n, k) {`,
        `  return n * ${i} + k;`,
        '}',
        '```',
        '',
      );
    }
    return [
      `## Section ${i}`,
      '',
      `Paragraph ${i} with **Markdown**, inline math $E = mc^2$, and computed value {{ n * ${i} + k }}.`,
      '',
      '- Read the formula',
      '- Adjust the parameter',
      '',
      ...extras,
    ].join('\n');
  }).join('\n');
  return `${head}\n${body}`;
}

const ASSEMBLIES = [
  {
    id: 'lite-empty',
    interactive: false,
    docKind: 'plain',
    entrySource: `
const moduleStartMs = performance.now();
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createRhemlet } from '@rhemlet/engine/lite';
import '@rhemlet/engine/styles/minimal.css';

async function run() {
  const source = window.__BENCH_SOURCE;
  const compileStartMs = performance.now();
  const host = createRhemlet({ plugins: [] });
  const session = host.createSession();
  const result = session.compile(source);
  const compileEndMs = performance.now();
  if (!result.ok) throw new Error('compile failed: ' + JSON.stringify(result.diagnostics));
  const stats = session.stats;
  const runtime = host.createRuntime(result.document);
  const runtimeEndMs = performance.now();
  const container = document.getElementById('root');
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(host.DocumentView, { document: result.document, runtime, colorScheme: 'light' }));
  });
  void document.body.offsetHeight;
  const mountEndMs = performance.now();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const twoFramesMs = performance.now();
  window.__benchResult = {
    moduleStartMs,
    compileStartMs,
    compileEndMs,
    runtimeEndMs,
    mountEndMs,
    twoFramesMs,
    moduleReadyMs: moduleStartMs,
    compileMs: compileEndMs - compileStartMs,
    runtimeMs: runtimeEndMs - compileEndMs,
    reactAndLayoutMs: mountEndMs - runtimeEndMs,
    compileAndMountMs: mountEndMs - compileStartMs,
    totalToMountMs: mountEndMs,
    totalToTwoFramesMs: twoFramesMs,
    backend: stats?.backend ?? 'v2',
    route: stats?.route ?? 'js',
    mode: stats?.mode ?? 'full',
    totalBlocks: stats?.totalBlocks ?? null,
    compiledBlocks: stats?.compiledBlocks ?? null,
    fallbackReason: stats?.fallbackReason ?? null,
    fallbackCodeUnits: stats?.fallbackCodeUnits ?? 0,
    syntaxFallback: stats?.syntaxFallback ?? null,
    nodes: result.document.nodes.length,
    diagnostics: result.diagnostics.length,
  };
  session.dispose();
}
run().catch((err) => { window.__benchError = String(err?.stack || err); console.error(err); });
`,
  },
  {
    id: 'lite-minimal-js',
    interactive: true,
    docKind: 'interactive',
    entrySource: `
const moduleStartMs = performance.now();
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createRhemlet } from '@rhemlet/engine/lite';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { math } from '@rhemlet/engine/plugins/math';
import { highlight } from '@rhemlet/engine/plugins/highlight';
import { minimalReactPresetPackage } from '@rhemlet/engine/presets/minimal/react';
import '@rhemlet/engine/styles/minimal.css';

async function run() {
  const source = window.__BENCH_SOURCE;
  const compileStartMs = performance.now();
  const host = createRhemlet({ plugins: [gfm, math, highlight, minimalReactPresetPackage] });
  const session = host.createSession();
  const result = session.compile(source);
  const compileEndMs = performance.now();
  if (!result.ok) throw new Error('compile failed: ' + JSON.stringify(result.diagnostics));
  const stats = session.stats;
  const runtime = host.createRuntime(result.document);
  const runtimeEndMs = performance.now();
  const container = document.getElementById('root');
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(host.DocumentView, { document: result.document, runtime, colorScheme: 'light' }));
  });
  void document.body.offsetHeight;
  const mountEndMs = performance.now();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const twoFramesMs = performance.now();
  window.__benchResult = {
    moduleStartMs,
    compileStartMs,
    compileEndMs,
    runtimeEndMs,
    mountEndMs,
    twoFramesMs,
    moduleReadyMs: moduleStartMs,
    compileMs: compileEndMs - compileStartMs,
    runtimeMs: runtimeEndMs - compileEndMs,
    reactAndLayoutMs: mountEndMs - runtimeEndMs,
    compileAndMountMs: mountEndMs - compileStartMs,
    totalToMountMs: mountEndMs,
    totalToTwoFramesMs: twoFramesMs,
    backend: stats?.backend ?? 'v2',
    route: stats?.route ?? 'js',
    mode: stats?.mode ?? 'full',
    totalBlocks: stats?.totalBlocks ?? null,
    compiledBlocks: stats?.compiledBlocks ?? null,
    fallbackReason: stats?.fallbackReason ?? null,
    fallbackCodeUnits: stats?.fallbackCodeUnits ?? 0,
    syntaxFallback: stats?.syntaxFallback ?? null,
    nodes: result.document.nodes.length,
    diagnostics: result.diagnostics.length,
  };
  session.dispose();
}
run().catch((err) => { window.__benchError = String(err?.stack || err); console.error(err); });
`,
  },
  {
    id: 'lite-minimal-v3',
    interactive: true,
    docKind: 'interactive',
    entrySource: `
const moduleStartMs = performance.now();
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createRhemlet } from '@rhemlet/engine/lite';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { math } from '@rhemlet/engine/plugins/math';
import { highlight } from '@rhemlet/engine/plugins/highlight';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
import { minimalReactPresetPackage } from '@rhemlet/engine/presets/minimal/react';
import '@rhemlet/engine/styles/minimal.css';

async function run() {
  const source = window.__BENCH_SOURCE;
  const compileStartMs = performance.now();
  const host = createRhemlet({ plugins: [gfm, math, highlight, compilerV3, minimalReactPresetPackage] });
  const session = host.createSession({ backend: 'v3' });
  const result = session.compile(source);
  const compileEndMs = performance.now();
  if (!result.ok) throw new Error('compile failed: ' + JSON.stringify(result.diagnostics));
  const stats = session.stats;
  const runtime = host.createRuntime(result.document);
  const runtimeEndMs = performance.now();
  const container = document.getElementById('root');
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(host.DocumentView, { document: result.document, runtime, colorScheme: 'light' }));
  });
  void document.body.offsetHeight;
  const mountEndMs = performance.now();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const twoFramesMs = performance.now();
  window.__benchResult = {
    moduleStartMs,
    compileStartMs,
    compileEndMs,
    runtimeEndMs,
    mountEndMs,
    twoFramesMs,
    moduleReadyMs: moduleStartMs,
    compileMs: compileEndMs - compileStartMs,
    runtimeMs: runtimeEndMs - compileEndMs,
    reactAndLayoutMs: mountEndMs - runtimeEndMs,
    compileAndMountMs: mountEndMs - compileStartMs,
    totalToMountMs: mountEndMs,
    totalToTwoFramesMs: twoFramesMs,
    backend: stats?.backend ?? 'unknown',
    route: stats?.route ?? 'unknown',
    mode: stats?.mode ?? 'full',
    totalBlocks: stats?.totalBlocks ?? null,
    compiledBlocks: stats?.compiledBlocks ?? null,
    fallbackReason: stats?.fallbackReason ?? null,
    fallbackCodeUnits: stats?.fallbackCodeUnits ?? 0,
    syntaxFallback: stats?.syntaxFallback ?? null,
    nodes: result.document.nodes.length,
    diagnostics: result.diagnostics.length,
  };
  session.dispose();
}
run().catch((err) => { window.__benchError = String(err?.stack || err); console.error(err); });
`,
  },
  {
    id: 'standard-minimal',
    interactive: true,
    docKind: 'interactive',
    entrySource: `
const moduleStartMs = performance.now();
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from '@rhemlet/engine/react/minimal';
import '@rhemlet/engine/styles/minimal.css';

async function run() {
  const source = window.__BENCH_SOURCE;
  let diagnosticsCount = 0;
  const compileStartMs = performance.now();
  const container = document.getElementById('root');
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(LocalReactiveDocument, {
      source,
      colorScheme: 'light',
      onDiagnostics: (diags) => { diagnosticsCount = diags.length; },
    }));
  });
  void document.body.offsetHeight;
  const mountEndMs = performance.now();
  if (container.querySelector('.local-inactive')) {
    throw new Error('standard-minimal rendered inactive error state');
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const twoFramesMs = performance.now();
  window.__benchResult = {
    moduleStartMs,
    compileStartMs,
    compileEndMs: null,
    runtimeEndMs: null,
    mountEndMs,
    twoFramesMs,
    moduleReadyMs: moduleStartMs,
    compileMs: null,
    runtimeMs: null,
    reactAndLayoutMs: null,
    compileAndMountMs: mountEndMs - compileStartMs,
    totalToMountMs: mountEndMs,
    totalToTwoFramesMs: twoFramesMs,
    backend: 'v2',
    route: 'js',
    mode: 'full',
    totalBlocks: null,
    compiledBlocks: null,
    fallbackReason: null,
    fallbackCodeUnits: 0,
    syntaxFallback: null,
    nodes: container.querySelectorAll('article > *').length,
    diagnostics: diagnosticsCount,
  };
}
run().catch((err) => { window.__benchError = String(err?.stack || err); console.error(err); });
`,
  },
  {
    id: 'standard-default',
    interactive: true,
    docKind: 'interactive',
    entrySource: `
const moduleStartMs = performance.now();
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from '@rhemlet/engine/react/unstyled';
import '@rhemlet/engine/styles.css';

async function run() {
  const source = window.__BENCH_SOURCE;
  let diagnosticsCount = 0;
  const compileStartMs = performance.now();
  const container = document.getElementById('root');
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(LocalReactiveDocument, {
      source,
      colorScheme: 'light',
      onDiagnostics: (diags) => { diagnosticsCount = diags.length; },
    }));
  });
  void document.body.offsetHeight;
  const mountEndMs = performance.now();
  if (container.querySelector('.local-inactive')) {
    throw new Error('standard-default rendered inactive error state');
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const twoFramesMs = performance.now();
  window.__benchResult = {
    moduleStartMs,
    compileStartMs,
    compileEndMs: null,
    runtimeEndMs: null,
    mountEndMs,
    twoFramesMs,
    moduleReadyMs: moduleStartMs,
    compileMs: null,
    runtimeMs: null,
    reactAndLayoutMs: null,
    compileAndMountMs: mountEndMs - compileStartMs,
    totalToMountMs: mountEndMs,
    totalToTwoFramesMs: twoFramesMs,
    backend: 'v3',
    route: 'auto',
    mode: 'full',
    totalBlocks: null,
    compiledBlocks: null,
    fallbackReason: null,
    fallbackCodeUnits: 0,
    syntaxFallback: null,
    nodes: container.querySelectorAll('article > *').length,
    diagnostics: diagnosticsCount,
  };
}
run().catch((err) => { window.__benchError = String(err?.stack || err); console.error(err); });
`,
  },
];

function round(value, digits = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function summarize(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const q = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return {
    n: sorted.length,
    medianMs: round(q(0.5)),
    p95Ms: round(q(0.95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted.at(-1)),
  };
}

function toKiB(bytes) {
  return Number((bytes / 1024).toFixed(2));
}

async function measureBundleSizes(distDir) {
  const html = await readFile(resolve(distDir, 'index.html'), 'utf8');
  const initialJsRefs = new Set();
  const initialCssRefs = new Set();
  for (const match of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.js')) initialJsRefs.add(ref.replace(/^\.\//, ''));
  }
  for (const match of html.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.js')) initialJsRefs.add(ref.replace(/^\.\//, ''));
  }
  for (const match of html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.css')) initialCssRefs.add(ref.replace(/^\.\//, ''));
  }

  let initialJsRaw = 0;
  let initialJsGzip = 0;
  const initialJsFiles = [];
  for (const ref of initialJsRefs) {
    const buf = await readFile(resolve(distDir, ref));
    const gz = gzipSync(buf, { level: 9 }).length;
    initialJsRaw += buf.length;
    initialJsGzip += gz;
    initialJsFiles.push({ file: ref, rawBytes: buf.length, gzipBytes: gz });
  }

  let initialCssRaw = 0;
  let initialCssGzip = 0;
  const initialCssFiles = [];
  for (const ref of initialCssRefs) {
    const buf = await readFile(resolve(distDir, ref));
    const gz = gzipSync(buf, { level: 9 }).length;
    initialCssRaw += buf.length;
    initialCssGzip += gz;
    initialCssFiles.push({ file: ref, rawBytes: buf.length, gzipBytes: gz });
  }

  return {
    initialJsRawBytes: initialJsRaw,
    initialJsGzipBytes: initialJsGzip,
    initialJsRawKiB: toKiB(initialJsRaw),
    initialJsGzipKiB: toKiB(initialJsGzip),
    initialCssRawBytes: initialCssRaw,
    initialCssGzipBytes: initialCssGzip,
    initialCssRawKiB: toKiB(initialCssRaw),
    initialCssGzipKiB: toKiB(initialCssGzip),
    initialJsFiles,
    initialCssFiles,
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const plainDoc = makePlainArticle(sections);
const interactiveDoc = makeInteractiveArticle(sections);
const aliases = buildExportAliases();

await rm(tmpRoot, { recursive: true, force: true });
await mkdir(tmpRoot, { recursive: true });

let server;
let browser;
try {
  // Confirm dist-library exists before building harnesses.
  await readFile(resolve(distLibDir, 'rhemlet.js'), 'utf8');

  const bundleSizes = {};
  for (const assembly of ASSEMBLIES) {
    const srcDir = resolve(tmpRoot, assembly.id, 'src');
    const distDir = resolve(tmpRoot, assembly.id, 'dist');
    await mkdir(srcDir, { recursive: true });
    const docText = assembly.docKind === 'plain' ? plainDoc : interactiveDoc;
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${assembly.id}</title><script>window.__BENCH_SOURCE=${JSON.stringify(docText).replaceAll('<', '\\u003c')};</script></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>`;
    await writeFile(resolve(srcDir, 'index.html'), html);
    await writeFile(resolve(srcDir, 'entry.tsx'), assembly.entrySource);
    await build({
      configFile: false,
      root: srcDir,
      base: './',
      publicDir: false,
      logLevel: 'error',
      plugins: [react()],
      define: { 'process.env.NODE_ENV': '"production"' },
      resolve: {
        alias: aliases,
        dedupe: ['react', 'react-dom'],
      },
      build: {
        outDir: distDir,
        emptyOutDir: true,
        target: 'es2022',
        assetsInlineLimit: 0,
      },
    });
    bundleSizes[assembly.id] = await measureBundleSizes(distDir);
  }

  server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const reqPath = decodeURIComponent(url.pathname);
      if (reqPath === '/favicon.ico') { res.writeHead(204).end(); return; }
      const segments = reqPath.split('/').filter(Boolean);
      const assemblyId = segments[0];
      if (!ASSEMBLIES.some((a) => a.id === assemblyId)) { res.writeHead(404).end(); return; }
      const distDir = resolve(tmpRoot, assemblyId, 'dist');
      const relPath = segments.slice(1).join('/') || 'index.html';
      const filePath = resolve(distDir, relPath);
      if (!filePath.startsWith(distDir + sep) && filePath !== join(distDir, 'index.html')) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(filePath);
      res.setHeader('Content-Type', MIME_TYPES[extname(filePath)] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({
    headless: true,
    ...(channel ? { channel } : {}),
  });

  async function measureOnce(assembly) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    // Register before any document script so buffered and early LCP entries are observed.
    await context.addInitScript(() => {
      const state = { supported: false, count: 0, last: null };
      window.__lcpState = state;
      if (typeof PerformanceObserver !== 'undefined'
        && Array.isArray(PerformanceObserver.supportedEntryTypes)
        && PerformanceObserver.supportedEntryTypes.includes('largest-contentful-paint')) {
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              state.count += 1;
              state.last = {
                startTime: entry.startTime,
                size: typeof entry.size === 'number' ? entry.size : null,
                tag: entry.element?.tagName ? entry.element.tagName.toLowerCase() : null,
              };
            }
          });
          observer.observe({ type: 'largest-contentful-paint', buffered: true });
          state.supported = true;
        } catch (error) {
          state.error = String(error);
        }
      }
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(60_000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(`${origin}/${assembly.id}/index.html?bench=1`, { waitUntil: 'load' });
      await page.waitForFunction(() => Boolean(window.__benchResult || window.__benchError), undefined, { timeout: 60_000 });
      const benchError = await page.evaluate(() => window.__benchError);
      assert.ok(!benchError, `${assembly.id} failed in browser: ${benchError}`);
      const timing = await page.evaluate(() => window.__benchResult);
      // LCP read point: right after __benchResult is published (mount + 2 rAF),
      // before any synthetic input can end LCP observation.
      const lcp = await page.evaluate(async () => {
        // LCP observer notifications are delivered after paint. Yield full
        // painted frames until the last entry is present and stable, without
        // dispatching any user input (input would end LCP observation).
        const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        const deadline = performance.now() + 5000;
        while (!window.__lcpState?.last && performance.now() < deadline) await nextPaint();
        if (window.__lcpState?.last) {
          let lastSeen = window.__lcpState.last.startTime;
          let stable = 0;
          while (stable < 3 && performance.now() < deadline) {
            await nextPaint();
            const cur = window.__lcpState.last ? window.__lcpState.last.startTime : null;
            if (cur === lastSeen) stable += 1;
            else { lastSeen = cur; stable = 0; }
          }
        }
        return {
          supported: window.__lcpState?.supported ?? false,
          count: window.__lcpState?.count ?? 0,
          last: window.__lcpState?.last ?? null,
          readAtMs: performance.now(),
        };
      });
      const lcpMs = lcp.last && Number.isFinite(lcp.last.startTime) ? lcp.last.startTime : null;
      assert.ok(Number.isFinite(lcpMs) && lcpMs > 0, `${assembly.id} missing positive LCP before interaction: ${JSON.stringify(lcp)}`);

      let interactionMs = null;
      if (assembly.interactive) {
        await page.evaluate(() => {
          window.__interactionDone = null;
          let start = null;
          const onInput = () => {
            if (start === null) start = performance.now();
            window.removeEventListener('input', onInput, true);
          };
          window.addEventListener('input', onInput, true);
          const check = () => {
            if (start !== null && document.body.textContent?.includes('Interactive check value: 72.')) {
              void document.body.offsetHeight;
              window.__interactionDone = performance.now() - start;
              observer.disconnect();
            }
          };
          const observer = new MutationObserver(check);
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          window.__checkInteraction = check;
        });
        const input = page.getByLabel('Offset', { exact: true });
        await input.fill('7');
        await page.waitForFunction(() => {
          window.__checkInteraction?.();
          return window.__interactionDone !== null;
        }, undefined, { timeout: 30_000 });
        interactionMs = await page.evaluate(() => window.__interactionDone);
      } else {
        const bodyText = await page.textContent('body');
        assert.ok(bodyText?.includes('Interactive check value: 12.'), `${assembly.id} missing expected interpolation`);
      }

      assert.deepEqual(errors, [], `${assembly.id} emitted browser errors: ${errors.join('; ')}`);
      return {
        ...timing,
        interactionMs,
        lcpMs,
        lcpSize: lcp.last?.size ?? null,
        lcpElement: lcp.last?.tag ?? null,
        lcpEntryCount: lcp.count,
        lcpReadAtMs: lcp.readAtMs,
      };
    } finally {
      await context.close();
    }
  }

  // 1 warmup context per assembly (excluded from stats).
  for (const assembly of ASSEMBLIES) {
    await measureOnce(assembly);
  }

  // Interleaved fair sampling with rotated starting assembly.
  const rawSamples = Object.fromEntries(ASSEMBLIES.map((a) => [a.id, []]));
  for (let sampleIdx = 0; sampleIdx < samples; sampleIdx += 1) {
    const shift = sampleIdx % ASSEMBLIES.length;
    const order = ASSEMBLIES.slice(shift).concat(ASSEMBLIES.slice(0, shift));
    for (const assembly of order) {
      const row = await measureOnce(assembly);
      rawSamples[assembly.id].push(row);
    }
  }

  const stageKeys = [
    'moduleReadyMs',
    'compileMs',
    'runtimeMs',
    'reactAndLayoutMs',
    'compileAndMountMs',
    'totalToMountMs',
    'totalToTwoFramesMs',
    'lcpMs',
    'interactionMs',
  ];

  const assembliesReport = {};
  const tableRows = [];
  for (const assembly of ASSEMBLIES) {
    const rows = rawSamples[assembly.id];
    const stats = Object.fromEntries(stageKeys.map((key) => [key, summarize(rows.map((r) => r[key]))]));
    const routes = [...new Set(rows.map((r) => r.route))];
    const backends = [...new Set(rows.map((r) => r.backend))];
    assembliesReport[assembly.id] = {
      interactive: assembly.interactive,
      docKind: assembly.docKind,
      bundle: bundleSizes[assembly.id],
      backends,
      routes,
      route: routes.length === 1 ? routes[0] : routes,
      nodes: rows[0]?.nodes ?? null,
      diagnostics: rows[0]?.diagnostics ?? null,
      fallbackReasons: [...new Set(rows.map((r) => r.fallbackReason).filter(Boolean))],
      fallbackCodeUnitsMax: Math.max(...rows.map((r) => r.fallbackCodeUnits ?? 0)),
      stats,
      lcp: stats.lcpMs,
      samples: rows,
    };
    tableRows.push({
      assembly: assembly.id,
      jsGzipKiB: bundleSizes[assembly.id].initialJsGzipKiB,
      cssGzipKiB: bundleSizes[assembly.id].initialCssGzipKiB,
      route: routes.join(','),
      moduleP50: stats.moduleReadyMs?.medianMs,
      compileMountP50: stats.compileAndMountMs?.medianMs,
      mountP50: stats.totalToMountMs?.medianMs,
      twoFramesP50: stats.totalToTwoFramesMs?.medianMs,
      lcpP50: stats.lcpMs?.medianMs,
      lcpP95: stats.lcpMs?.p95Ms,
      interactP50: stats.interactionMs?.medianMs ?? 'n/a',
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    packageVersion: pkgJson.version,
    environment: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? null,
      browserVersion: browser.version(),
      channel: channel ?? 'chromium-bundled',
      viewport: '1440x1000',
      samples,
      sections,
      warmupsPerAssembly: 1,
    },
    docs: {
      plainChars: plainDoc.length,
      interactiveChars: interactiveDoc.length,
    },
    methodology: {
      lcp: 'PerformanceObserver({ type: "largest-contentful-paint", buffered: true }) registered via context.addInitScript before document scripts. Read begins immediately after window.__benchResult is published (mount + two requestAnimationFrames) and before any synthetic interaction input; because LCP observer notifications are delivered asynchronously after paint, the read helper yields post-paint frames (rAF + setTimeout 0) until the last LCP entry is present and unchanged across 3 painted frames (5s cap, still before any user input). lcpMs is that final last entry startTime in ms relative to navigation performance.timeOrigin (same clock as totalToTwoFramesMs). stats.lcpMs (also exposed as assemblies[id].lcp) summarizes lcpMs with the shared { n, medianMs, p95Ms, minMs, maxMs } helper (nearest-rank P50/P95).',
    },
    assemblies: assembliesReport,
  };

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
  console.table(tableRows);
  console.log(`Saved assemblies benchmark report: ${outputPath}`);

  if (assembliesReport['lite-minimal-v3'].routes.some((r) => r !== 'rust-blocks')) {
    console.warn(`WARNING: lite-minimal-v3 route was ${JSON.stringify(assembliesReport['lite-minimal-v3'].routes)}, expected ["rust-blocks"]`);
  }
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
  }
  await rm(tmpRoot, { recursive: true, force: true });
}
