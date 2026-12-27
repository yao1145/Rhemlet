import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from 'vite';
import { moduleDependencies } from './module-specifiers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

async function filesUnder(relativeRoot) {
  const pending = [path.join(root, relativeRoot)];
  const files = [];
  while (pending.length) {
    const current = pending.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (/\.(?:ts|tsx)$/.test(entry.name)) files.push(file);
    }
  }
  return files;
}

/**
 * Allowed outgoing directories per layer. Anything not listed is a violation,
 * so a new import fails the check instead of silently widening the graph.
 *
 * The layering is contracts -> sdk -> local/compiler -> assemblies -> presets ->
 * components -> react. A layer may only reference itself and the layers left of
 * it, with the documented exceptions in `files` below.
 */
const rules = [
  {
    root: 'src/contracts',
    label: 'shared contracts',
    allow: [],
  },
  {
    root: 'src/sdk',
    label: 'SDK',
    allow: ['contracts', 'themes', 'assemblies'],
    // The compatibility facades are the only SDK files allowed to reach the
    // default assembly; every other SDK module stays pure.
    files: { assemblies: ['src/sdk/config.ts', 'src/sdk/registry.ts'] },
  },
  {
    root: 'src/local',
    label: 'local core',
    allow: ['(root)', 'contracts', 'sdk', 'themes', 'runtime-services', 'presets', 'assemblies', 'compiler'],
    // The language core owns no default preset. Only these files read the
    // default assembly, and only to revalidate options or resolve the public
    // default manifests; every other local module stays assembly-free.
    files: {
      compiler: [
        'src/local/index.ts',
        'src/local/compilation/compiler.ts',
        'src/local/compilation/dispatch.ts',
        'src/local/parsing/parser.ts',
        'src/local/parsing/parse-cache.ts',
        'src/local/source/authoring.ts',
        'src/local/source/authoring-analysis.ts',
        'src/local/transport/worker-pool.ts',
      ],
      assemblies: [
        'src/local/index.ts',
        'src/local/configuration/portable-options.ts',
        'src/local/parsing/parse-session.ts',
        'src/local/parsing/parser.ts',
        'src/local/runtime/retention.ts',
        'src/local/runtime/runtime.ts',
        'src/local/source/authoring.ts',
      ],
    },
  },
  {
    root: 'src/compiler',
    label: 'compiler',
    allow: ['(root)', 'local', 'contracts', 'sdk', 'assemblies', 'presets'],
    files: {
      '(root)': ['src/compiler/transport/worker-handler.ts'],
      assemblies: [
        'src/compiler/session.ts',
        'src/compiler/index.ts',
        'src/compiler/standard.ts',
        'src/compiler/frontends/wasm/sdk-one-shot.ts',
        'src/compiler/core/session/streaming.ts',
        'src/compiler/dispatch/wasm-session.ts',
        'src/compiler/frontends/javascript/compiler.ts',
        'src/compiler/frontends/wasm/index.ts',
        'src/compiler/core/semantics/document-compile.ts',
        'src/compiler/transport/worker-job.ts',
        'src/compiler/transport/worker-handler.ts',
      ],
      presets: ['src/compiler/standard.ts'],
    },
  },
  {
    root: 'src/presets',
    label: 'preset definitions',
    allow: ['contracts', 'sdk'],
  },
  {
    root: 'src/assemblies',
    label: 'engine assemblies',
    allow: ['contracts', 'sdk', 'local', 'presets', 'plugins', '(root)'],
    files: {
      plugins: ['src/assemblies/standard-services.ts', 'src/assemblies/minimal-services.ts', 'src/assemblies/minimal-views.ts'],
      '(root)': [
        'src/assemblies/create-session-assembly.ts',
        'src/assemblies/standard-services.ts',
        'src/assemblies/minimal-services.ts',
        'src/assemblies/minimal-views.ts',
        'src/assemblies/single-pass.ts',
        'src/assemblies/lite-options.ts',
      ],
    },
  },
  {
    root: 'src/runtime-services',
    label: 'runtime services',
    allow: ['contracts', 'sdk', 'local'],
  },
  {
    root: 'src/themes',
    label: 'themes',
    allow: ['contracts', 'sdk', 'local'],
  },
  {
    root: 'src/components',
    label: 'builtin components',
    allow: ['contracts', 'sdk', 'local', 'presets', 'react', 'runtime-services'],
  },
  {
    root: 'src/plugins',
    label: 'engine plugins',
    allow: ['local', 'compiler', 'assemblies', 'react'],
    files: { react: ['src/plugins/highlight.ts'] },
  },
  {
    root: 'src/react',
    label: 'React layer',
    allow: [
      'contracts', 'sdk', 'local', 'compiler', 'assemblies', 'presets',
      'components', 'runtime-services', 'themes', 'export', '(root)', 'plugins',
    ],
    files: {
      compiler: ['src/react/minimal.tsx'],
      plugins: ['src/react/rendering/math-view.tsx', 'src/react/rendering/document/ExtendedHtmlFragment.tsx'],
    },
  },
];

