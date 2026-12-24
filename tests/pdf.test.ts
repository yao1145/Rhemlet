import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { checkLocalPdfSupport, renderLocalPdf, type LocalPlaywrightApi } from '../src/pdf';
import { compileLocal } from '../src/local/compilation/compiler';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import { createLocalStateFile } from '../src/local/runtime/state';
import { createShareableHtml } from '../src/shareable';
import { LocalDocumentView } from '../src/react';
import type { LocalCompileOptions } from '../src/local/types';
import { prepareLocalPrintHtml, waitForLocalPrintImages } from '../src/export/print-document';
import { sanitizeLocalHtmlDocument } from '../src/local/html/html';

function compile(source: string, options: LocalCompileOptions = {}) {
  const result = compileLocal(source, options);
  if (!result.ok) throw new Error(result.diagnostics.map((item) => item.message).join('; '));
  return result.document;
}

/** Engine envelope around legacy whole-document markup. */
function nativeEnvelope(source: string): string {
  const document = { ...compile(''), source };
  const { markup } = sanitizeLocalHtmlDocument(source, {
    enableCss: true, enableJavaScript: false, enableExtendedHtml: false,
  }, 1_000);
  const escaped = markup.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return createShareableHtml({
    title: 'Print',
    source,
    state: createLocalStateFile(document, document.initialState),
    staticMarkup: `<div class="reactive-md-native-document"><iframe class="reactive-md-native-frame" sandbox="" srcdoc="${escaped}"></iframe></div>`,
    css: 'body { color: black; }',
    mode: 'static',
    compileOptions: { enableCss: true },
  });
}

