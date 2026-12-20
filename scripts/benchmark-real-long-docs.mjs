import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const distLibDir = resolve(repoRoot, 'dist-library');
const pkgJson = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));

const DOCS = [
  { id: 'long-doc', file: 'Long doc.reactive.md', title: '星辰之链', tail: '来亲手…证明。', interactive: false },
  { id: 'long-md', file: 'Long md.reactive.md', title: '计算概论（B）期末 Cheat Sheet', tail: '比考前突击更可靠。', interactive: false },
  {
    id: 'multi',
    file: 'Multi conponents.reactive.md',
    title: '全语法压力文档',
    tail: '填充段落 508',
    interactive: { label: '人数', value: '3', expectedText: '当前人数 3' },
  },
];

function findMiddleEditOffset(source) {
  const mid = Math.floor(source.length / 2);
  // Prefer a top-level heading boundary near the middle of the document.
  const headingAfter = source.indexOf('\n\n## ', mid);
  if (headingAfter !== -1 && headingAfter < source.length * 0.85) return headingAfter;
  const headingBefore = source.lastIndexOf('\n\n## ', mid);
  if (headingBefore !== -1 && headingBefore > source.length * 0.15) return headingBefore;
  const paraAfter = source.indexOf('\n\n', mid);
  return paraAfter !== -1 ? paraAfter : source.length;
}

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

// Internal isolated Node worker mode (spawned once per doc).
if (process.argv[2] === '--__node-worker') {
  const docPath = process.argv[3];
  const editSamples = Number(process.argv[4]);
  const source = await readFile(docPath, 'utf8');
  const libEntryUrl = pathToFileURL(resolve(distLibDir, 'reactive-md.js')).href;

  const importStart = performance.now();
  const { compileLocal, createLocalCompileSession } = await import(libEntryUrl);
  const importMs = performance.now() - importStart;

  let backendReport = null;
  const coldStart = performance.now();
  const coldResult = compileLocal(source, undefined, {
    backend: 'v3',
    onBackend: (report) => { backendReport = report; },
  });
  const coldCompileMs = performance.now() - coldStart;

  const session = createLocalCompileSession({ backend: 'v3' });
  const firstStart = performance.now();
  const firstResult = session.compile(source);
  const sessionFirstMs = performance.now() - firstStart;
  const firstStats = session.stats;

  // Warm edits toggling a short top-level heading/paragraph token near the middle.
  const offset = findMiddleEditOffset(source);
  const prefix = source.slice(0, offset);
  const suffix = source.slice(offset);
  const markerA = '\n\n## Benchmark Token\n\nWarm edit revision ALPHA.';
  const markerB = '\n\n## Benchmark Token\n\nWarm edit revision BRAVO.';
  // 2 warmups excluded from stats.
  session.compile(`${prefix}${markerA}${suffix}`);
  session.compile(`${prefix}${markerB}${suffix}`);

  const warmEditSamples = [];
  const editRoutes = new Set();
  for (let i = 0; i < editSamples; i += 1) {
    const edited = `${prefix}${i % 2 === 0 ? markerA : markerB}${suffix}`;
    const start = performance.now();
    const res = session.compile(edited);
    const elapsed = performance.now() - start;
    if (!res.ok) throw new Error(`warm edit compile failed: ${JSON.stringify(res.diagnostics)}`);
    warmEditSamples.push(elapsed);
    if (session.stats?.route) editRoutes.add(session.stats.route);
  }
  session.dispose();

  const maxRssKiB = process.resourceUsage().maxRSS;
  const payload = {
    importMs: round(importMs),
    coldCompileMs: round(coldCompileMs),
    sessionFirstMs: round(sessionFirstMs),
    warmEditMs: summarize(warmEditSamples),
    warmEditSamples: warmEditSamples.map((v) => round(v)),
    backend: backendReport?.backend ?? firstStats?.backend ?? null,
    route: backendReport?.route ?? firstStats?.route ?? null,
    sessionFirstRoute: firstStats?.route ?? null,
    editRoute: [...editRoutes].length === 1 ? [...editRoutes][0] : [...editRoutes],
    fallbackReason: backendReport?.fallbackReason ?? firstStats?.fallbackReason ?? null,
    fallbackCodeUnits: firstStats?.fallbackCodeUnits ?? 0,
    nodes: coldResult.ok ? coldResult.document.nodes.length : (firstResult.ok ? firstResult.document.nodes.length : 0),
    diagnostics: coldResult.diagnostics.length,
    ok: coldResult.ok && firstResult.ok,
    peakRssMiB: round(maxRssKiB / 1024, 2),
  };
  process.stdout.write(`__NODE_BENCH_JSON__${JSON.stringify(payload)}\n`);
  process.exit(0);
}