/** `src/local/...` -> `local`; a file directly in `src/` -> `(root)`. */
function layerOf(absolutePath) {
  const relative = path.relative(root, absolutePath).replaceAll('\\', '/');
  const parts = relative.split('/');
  return parts.length > 2 ? parts[1] : '(root)';
}

// Follow re-exports and type-only imports as well: a facade must not hide
// a dependency from shared semantics back to a frontend or the dispatcher.
const graph = new Map();
const legacyCompiler = /^src\/local\/compiler-v[23](?:\/|$)/;
for (const rule of rules) {
  for (const file of await filesUnder(rule.root)) {
    const source = await readFile(file, 'utf8');
    const relativeFile = path.relative(root, file).replaceAll('\\', '/');
    assert.ok(!legacyCompiler.test(relativeFile), 'Retired compiler namespace: ' + relativeFile);
    const imports = [];
    graph.set(relativeFile, imports);
    for (const dependency of moduleDependencies(source, path.basename(file))) {
      if (!dependency.specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), dependency.specifier);
      const module = path.relative(root, target).replaceAll('\\', '/');
      assert.ok(!legacyCompiler.test(module), relativeFile + ' imports retired namespace: ' + module);
      imports.push(module);
      const targetLayer = layerOf(target);
      if (targetLayer === rule.root.split('/')[1]) continue;
      const where = `${rule.label} boundary violation in ${relativeFile} -> ${dependency.specifier}`;
      assert.ok(
        rule.allow.includes(targetLayer),
        `${where} (${targetLayer} is not an allowed layer)`,
      );
      const pinned = rule.files?.[targetLayer];
      if (pinned) {
        assert.ok(
          pinned.includes(relativeFile),
          `${where} (only ${pinned.join(', ')} may import ${targetLayer})`,
        );
      }
    }
  }
}

function verifyCompilerLayer(layer, allowed) {
  const pending = [...graph.keys()].filter(file => file.startsWith('src/compiler/' + layer + '/'));
  assert.ok(pending.length > 0, 'Missing compiler layer ' + layer);
  const visited = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    for (const target of graph.get(file) ?? []) {
      if (target.startsWith('src/compiler/')) {
        assert.ok(allowed.some(name => target.startsWith('src/compiler/' + name + '/')),
          'Compiler ' + layer + ' cannot reach ' + target + ' via ' + file);
      }
      const base = target.replace(/\.js$/, '');
      const resolved = [base, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx']
        .find(candidate => graph.has(candidate));
      if (resolved) pending.push(resolved);
    }
  }
}

verifyCompilerLayer('core', ['core']);
verifyCompilerLayer('frontends/javascript', ['core', 'frontends/javascript']);
verifyCompilerLayer('frontends/wasm', ['core', 'frontends/wasm']);
verifyCompilerLayer('dispatch', ['core', 'frontends', 'dispatch']);

/**
 * Keep `tsconfig.json` `compilerOptions.paths` aligned with `package.json`
 * `exports` and the real Vite build entries so in-repo typechecking resolves
 * the same modules consumers get from the published package.
 */
