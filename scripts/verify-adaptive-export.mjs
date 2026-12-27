// Verify real CLI products in a file:// browser. No timing benchmarks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, firefox, webkit, expect } from '@playwright/test';

const repo = fileURLToPath(new URL('../', import.meta.url));
const root = process.env.RMD_V3_CONSUMER ? join(process.env.RMD_V3_CONSUMER, 'node_modules/@rhemlet/engine') : repo;
const version = '0.19.1', base = 'https://cdn.jsdelivr.net/npm/', mathDir = dirname(import.meta.resolve('katex/package.json').startsWith('file:') ? fileURLToPath(import.meta.resolve('katex/package.json')) : '');
const cssUrl = base + 'katex@' + version + '/dist/katex.min.css';
const fonts = base + 'katex@' + version + '/dist/fonts/';
const core = base + '@rhemlet/engine@0.12.2/dist-library/rhemlet-core.css';
const print = base + '@rhemlet/engine@0.12.2/dist-library/rhemlet-print.css';
const directory = mkdtempSync(join(tmpdir(), 'rhemlet-adaptive-'));
const form = [
  '# Interactive ticket', '', '<slider bind="seats" label="Seats" min="1" max="5" initial="2">',
  '', '<input bind="guest" label="Guest" initial="Ada">', '', 'Seats: {{ seats }}. Next: {{ seats + 1 }}. Guest: {{ guest }}.',
  '', '<if when="{{ seats >= 3 }}">', 'Group booking.', '</if>',
].join('\n');
const note = '# A short proof\n\nThe energy is $E=mc^2$.\n\n$$\n\\frac{a}{b}\n$$';
const mixed = form + '\n\n' + note + '\n\n<if when="{{ seats >= 3 }}">\nHidden $x^7$.\n</if>';
function build(fixture, source, profile, mode = 'interactive') {
  const input = join(directory, fixture + '.rmd');
  const path = join(directory, fixture + '-' + profile + '-' + mode + '.html');
  writeFileSync(input, source);
  const run = spawnSync(process.execPath, [join(root, 'bin/rhemlet.mjs'), 'build', input, '--profile', profile, '--mode', mode, '-o', path],
    { encoding: 'utf8', windowsHide: true, cwd: directory });
  assert.equal(run.status, 0, run.stderr);
  return { path, html: readFileSync(path, 'utf8'), log: run.stdout + run.stderr };
}
const engine = process.env.PLAYWRIGHT_ENGINE ?? 'chromium';
const browser = await ({ chromium, firefox, webkit }[engine]).launch({ headless: true });
async function testDocument(fixture, source, profile, assembly, hasMath) {
  const result = build(fixture, source, profile);
  const simplified = profile === 'simplify';
  assert.ok(result.html.includes(`name="rhemlet-export-assembly" content="${assembly}"`));
  assert.equal(result.html.includes('rel="stylesheet"'), simplified);
  assert.equal(result.html.includes('href="' + cssUrl + '"'), simplified && hasMath);
  assert.equal(result.html.includes('data:font/woff2'), !simplified && hasMath);
  assert.equal(result.html.includes('application/rhemlet+gzip'), assembly === 'basic');
  assert.equal(/<script\b/i.test(result.html), assembly === 'basic');
  const ctx = await browser.newContext({ offline: !simplified, javaScriptEnabled: assembly !== 'static' });
  const page = await ctx.newPage(), requests = [], errors = [];
  const allowed = new Map([[core, join(root, 'dist-library/rhemlet-core.css')], [print, join(root, 'dist-library/rhemlet-print.css')], [cssUrl, join(mathDir, 'dist/katex.min.css')]]);
  page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await ctx.route(/^https?:/, async route => {
    const u = route.request().url();
    const file = allowed.get(u) ?? (u.startsWith(fonts) && /^KaTeX_[\w-]+\.woff2$/.test(u.slice(fonts.length)) ? join(mathDir, 'dist/fonts', basename(u)) : undefined);
    const referrer = route.request().headers().referer;
    if (!simplified || !file || (referrer && (!u.startsWith(fonts) || ![cssUrl, 'https://cdn.jsdelivr.net/'].includes(referrer))) || route.request().method() !== 'GET' || route.request().postData()) { errors.push('Unexpected external request: ' + u); return route.abort(); }
    return route.fulfill({ body: readFileSync(file), contentType: u.endsWith('.css') ? 'text/css' : 'font/woff2', headers: { 'access-control-allow-origin': '*' } });
  });
  await page.goto(pathToFileURL(result.path).href);
  await expect(page.locator('.local-document')).toBeVisible();
  if (assembly === 'basic') {
    await expect(page.locator('[data-rhemlet-mounted]')).toHaveAttribute('data-rhemlet-compile','precompiled');
    await expect(page.locator('.local-document')).toContainText('Guest: Ada');
    await page.getByRole('slider', { name: 'Seats' }).press('ArrowRight');
    await page.getByRole('textbox', { name: 'Guest' }).fill('Lin');
    await expect(page.locator('.local-document')).toContainText('Seats: 3. Next: 4. Guest: Lin.');
    await expect(page.locator('.local-document')).toContainText('Group booking.');
    if (hasMath) await expect(page.locator('[data-local-math="katex"]').filter({ has: page.locator('annotation', { hasText: 'x^7' }) })).toHaveCount(1);
  }
  if (hasMath) {
    await expect(page.locator('math').first()).toBeAttached();
    await expect(page.locator('.katex-html').first()).toBeVisible();
    // Poll synchronously: in Firefox with JS disabled, page promises do not settle, even when CSS fonts loaded.
    await expect.poll(() => page.evaluate(() => [...document.fonts].some(f => f.family.startsWith('KaTeX') && f.status === 'loaded')),
      { timeout: 10000, message: 'The page must actually use a KaTeX font.' }).toBe(true);
    assert.equal(await page.locator('[data-local-math="fallback"]').count(), 0);
  }
  if (!simplified) assert.deepEqual(requests, []);
  else {
    assert.ok(requests.includes(core) && requests.includes(print));
    assert.equal(requests.includes(cssUrl), hasMath);
  }
  assert.deepEqual(errors, []);
  console.log('PASS', engine, fixture, profile, Buffer.byteLength(result.html), 'bytes;', result.html.split('\n').length, 'lines;', requests.length, 'HTTP requests');
  await ctx.close(); return result;
}
try {
  const basic = await testDocument('form', form, 'full', 'basic', false);
  await testDocument('form', form, 'simplify', 'basic', false);
  await testDocument('math', note, 'full', 'static', true);
  await testDocument('math', note, 'simplify', 'static', true);
  await testDocument('form-math', mixed, 'full', 'basic', true);
  await testDocument('form-math', mixed, 'simplify', 'basic', true);
  const damaged = join(directory, 'damaged.html');
  writeFileSync(damaged, basic.html.replace(/("precompiled":)"/, '$1"damaged:'));
  const page = await browser.newPage({ offline: true });
  await page.goto(pathToFileURL(damaged).href);
  await expect(page.locator('[data-rhemlet-simplify-error]')).toContainText('--profile full');
  await expect(page.locator('.local-document')).toContainText('Seats: 2.');
  assert.equal(await page.locator('[data-rhemlet-mounted]').count(), 0);
  await page.close();
  const rich = build('diagram', '# Diagram\n\n<diagram>\n<node id="a" label="A">\nAlpha\n</node>\n</diagram>', 'simplify');
  assert.ok(rich.html.includes('name="rhemlet-export-profile" content="full"') && rich.log.includes('full export profile'));
  const fixed = build('static', form, 'full', 'static');
  assert.doesNotMatch(fixed.html, /<script\b/i);
  const off = await browser.newPage({ offline: true, javaScriptEnabled: false });
  await off.goto(pathToFileURL(fixed.path).href);
  await expect(off.locator('.local-document')).toContainText('Seats: 2.');
  await off.close();
  console.log('PASS corrupted data, script-free static export, complex fallback');
} finally { await browser.close(); }