const { values: cli } = parseArgs({
  options: {
    'docs-dir': { type: 'string', default: '../test_docs' },
    samples: { type: 'string', default: '7' },
    output: { type: 'string', default: 'artifacts/benchmark-real-long-docs.json' },
    only: { type: 'string' },
  },
});

const samples = Number(cli.samples);
assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 30, '--samples must be an integer between 1 and 30');
assert.ok(!cli.only || cli.only === 'node' || cli.only === 'browser', '--only must be "node" or "browser"');

const docsDir = resolve(repoRoot, cli['docs-dir']);
try {
  await access(docsDir);
} catch {
  throw new Error(`--docs-dir does not exist or is unreadable: ${docsDir}`);
}

const docs = [];
for (const meta of DOCS) {
  const filePath = resolve(docsDir, meta.file);
  let buf;
  try {
    buf = await readFile(filePath);
  } catch {
    throw new Error(`Missing required document in ${docsDir}: ${meta.file}`);
  }
  const text = buf.toString('utf8');
  docs.push({
    ...meta,
    path: filePath,
    bytes: buf.length,
    utf16Length: text.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  });
}

const outputPath = resolve(repoRoot, cli.output);
const tmpRoot = resolve(repoRoot, 'artifacts/.tmp-real-long-docs-bench');
const runNode = !cli.only || cli.only === 'node';
const runBrowser = !cli.only || cli.only === 'browser';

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
    const fullName = subpath === '.' ? 'reactive-md' : `reactive-md/${subpath.slice(2)}`;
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

function runNodeWorker(docPath, editSamples) {
  return new Promise((resolveWorker, rejectWorker) => {
    const selfPath = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [selfPath, '--__node-worker', docPath, String(editSamples)], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', rejectWorker);
    child.once('close', (code) => {
      if (code !== 0) {
        rejectWorker(new Error(`Node worker exited with ${code} for ${docPath}: ${stderr || stdout}`));
        return;
      }
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith('__NODE_BENCH_JSON__'));
      if (!line) {
        rejectWorker(new Error(`Node worker produced no JSON output for ${docPath}: ${stdout}\n${stderr}`));
        return;
      }
      resolveWorker(JSON.parse(line.slice('__NODE_BENCH_JSON__'.length)));
    });
  });
}

// Verify dist-library exists before running benchmarks.
await readFile(resolve(distLibDir, 'reactive-md.js'), 'utf8');

const nodeResults = {};
if (runNode) {
  for (const doc of docs) {
    const result = await runNodeWorker(doc.path, samples);
    nodeResults[doc.id] = result;
    console.log(
      `[node] ${doc.id}: import=${result.importMs}ms cold=${result.coldCompileMs}ms first=${result.sessionFirstMs}ms ` +
      `warmP50=${result.warmEditMs?.medianMs}ms route=${result.route} editRoute=${result.editRoute} rss=${result.peakRssMiB}MiB ok=${result.ok}`,
    );
  }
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
  '.md': 'text/plain; charset=utf-8',
};

let browserVersion = null;
const browserResults = {};

