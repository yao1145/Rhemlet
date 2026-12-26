import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { build } from 'vite';
import { chromium, expect } from '@playwright/test';
import { createRhemlet } from '@rhemlet/engine/lite';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import slider from '@rhemlet/engine/plugins/standard/component/slider';
import { renderLocalStaticDocument } from '@rhemlet/engine/lite/server';
import { createLocalStateFile } from '@rhemlet/engine';

const host = createRhemlet({ plugins: [gfm, slider] });
const source = '~~Edition~~\n\n<slider label="Count" bind="n" initial="2" min="0" max="10" step="1">\n\nValue: {{n}}';
const result = host.compile(source);
assert.ok(result.ok, JSON.stringify(result.diagnostics));
const runtime = host.createRuntime(result.document);
let markup;
try {
  const ssr = await renderLocalStaticDocument({ document: result.document, runtime, reactConfig: host.reactConfig,
    views: host.views, resources: host.resources });
  assert.ok(ssr.ok, JSON.stringify(ssr.diagnostics));
  assert.match(ssr.markup, /<del>(?:<span>)?Edition(?:<\/span>)?<\/del>/);
  markup = ssr.markup;
} finally { runtime.dispose(); }
const payload = {
  version: 1, target: 'offline', sourceSemantics: 'mixed-rmd-v1', source, hydrate: true, colorScheme: 'light',
  state: createLocalStateFile(result.document, result.document.initialState), compileOptions: host.compileOptions,
};
const html = '<!doctype html><html><body><div id="worker-view"></div><section id="offline-root"><div id="offline">'
  + markup + '</div><script type="application/rhemlet+json" data-rhemlet-auto>'
  + JSON.stringify(payload).replaceAll('<', '\\u003c') + '</script></section><script>window.ssrNode=document.querySelector("#offline del")</script>'
  + '<script type="module" src="/client.js"></script></body></html>';
const bundle = await build({
  configFile: false, publicDir: false, logLevel: 'error',
  build: { write: false, modulePreload: false, rolldownOptions: {
    input: { client: 'tests/browser/lite-adapters-client.mjs', worker: 'tests/browser/lite-adapters-worker.mjs' },
    output: { entryFileNames: '[name].js' },
  } },
});
const assets = new Map(bundle.output.map(item => ['/' + item.fileName, item.type === 'asset' ? item.source : item.code]));
const server = createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  const asset = assets.get(req.url);
  return asset === undefined ? res.writeHead(404).end() : res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(asset);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  const channel = process.env.PLAYWRIGHT_CHANNEL;
  browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  page.on('console', message => { if (message.type() === 'error') { errors.push(message.text()); console.error(message.text()); } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await expect(page.locator('body')).toHaveAttribute('data-backend', 'v3');
  for (const selector of ['#worker-view', '#offline']) {
    const view = page.locator(selector);
    await expect(view.locator('del')).toHaveText('Edition');
    const control = view.getByRole('slider', { name: 'Count' });
    await expect(control).toHaveAttribute('aria-valuenow', '2');
    await control.focus();
    await control.press('ArrowRight');
    await expect(control).toHaveAttribute('aria-valuenow', '3');
    await expect(view).toContainText('Value: 3');
  }
  assert.equal(await page.evaluate(() => window.ssrNode === document.querySelector('#offline del')), true, 'SSR subtree was replaced');
  assert.deepEqual(errors, []);
  console.log('PASS Lite SSR + Standalone hydration and V3 Worker -> DocumentView; both sliders update independently');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