async function verifyExportPaths() {
  const nonModuleExports = new Set([
    './compiler/v3.wasm',
    './presets/default/packs/css/controls.css',
    './presets/default/packs/css/layout.css',
    './presets/default/packs/css/data.css',
    './presets/default/packs/css/visuals.css',
    './presets/default/packs/css/resources/*.css',
    './styles.css',
    './styles/minimal.css',
    './styles/core.css',
    './styles/math.css',
    './styles/visuals.css',
    './screen.css',
    './print.css',
    './package.json',
    './notices',
    './assets/standalone.js', './assets/standalone-simplify.js', './assets/offline-math.css', './assets/adaptive-notices.json',
  ]);
  const virtualExports = new Set([
    './presets/default/packs/react/component/*',
    './plugins/standard/component/*',
    './presets/default/packs/styles',
  ]);
  const cssWrapperExceptions = {
    './react': {
      importSource: './src/react/library.ts',
      typesSource: './src/react/index.ts',
      reexport: './index',
    },
  };
  const deprecatedPackAliases = {
    './presets/default/packs/react/controls': 'controls',
    './presets/default/packs/react/layout': 'layout',
    './presets/default/packs/react/data': 'data',
    './presets/default/packs/react/visuals': 'visuals',
  };

  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const tsconfig = JSON.parse(await readFile(path.join(root, 'tsconfig.json'), 'utf8'));
  const paths = tsconfig.compilerOptions?.paths ?? {};
  const toPosix = (value) => value.replaceAll('\\', '/');
  const exportToAlias = (subpath) => subpath === '.' ? '@rhemlet/engine' : `@rhemlet/engine${subpath.slice(1)}`;
  const aliasToExport = (alias) => alias === '@rhemlet/engine' ? '.' : `.${alias.slice('@rhemlet/engine'.length)}`;

  const viteEntryByOutput = new Map();
  for (const configFile of ['vite.lib.config.ts', 'vite.build.config.ts']) {
    const resolved = await resolveConfig(
      { root, configFile: path.join(root, configFile), logLevel: 'silent' },
      'build',
    );
    const entry = resolved.build?.lib?.entry;
    assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${configFile} must define a lib.entry object`);
    for (const [name, sourceFile] of Object.entries(entry)) {
      const output = `./dist-library/${name}.js`;
      assert.ok(!viteEntryByOutput.has(output), `Duplicate Vite library entry output: ${output}`);
      viteEntryByOutput.set(output, './' + toPosix(path.relative(root, sourceFile)));
    }
  }

  const expectedAliases = new Set();
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const alias = exportToAlias(subpath);
    if (nonModuleExports.has(subpath)) {
      assert.equal(typeof target, 'string', `Excluded non-module export ${subpath} must map to a string asset path`);
      assert.ok(!Object.hasOwn(paths, alias), `Non-module export ${subpath} must not have a tsconfig path (${alias})`);
      continue;
    }
    if (virtualExports.has(subpath)) {
      assert.ok(!Object.hasOwn(paths, alias), `Virtual build-time export ${subpath} must not have a tsconfig path (${alias})`);
      continue;
    }
    expectedAliases.add(alias);
    assert.ok(target && typeof target === 'object', `Export ${subpath} must be a conditional object or listed in nonModuleExports`);
    assert.ok(Object.hasOwn(paths, alias), `Missing tsconfig.json path mapping for package export ${subpath} (${alias})`);
    const mapped = paths[alias];
    assert.ok(Array.isArray(mapped) && mapped.length === 1 && typeof mapped[0] === 'string',
      `tsconfig.json path ${alias} must map to a single source file string`);
    const tsSource = mapped[0];
    const absoluteSource = path.resolve(root, tsSource);
    const fileStat = await stat(absoluteSource).catch(() => null);
    assert.ok(fileStat?.isFile(), `tsconfig.json path ${alias} points to missing file: ${tsSource}`);

    assert.equal(typeof target.types, 'string', `Export ${subpath} must declare a types entry`);
    assert.ok(target.types.startsWith('./dist-library/types/') && target.types.endsWith('.d.ts'),
      `Unexpected types output for ${subpath}: ${target.types}`);

    if (!target.import) {
      // Type-only export (e.g. ./vite/client).
      const expectedSource = './src/' + target.types.slice('./dist-library/types/'.length);
      assert.equal(tsSource, expectedSource,
        `Type-only export ${subpath}: tsconfig path ${tsSource} does not match ${expectedSource}`);
      continue;
    }

    const viteSource = viteEntryByOutput.get(target.import);
    assert.ok(viteSource, `Export ${subpath} import target ${target.import} has no entry in vite.lib.config.ts or vite.build.config.ts`);

    const exception = cssWrapperExceptions[subpath];
    if (exception) {
      assert.equal(viteSource, exception.importSource, `Export ${subpath} Vite entry changed from ${exception.importSource} to ${viteSource}`);
      assert.equal(tsSource, exception.typesSource, `Export ${subpath} tsconfig path must be ${exception.typesSource}, got ${tsSource}`);
      const wrapperSource = await readFile(path.resolve(root, viteSource), 'utf8');
      assert.ok(wrapperSource.includes(`export * from '${exception.reexport}';`),
        `CSS wrapper ${viteSource} must re-export '${exception.reexport}'`);
    } else {
      assert.equal(tsSource, viteSource,
        `Export ${subpath}: tsconfig path ${tsSource} does not match Vite entry ${viteSource}`);
    }

    const deprecatedPack = deprecatedPackAliases[subpath];
    const expectedTypes = deprecatedPack
      ? `./dist-library/types/components/packs/deprecated-${deprecatedPack}.d.ts`
      : './dist-library/types/' + tsSource.replace(/^\.\/src\//, '').replace(/\.tsx?$/, '.d.ts');
    assert.equal(target.types, expectedTypes,
      `Export ${subpath}: package.json types ${target.types} does not match expected ${expectedTypes} for ${tsSource}`);
  }

  for (const alias of Object.keys(paths)) {
    assert.ok(alias === '@rhemlet/engine' || alias.startsWith('@rhemlet/engine/'),
      `Unexpected tsconfig.json path alias outside package scope: ${alias}`);
    const subpath = aliasToExport(alias);
    assert.ok(expectedAliases.has(alias),
      `Stale tsconfig.json path alias ${alias} has no matching code/type export in package.json (${subpath})`);
  }
}

await verifyExportPaths();

console.log('Architecture dependency boundaries are valid.');
