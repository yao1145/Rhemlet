import assert from 'node:assert/strict';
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

const REAL_DOC_SPECS = [
  { id: 'long-doc', files: ['Long doc.reactive.md', 'Long doc.rmd'], title: '星辰之链', tail: '来亲手…证明。' },
  { id: 'long-md', files: ['Long md.reactive.md', 'Long md.rmd'], title: '计算概论（B）期末 Cheat Sheet', tail: '比考前突击更可靠。' },
  { id: 'multi', files: ['Multi conponents.reactive.md', 'Multi conponents.rmd'], title: '全语法压力文档', tail: '填充段落 508' },
];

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

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExportAliases() {
  const entries = [];
  for (const [subpath, spec] of Object.entries(pkgJson.exports ?? {})) {
    if (subpath === './package.json' || subpath === './notices') continue;
    const target = typeof spec === 'string' ? spec : spec?.import;
    if (typeof target !== 'string') continue;
    const fullName = subpath === '.' ? '@rhemlet/engine' : `@rhemlet/engine/${subpath.slice(2)}`;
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

function buildProseLongFixture() {
  const sectionCount = 80;
  const anchorMarker = 'Synthetic warm-edit prose anchor ALPHA.';
  const sections = [];
  for (let i = 1; i <= sectionCount; i += 1) {
    const lead = `Section ${i} examines deterministic local-first document compilation pipelines, incremental block invalidation, and predictable rendering latency under sustained editing workloads.`;
    const proseA = [
      lead,
      `In this chapter we trace how **Markdown** tokens, _inline emphasis_, and \`inline code ${i}\` are lowered without sacrificing exact source range preservation across repeated revisions.`,
      i === 40
        ? anchorMarker
        : `Careful separation between parsing, semantic checking, and presentation ensures ordinary narrative paragraphs remain fast to parse and easy to reuse across sessions.`,
    ].join('\n');
    const proseB = [
      `When a reader scrolls through a long technical handbook, predictable layout geometry and compact DOM structures keep scrolling responsive while preserving accessible semantics and keyboard navigation.`,
      `Teams maintain clarity by keeping section ${i} self-contained with concise definitions, explicit invariants, and reproducible examples for boundary option verification.`,
      `Additional context for chapter ${i}: compilers should preserve strict diagnostics for malformed inputs while avoiding unnecessary fallback into full-document JS parsing paths.`,
      `Paragraph tail note ${i}: measured values reflect deterministic synthetic content with consistent byte density, balanced heading depth, and realistic inline formatting density.`,
      `Extended reference copy ${i}: documentation pipelines regularly combine multi-line prose paragraphs, bulleted checklists, and short illustrative code listings inside a single scrollable article.`,
      `Engineering guidance ${i}: keeping non-default compiler options on verified fast paths prevents silent regressions when hosts enable custom limits, embedding policies, or line-break rules.`,
      `Session continuity note ${i}: editing a single plain paragraph near the midpoint of a large document should reuse the vast majority of surrounding blocks rather than reparsing the entire file.`,
      `Maintenance summary ${i}: deterministic fixtures keep cross-platform comparisons reproducible on Windows, macOS, and Linux without depending on external local sample directories.`,
    ].join('\n\n');
    const bullets = [
      `- Verify cold compilation latency and repeat determinism for section ${i}.`,
      `- Confirm **warm edits** inside plain prose remain incremental with high block reuse.`,
      `- Check \`markdownBreaks\` line-break behavior across multi-line narrative text.`,
      `- Ensure static HTML island boundaries preserve heading anchors and source spans.`,
    ].join('\n');
    const code = [
      '```ts',
      `export function sectionMetric${i}(items: readonly number[]): number {`,
      `  return items.reduce((acc, value) => acc + value + ${i}, 0);`,
      '}',
      '```',
    ].join('\n');
    sections.push(`## Section ${i}: Compilation Notes\n\n${proseA}\n\n${bullets}\n\n${code}\n\n${proseB}`);
  }
  const source = [
    '# Prose Long Benchmark',
    '',
    'Deterministic ~200 KB pure Markdown fixture covering static Markdown, `htmlIslands`, and `markdownBreaks`.',
    '',
    ...sections,
    '',
    'End of prose-long synthetic fixture.',
    '',
  ].join('\n');
  return {
    id: 'prose-long',
    title: 'Prose Long Benchmark',
    tail: 'End of prose-long synthetic fixture.',
    source,
    bytes: Buffer.byteLength(source, 'utf8'),
    utf16Length: source.length,
    sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
    editAnchor: anchorMarker,
  };
}

function buildMixedLongFixture() {
  const sectionCount = 80;
  const anchorMarker = 'Mixed warm-edit prose anchor ALPHA.';
  const header = [
    '<theme name="default">',
    '',
    '# Mixed Long Benchmark',
    '',
    'Deterministic ~80 KB interactive document fixture exercising `ParsedLocal`, `htmlIslands`, `limits`, `embedding`, `hostComponents`, `strict: false`, and `streaming`.',
    '',
    '<slider bind="factor" label="Scale factor" initial="3" min="1" max="20">',
    '<computed name="doubled" value="{{ factor * 2 }}">',
    '<computed name="squared" value="{{ factor * factor }}">',
    '',
    '<panel title="Overview Summary">',
    '',
    'Current factor is **{{ factor }}**, doubled is **{{ doubled }}**, and squared is **{{ squared }}**.',
    '',
    'Inline formula: $E = mc^2$ and quadratic relation $f(x) = ax^2 + bx + c$.',
    '',
    '</panel>',
    '',
    '<table label="Scaled Metrics">',
    '| Metric | Expression |',
    '| --- | --- |',
    '| Linear | {{ factor * 10 }} |',
    '| Doubled | {{ doubled * 5 }} |',
    '| Quadratic | {{ squared * 2 }} |',
    '</table>',
    '',
    '| Column A | Column B | Column C |',
    '| --- | ---: | :---: |',
    '| Alpha | 10 | ok |',
    '| Bravo | 20 | ok |',
    '| Charlie | 30 | ok |',
    '',
  ].join('\n');

  const sections = [];
  for (let i = 1; i <= sectionCount; i += 1) {
    const body = i === 40
      ? anchorMarker
      : `Narrative paragraph ${i} explains how plain prose coexists with reactive bindings, expressions, and structured Markdown tables inside the same local document.`;
    const extra = [
      `Detail ${i}: **bold**, _italic_, and inline formula $x_${i} = ${i} \\cdot k$ appear periodically alongside standard Markdown paragraphs and lists.`,
      `Background ${i}: long mixed documents interleave ordinary narrative copy with reactive controls, computed summaries, and structured data tables so option boundaries stay realistic under editing.`,
      `Verification ${i}: incremental sessions should keep surrounding prose and unchanged widgets stable when a single paragraph near the middle changes between consecutive revisions.`,
      `Portability ${i}: deterministic content density ensures cold compile, repeat compile, first edit, and steady warm edit timings remain comparable across machines and CI environments.`,
      `- Checkpoint ${i}a: preserve deterministic output across option boundaries.`,
      `- Checkpoint ${i}b: keep mid-document prose edits incremental when islands are active.`,
    ].join('\n');
    const block = [
      `## Mixed Section ${i}`,
      '',
      body,
      '',
      extra,
    ];
    if (i % 10 === 0) {
      block.push(
        '',
        '$$',
        `S_{${i}} = \\sum_{k=1}^{${i}} k^2 = \\frac{${i}(${i}+1)(2\\cdot ${i}+1)}{6}`,
        '$$',
        '',
        `| Step | Value |`,
        `| --- | --- |`,
        `| ${i} | {{ factor + ${i} }} |`,
      );
    }
    sections.push(block.join('\n'));
  }

  const source = `${header}\n${sections.join('\n\n')}\n\nEnd of mixed-long synthetic fixture.\n`;
  return {
    id: 'mixed-long',
    title: 'Mixed Long Benchmark',
    tail: 'End of mixed-long synthetic fixture.',
    source,
    bytes: Buffer.byteLength(source, 'utf8'),
    utf16Length: source.length,
    sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
    editAnchor: anchorMarker,
  };
}

async function loadFixtures(docsDirArg) {
  if (!docsDirArg) {
    return [buildProseLongFixture(), buildMixedLongFixture()];
  }
  const docsDir = resolve(repoRoot, docsDirArg);
  await access(docsDir);
  const loaded = [];
  for (const spec of REAL_DOC_SPECS) {
    let foundPath = null;
    let foundFile = null;
    for (const candidate of spec.files) {
      const candidatePath = resolve(docsDir, candidate);
      try {
        await access(candidatePath);
        foundPath = candidatePath;
        foundFile = candidate;
        break;
      } catch {
        // try fallback extension
      }
    }
    if (!foundPath) {
      throw new Error(`Missing required document in ${docsDir}: tried ${spec.files.join(', ')}`);
    }
    const buf = await readFile(foundPath);
    const source = buf.toString('utf8');
    loaded.push({
      id: spec.id,
      file: foundFile,
      title: spec.title,
      tail: spec.tail,
      source,
      bytes: buf.length,
      utf16Length: source.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
      editAnchor: null,
    });
  }
  return loaded;
}

function buildEditPair(fixture) {
  if (fixture.editAnchor) {
    const idx = fixture.source.indexOf(fixture.editAnchor);
    assert.ok(idx !== -1, `Expected edit anchor missing in ${fixture.id}`);
    const prefix = fixture.source.slice(0, idx);
    const suffix = fixture.source.slice(idx + fixture.editAnchor.length);
    const altB = fixture.editAnchor.replace('ALPHA', 'BRAVO');
    return {
      editA: `${prefix}${fixture.editAnchor}${suffix}`,
      editB: `${prefix}${altB}${suffix}`,
    };
  }
  // Find a plain prose paragraph near the middle of an arbitrary document.
  const source = fixture.source;
  const blocks = [];
  let cursor = 0;
  let inFence = false;
  const chunks = source.split(/\r?\n\r?\n/);
  for (let i = 0; i < chunks.length; i += 1) {
    const raw = chunks[i];
    const start = source.indexOf(raw, cursor);
    cursor = start + raw.length;
    const fenceMatches = raw.match(/^(?:```|~~~)/gm);
    if (fenceMatches) {
      for (const _ of fenceMatches) inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = raw.trim();
    if (trimmed.length < 16) continue;
    if (/^(#|[-*+]\s|\d+\.\s|>|\||<|\$\$|```|~~~)/.test(trimmed)) continue;
    if (/[<>`$|\{\}]/.test(trimmed)) continue;
    blocks.push({ start, end: start + raw.length, raw });
  }
  if (blocks.length > 0) {
    const mid = Math.floor(source.length / 2);
    blocks.sort((a, b) => Math.abs((a.start + a.end) / 2 - mid) - Math.abs((b.start + b.end) / 2 - mid));
    const chosen = blocks[0];
    const prefix = source.slice(0, chosen.end);
    const suffix = source.slice(chosen.end);
    return {
      editA: `${prefix} ALPHA${suffix}`,
      editB: `${prefix} BRAVO${suffix}`,
    };
  }
  return {
    editA: `${source}\n\nWarm edit revision ALPHA.`,
    editB: `${source}\n\nWarm edit revision BRAVO.`,
  };
}

function buildNodeCases(createLocalConfig) {
  const defaultConfig = createLocalConfig();
  return [
    { id: 'default', options: undefined, phase: 'final' },
    { id: 'empty-opts', options: {}, phase: 'final' },
    { id: 'markdown-breaks', options: { markdownBreaks: true }, phase: 'final' },
    { id: 'html-all-on', options: { enableCss: true, enableJavaScript: true, enableExtendedHtml: true }, phase: 'final' },
    { id: 'strict-false', options: { strict: false }, phase: 'final' },
    { id: 'strict-false-breaks', options: { strict: false, markdownBreaks: true }, phase: 'final' },
    { id: 'strict-false-limits', options: { strict: false, limits: { maxSyntaxNodes: 250_000 } }, phase: 'final' },
    { id: 'limits-nodes-250k', options: { limits: { maxSyntaxNodes: 250_000 } }, phase: 'final' },
    { id: 'limits-work-50m', options: { limits: { maxParseWork: 50_000_000 } }, phase: 'final' },
    { id: 'html-islands', options: { htmlIslands: true }, phase: 'final' },
    { id: 'embedding-slots', options: { embedding: { allowExternalSlots: true } }, phase: 'final' },
    { id: 'embedding-literal', options: { embedding: { expressions: 'literal', onUnsupported: 'fallback' } }, phase: 'final' },
    {
      id: 'host-components',
      options: { hostComponents: [{ name: 'host-badge', form: 'leaf', props: { label: { kind: 'string' } } }] },
      phase: 'final',
    },
    { id: 'observer-trace', options: { observer: { onTrace: () => {} } }, phase: 'final' },
    { id: 'streaming-clean', options: { sourcePhase: 'streaming' }, phase: 'streaming' },
    { id: 'config-default', options: { config: defaultConfig }, phase: 'final' },
  ];
}

const BROWSER_CASES = [
  { id: 'default', props: { progressive: true } },
  { id: 'progressive-false', props: { progressive: false } },
  { id: 'html-islands-false', props: { progressive: true, compileOptions: { htmlIslands: false } } },
  { id: 'strict-false', props: { progressive: true, compileOptions: { strict: false } } },
  { id: 'strict-false-breaks', props: { progressive: true, compileOptions: { strict: false, markdownBreaks: true } } },
  { id: 'embedding-slots', props: { progressive: true, compileOptions: { embedding: { allowExternalSlots: true } } } },
  {
    id: 'embedding-no-images',
    props: { progressive: true, compileOptions: { embedding: { allowImages: false, onUnsupported: 'fallback' } } },
  },
  { id: 'streaming', props: { progressive: true, sourcePhase: 'streaming' } },
  { id: 'on-source-navigate', props: { progressive: true }, onSourceNavigate: true },
];

function padRight(text, width) {
  const s = String(text ?? '-');
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function formatTable(headers, rows) {
  const widths = headers.map((h, col) => Math.max(h.length, ...rows.map((r) => String(r[col] ?? '-').length)));
  const sepLine = widths.map((w) => '-'.repeat(w)).join('-+-');
  const formatRow = (cols) => cols.map((c, idx) => padRight(c, widths[idx])).join(' | ');
  return [formatRow(headers), sepLine, ...rows.map(formatRow)].join('\n');
}

const { values: cli } = parseArgs({
  options: {
    samples: { type: 'string', default: '10' },
    warmups: { type: 'string', default: '2' },
    'browser-samples': { type: 'string', default: '3' },
    only: { type: 'string' },
    'docs-dir': { type: 'string' },
    output: { type: 'string', default: 'artifacts/benchmark-option-boundaries.json' },
  },
});

const samples = Number(cli.samples);
const warmups = Number(cli.warmups);
const browserSamples = Number(cli['browser-samples']);
assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 100, '--samples must be an integer between 1 and 100');
assert.ok(Number.isSafeInteger(warmups) && warmups >= 0 && warmups <= 20, '--warmups must be an integer between 0 and 20');
assert.ok(
  Number.isSafeInteger(browserSamples) && browserSamples >= 1 && browserSamples <= 20,
  '--browser-samples must be an integer between 1 and 20',
);
assert.ok(!cli.only || cli.only === 'node' || cli.only === 'browser', '--only must be "node" or "browser"');

const runNode = !cli.only || cli.only === 'node';
const runBrowser = !cli.only || cli.only === 'browser';
const outputPath = resolve(repoRoot, cli.output);
const tmpRoot = resolve(repoRoot, 'artifacts/.tmp-option-boundaries-bench');

// Verify dist-library exists before running benchmarks.
const rhemletEntryPath = resolve(distLibDir, 'rhemlet.js');
const sdkEntryPath = resolve(distLibDir, 'rhemlet-sdk.js');
await access(rhemletEntryPath);
await access(sdkEntryPath);

const fixtures = await loadFixtures(cli['docs-dir']);
const nodeResults = {};
const browserResults = {};
let browserVersion = null;
const channel = process.env.PLAYWRIGHT_CHANNEL !== undefined
  ? (process.env.PLAYWRIGHT_CHANNEL || undefined)
  : (process.platform === 'win32' ? 'msedge' : undefined);

if (runNode) {
  const { compileLocal, createLocalCompileSession } = await import(pathToFileURL(rhemletEntryPath).href);
  const { createLocalConfig } = await import(pathToFileURL(sdkEntryPath).href);
  const nodeCases = buildNodeCases(createLocalConfig);

  for (const fixture of fixtures) {
    const { editA, editB } = buildEditPair(fixture);
    const fixtureCases = {};
    for (const caseDef of nodeCases) {
      const coldStart = performance.now();
      const coldResult = compileLocal(fixture.source, caseDef.options);
      const coldCompileMs = performance.now() - coldStart;

      for (let w = 0; w < warmups; w += 1) {
        compileLocal(fixture.source, caseDef.options);
      }
      const repeatSamples = [];
      for (let s = 0; s < samples; s += 1) {
        const start = performance.now();
        compileLocal(fixture.source, caseDef.options);
        repeatSamples.push(performance.now() - start);
      }

      const session = createLocalCompileSession({ backend: 'v3' });
      try {
        const firstStart = performance.now();
        const firstResult = session.compile(fixture.source, caseDef.options, caseDef.phase);
        const sessionFirstMs = performance.now() - firstStart;
        const firstStats = session.stats;

        // First warm edit on a mid-document plain prose paragraph.
        const firstEditStart = performance.now();
        const firstEditResult = session.compile(editB, caseDef.options, caseDef.phase);
        const firstEditMs = performance.now() - firstEditStart;
        const firstEditStats = session.stats;

        for (let w = 0; w < warmups; w += 1) {
          session.compile(w % 2 === 0 ? editA : editB, caseDef.options, caseDef.phase);
        }
        const warmEditSamples = [];
        const editRoutes = new Set();
        const editModes = new Set();
        let lastEditStats = firstEditStats;
        for (let s = 0; s < samples; s += 1) {
          const edited = s % 2 === 0 ? editB : editA;
          const start = performance.now();
          session.compile(edited, caseDef.options, caseDef.phase);
          warmEditSamples.push(performance.now() - start);
          lastEditStats = session.stats;
          if (lastEditStats?.route) editRoutes.add(lastEditStats.route);
          if (lastEditStats?.mode) editModes.add(lastEditStats.mode);
        }

        const diagnostics = coldResult.diagnostics ?? [];
        const diagCodes = [...new Set(diagnostics.map((d) => d.code))];
        fixtureCases[caseDef.id] = {
          phase: caseDef.phase,
          ok: Boolean(coldResult.ok && firstResult.ok && firstEditResult.ok),
          diagnostics: diagnostics.length,
          diagnosticCodes: diagCodes,
          coldCompileMs: round(coldCompileMs),
          repeatCompileMs: summarize(repeatSamples),
          sessionFirstMs: round(sessionFirstMs),
          firstBackend: firstStats?.backend ?? null,
          firstRoute: firstStats?.route ?? null,
          firstMode: firstStats?.mode ?? null,
          firstTotalBlocks: firstStats?.totalBlocks ?? null,
          firstEditMs: round(firstEditMs),
          firstEditRoute: firstEditStats?.route ?? null,
          firstEditMode: firstEditStats?.mode ?? null,
          firstEditReusedBlocks: firstEditStats?.reusedBlocks ?? null,
          firstEditTotalBlocks: firstEditStats?.totalBlocks ?? null,
          warmEditMs: summarize(warmEditSamples),
          editRoute: editRoutes.size === 1 ? [...editRoutes][0] : [...editRoutes],
          editMode: editModes.size === 1 ? [...editModes][0] : [...editModes],
          reusedBlocks: lastEditStats?.reusedBlocks ?? null,
          totalBlocks: lastEditStats?.totalBlocks ?? null,
        };
      } finally {
        session.dispose();
      }
    }
    nodeResults[fixture.id] = fixtureCases;

    console.log(`\n[node] ${fixture.id} (${fixture.bytes} bytes)`);
    console.log(formatTable(
      ['case', 'ok', 'diag', 'coldMs', 'repP50', 'firstMs', 'firstRoute', '1stEdit', '1stERoute', 'warmP50', 'eRoute', 'reused/tot'],
      nodeCases.map((c) => {
        const r = fixtureCases[c.id];
        return [
          c.id,
          r.ok,
          r.diagnostics,
          r.coldCompileMs,
          r.repeatCompileMs?.medianMs,
          r.sessionFirstMs,
          r.firstRoute,
          r.firstEditMs,
          r.firstEditRoute,
          r.warmEditMs?.medianMs,
          Array.isArray(r.editRoute) ? r.editRoute.join(',') : r.editRoute,
          `${r.reusedBlocks ?? '-'}/${r.totalBlocks ?? '-'}`,
        ];
      }),
    ));
  }
}

if (runBrowser) {
  await rm(tmpRoot, { recursive: true, force: true });
  const srcDir = resolve(tmpRoot, 'src');
  const distDir = resolve(tmpRoot, 'dist');
  await mkdir(srcDir, { recursive: true });

  const entrySource = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from '@rhemlet/engine/react';
import '@rhemlet/engine/styles.css';

const rootEl = document.getElementById('root');
const reactRoot = createRoot(rootEl);

window.__runOptionBench = async function (docMeta, caseConfig) {
  const res = await fetch('/docs/' + encodeURIComponent(docMeta.id));
  if (!res.ok) throw new Error('Failed to fetch doc: ' + res.status);
  const text = await res.text();

  const props = {
    source: text,
    compilerBackend: 'v3',
    colorScheme: 'light',
    ...(caseConfig.props ?? {}),
  };
  if (caseConfig.onSourceNavigate) {
    props.onSourceNavigate = () => {};
  }

  return new Promise((resolveDone, rejectDone) => {
    const startMs = performance.now();
    let firstDomMs = null;
    let fullDomMs = null;
    let twoRafMs = null;
    let progressivePending = false;
    let domNodes = 0;
    let islands = 0;

    const timer = setTimeout(() => {
      observer.disconnect();
      rejectDone(new Error('Timed out waiting for full DOM for ' + docMeta.id + '/' + caseConfig.id + ' (firstDom=' + firstDomMs + ')'));
    }, 90000);

    const finishCheck = () => {
      const article = rootEl.querySelector('article.local-document');
      if (!article) return;
      const heading = article.querySelector('h1');
      const titleOk = (heading?.textContent?.includes(docMeta.title)) || (article.textContent?.includes(docMeta.title));
      if (firstDomMs === null && titleOk) {
        firstDomMs = performance.now() - startMs;
        progressivePending = article.getAttribute('data-rhm-progressive') === 'pending';
      }
      if (fullDomMs !== null) return;
      if (!titleOk) return;
      if (article.hasAttribute('data-rhm-progressive')) return;
      if (article.querySelector('[data-rhm-deferred]')) return;
      if (docMeta.tail && !article.textContent?.includes(docMeta.tail)) return;
      fullDomMs = performance.now() - startMs;
      domNodes = article.querySelectorAll('*').length;
      islands = article.querySelectorAll('[data-rhm-html-island]').length;
      clearTimeout(timer);
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        twoRafMs = performance.now() - startMs;
        resolveDone({
          firstDomMs,
          fullDomMs,
          twoRafMs,
          domNodes,
          islands,
          progressivePending,
        });
      }));
    };

    const observer = new MutationObserver(finishCheck);
    observer.observe(rootEl, { childList: true, subtree: true, attributes: true, characterData: true });
    reactRoot.render(createElement(LocalReactiveDocument, props));
    finishCheck();
  });
};

window.__benchReady = true;
`;

  await writeFile(
    resolve(srcDir, 'index.html'),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Option boundaries benchmark</title></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>',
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

  const docById = new Map(fixtures.map((d) => [d.id, d.source]));
  let server;
  let browser;
  try {
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(url.pathname);
        if (pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
        if (pathname.startsWith('/docs/')) {
          const id = pathname.slice('/docs/'.length);
          const source = docById.get(id);
          if (source === undefined) { res.writeHead(404).end(); return; }
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(source);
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

    async function measureCaseOnce(fixture, caseConfig) {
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
          ({ docMeta, cfg }) => window.__runOptionBench(docMeta, cfg),
          {
            docMeta: { id: fixture.id, title: fixture.title, tail: fixture.tail },
            cfg: caseConfig,
          },
        );
        assert.deepEqual(errors, [], `${fixture.id}/${caseConfig.id} emitted browser errors: ${errors.join('; ')}`);
        return metrics;
      } finally {
        await context.close();
      }
    }

    for (const fixture of fixtures) {
      const fixtureCases = {};
      for (const caseConfig of BROWSER_CASES) {
        // 1 warmup fresh context excluded from stats.
        await measureCaseOnce(fixture, caseConfig);
        const rows = [];
        for (let s = 0; s < browserSamples; s += 1) {
          rows.push(await measureCaseOnce(fixture, caseConfig));
        }
        fixtureCases[caseConfig.id] = {
          domNodes: rows[0]?.domNodes ?? null,
          islands: rows[0]?.islands ?? null,
          progressivePending: rows.some((r) => r.progressivePending),
          progressivePendingCount: rows.filter((r) => r.progressivePending).length,
          firstDomMs: summarize(rows.map((r) => r.firstDomMs)),
          fullDomMs: summarize(rows.map((r) => r.fullDomMs)),
          twoRafMs: summarize(rows.map((r) => r.twoRafMs)),
        };
      }
      browserResults[fixture.id] = fixtureCases;

      console.log(`\n[browser] ${fixture.id} (${fixture.bytes} bytes, samples=${browserSamples})`);
      console.log(formatTable(
        ['case', 'firstDomP50', 'fullDomP50', 'twoRafP50', 'domNodes', 'islands', 'progPending'],
        BROWSER_CASES.map((c) => {
          const r = fixtureCases[c.id];
          return [
            c.id,
            r.firstDomMs?.medianMs,
            r.fullDomMs?.medianMs,
            r.twoRafMs?.medianMs,
            r.domNodes,
            r.islands,
            `${r.progressivePendingCount}/${browserSamples}`,
          ];
        }),
      ));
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
  version: pkgJson.version,
  node: process.version,
  cpu: cpus()[0]?.model ?? null,
  platform: platform(),
  arch: arch(),
  browserVersion,
  channel: runBrowser ? (channel ?? 'chromium-bundled') : null,
  samples,
  warmups,
  browserSamples,
  only: cli.only ?? 'all',
  docsDir: cli['docs-dir'] ? resolve(repoRoot, cli['docs-dir']) : null,
  docs: fixtures.map(({ source: _source, editAnchor: _anchor, ...meta }) => meta),
  nodeResults,
  browserResults,
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(`\nSaved option-boundaries benchmark report: ${outputPath}`);
