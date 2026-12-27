import assert from 'node:assert/strict';
import { verifyPackageDocumentation } from './package-documentation.mjs';
import { mkdtempSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { build } from 'vite';
import { moduleDependencies, moduleSpecifiers } from './module-specifiers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const consumer = mkdtempSync(join(process.env.RHEMLET_BOUNDARY_TEMP ?? tmpdir(), 'rhemlet-boundary-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// Keep existing specifiers in the same minor series, including compatibility aliases.
const stableEntries = [
  '.', './lite', './lite/compiler', './lite/worker', './lite/server', './lite/standalone',
  ...['math', 'html', 'highlight', 'gfm', 'planner', 'compiler-v3', 'compiler-v3-external'].map(name => `./plugins/${name}`), './plugins/standard', './plugins/standard/component/*',
  ...['controls', 'layout', 'data', 'visuals'].map(name => `./plugins/standard/${name}`),
  './compiler', './compiler/standard', './compiler/session', './compiler/v2',
  './compiler/v3', './compiler/v3-external', './compiler/v3.wasm', './scan', './authoring', './sdk',
  './presets/default', './presets/default/packs', './presets/minimal', './presets/minimal/react',
  './plugins/forms', './plugins/network', './plugins/navigation', './plugins/data',
  './plugins/chart', './plugins/plot', './plugins/diagram', './plugins/gallery',
  './react', './react/unstyled', './react/minimal', './react/server', './react/runtime',
  './react/packed', './react/static', './react/static/server', './worker-client', './react/worker-render', './react/prepared', './worker-pool',
  ...['controls', 'layout', 'data', 'visuals'].map(name => `./presets/default/packs/react/${name}`),
  './presets/default/packs/styles', './presets/default/packs/react/component/*',
  './presets/default/packs/css/resources/*.css',
  ...['controls', 'layout', 'data', 'visuals'].map(name => `./presets/default/packs/css/${name}.css`),
  './runtime', './runtime/browser', './observability', './export', './export-assets',
  './build', './vite', './vite/client', './pdf', './mcp', './standalone', './standalone/host',
  './testing', './testing/react', './testing/browser',
  './styles.css', './styles/minimal.css', './screen.css', './print.css',
  './package.json', './notices', './assets/standalone.js', './assets/standalone-simplify.js', './assets/offline-math.css', './assets/adaptive-notices.json',
];
function run(command, args, cwd = root) {
  const isNpm = command === npm;
  const executable = isNpm && process.env.npm_execpath ? process.execPath : command;
  const parameters = isNpm && process.env.npm_execpath ? [process.env.npm_execpath, ...args] : args;
  const r = spawnSync(executable, parameters, { cwd, encoding: 'utf8', shell: isNpm && !process.env.npm_execpath && process.platform === 'win32', env: process.env });
  assert.equal(r.status, 0, `${command} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function verifyPackGraph(entry, forbidden) {
  const files = [join(root, 'dist-library', entry)];
  const visited = new Set();
  const modules = new Set();
  while (files.length) {
    const file = files.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    for (const [, module] of source.matchAll(/^\/\/ (src\/\S+)\s*$/gm)) {
      modules.add(module);
      assert.ok(!forbidden.test(module), `${entry} includes an unselected module: ${module}`);
    }
    for (const specifier of moduleSpecifiers(source, basename(file))) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) files.push(resolve(dirname(file), specifier));
    }
  }
  return modules;
}

/**
 * Heavy optional code must stay behind a dynamic import: ELK only lays out a
 * mounted diagram and the author interpreter only runs documents that enable
 * JavaScript. Follow static imports alone and reject any chunk of either.
 */
function verifyDeferredChunks(entries) {
  const deferred = /^(?:elk-layout|author-script\.worker)-[\w-]+\.js$/;
  const chunks = readdirSync(join(root, 'dist-library')).filter(name => deferred.test(name));
  assert.equal(chunks.length, 2, `Expected separate ELK and author interpreter chunks, found: ${chunks.join(', ') || 'none'}`);
  for (const entry of entries) {
    const files = [join(root, 'dist-library', entry)];
    const visited = new Set();
    while (files.length) {
      const file = files.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      assert.ok(!deferred.test(basename(file)), `${entry} statically imports the on-demand chunk ${basename(file)}`);
      const source = readFileSync(file, 'utf8');
      for (const { specifier } of moduleDependencies(source, basename(file)).filter(dependency => !dependency.dynamic)) {
        if (specifier.startsWith('.') && specifier.endsWith('.js')) files.push(resolve(dirname(file), specifier));
      }
    }
  }
}

async function verifySelectedComponents() {
  // Match JSX output in the packed JS. Function names are minified, and a
  // shared stylesheet can contain selectors for views that were shaken out.
  const markers = {
    card: /className:\s*["']md-card local-card["']/,
    badge: /className:\s*["']md-badge-label["']/,
    panel: /className:\s*["']md-panel local-panel["']/,
    gallery: /className:\s*["']rhm-gallery["']/,
    table: /className:\s*["']local-visual-table-block["']/,
    timeline: /className:\s*["']local-visual-timeline-axis["']/,
  };
  const cases = [
    ['card'], ['card', 'badge'], ['card', 'table'], ['panel', 'gallery', 'timeline'],
  ];
  for (const names of cases) {
    const entry = join(consumer, 'selected.mjs');
    const imports = names.map((name, i) => `import view${i} from '@rhemlet/engine/presets/default/packs/react/component/${name}';`);
    writeFileSync(entry, `import { createReactHost } from '@rhemlet/engine/react/packed';\n${imports.join('\n')}\nexport default createReactHost({ presets: [${names.map((_, i) => `view${i}`).join(', ')}] });\n`);
    const built = await build({ root: consumer, configFile: false, logLevel: 'error', build: {
      write: false, minify: false, lib: { entry, formats: ['es'], fileName: 'selected' },
      rolldownOptions: { external: id => /^react(?:-dom)?(?:\/|$)/.test(id) },
    } });
    const text = (Array.isArray(built) ? built : [built]).flatMap(item => item.output)
      .filter(item => item.type === 'chunk').map(item => item.code).join('\n');
    for (const [name, marker] of Object.entries(markers)) {
      assert.equal(marker.test(text), names.includes(name), `${names.join(', ')} bundle: unexpected ${name} implementation presence`);
    }
  }
  console.log('Packed consumer bundles omit unselected sibling and cross-pack implementations.');
}
try {
  const expectedLayers = ['rhm.reset', 'rhm.defaults', 'rhm.components', 'rhm.themes', 'rhm.overrides'];
  for (const cssFile of ['dist-library/rhemlet.css', 'dist-library/rhemlet-minimal.css', 'dist-standalone/rhemlet-standalone.css']) {
    const actualLayers = [];
    // Minifiers may replace a redundant order statement with equivalent
    // ordered blocks. Both forms must create the same public layer order.
    for (const node of postcss.parse(readFileSync(join(root, cssFile), 'utf8')).nodes) {
      if (node.type !== 'atrule' || node.name !== 'layer') continue;
      for (const name of node.params.split(',').map(value => value.trim())) {
        if (expectedLayers.includes(name) && !actualLayers.includes(name)) actualLayers.push(name);
      }
    }
    assert.deepEqual(actualLayers, expectedLayers, `${cssFile}: built CSS changed the public cascade order`);
  }
  console.log('Built library and standalone CSS preserve the public cascade order.');
  const minimalCss = readFileSync(join(root, 'dist-library/rhemlet-minimal.css'), 'utf8');
  assert.match(minimalCss, /\._thumb_/, 'Minimal stylesheet is missing the slider CSS module');
  assert.match(minimalCss, /\._calendar_/, 'Minimal stylesheet is missing the calendar CSS module');
  const packed = JSON.parse(run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', consumer]))[0];
  assert.ok(!packed.files.some(f => /^(?:src|demo|editor|tests)\//.test(f.path)), 'Package contains repository source');
  assert.ok(!packed.files.some(f => /(?:types\/editor\/|rhemlet-(?:editor|codemirror))/.test(f.path)), 'Package still contains editor artifacts');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const specifier of stableEntries) {
    assert.ok(Object.hasOwn(pkg.exports, specifier), `Stable package entry was removed: ${specifier}`);
  }
  const exportTargets = (target) => typeof target === 'string' ? [target]
    : target && typeof target === 'object' ? Object.values(target).flatMap(exportTargets) : [];
  const packedFiles = new Set(packed.files.map(file => file.path));
  assert.ok(!packedFiles.has('examples/p4-consumers/package-lock.json'),
    'The P4 lock pins this tarball and must stay outside it');
  // Keep legacy runtime identities, and confine IDE migration hints to legacy imports.
  const typesText = path => readFileSync(join(root, path), 'utf8');
  for (const short of ['./compiler', './compiler/standard', './react/packed']) {
    assert.match(typesText(pkg.exports[short].types), /@deprecated/, short);
  }
  for (const name of [...['controls', 'layout', 'data', 'visuals'], ...readdirSync(join(root, 'dist-library/types/components/entries'))
    .filter(name => !name.startsWith('deprecated-') && name.endsWith('.d.ts')).map(name => 'component/' + name.slice(0, -5))]) {
    const resolveAlias = prefix => {
      const id = prefix + name;
      return pkg.exports[id] ?? Object.fromEntries(Object.entries(pkg.exports[prefix + 'component/*'])
        .map(([key, value]) => [key, value.replace('*', name.slice('component/'.length))]));
    };
    const old = resolveAlias('./presets/default/packs/react/');
    const next = resolveAlias('./plugins/standard/');
    assert.equal(old.import, next.import, name);
    assert.ok(packedFiles.has(old.types.slice(2)) && packedFiles.has(next.types.slice(2)), name);
    assert.ok(typesText(old.types).includes('@deprecated Use @rhemlet/engine/plugins/standard/' + name), name);
    assert.doesNotMatch(typesText(next.types), /@deprecated/, name);
  }
  assert.ok(![...packedFiles].some(path => /\/compilation\/session\/(?:incremental|row-reuse)\.d\.ts$/.test(path)),
    'The published package contains declarations for the retired block-index compiler');
  assert.ok(!packedFiles.has('docs/compatibility/compatibility-manifest.json'),
    'The workspace compatibility manifest records this tarball digest and must stay outside it');
  for (const target of exportTargets(pkg.exports)) {
    const file = target.replace(/^\.\//, '');
    if (file.includes('*')) {
      const [prefix, suffix] = file.split('*');
      assert.ok([...packedFiles].some(path => path.startsWith(prefix) && path.endsWith(suffix)), `Package export has no targets: ${target}`);
    } else assert.ok(packedFiles.has(file), `Package export is missing: ${target}`);
  }
  verifyPackGraph('rhemlet-react-pack-layout.js', /^src\/components\/(?:controls|chart|plot|diagram|table)\//);
  verifyPackGraph('rhemlet-react-pack-data.js', /^src\/components\/(?:controls|chart|plot|diagram|gallery)\/|\/shared\/visuals\.tsx$/);
  const liteModules = verifyPackGraph('rhemlet-lite.js',
    /^src\/(?:components\/|presets\/(?:default|packs|plugin-packs|minimal)|assemblies\/default-)|\.css(?:\?|$)/);
  assert.ok(liteModules.has('src/lite.tsx') && liteModules.has('src/compiler/core/session/compile-session.ts'),
    'Lite must include the shared compiler session and module provenance');
  verifyPackGraph('rhemlet-react-packed.js', /\/default-preset\.ts$/);
  verifyDeferredChunks(['rhemlet.js', 'rhemlet-react.js', 'rhemlet-react-packed.js', 'rhemlet-react-pack-visuals.js', 'rhemlet-plugin-diagram.js']);
  console.log('ELK and the author interpreter load on demand from the main and React entries.');
  // Static entries may reach pure compilation helpers such as dependencies.ts and
  // runtime-requirement.ts, but never the compiler pipeline, incremental sessions,
  // Workers, or the live local runtime.
  const staticForbidden = /^src\/local\/(?:runtime\/|compilation\/(?:session\/|compiler)|transport\/worker)/;
  for (const entry of ['rhemlet-react-static.js', 'rhemlet-react-static-server.js']) {
    const graph = verifyPackGraph(entry, staticForbidden);
    assert.ok(graph.has('src/local/compilation/runtime-requirement.ts'),
      `${entry} no longer reaches compilation/runtime-requirement.ts; the static isolation assertion is vacuous`);
  }
  assert.ok(!packed.files.some(file => /^docs\/(?:archive|plan)\//.test(file.path)), 'Package contains local archived development documents');
  assert.ok(!packed.files.some(file => /^examples\/.*\/(?:dist|node_modules)\//.test(file.path)), 'Package contains generated example output');
  assert.ok(!packed.files.some(file => /^examples\/sci-fi-theme\/(?:dist|screenshots)\//.test(file.path)), 'Package contains generated theme preview output');
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: {
    '@rhemlet/engine': `file:${join(consumer, packed.filename).replaceAll('\\', '/')}`,
    react: pkg.devDependencies.react, 'react-dom': pkg.devDependencies['react-dom'],
    '@types/react': pkg.devDependencies['@types/react'], '@types/react-dom': pkg.devDependencies['@types/react-dom'],
    typescript: pkg.devDependencies.typescript,
  }}));
  run(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--strict-peer-deps'], consumer);
  verifyPackageDocumentation(join(consumer, 'node_modules/@rhemlet/engine'));
  // The compact nested ESM scope must not shadow public subpaths, change
  // CSS side effects or add CommonJS fallbacks to the import-only entries.
  const inner = JSON.parse(readFileSync(join(consumer, 'node_modules/@rhemlet/engine/dist-library/package.json'), 'utf8'));
  assert.deepEqual(inner, { type: pkg.type, sideEffects: pkg.sideEffects });
  const requireFromConsumer = createRequire(join(consumer, 'probe.cjs'));
  for (const [path, target] of Object.entries(pkg.exports)) {
    if (typeof target !== 'object' || !target?.import || target.require || target.default || path.includes('*')) continue;
    const id = path === '.' ? '@rhemlet/engine' : '@rhemlet/engine' + path.slice(1);
    assert.throws(() => requireFromConsumer.resolve(id), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, id);
  }
  await verifySelectedComponents();
  writeFileSync(join(consumer, 'pack-styles.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { controlsPack, layoutPack, dataPack, visualsPack } from '@rhemlet/engine/presets/default/packs';
import { packStyleManifest } from '@rhemlet/engine/presets/default/packs/styles';
const css = entry => readFileSync(new URL(import.meta.resolve(entry)), 'utf8');
for (const [name, preset] of Object.entries({ controls: controlsPack, layout: layoutPack, data: dataPack, visuals: visualsPack })) {
  const pack = packStyleManifest.packs[name];
  const style = css(pack.file);
  assert.match(style, /^@layer rhm.reset, rhm.defaults, rhm.components, rhm.themes, rhm.overrides;/);
  const expected = new Set(preset.components.flatMap(component => component.styles ?? []));
  assert.deepEqual(new Set(pack.resources), expected);
  assert.equal(pack.resources.length, expected.size);
  for (const definition of preset.components) {
    const { default: component } = await import('@rhemlet/engine/presets/default/packs/react/component/' + definition.name);
    assert.deepEqual(component.preset.components, [definition]);
    assert.deepEqual(component.resources?.map(resource => resource.id) ?? [], definition.styles ?? []);
    assert.deepEqual(packStyleManifest.components[definition.name], definition.styles ?? []);
  }
  for (const id of pack.resources) {
    const resource = packStyleManifest.resources[id];
    const content = css(resource.file);
    assert.ok(resource.selectors.length > 0, id);
    for (const selector of resource.selectors) {
      assert.ok(content.includes(selector), selector);
      assert.ok(style.includes(selector), selector);
    }
  }
}
assert.doesNotMatch(css(packStyleManifest.packs.data.file), /\\.local-visual-(?:chart|plot|diagram)-/);
assert.doesNotMatch(css(packStyleManifest.packs.layout.file), /\\.local-visual-(?:chart|plot|table|timeline)-/);
`);
  run(process.execPath, ['pack-styles.mjs'], consumer);
  writeFileSync(join(consumer, 'smoke.mjs'), `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createStandardCompiler } from '@rhemlet/engine/compiler/standard';
import { createCompiler } from '@rhemlet/engine/compiler';
import { createLocalCompileSession as createNarrowCompileSession, localCompileOptionsKey as narrowCompileOptionsKey } from '@rhemlet/engine/compiler/session';
import { createCompilerV2CompileSession, startCompilerV2Worker } from '@rhemlet/engine/compiler/v2';
import { createCompilerV3Session, startCompilerV3Worker } from '@rhemlet/engine/compiler/v3';
import { createCompilerV3SessionWithModule, startExternalCompilerV3Worker, loadCompilerV3Module } from '@rhemlet/engine/compiler/v3-external';
import { readFileSync as readWasm } from 'node:fs';
import { analyzeLocalSource as scanLocalSource } from '@rhemlet/engine/scan';
import { compileLocal, createLocalCompileSession, createLocalRuntime, LocalCompileScheduler, startLocalCompileWorker, localCompileOptionsKey } from '@rhemlet/engine';
import { createDiagnosticReport, createLocalPerformanceReport } from '@rhemlet/engine/observability';
import { createLocalCompilePool } from '@rhemlet/engine/worker-pool';
import { createElement } from 'react';
import { createRhemlet } from '@rhemlet/engine/lite';
import { createRhemletCompiler } from '@rhemlet/engine/lite/compiler';
import { math } from '@rhemlet/engine/plugins/math';
import { highlight } from '@rhemlet/engine/plugins/highlight';
import { html as htmlPlugin } from '@rhemlet/engine/plugins/html';
import { planner } from '@rhemlet/engine/plugins/planner';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
import { compilerV3WithModule } from '@rhemlet/engine/plugins/compiler-v3-external';
import standardPlugin from '@rhemlet/engine/plugins/standard';
import sliderPlugin from '@rhemlet/engine/plugins/standard/component/slider';
import { createReactHost as createPackedHost, deriveLocalReactPreset } from '@rhemlet/engine/react/packed';
import { LocalStaticDocumentView } from '@rhemlet/engine/react/static';
import { renderLocalStaticMarkup } from '@rhemlet/engine/react/static/server';
import layoutReact from '@rhemlet/engine/presets/default/packs/react/layout';
import card from '@rhemlet/engine/presets/default/packs/react/component/card';
import dataReact from '@rhemlet/engine/presets/default/packs/react/data';
import visualsReact from '@rhemlet/engine/presets/default/packs/react/visuals';
import { analyzeLocalSource, insertTemplate, getNativeComponentCatalog } from '@rhemlet/engine/authoring';
import { createRandom } from '@rhemlet/engine/runtime';
import { createLocalBrowserStateStorage, httpSubmit, sseStream, webSocketChannel, webRtcChannel } from '@rhemlet/engine/runtime/browser';
import { useSwipe } from '@rhemlet/engine/react/runtime';
import { layoutPack } from '@rhemlet/engine/presets/default/packs';
import { createReactHost } from '@rhemlet/engine/react';
import { createReactHost as createMinimalHost, createRhemlet as createMinimalRhemlet } from '@rhemlet/engine/react/minimal';
import { minimalReactPresetPackage } from '@rhemlet/engine/presets/minimal/react';
import navigation from '@rhemlet/engine/plugins/navigation';
import network from '@rhemlet/engine/plugins/network';
import { renderLocalPdf } from '@rhemlet/engine/pdf';
import { prepareLocalPrintHtml, waitForLocalPrintImages } from '@rhemlet/engine/export';
import { listExportAssets, readExportAsset, resolveExportAsset } from '@rhemlet/engine/export-assets';
import { renderToStaticMarkup } from 'react-dom/server';
import * as server from '@rhemlet/engine/react/server';
assert.equal(createStandardCompiler().compile('# Package boundary').status, 'valid');
assert.equal(createCompiler().compile('plain text').status, 'valid');
assert.equal(compileLocal('plain text').ok, true);
const lite = createRhemlet();
const minimal = createMinimalRhemlet({ plugins: [htmlPlugin, planner, compilerV3] });
assert.equal(minimal.config.key, createMinimalHost().config.key);
assert.equal(minimal.compile('~~Gone~~').document.nodes[0].children[0].type, 'delete');
const richLite = createRhemlet({ plugins: [math, highlight, htmlPlugin, gfm, planner, compilerV3] });
assert.equal(richLite.compile('~~Gone~~').document.nodes[0].children[0].type, 'delete');
assert.equal(lite.compile('~~Gone~~').document.nodes[0].children[0].type, 'text');
const liteCompiler = createRhemletCompiler({ plugins: [gfm, compilerV3WithModule(null)] });
assert.deepEqual(liteCompiler.compile('~~Gone~~'), richLite.compile('~~Gone~~'));
const one = createRhemlet({ plugins: [sliderPlugin] });
const sliderSource = '<slider label="Count" bind="n" initial="2">';
assert.deepEqual(lite.config.registry, []);
assert.deepEqual(one.config.registry.map(item => item.name), ['slider']);
assert.equal(lite.compile(sliderSource).ok, false);
assert.equal(createRhemlet({ plugins: [standardPlugin] }).config.key, createReactHost().config.key);
assert.equal(compileLocal(sliderSource).ok, true);
assert.match(renderToStaticMarkup(createElement(one.Document, { source: sliderSource })), /Count/);
const edit = one.createSession();
assert.equal(edit.compile(sliderSource).ok, true);
assert.equal(edit.compile(sliderSource + '\\n\\nEdited').ok, true);
assert.equal(edit.stats.backend, 'v2');
edit.dispose();
const richEdit = richLite.createSession();
assert.equal(richEdit.compile('~~Enabled~~').ok, true);
assert.equal(richEdit.stats.backend, 'v3');
richEdit.dispose();
const packedHost = createPackedHost({ presets: [layoutReact] });
const cardOnly = createPackedHost({ presets: [card] });
assert.deepEqual(cardOnly.config.registry.map(definition => definition.name), ['card']);
const embed = compileLocal('<card title="Chosen card">\\n\\nBody\\n\\n</card>\\n\\n<gallery />', {
  ...cardOnly.compileOptions, embedding: { expressions: 'literal', onUnsupported: 'fallback' },
});
assert.ok(embed.ok, JSON.stringify(embed.diagnostics));
assert.deepEqual(embed.document.componentDefinitions.map(definition => definition.name), ['card']);
const staticEmbed = renderLocalStaticMarkup({ document: embed.document, reactConfig: cardOnly.reactConfig });
assert.ok(staticEmbed.ok, JSON.stringify(staticEmbed.diagnostics));
assert.match(staticEmbed.markup, /Chosen card/);
assert.match(staticEmbed.markup, /data-local-fallback/);
assert.ok(packedHost.config.registry.some(definition => definition.name === 'alert'));
assert.ok(!packedHost.config.registry.some(definition => definition.name === 'chart'));
assert.match(packedHost.css, /local-accordion/);
assert.ok(createPackedHost({ presets: [dataReact, visualsReact] }).config.registry.some(definition => definition.name === 'chart'));
const combined = createPackedHost({ presets: [layoutReact, dataReact] });
assert.equal(combined.config.registry.filter(definition => definition.name === 'column').length, 1);
const tableHost = createPackedHost({ presets: [deriveLocalReactPreset(dataReact, { include: ['data-table', 'column'] })] });
assert.match(tableHost.css, /local-visual-table/);
assert.doesNotMatch(tableHost.css, /local-visual-(?:plot|chart|diagram)/);
const embedded = compileLocal('Literal {{ none }}', { embedding: { expressions: 'literal' } });
assert.ok(embedded.ok && embedded.document.requiresRuntime === false);
assert.ok(server.renderLocalStaticMarkup({ document: embedded.document }).ok);
const slots = compileLocal('<external slot="references" />', { embedding: { allowExternalSlots: true } });
assert.ok(slots.ok && typeof LocalStaticDocumentView === 'function');
const staticMarkup = renderLocalStaticMarkup({ document: slots.document, renderExternalSlot: slot => slot.name });
assert.ok(staticMarkup.ok && staticMarkup.markup.includes('references'));
assert.equal(createLocalPerformanceReport([]).schema, 'rhemlet-performance/v1');
const compilePool = createLocalCompilePool({ workers: 1, createWorker() { throw new Error('No Worker in Node'); } });
assert.equal(typeof startCompilerV2Worker, 'function');
const automatic = createNarrowCompileSession();
const forced = createCompilerV2CompileSession();
const dispatched = '# Automatic backend';
assert.deepEqual(automatic.compile(dispatched), forced.compile(dispatched));
assert.equal(automatic.stats.backend, 'v3');
assert.equal(automatic.stats.route, 'rust-blocks');
assert.equal(forced.stats.backend, 'v2');
const seen = [];
const policy = { onBackend(report) { seen.push(report.route); } };
assert.deepEqual(compileLocal(dispatched, undefined, policy), forced.compile(dispatched));
assert.ok(createCompiler(undefined, policy).compile(dispatched).ok);
assert.ok(createStandardCompiler(undefined, policy).compile(dispatched).ok);
assert.deepEqual(seen, ['rust-blocks', 'rust-index', 'rust-index']);
automatic.dispose();
forced.dispose();
const v3 = createCompilerV3Session();
const firstV3 = v3.compile('Packed example');
assert.equal(v3.stats.backend, 'v3');
assert.equal(v3.stats.wasm.accepted, 1);
firstV3.document.nodes.length = 0;
assert.ok(v3.compile('Packed example').document.nodes.length);
assert.deepEqual(v3.compileShared('Packed example updated'), compileLocal('Packed example updated'));
assert.equal(v3.stats.wasm.presentationEdits, 1);
const v3Doc = v3.compile('# Packed document\\n\\n<slider bind="n" label="Value" initial="2">\\n\\nTotal: {{ n }}');
assert.ok(v3Doc.ok);
const v3Runtime = createLocalRuntime(v3Doc.document);
const v3Static = server.renderLocalStaticDocument({ document: v3Doc.document, runtime: v3Runtime });
assert.ok(v3Static.ok && v3Static.markup.includes('Packed document') && v3Static.markup.includes('Value'));
v3Runtime.dispose();
v3.dispose();
assert.throws(() => v3.compile('disposed'), /disposed/);
assert.equal(typeof startCompilerV3Worker, 'function');
assert.equal(typeof startExternalCompilerV3Worker, 'function');
assert.equal(typeof loadCompilerV3Module, 'function');
const external = createCompilerV3SessionWithModule(new WebAssembly.Module(
  readWasm(new URL(import.meta.resolve('@rhemlet/engine/compiler/v3.wasm')))));
assert.equal(external.stats.backend, 'v3');
assert.deepEqual(external.compileShared('Packed external'), compileLocal('Packed external'));
external.dispose();
const blocked = createCompilerV3SessionWithModule(null);
assert.deepEqual(blocked.compileShared('Offline fallback'), compileLocal('Offline fallback'));
assert.equal(blocked.stats.fallbackReason, 'wasm-load');
blocked.dispose();
try {
  const outcome = await compilePool.schedule({ documentId: 'packed-smoke', revision: 1, source: 'Worker fallback' });
  assert.equal(outcome.mode, 'fallback');
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.metrics.main.backend, 'v3');
  assert.equal(outcome.metrics.main.route, 'rust-blocks');
} finally { compilePool.dispose(); }
const diagnosticReport = createDiagnosticReport('plain text');
assert.equal(diagnosticReport.schema, 'rhemlet-diagnostic/v1');
assert.equal(diagnosticReport.document.sourceBytes, 10);
assert.equal(JSON.stringify(diagnosticReport).includes('plain text'), false);
const streamingSession = createLocalCompileSession();
try {
  const partialSource = '<number bind="count" label="Count" initial="1">\\n\\nTotal: {{ count';
  const partial = streamingSession.compile(partialSource, undefined, 'streaming');
  assert.equal(partial.ok, true);
  assert.equal(partial.status, 'partial');
  assert.ok(Array.isArray(partial.transientDiagnostics));
  const complete = streamingSession.compile(partialSource + ' }}', undefined, 'final');
  assert.equal(complete.ok, true);
  assert.equal(complete.status, 'valid');
} finally {
  streamingSession.dispose();
}
const scheduledResults = [];
const invalidPhaseScheduler = new LocalCompileScheduler({
  createWorker: () => { throw new Error('no worker in the packed consumer'); },
  onResult: (outcome) => scheduledResults.push(outcome),
});
try {
  invalidPhaseScheduler.schedule('# Hello', undefined, undefined, 'streamingg');
  assert.equal(scheduledResults.length, 1);
  assert.equal(scheduledResults[0].result.ok, false);
  assert.equal(scheduledResults[0].result.status, 'failed');
  assert.equal(scheduledResults[0].result.diagnostics[0].code, 'local.options.invalid');
  assert.equal(scheduledResults[0].result.diagnostics[0].messageKey, 'local.options.invalid.source-phase');
} finally {
  invalidPhaseScheduler.dispose();
}
assert.equal(typeof startLocalCompileWorker, 'function');
assert.equal(typeof localCompileOptionsKey({strict:false}), 'string');
assert.ok(analyzeLocalSource('hello'));
assert.equal(typeof insertTemplate, 'function');
assert.ok(getNativeComponentCatalog());
const narrowOptionsKey = narrowCompileOptionsKey({ strict: false });
assert.equal(typeof narrowOptionsKey, 'string');
const narrowSource = '<number bind="count" label="Count" initial="1">\\n\\nTotal: {{ count }}\\n\\nA reusable paragraph.';
const narrowSession = createNarrowCompileSession();
try {
  const firstNarrow = narrowSession.compile(narrowSource, undefined, 'final');
  assert.equal(firstNarrow.ok, true, JSON.stringify(firstNarrow.diagnostics));
  assert.equal(firstNarrow.status, 'valid');
  const repeatedNarrow = narrowSession.compile(narrowSource, undefined, 'final');
  assert.equal(repeatedNarrow.status, 'valid');
  assert.equal(narrowSession.stats.mode, 'cached');
  const editedNarrow = narrowSession.compile(narrowSource + '\\n\\nMore text.', undefined, 'final');
  assert.equal(editedNarrow.ok, true, JSON.stringify(editedNarrow.diagnostics));
  assert.equal(editedNarrow.status, 'valid');
} finally {
  narrowSession.dispose();
}
assert.throws(() => narrowSession.compile(narrowSource), /disposed/);
const narrowAnalysis = scanLocalSource(narrowSource);
assert.ok(narrowAnalysis.tokens.some((token) => token.kind === 'tag'));
assert.ok(narrowAnalysis.tokens.some((token) => token.kind === 'expression'));
const narrowBinding = narrowAnalysis.bindings.find((binding) => binding.name === 'count');
assert.equal(narrowSource.slice(narrowBinding.declarations[0].start, narrowBinding.declarations[0].end), 'count');
assert.equal(narrowSource.slice(narrowBinding.references[0].start, narrowBinding.references[0].end), 'count');
assert.equal(narrowAnalysis.diagnostics.length, 0);
assert.ok(scanLocalSource('<number bind="count">').diagnostics.some((diagnostic) => diagnostic.code === 'local.label.required'));
assert.equal(createRandom(7).state, 7);
assert.equal(typeof createLocalBrowserStateStorage, 'function');
assert.ok([httpSubmit, sseStream, webSocketChannel, webRtcChannel].every(factory => typeof factory === 'function'));
assert.equal(typeof useSwipe, 'function');
assert.equal(layoutPack.id, 'rhemlet/default-layout');
assert.equal(createMinimalHost().config.registry.length, 19);
assert.equal(createReactHost().config.registry.some(item => item.name === 'submit-button'), false);
assert.equal(createMinimalHost().config.registry.some(item => item.name === 'submit-button'), false);
assert.ok(createMinimalHost({ presets: [minimalReactPresetPackage, navigation] }).config.registry.some(item => item.name === 'tabs'));
const surveyHost = createMinimalHost({ presets: [minimalReactPresetPackage, network] });
const survey = compileLocal([
  '<external name="total" type="number">',
  '<input bind="answer" label="Answer" required>',
  '<submit-button channel="answers" fields="answer" label="Send answer">',
].join('\\n'), { config: surveyHost.config });
assert.ok(survey.ok, JSON.stringify(survey.diagnostics));
let requests = 0;
const surveyNetwork = { channels: { answers: { submit: httpSubmit({
  endpoint: '/private-survey-endpoint', validate: () => true, fetch: () => { requests++; throw new Error('Unexpected request'); },
}) } } };
const surveyRuntime = createLocalRuntime(survey.document, { network: surveyNetwork });
try {
  const staticNetwork = { channels: { ...surveyNetwork.channels, results: {
    subscribe: { validate: () => true, open: () => { requests++; return () => {}; } },
    mapExternalValues: () => ({ total: 42 }),
  } } };
  const rendered = server.renderLocalStaticDocument({
    document: survey.document, runtime: surveyRuntime, reactConfig: surveyHost.reactConfig,
    network: staticNetwork, resources: surveyHost.resources,
  });
  assert.ok(rendered.ok, JSON.stringify(rendered.diagnostics));
  assert.match(rendered.markup, /Send answer/);
  assert.doesNotMatch(rendered.markup, /private-survey-endpoint/);
  await Promise.resolve();
  assert.equal(requests, 0);
} finally {
  surveyRuntime.dispose();
}
await assert.rejects(renderLocalPdf('<h1>PDF</h1>'), /PDF export requires Playwright/);
assert.equal(prepareLocalPrintHtml('<h1>PDF</h1>'), '<h1>PDF</h1>');
assert.equal(typeof waitForLocalPrintImages, 'function');
assert.ok(Object.keys(server).length);
assert.equal(typeof renderToStaticMarkup, 'function');
for (const entry of ['@rhemlet/engine/sdk','@rhemlet/engine/presets/default','@rhemlet/engine/export']) await import(entry);
const manifest = listExportAssets();
assert.equal(manifest.protocol, 'rhemlet-export-assets/v1');
assert.ok(Object.isFrozen(manifest) && Object.isFrozen(manifest.assets), 'Export-asset manifest is not frozen');
assert.deepEqual(manifest.assets.map(asset => asset.id), ['base-css', 'print-css', 'notices', 'package-json', 'runtime', 'simplify-runtime', 'adaptive-notices', 'offline-math-css', 'core-css']);
for (const asset of manifest.assets) {
  const file = resolveExportAsset(asset.id);
  assert.equal(file.protocol, 'file:', 'Export asset is not a file URL: ' + asset.id);
  assert.ok(existsSync(fileURLToPath(file)), 'Export asset is missing: ' + asset.id);
  assert.ok(readExportAsset(asset.id).trim(), 'Export asset is empty: ' + asset.id);
}
assert.equal(JSON.parse(readExportAsset('package-json')).name, '@rhemlet/engine');
assert.throws(() => readExportAsset('not-an-asset'), TypeError, 'Unknown export assets must throw a TypeError');
console.log('Packed public compiler, session, scan, authoring, Worker, SDK, React/SSR, export and export-asset boundaries passed.');
`);
  process.stdout.write(run(process.execPath, ['smoke.mjs'], consumer));
  writeFileSync(join(consumer, 'packed-worker-patch.mjs'), String.raw`
import assert from 'node:assert/strict';
import {
  applyLocalResultPatch, compileLocal, diffSourceEdit, localCompileOptionsKey,
  LOCAL_RESULT_PATCH_PROTOCOL, startLocalCompileWorker,
} from '@rhemlet/engine';

// The compact hint is private. Regardless of the encoding, the exported
// decoder can consume a real cloned Worker reply and never mutates the base.
const body = word => [
  '# Objective', word, '<slider bind="gain" label="Gain" initial="2" min="0" max="100">',
  'Result {{ gain * 5 }}.', 'See [docs][ref].', '[ref]: /a "First"',
  ...Array.from({ length: 25 }, (_, i) => '## Run ' + i + '\n\nNote **' + i + '** {{ gain }}'),
].join('\n\n');
const source = body('First sample'), next = body('First sampleA');
for (const compact of [false, true]) {
  let deliver;
  const scope = { onmessage: null, postMessage: data => deliver(structuredClone(data)) };
  const control = startLocalCompileWorker(scope, { backend: 'v3' });
  const send = payload => new Promise(resolve => {
    deliver = resolve;
    scope.onmessage({ data: { protocol: LOCAL_RESULT_PATCH_PROTOCOL, documentId: 'a',
      includeAuthorAnalysis: true, ...payload } });
  });
  try {
    const first = await send({ id: 1, revision: 1, source });
    assert.ok(first.result?.ok);
    const previous = structuredClone(first.result);
    const second = await send({ id: 2, revision: 2, baseRevision: 1, edit: diffSourceEdit(source, next),
      targetLength: next.length, optionsKey: localCompileOptionsKey(undefined),
      ...(compact ? { compactProse: true } : {}),
    });
    assert.ok(second.patch?.document);
    assert.equal(!!second.patch.document.prose, compact);
    assert.deepEqual(applyLocalResultPatch(first.result, second.patch), structuredClone(compileLocal(next)));
    assert.deepEqual(first.result, previous);
  } finally { control.dispose(); }
}
console.log('Packed Worker patch decoding passed with both encodings.');
`);
  process.stdout.write(run(process.execPath, ['packed-worker-patch.mjs'], consumer));
  // Use fresh processes in both orders: importing one graph must not hide
  // duplicate classes, registries or option identity tables in the other.
  writeFileSync(join(consumer, 'entry-identity.mjs'), String.raw`
import assert from 'node:assert/strict';
const root = () => import('@rhemlet/engine');
const load = async () => {
  const paths = ['compiler/session', 'scan', 'authoring', 'observability', 'runtime', 'export', 'sdk', 'presets/default'];
  const modules = {};
  for (const path of paths) modules[path] = await import('@rhemlet/engine/' + path);
  return modules;
};
const firstRoot = process.argv[2] === 'root-first' ? await root() : undefined;
const entries = await load();
const main = firstRoot ?? await root();
const session = entries['compiler/session'];
const key = { signal: Symbol('host signal'), callback: () => {} };
assert.equal(session.localCompileOptionsKey(key), main.localCompileOptionsKey(key));
assert.strictEqual(session.LocalCompileSession, main.LocalCompileSession);
assert.strictEqual(entries.observability.LOCAL_OBSERVABILITY_MESSAGES, main.LOCAL_OBSERVABILITY_MESSAGES);
for (const [path, sub] of Object.entries(entries)) {
  for (const name of Object.keys(sub)) if (Object.hasOwn(main, name)) {
    assert.strictEqual(sub[name], main[name], path + ': ' + name);
  }
}
const instance = main.createLocalCompileSession();
assert.ok(instance instanceof session.LocalCompileSession);
instance.dispose();
const config = entries.sdk.createLocalConfig();
const source = '<slider bind="gain" label="Gain" initial="2" min="0" max="10">\n\nValue {{ gain }}';
const first = main.compileLocal(source);
assert.equal(first.ok, true);
assert.equal(first.document.componentConfigKey, config.key);
const snapshot = structuredClone(first);
first.document.nodes.length = 0;
assert.deepStrictEqual(main.compileLocal(source), snapshot);
assert.deepStrictEqual(main.compileLocal(source, undefined, { backend: 'v2' }), snapshot);
const slider = entries['presets/default'].default.components.find(x => x.name === 'slider');
assert.strictEqual(first.document.componentDefinitions.find(x => x.name === 'slider'), slider);
assert.ok(Object.isFrozen(slider.props));
console.log('Verified installed root + subpaths:', process.argv[2]);
`);
  for (const order of ['root-first', 'subpaths-first']) {
    process.stdout.write(run(process.execPath, ['entry-identity.mjs', order], consumer));
  }
  writeFileSync(join(consumer, 'no-wasm.mjs'), `
import assert from 'node:assert/strict';
globalThis.WebAssembly = undefined;
const { compileLocal, createLocalCompileSession } = await import('@rhemlet/engine');
const { createCompiler } = await import('@rhemlet/engine/compiler');
const { createStandardCompiler } = await import('@rhemlet/engine/compiler/standard');
const { createCompilerV2CompileSession } = await import('@rhemlet/engine/compiler/v2');
const { LocalReactiveDocument } = await import('@rhemlet/engine/react');
const { createElement } = await import('react');
const { renderToString } = await import('react-dom/server');
const source = '# Restricted host';
const reports = [];
const policy = { onBackend: data => reports.push(data) };
const session = createLocalCompileSession();
const reference = createCompilerV2CompileSession();
assert.deepEqual(compileLocal(source, undefined, policy), reference.compile(source));
assert.deepEqual(session.compile(source), reference.compile(source));
assert.equal(session.stats.backend, 'v2');
assert.equal(session.stats.fallbackReason, 'wasm-load');
assert.ok(createCompiler(undefined, policy).compile(source).ok);
assert.ok(createStandardCompiler(undefined, policy).compile(source).ok);
assert.equal(reports.length, 3);
for (const report of reports) assert.deepEqual(report, { backend: 'v2', route: 'js', fallbackReason: 'wasm-load' });
assert.match(renderToString(createElement(LocalReactiveDocument, { source })), /Restricted host/);
session.dispose();
reference.dispose();
console.log('Packed default, narrow and React SSR entries passed without WebAssembly.');
`);
  process.stdout.write(run(process.execPath, ['no-wasm.mjs'], consumer));
  writeFileSync(join(consumer, 'consumer.ts'), `import {createCompiler} from '@rhemlet/engine/compiler';
import {createStandardCompiler} from '@rhemlet/engine/compiler/standard';
import {createLocalCompileSession, createCompilerV2CompileSession as legacySession, localCompileOptionsKey} from '@rhemlet/engine/compiler/session';
import type {LocalCompileSession, LocalIncrementalStats} from '@rhemlet/engine/compiler/session';
import {createCompilerV2CompileSession, startCompilerV2Worker} from '@rhemlet/engine/compiler/v2';
createCompilerV2CompileSession().dispose();
void startCompilerV2Worker;
import {createCompilerV3Session, startCompilerV3Worker, type CompilerV3CompileSession} from '@rhemlet/engine/compiler/v3';
const v3: CompilerV3CompileSession = createCompilerV3Session();
v3.compileShared('Hello');
v3.dispose();
void startCompilerV3Worker;
import {createCompilerV3SessionWithModule, startExternalCompilerV3Worker, loadCompilerV3Module} from '@rhemlet/engine/compiler/v3-external';
const loaded: Promise<WebAssembly.Module | null> = loadCompilerV3Module(new URL('https://example.invalid/v3.wasm'));
const externalV3: CompilerV3CompileSession = createCompilerV3SessionWithModule(await loaded);
externalV3.dispose();
void startExternalCompilerV3Worker;
import {analyzeLocalSource as scanLocalSource} from '@rhemlet/engine/scan';
import type {AuthorAnalysis, AuthorBinding, AuthorToken} from '@rhemlet/engine/scan';
import {analyzeLocalSource, insertTemplate} from '@rhemlet/engine/authoring';
import {startLocalCompileWorker} from '@rhemlet/engine';
import type {LocalEmbeddingOptions, LocalRuntimePool} from '@rhemlet/engine';
import type {LocalCompilePoolRequest} from '@rhemlet/engine/worker-pool';
import {createRhemlet, type Rhemlet, type RhemletSession} from '@rhemlet/engine/lite';
import {createRhemlet as createMinimalRhemlet, type RhemletOptions} from '@rhemlet/engine/react/minimal';
import controlsPlugin from '@rhemlet/engine/plugins/standard/controls';
import { createRhemletCompiler } from '@rhemlet/engine/lite/compiler';
import { math } from '@rhemlet/engine/plugins/math';
import { highlight } from '@rhemlet/engine/plugins/highlight';
import { html as htmlPlugin } from '@rhemlet/engine/plugins/html';
import { gfm } from '@rhemlet/engine/plugins/gfm';
import { planner } from '@rhemlet/engine/plugins/planner';
import { compilerV3 } from '@rhemlet/engine/plugins/compiler-v3';
import { compilerV3WithModule } from '@rhemlet/engine/plugins/compiler-v3-external';
const lite: Rhemlet = createRhemlet({ plugins: [controlsPlugin, math, highlight, htmlPlugin, gfm, planner, compilerV3] });
const minimalOptions: RhemletOptions = { plugins: [htmlPlugin, planner, compilerV3WithModule(null)] };
const minimal: Rhemlet = createMinimalRhemlet(minimalOptions);
createRhemletCompiler({ config: lite.config, plugins: [math, htmlPlugin, gfm, planner, compilerV3WithModule(null)] }).compile('Test');
const editing: RhemletSession = lite.createSession();
editing.compile('hello');
editing.dispose();
import {createReactHost as createPackedHost, type LocalReactSynchronousComponentResolver} from '@rhemlet/engine/react/packed';
import layoutReact from '@rhemlet/engine/presets/default/packs/react/layout';
import card from '@rhemlet/engine/presets/default/packs/react/component/card';
import {packStyleManifest, type LocalPackStyleManifest} from '@rhemlet/engine/presets/default/packs/styles';
import {LocalStaticDocumentView, type LocalStaticExternalResolver} from '@rhemlet/engine/react/static';
import {renderLocalStaticMarkup} from '@rhemlet/engine/react/static/server';
import {createLocalPerformanceReport, type LocalPerformanceReport} from '@rhemlet/engine/observability';
import {layoutPack} from '@rhemlet/engine/presets/default/packs';
import {listExportAssets, readExportAsset, resolveExportAsset} from '@rhemlet/engine/export-assets';
createCompiler().compile('hello'); createStandardCompiler().compile('hello'); analyzeLocalSource('hello'); void insertTemplate; void startLocalCompileWorker; void layoutPack;
const embedding: LocalEmbeddingOptions = { expressions: 'literal', allowExternalSlots: true };
const request: LocalCompilePoolRequest = { documentId: 'doc', revision: 1, source: 'test', options: { embedding } };
const release = (pool: LocalRuntimePool) => pool.dispose();
const staticResult = createCompiler({ embedding }).compile('<external slot="notes" />');
const resolveExternalSlot: LocalStaticExternalResolver = async ({ name }) => () => name;
if (staticResult.ok) renderLocalStaticMarkup({ document: staticResult.document, resolveExternalSlot });
const performance: LocalPerformanceReport = createLocalPerformanceReport([]);
void request; void release; void LocalStaticDocumentView; void performance; createPackedHost({ presets: [layoutReact] });
const styleManifest: LocalPackStyleManifest = packStyleManifest;
const resolveSync: LocalReactSynchronousComponentResolver = () => null;
createPackedHost({ presets: [card] }); void styleManifest; void resolveSync;
const compatSession: LocalCompileSession = legacySession();
compatSession.dispose();
const narrowSession: LocalCompileSession = createLocalCompileSession();
const narrowStats: LocalIncrementalStats = narrowSession.stats;
narrowSession.dispose();
const narrowAnalysis: AuthorAnalysis = scanLocalSource('hello');
const narrowToken: AuthorToken | undefined = narrowAnalysis.tokens[0];
const narrowBinding: AuthorBinding | undefined = narrowAnalysis.bindings[0];
void localCompileOptionsKey; void narrowStats; void narrowToken; void narrowBinding;
for (const asset of listExportAssets().assets) { void resolveExportAsset(asset.id); }
void readExportAsset;
`);
  writeFileSync(join(consumer, 'network.ts'), `
import { createLocalRuntime, compileLocal } from '@rhemlet/engine';
import { httpSubmit, sseStream } from '@rhemlet/engine/runtime/browser';
import type { NetworkConfig, SubmitResult } from '@rhemlet/engine/runtime';
import networkPlugin from '@rhemlet/engine/plugins/network';
const network: NetworkConfig = { channels: {
  answers: { submit: httpSubmit({
    endpoint: '/answers', validate: payload => typeof payload.choice === 'string',
    interpret: response => response.ok ? { ok: true, data: { registrationId: 'R-1042' } } : undefined,
  }) },
  results: {
    subscribe: sseStream({ endpoint: '/results', validate: value => typeof value === 'number' }),
    mapExternalValues: value => typeof value === 'number' ? { total: value } : undefined,
  },
} };
export function receipt(result: SubmitResult) { return result.ok ? result.data : undefined; }
const compiled = compileLocal('# Survey');
if (compiled.ok) createLocalRuntime(compiled.document, { network }).dispose();
void networkPlugin;
`);
  // Do not widen closed 0.11.0 read contracts through an unrelated patch.
  writeFileSync(join(consumer, 'legacy-0110.ts'), `
import type { LocalCompileOptions, LocalDocument, LocalCompilePatchRequest, LocalDocumentPatch } from '@rhemlet/engine';
type PublicRequestHasNoPrivateHint = 'compactProse' extends keyof LocalCompilePatchRequest ? never : true;
type PublicReplyHasNoPrivateEnvelope = 'prose' extends keyof LocalDocumentPatch ? never : true;
export const publicPatch: [PublicRequestHasNoPrivateHint, PublicReplyHasNoPrivateEnvelope] = [true, true];
import type { AuthorCompletion } from '@rhemlet/engine/authoring';
import { LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL } from '@rhemlet/engine/sdk';
export function parameter(options: LocalCompileOptions) {
  return options.documentExpressions?.functions[0]?.parameter.name;
}
export function protocol(doc: LocalDocument) {
  const protocol: typeof LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL | undefined =
    doc.documentExpressions?.protocol;
  return protocol;
}
export const kinds: Record<AuthorCompletion['kind'], string> = {
  tag: 'tag', attribute: 'attribute', binding: 'binding', value: 'value'
};
`);
  writeFileSync(join(consumer, 'diagnostics.ts'), `
import { compileLocal, type Diagnostic } from '@rhemlet/engine';
import { createDiagnosticReport, type LocalObserver } from '@rhemlet/engine/observability';
import { LocalCompileScheduler as BrowserWorkerClient, localCompileOptionsKey, localWorkerOptionsKey } from '@rhemlet/engine/worker-client';
import { createLocalRuntime as previewRuntime, LocalDocumentView as PreviewView } from '@rhemlet/engine/react/worker-render';
import { createPreparedWorkerHost, prepareWorkerDocument, PreparedDocumentView, type PreparedWorkerDocument } from '@rhemlet/engine/react/prepared';
const sourceForPreparation = compileLocal('# Real document');
if (sourceForPreparation.ok) {
  const accepted: PreparedWorkerDocument = await prepareWorkerDocument(sourceForPreparation.document, createPreparedWorkerHost());
  void accepted.document.nodes;
}
void previewRuntime; void PreviewView; void PreparedDocumentView;
const browser = new BrowserWorkerClient({ createWorker: () => { throw new Error('offline'); }, onResult(outcome) { void outcome.result; } });
browser.dispose(); void localWorkerOptionsKey(); void localCompileOptionsKey();

const labels: Record<Diagnostic['severity'], string> = { warning: 'Warning', error: 'Error' };
function oldHostSeverity(diagnostic: Diagnostic): 'warning' | 'error' {
  return diagnostic.severity;
}
const observer: LocalObserver = { onDiagnostic(diagnostic) {
  void labels[oldHostSeverity(diagnostic)];
} };
const result = compileLocal('hello', { observer });
const report = createDiagnosticReport('hello', { diagnostics: result.diagnostics });
for (const diagnostic of report.diagnostics) {
  const severity: 'warning' | 'error' = diagnostic.severity;
  void labels[severity];
}
`);
  writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({compilerOptions:{target:'ES2022', module:'NodeNext',moduleResolution:'NodeNext',strict:true,noEmit:true,skipLibCheck:false},include:['consumer.ts', 'network.ts', 'diagnostics.ts', 'legacy-0110.ts']}));
  run(process.execPath, [resolve(consumer, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], consumer);
  console.log('Packed NodeNext declarations passed in an independent consumer.');
} finally {
  // Keep failed consumers for diagnosis; successful runs can be removed by the OS temp policy.
  console.log(`Consumer directory: ${consumer}`);
}