describe('prepareLocalPrintHtml', () => {
  it('lifts a static native srcdoc body and its styles to the top-level page', () => {
    const source = '<!doctype html><html><head><style>.card{color:red}</style></head>'
      + '<body class="printable"><div class="card"><p>First</p><p>Second</p></div></body></html>';
    const html = nativeEnvelope(source);
    expect(html).toContain('reactive-md-native-frame');
    const prepared = prepareLocalPrintHtml(html);
    expect(prepared).toContain('First');
    expect(prepared).toContain('Second');
    expect(prepared).toContain('.card{color:red}');
    expect(prepared).not.toContain('reactive-md-native-frame');
    expect(prepared).not.toContain('srcdoc=');
    expect(prepared).toContain('<body class="printable">');
    expect(prepared).toContain('body { color: black; }');
  });

  it('returns ordinary HTML and non-engine frames byte-for-byte', () => {
    const document = compile('There are {{ 2 }} people.');
    const staticHtml = createShareableHtml({
      title: 'Markdown',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: '<article class="md-document"><p>There are 2 people.</p></article>',
      css: 'body { color: black; }',
      mode: 'static',
    });
    expect(prepareLocalPrintHtml(staticHtml)).toBe(staticHtml);

    const example = '<!doctype html><html><head></head><body><div class="reactive-md-native-document">'
      + '<iframe class="reactive-md-native-frame" sandbox="" srcdoc="<p>Example</p>"></iframe></div></body></html>';
    expect(prepareLocalPrintHtml(example)).toBe(example);

    // An engine shell whose frame is not the wrapper's only child stays intact.
    const html = nativeEnvelope('<!doctype html><html><body><p>Keep</p></body></html>');
    const nested = html.replace(
      '<div class="reactive-md-native-document">',
      '<div class="reactive-md-native-document"><p>Author sibling</p>',
    );
    expect(prepareLocalPrintHtml(nested)).toBe(nested);
  });

  it('drops scripts and remote resources that were never safe to print', () => {
    const shell = '<!doctype html><html><head><meta charset="utf-8">'
      + '<meta name="reactive-md-html-format" content="reactive-md-html/v1">'
      + '<meta name="reactive-md-output" content="static"></head><body>'
      + '<div id="doc" class="reactive-md-export-root">'
      + '<div class="reactive-md-native-document">'
      + '<iframe class="reactive-md-native-frame" sandbox="" srcdoc="&lt;!doctype html&gt;&lt;html&gt;&lt;head&gt;'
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
    const document = compile('# Clean title\n\nBody copy');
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
      '<span class="local-component-loading" data-rmd-component-load="loading">Loading component…</span>',
      '<span data-rmd-external-slot="slot">Content unavailable</span>',
      '<span class="field-error" role="alert">Enter a valid number</span>',
      '<span class="local-validation-hint" data-local-validation="failed" role="status">Validation failed.</span>',
      '<div class="local-inactive reactive-md-standalone-error" data-reactive-md-error="">Standalone failed</div>',
    ].join('');
    const staticMarkup = `${rendered}${diagnosticChrome}<div class="md-alert" role="alert">Author callout</div>`;
    const html = createShareableHtml({
      title: 'Clean PDF',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup,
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
      + '<p>Notes about local-sdk-unavailable and data-rmd-extension-error=</p>'
      + '<div class="local-extension-error" data-rmd-extension-error="secret detail">Recompile with the same host.config</div>'
      + '<p>Ending paragraph</p></article></body></html>';
    const escaped = source.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const document = compile('Prose');
    const html = createShareableHtml({
      title: 'Print',
      source: document.source,
      state: createLocalStateFile(document, document.initialState),
      staticMarkup: `<div class="reactive-md-native-document"><iframe class="reactive-md-native-frame" sandbox="" srcdoc="${escaped}"></iframe></div>`,
      css: 'body { color: black; }',
      mode: 'static',
    });
    const prepared = prepareLocalPrintHtml(html);
    expect(prepared).toContain('Notes about local-sdk-unavailable and data-rmd-extension-error=');
    expect(prepared).toContain('Ending paragraph');
    expect(prepared).not.toContain('Recompile with the same host.config');
    expect(prepared).not.toContain('data-rmd-extension-error="secret detail"');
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
  function fakeDocument(images: { alt: string; decode: () => Promise<void> }[]) {
    return {
      images,
      fonts: { ready: Promise.resolve() },
    } as unknown as Document;
  }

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
    const absent = await waitForLocalPrintImages(undefined);
    expect(absent).toEqual([]);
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
    const missingPath = 'Z:/nonexistent-rmd-path/chromium.exe';
    const report = await checkLocalPdfSupport({ executablePath: missingPath });
    expect(report.available).toBe(false);
    expect(report.chromiumAvailable).toBe(false);
    expect(report.reason).toBeTruthy();
    expect(report.installHint).toBeTruthy();
    if (report.playwrightInstalled) {
      expect(report.executablePath).toBe(missingPath);
    }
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
      chromium: {
        launch: async () => { throw new Error('not called'); },
      },
    };
    const directReport = await checkLocalPdfSupport({
      playwright: driverWithoutExecutablePath,
      executablePath: process.execPath,
    });
    expect(directReport).toEqual({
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

    const missingMethodReport = await checkLocalPdfSupport({
      playwright: driverWithoutExecutablePath,
    });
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

    const invalidReport = await checkLocalPdfSupport({
      playwright: {} as LocalPlaywrightApi,
    });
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
    expect(pdfCalls).toEqual([
      expect.objectContaining({ displayHeaderFooter: false }),
    ]);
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
    for (const box of [
      '@top-left',
      '@top-center',
      '@top-right',
      '@bottom-left',
      '@bottom-center',
      '@bottom-right',
    ]) {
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
    expect(printCss).toMatch(/\.md-document\s+\.md-inline-code\s*\{[^}]*border:\s*0;/);
    expect(printCss).toMatch(/\.md-document\s+\.md-task-checkbox\s*\{[^}]*accent-color:\s*var\(--control-selected\);/);
  });

  it('hides engine diagnostic and status nodes in print media', () => {
    const hideRule = /\.md-document\.local-inactive[\s\S]*?display:\s*none !important;/.exec(printCss)?.[0] ?? '';
    expect(hideRule).not.toBe('');
    for (const selector of [
      '.local-extension-error',
      '[data-local-extension-error]',
      '[data-rmd-extension-error]',
      '[data-local-fallback]',
      '.local-error',
      '.component-error',
      '.local-host-unavailable',
      '.local-component-loading',
      '[data-rmd-component-load]',
      '[data-rmd-external-slot]',
      '.field-error',
      '.local-validation-hint',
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