if (runBrowser) {
  await rm(tmpRoot, { recursive: true, force: true });
  const srcDir = resolve(tmpRoot, 'src');
  const distDir = resolve(tmpRoot, 'dist');
  await mkdir(srcDir, { recursive: true });

  const entrySource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from 'reactive-md/react';
import 'reactive-md/styles.css';

const rootEl = document.getElementById('root');
const reactRoot = createRoot(rootEl);

window.__runLongDocBench = async function (docMeta) {
  const fetchStart = performance.now();
  const res = await fetch('/docs/' + encodeURIComponent(docMeta.file));
  if (!res.ok) throw new Error('Failed to fetch doc: ' + res.status);
  const text = await res.text();
  const fetchMs = performance.now() - fetchStart;

  return new Promise((resolveDone, rejectDone) => {
    const startMs = performance.now();
    let firstDomMs = null;
    let fullDomMs = null;
    let twoFramesMs = null;
    let progressiveSeen = false;
    let domNodes = 0;

    const timer = setTimeout(() => {
      observer.disconnect();
      rejectDone(new Error('Timed out waiting for full DOM for ' + docMeta.id + ' (firstDom=' + firstDomMs + ')'));
    }, 90000);

    const finishCheck = () => {
      const article = rootEl.querySelector('article.local-document');
      if (!article) return;
      const heading = article.querySelector('h1');
      const titleOk = heading?.textContent?.includes(docMeta.title);
      if (firstDomMs === null && titleOk) {
        firstDomMs = performance.now() - startMs;
        progressiveSeen = article.getAttribute('data-rmd-progressive') === 'pending';
      }
      if (fullDomMs !== null) return;
      if (!titleOk) return;
      if (article.hasAttribute('data-rmd-progressive')) return;
      if (article.querySelector('[data-rmd-deferred]')) return;
      if (!article.textContent?.includes(docMeta.tail)) return;
      fullDomMs = performance.now() - startMs;
      domNodes = article.querySelectorAll('*').length;
      clearTimeout(timer);
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        twoFramesMs = performance.now() - startMs;
        resolveDone({
          fetchMs,
          compileAndFirstDomMs: firstDomMs,
          fullDomMs,
          twoFramesMs,
          progressiveSeen,
          domNodes,
        });
      }));
    };

    const observer = new MutationObserver(finishCheck);
    observer.observe(rootEl, { childList: true, subtree: true, attributes: true, characterData: true });
    reactRoot.render(createElement(LocalReactiveDocument, {
      source: text,
      compilerBackend: 'v3',
      progressive: true,
      colorScheme: 'light',
    }));
    finishCheck();
  });
};

