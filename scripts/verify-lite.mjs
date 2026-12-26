import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build, normalizePath } from 'vite';
import { moduleDependencies } from './module-specifiers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const peer = /^react(?:-dom)?(?:\/|$)/;
const kib = bytes => (bytes / 1024).toFixed(2) + ' KiB';
const optional = {
  math: /node_modules\/katex\//,
  html: /node_modules\/parse5\//,
  highlight: /node_modules\/highlight\.js\//,
  gfm: /node_modules\/micromark-extension-gfm-/,
  planner: /node_modules\/@lezer\//,
  'compiler-v3': /src\/compiler\/frontends\/wasm\//,
};

// Library chunks can share code that a downstream application would eliminate.
// Inspect the complete static graph first, including each plugin in isolation.
const minimalForbiddenSources = /^\/\/ src\/(?:assemblies\/(?:default-|standard-services)|presets\/default|components\/(?:chart|plot|diagram|gallery|table|packs|plugins|timeline|quiz|tabs|steps|accordion|tooltip|checklist|timer|counter|coordinate|range-slider|multi-select|choices|checkbox|progress|data-table|validation|radio-group|shared\/(?:chart-view|data-visuals|diagram-view|plot-view|table-surface|visuals\.tsx)))/m;
const minimalForbiddenModules = /node_modules\/(?:mafs|elkjs)\//;

function verifyStaticGraph(entry, selected = []) {
  const components = entry === '@rhemlet/engine/plugins/standard';
  const isMinimal = entry === '@rhemlet/engine/react/minimal';
  const files = new Set([fileURLToPath(import.meta.resolve(entry))]);
  const found = new Set();
  let gzip = 0;
  let embedded = false;
  for (const path of files) {
    const source = readFileSync(path, 'utf8');
    gzip += gzipSync(source).length;
    embedded ||= source.includes('AGFzbQEAAA');
    for (const [name, pattern] of Object.entries(optional)) {
      if (pattern.test(source)) found.add(name);
    }
    if (isMinimal) {
      assert.doesNotMatch(source, minimalForbiddenSources, entry);
      assert.doesNotMatch(source, minimalForbiddenModules, entry);
    } else if (!components) {
      assert.doesNotMatch(source, /^\/\/ src\/(?:components\/|assemblies\/default-|presets\/default)/m, entry);
    }
    for (const { specifier, dynamic } of moduleDependencies(source, basename(path))) {
      if (dynamic) continue;
      if (specifier.startsWith('.') && specifier.endsWith('.js')) files.add(resolve(dirname(path), specifier));
      else assert.ok((components || isMinimal || ['@rhemlet/engine/lite', '@rhemlet/engine/lite/server', '@rhemlet/engine/lite/standalone'].includes(entry)) && peer.test(specifier), entry + ' imports ' + specifier);
    }
  }
  assert.deepEqual(found, new Set(selected), entry + ' optional dependencies');
  assert.equal(embedded, entry === '@rhemlet/engine/plugins/compiler-v3', entry + ' embedded Wasm');
  return gzip;
}

// Preserve the whole factory result, including Document and edit sessions.
async function measureApplication(entry, factory, exportsList) {
  const input = normalizePath(resolve(root, 'scripts/lite-consumer.mjs'));
  const library = normalizePath(fileURLToPath(import.meta.resolve(entry)));
  const result = await build({
    configFile: false, root, logLevel: 'error',
    plugins: [{
      name: 'lite-consumer',
      resolveId(id) { if (id === input) return id; },
      load(id) {
        if (id === input) {
          if (exportsList) {
            return 'import { ' + exportsList.join(', ') + ' } from ' + JSON.stringify(library)
              + '; globalThis.rmd = { ' + exportsList.join(', ') + ' };';
          }
          return 'import { ' + factory + ' } from ' + JSON.stringify(library)
            + '; globalThis.rmd = ' + factory + '();';
        }
      },
    }],
    build: {
      write: false, minify: true, modulePreload: false, reportCompressedSize: false,
      rolldownOptions: { input, external: id => peer.test(id) },
    },
  });
  const chunks = result.output.filter(chunk => chunk.type === 'chunk');
  const initial = new Set(chunks.filter(chunk => chunk.isEntry));
  assert.equal(initial.size, 1);
  let gzip = 0;
  for (const chunk of initial) {
    gzip += gzipSync(chunk.code).length;
    for (const path of chunk.imports) {
      const imported = chunks.find(candidate => candidate.fileName === path);
      if (imported) initial.add(imported);
      else assert.ok(peer.test(path), 'Unexpected external ' + path);
    }
  }
  return gzip;
}

for (const name of Object.keys(optional)) verifyStaticGraph('@rhemlet/engine/plugins/' + name, [name]);
verifyStaticGraph('@rhemlet/engine/plugins/compiler-v3-external', ['compiler-v3']);
verifyStaticGraph('@rhemlet/engine/plugins/standard');
for (const adapter of ['worker', 'server', 'standalone']) verifyStaticGraph('@rhemlet/engine/lite/' + adapter);
for (const [entry, factory] of [['@rhemlet/engine/lite', 'createRhemlet'], ['@rhemlet/engine/lite/compiler', 'createRhemletCompiler']]) {
  const published = verifyStaticGraph(entry);
  const bundled = await measureApplication(entry, factory);
  console.log(entry + ' gzip — published ESM ' + kib(published) + ', production bundle ' + kib(bundled));
  assert.ok(bundled <= 280 * 1024, entry + ' exceeded the 280 KiB gzip production budget');
}
{
  const entry = '@rhemlet/engine/react/minimal';
  const published = verifyStaticGraph(entry, ['gfm', 'math', 'highlight']);
  const bundled = await measureApplication(entry, undefined, ['LocalReactiveDocument', 'LocalDocumentView', 'createReactHost']);
  const factory = await measureApplication(entry, 'createRhemlet');
  console.log(entry + ' gzip — published ESM ' + kib(published) + ', production bundle ' + kib(bundled));
  assert.ok(bundled <= 545 * 1024, entry + ' exceeded the 545 KiB gzip production budget');
  console.log(entry + ' createRhemlet() gzip — production bundle ' + kib(factory));
  assert.ok(factory <= 545 * 1024, entry + ' createRhemlet() exceeded the 545 KiB gzip production budget');
}
