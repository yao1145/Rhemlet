import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileLocal, createLocalRuntime, createLocalStateFile, createShareableHtml } from 'reactive-md';
import { createCompilerV3Session } from 'reactive-md/compiler/v3';
import { renderLocalPdf } from 'reactive-md/pdf';
import { renderLocalStaticDocument } from 'reactive-md/react/server';

const cli = fileURLToPath(new URL('./bin/reactive-md.mjs', import.meta.resolve('reactive-md/package.json')));
const screenCss = readFileSync(new URL(import.meta.resolve('reactive-md/styles.css')), 'utf8');
const mathCss = readFileSync(new URL(import.meta.resolve('reactive-md/styles/math.css')), 'utf8');
const printCss = readFileSync(new URL(import.meta.resolve('reactive-md/print.css')), 'utf8');
const directory = mkdtempSync(join(tmpdir(), 'reactive-md-pdf-check-'));

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    return await import('playwright-core');
  }
}

function cliPdf(input, name, ...flags) {
  const output = join(directory, name + '.pdf');
  const result = spawnSync(process.execPath, [cli, 'build', input, '--format', 'pdf', '-o', output, ...flags], { encoding: 'utf8' });
  assert.ifError(result.error);
  return { ...result, output };
}

function pdftotextCandidates() {
  const candidates = [];
  if (process.env.PDFTOTEXT) candidates.push(process.env.PDFTOTEXT);
  candidates.push('pdftotext');
  if (process.platform === 'win32') {
    const located = spawnSync('where', ['pdftotext'], { encoding: 'utf8' });
    if (located.status === 0) {
      for (const line of located.stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return [...new Set(candidates)];
}

/** Xpdf builds lack -bbox, so prefer the first pdftotext that accepts it. */
let pdftotext = null;
function resolvePdftotext(pdf) {
  if (pdftotext !== null) return pdftotext;
  let plain = null;
  for (const binary of pdftotextCandidates()) {
    const text = spawnSync(binary, [pdf, '-'], { encoding: 'utf8' });
    if (text.error || text.status !== 0) continue;
    plain ??= binary;
    const bbox = spawnSync(binary, ['-bbox', pdf, '-'], { encoding: 'utf8' });
    if (!bbox.error && bbox.status === 0 && /<page\b/.test(bbox.stdout)) {
      pdftotext = { text: binary, bbox: binary };
      return pdftotext;
    }
  }
  pdftotext = { text: plain, bbox: null };
  return pdftotext;
}

function readPdf(path, ...options) {
  const resolved = resolvePdftotext(path);
  const binary = options.includes('-bbox') ? resolved.bbox : resolved.text;
  assert.ok(binary, options.includes('-bbox')
    ? 'pdftotext lacks -bbox support; install poppler to check page geometry.'
    : 'pdftotext is not available.');
  return execFileSync(binary, [...options, path, '-'], { encoding: 'utf8' });
}

function boxForWord(path) {
  const xml = readPdf(path, '-bbox');
  const page = /<page width="([\d.]+)"/.exec(xml);
  const word = /<word xMin="(-?[\d.]+)" yMin="(-?[\d.]+)"[^>]*>MarginMarker<\/word>/.exec(xml);
  assert.ok(page && word, 'PDF did not contain the layout marker');
  return { width: Number(page[1]), x: Number(word[1]), y: Number(word[2]) };
}

try {
  const paragraphs = Array.from({ length: 160 }, (_, index) =>
    `<p>PdfParagraph${String(index + 1).padStart(4, '0')}</p>`).join('\n');
  const embedded = Array.from({ length: 80 }, (_, index) =>
    `<p>EmbeddedParagraph${String(index + 1).padStart(4, '0')}</p>`).join('');
  const source = [
    '<css>h3 { display: none; }</css>', '', '## People', '',
    '<slider bind="people" label="People" initial="2" min="1" max="20" css="max-width: 24rem">',
    '', 'People: {{ people }}', '', `<iframe title="Example" srcdoc="${embedded}"></iframe>`,
    '', '<javascript>await rmd.set("people", 10)</javascript>', '', '### HiddenByAuthorCss', '', paragraphs,
  ].join('\n');
  const compileOptions = { enableCss: true, enableJavaScript: true, enableExtendedHtml: true };
  const v3 = createCompilerV3Session();
  const compiled = v3.compile(source, compileOptions);
  assert.equal(v3.stats.backend, 'v3');
  assert.deepStrictEqual(compiled, compileLocal(source, compileOptions));
  v3.dispose();
  assert.ok(compiled.ok, JSON.stringify(compiled.diagnostics));
  const runtime = createLocalRuntime(compiled.document);
  try {
    assert.deepEqual(runtime.setParameter('people', 7), []);
    const rendered = renderLocalStaticDocument({ document: compiled.document, runtime, capabilityGrants: compileOptions });
    assert.ok(rendered.ok, JSON.stringify(rendered.diagnostics));
    const html = createShareableHtml({
      title: 'Mixed document PDF', source, compileOptions, mode: 'static', css: printCss,
      staticMarkup: rendered.markup,
      state: createLocalStateFile(compiled.document, runtime.snapshot().state),
    });
    const pdf = join(directory, 'mixed.pdf');
    writeFileSync(pdf, await renderLocalPdf(html));
    const extracted = readPdf(pdf);
    assert.equal([...extracted.matchAll(/PdfParagraph\d{4}/g)].length, 160, 'Print lost or duplicated paragraphs');
    assert.match(extracted, /PdfParagraph0160/);
    assert.equal([...new Set(extracted.match(/EmbeddedParagraph\d{4}/g))].length, 80, 'Print lost embedded paragraphs');
    for (const marker of ['EmbeddedParagraph0001', 'EmbeddedParagraph0080']) {
      assert.equal(extracted.split(marker).length, 2, `${marker} must appear exactly once`);
    }
    assert.match(extracted, /People:\s*7/);
    assert.doesNotMatch(extracted, /People:\s*10|HiddenByAuthorCss/);
    assert.ok(extracted.split('\f').length > 1, 'Print did not paginate the surrounding paragraphs');
    console.log('PASS the mixed document preserves its static state, CSS and paginates both the embedded and surrounding paragraphs');
  } finally {
    runtime.dispose();
  }

  const article = join(directory, 'margins.reactive.md');
  writeFileSync(article, '# MarginMarker\n\nUse local-sdk-unavailable here.\n\n`data-rmd-extension-error=`');
  const noMargin = cliPdf(article, 'no-margin', '--pdf-paper', 'A4', '--pdf-margin', '0mm');
  const hugeMargin = cliPdf(article, 'large-margin', '--pdf-paper', 'a4', '--pdf-margin', '35mm');
  const letter = cliPdf(article, 'letter', '--pdf-paper', 'Letter');
  for (const result of [noMargin, hugeMargin, letter]) assert.equal(result.status, 0, result.stderr);
  if (resolvePdftotext(noMargin.output).bbox === null) {
    console.log('SKIP A4 and Letter page sizes and explicit margins: pdftotext does not support -bbox.');
  } else {
    const baselineBox = boxForWord(noMargin.output);
    const marginBox = boxForWord(hugeMargin.output);
    assert.ok(Math.abs(baselineBox.width - 595) < 2);
    assert.ok(Math.abs(boxForWord(letter.output).width - 612) < 2);
    for (const axis of ['x', 'y']) {
      const shift = marginBox[axis] - baselineBox[axis];
      assert.ok(shift > 96 && shift < 103, `Expected a 35 mm shift on ${axis}, got ${shift} pt`);
    }
    console.log('PASS A4 and Letter, explicit margins, and plain text containing diagnostic identifiers');
  }

  const cleanProbeDoc = compileLocal('# Probe\n\nCleanPdfBodyMarker');
  assert.ok(cleanProbeDoc.ok, JSON.stringify(cleanProbeDoc.diagnostics));
  const cleanProbeHtml = createShareableHtml({
    title: 'Clean probe',
    source: cleanProbeDoc.document.source,
    mode: 'static',
    css: 'body { color: black; }',
    staticMarkup: '<article class="md-document">'
      + '<div class="local-extension-error" role="alert" data-local-extension-error="">The document compiler configuration differs from the installed renderer. Recompile with the same host.config.</div>'
      + '<p class="local-extension-error" role="alert">Standalone static alert marker</p>'
      + '<span class="local-error" role="alert">Cannot compute probe error</span>'
      + '<span class="local-host-unavailable">Host component probe unavailable</span>'
      + '<p>CleanPdfBodyMarker</p><div class="md-alert" role="alert">AuthorCalloutKept</div></article>',
    state: createLocalStateFile(cleanProbeDoc.document, cleanProbeDoc.document.initialState),
  });
  const cleanProbePdf = join(directory, 'clean-probe.pdf');
  writeFileSync(cleanProbePdf, await renderLocalPdf(cleanProbeHtml));
  const cleanProbeText = readPdf(cleanProbePdf);
  assert.match(cleanProbeText, /CleanPdfBodyMarker/);
  assert.match(cleanProbeText, /AuthorCalloutKept/);
  assert.doesNotMatch(cleanProbeText, /compiler configuration differs|Standalone static alert marker|Cannot compute probe error|Host component probe unavailable/);
  console.log('PASS PDF output omits engine diagnostic banners and component error chrome');

  const broken = join(directory, 'broken.reactive.md');
  writeFileSync(broken, '# Broken image\n\n![Broken raster](broken.png)');
  writeFileSync(join(directory, 'broken.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const relaxed = cliPdf(broken, 'broken-relaxed');
  assert.equal(relaxed.status, 0, relaxed.stderr);
  assert.match(relaxed.stderr, /local\.pdf\.image-decode/);
  assert.ok(existsSync(relaxed.output));
  const strict = cliPdf(broken, 'broken-strict', '--strict');
  assert.notEqual(strict.status, 0);
  assert.match(strict.stderr, /local\.pdf\.image-decode/);
  assert.ok(!existsSync(strict.output), 'Strict failure wrote a PDF');
  console.log('PASS corrupt images warn by default and stop strict export');

  const richSource = [
    '# LaTeX and Static Controls',
    '',
    'Inline root: $\\sqrt{a^2+b^2}$.',
    '',
    '$$\\sqrt{\\frac{a^2+b^2}{c^2+d^2}}$$',
    '',
    '$$\\overbrace{a+b}^{2} = \\underbrace{x+y}_{2}$$',
    '',
    '$$A \\xrightarrow{\\text{step}} B$$',
    '',
    '$$\\ce{2H2 + O2 -> 2H2O}$$',
    '',
    '<slider bind="gain" label="Gain" initial="45" min="0" max="100">',
    '',
    '<input bind="author" label="Author" initial="Ada Lovelace">',
    '',
    '<toggle bind="enabled" label="Enabled" initial="true">',
    '',
    '<coordinate bind-x="px" bind-y="py" label="Point" initial-x="2" initial-y="-1" x-min="-5" x-max="5" y-min="-5" y-max="5">',
  ].join('\n');
  const richCompiled = compileLocal(richSource);
  assert.ok(richCompiled.ok, JSON.stringify(richCompiled.diagnostics));
  const richRuntime = createLocalRuntime(richCompiled.document);
  try {
    const richRendered = renderLocalStaticDocument({
      document: richCompiled.document,
      runtime: richRuntime,
    });
    assert.ok(richRendered.ok, JSON.stringify(richRendered.diagnostics));
    const richHtml = createShareableHtml({
      title: 'Reactive MD',
      source: richSource,
      mode: 'static',
      css: [screenCss, mathCss, printCss].join('\n'),
      staticMarkup: richRendered.markup,
      state: createLocalStateFile(richCompiled.document, richRuntime.snapshot().state),
    });
    const richPdf = join(directory, 'latex-controls.pdf');
    writeFileSync(richPdf, await renderLocalPdf(richHtml));
    const richText = readPdf(richPdf);
    assert.match(richText, /Ada Lovelace/);
    assert.match(richText, /Gain/);
    assert.doesNotMatch(richText, /Reactive MD|about:blank|about:srcdoc/);

    const { chromium } = await loadPlaywright();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: 'block' });
      const page = await context.newPage();
      await page.emulateMedia({ media: 'print' });
      await page.setContent(richHtml, { waitUntil: 'load' });
      await page.evaluate(() => {
        document.title = '';
      });
      const geometry = await page.evaluate(() => {
        const katexSvgs = [...document.querySelectorAll('.katex svg')].map((el) => {
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height };
        });
        const tracks = [...document.querySelectorAll('[data-rmd-part="track"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height };
        });
        const thumbs = [...document.querySelectorAll('[data-rmd-part="thumb"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height };
        });
        return { katexSvgs, tracks, thumbs };
      });
      assert.ok(geometry.katexSvgs.length > 0, 'Expected at least one .katex svg element');
      for (const box of geometry.katexSvgs) {
        assert.ok(box.width > 0 && box.height > 0, `Collapsed .katex svg bounding box: ${JSON.stringify(box)}`);
      }
      assert.ok(geometry.tracks.length > 0, 'Expected a static slider track');
      assert.ok(geometry.thumbs.length > 0, 'Expected a static slider thumb');
      for (const box of [...geometry.tracks, ...geometry.thumbs]) {
        assert.ok(box.width > 0 && box.height > 0, `Collapsed slider part bounding box: ${JSON.stringify(box)}`);
      }
      const headerFooterPdf = join(directory, 'latex-header-footer.pdf');
      writeFileSync(headerFooterPdf, await page.pdf({
        format: 'A4',
        printBackground: true,
        displayHeaderFooter: true,
      }));
      const headerFooterText = readPdf(headerFooterPdf);
      assert.doesNotMatch(headerFooterText, /Reactive MD|about:blank|about:srcdoc/);
    } finally {
      await browser.close();
    }
    console.log('PASS LaTeX SVG geometry, static slider parts, and clean PDF headers/footers');
  } finally {
    richRuntime.dispose();
  }
} finally {
  const name = relative(tmpdir(), directory);
  assert.ok(name.startsWith('reactive-md-pdf-check-') && !isAbsolute(name));
  rmSync(directory, { recursive: true, force: true });
}