window.__benchReady = true;
`;

  await writeFile(
    resolve(srcDir, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Long docs V3 benchmark</title></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>',
  );
  await writeFile(resolve(srcDir, 'entry.tsx'), entrySource);

  await build({
    configFile: false,
    root: srcDir,
    base: './',
    publicDir: false,
    logLevel: 'error',
    plugins: [react()],
    define: { 'process.env.NODE_ENV': '"production"' },
    resolve: {
      alias: buildExportAliases(),
      dedupe: ['react', 'react-dom'],
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      target: 'es2022',
      assetsInlineLimit: 0,
    },
  });

  const docByFile = new Map(docs.map((d) => [d.file, d.path]));
  let server;
  let browser;
  try {
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(url.pathname);
        if (pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
        if (pathname.startsWith('/docs/')) {
          const name = pathname.slice('/docs/'.length);
          const docPath = docByFile.get(name);
          if (!docPath) { res.writeHead(404).end(); return; }
          const buf = await readFile(docPath);
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(buf);
          return;
        }
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = resolve(distDir, rel);
        if (!filePath.startsWith(distDir + sep) && filePath !== join(distDir, 'index.html')) {
          res.writeHead(403).end();
          return;
        }
        const buf = await readFile(filePath);
        res.setHeader('Content-Type', MIME_TYPES[extname(filePath)] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.end(buf);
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
    browserVersion = browser.version();

    async function measureDocOnce(doc) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        colorScheme: 'light',
        serviceWorkers: 'block',
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(90_000);
        const errors = [];
        page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
        });

        await page.goto(`${origin}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => window.__benchReady === true, undefined, { timeout: 60_000 });
        const metrics = await page.evaluate(
          (meta) => window.__runLongDocBench(meta),
          { id: doc.id, file: doc.file, title: doc.title, tail: doc.tail },
        );

        let firstInteractiveMs = null;
        if (doc.interactive) {
          const { label, value, expectedText } = doc.interactive;
          await page.evaluate((expected) => {
            window.__interactiveDone = null;
            let start = null;
            const onInput = () => {
              if (start === null) start = performance.now();
              window.removeEventListener('input', onInput, true);
            };
            window.addEventListener('input', onInput, true);
            const check = () => {
              if (start !== null && document.body.textContent?.includes(expected)) {
                void document.body.offsetHeight;
                window.__interactiveDone = performance.now() - start;
                observer.disconnect();
              }
            };
            const observer = new MutationObserver(check);
            observer.observe(document.body, { childList: true, subtree: true, characterData: true });
            window.__checkInteractive = check;
          }, expectedText);
          await page.getByLabel(label, { exact: true }).fill(value);
          await page.waitForFunction(() => {
            window.__checkInteractive?.();
            return window.__interactiveDone !== null;
          }, undefined, { timeout: 30_000 });
          firstInteractiveMs = await page.evaluate(() => window.__interactiveDone);
        }

        assert.deepEqual(errors, [], `${doc.id} emitted browser errors: ${errors.join('; ')}`);
        return { ...metrics, firstInteractiveMs };
      } finally {
        await context.close();
      }
    }

    // 1 warmup context per doc (excluded from stats).
    for (const doc of docs) {
      await measureDocOnce(doc);
    }

    const raw = Object.fromEntries(docs.map((d) => [d.id, []]));
    for (let sampleIdx = 0; sampleIdx < samples; sampleIdx += 1) {
      const shift = sampleIdx % docs.length;
      const order = docs.slice(shift).concat(docs.slice(0, shift));
      for (const doc of order) {
        const row = await measureDocOnce(doc);
        raw[doc.id].push(row);
        console.log(
          `[browser] sample=${sampleIdx + 1}/${samples} ${doc.id}: fetch=${round(row.fetchMs)}ms ` +
          `firstDOM=${round(row.compileAndFirstDomMs)}ms fullDOM=${round(row.fullDomMs)}ms ` +
          `2rAF=${round(row.twoFramesMs)}ms${row.firstInteractiveMs !== null ? ` interact=${round(row.firstInteractiveMs)}ms` : ''}`,
        );
      }
    }

    for (const doc of docs) {
      const rows = raw[doc.id];
      browserResults[doc.id] = {
        domNodes: rows[0]?.domNodes ?? null,
        progressiveSeenCount: rows.filter((r) => r.progressiveSeen).length,
        fetchMs: summarize(rows.map((r) => r.fetchMs)),
        compileAndFirstDomMs: summarize(rows.map((r) => r.compileAndFirstDomMs)),
        fullDomMs: summarize(rows.map((r) => r.fullDomMs)),
        twoFramesMs: summarize(rows.map((r) => r.twoFramesMs)),
        firstInteractiveMs: doc.interactive ? summarize(rows.map((r) => r.firstInteractiveMs)) : null,
        samples: rows,
      };
    }
  } finally {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((ok) => server.close(ok));
    }
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  packageVersion: pkgJson.version,
  backend: 'v3',
  environment: {
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? null,
    browserVersion,
    channel: runBrowser ? (channel ?? 'chromium-bundled') : null,
    viewport: runBrowser ? '1440x1000' : null,
    samples,
    only: cli.only ?? 'all',
    docsDir,
  },
  docs: docs.map(({ path: _path, ...rest }) => rest),
  ...(runNode ? { node: nodeResults } : {}),
  ...(runBrowser ? { browser: browserResults } : {}),
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(`Saved real long-docs V3 benchmark report: ${outputPath}`);
