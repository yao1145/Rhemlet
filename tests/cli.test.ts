import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileLocal } from '../src/local/compilation/compiler';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../bin/rhemlet.mjs', import.meta.url));

const run = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], {
  encoding: 'utf8', input, windowsHide: true,
});

/**
 * The CLI modules are plain ESM and intentionally have no TypeScript
 * declarations. Loading through a runtime URL keeps the test focused on the
 * helpers and avoids coupling the CLI to the library's declaration build.
 */
async function loadCli(name: string): Promise<any> {
  const url = new URL(`../cli/${name}`, import.meta.url).href;
  return import(/* @vite-ignore */ url);
}

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'rhm-cli-'));
  for (const sub of ['lint', 'check', 'init', 'migrate']) {
    mkdirSync(join(tempRoot, sub), { recursive: true });
  }
});

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Published author lint command                                      */
/* ------------------------------------------------------------------ */

describe('published author lint command', () => {
  const lintDir = () => join(tempRoot, 'lint');

  it('lints multiple paths including spaces without changing their source', () => {
    const good = join(lintDir(), 'good document.rmd');
    const bad = join(lintDir(), 'bad.rmd');
    writeFileSync(good, '<slider bind="count" label="Count">\n\n{{ count }}');
    writeFileSync(bad, '{{ missing }}');
    const result = run(['lint', '--json', good, bad]);
    expect(result.status, result.stderr).toBe(1);
    const reports = JSON.parse(result.stdout);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ file: good, ok: true, diagnostics: [] });
    expect(reports[1]).toMatchObject({ file: bad, ok: false });
    expect(reports[1].diagnostics[0]).toMatchObject({ severity: 'error', line: 1, column: expect.any(Number) });
    expect(readFileSync(bad, 'utf8')).toBe('{{ missing }}');
  });

  it('discovers current and historical documents without linting unrelated Markdown by default', () => {
    const dir = join(lintDir(), 'document-types');
    mkdirSync(dir);
    for (const name of ['new.rmd', 'old.reactive.md', 'readme.md', 'statistics.Rmd']) {
      writeFileSync(join(dir, name), '# Hello');
    }
    const result = run(['lint', '--json', dir]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).map((item: { file: string }) => item.file)).toEqual([
      join(dir, 'new.rmd'), join(dir, 'old.reactive.md'),
    ]);
    const explicit = run(['lint', '--json', join(dir, 'readme.md')]);
    expect(JSON.parse(explicit.stdout)[0]).toMatchObject({ file: join(dir, 'readme.md'), ok: true });
  });

  it('reads stdin, shares compiler source positions, and reports success', () => {
    expect(run(['lint', '-'], '# Hello').status).toBe(0);
    const result = run(['lint', '--json', '-'], '你好😀\n\n{{ absent }}');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)[0].diagnostics[0]).toMatchObject({ line: 3, column: expect.any(Number) });
    expect(run(['lint', '-'], '{{ absent }}').stdout).toMatch(/<stdin>:1:\d+: error/);
  });

  it('supports warnings as errors without changing compiler diagnostic severity', () => {
    const source = '<unknown>raw content</unknown>';
    const normal = run(['lint', '--json', '-'], source);
    expect(normal.status, normal.stderr).toBe(0);
    const strict = run(['lint', '--warnings-as-errors', '--json', '-'], source);
    expect(strict.status).toBe(1);
    expect(JSON.parse(strict.stdout)[0].diagnostics.some((d: { severity: string }) => d.severity === 'warning')).toBe(true);
  });

  it('returns exit 2 for usage and IO failures, while continuing other files', () => {
    expect(run(['lint']).status).toBe(2);
    expect(run(['lint', '--bogus']).status).toBe(2);
    expect(run(['lint', '-', '-'], '# Hello').status).toBe(2);
    const result = run(['lint', '--json', join(lintDir(), 'missing.md'), '-'], '# Hello');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject([
      { ok: false, diagnostics: [{ code: 'cli.io', line: 1, column: 1 }] },
      { file: '<stdin>', ok: true },
    ]);
    expect(run(['--help']).status).toBe(0);
  });

  it('localizes diagnostic messages without changing code, severity or position', () => {
    const source = '{{ absent }}';
    const en = JSON.parse(run(['lint', '--json', '-'], source).stdout)[0].diagnostics[0];
    const zh = JSON.parse(run(['lint', '--json', '--locale', 'zh', '-'], source).stdout)[0].diagnostics[0];
    expect(en.message).toContain('undeclared parameter');
    expect(zh.message).toContain('未声明');
    expect(zh.code).toBe(en.code);
    expect(zh.severity).toBe(en.severity);
    expect(zh.line).toBe(en.line);
    expect(zh.column).toBe(en.column);
    expect(zh.range).toEqual(en.range);
  });

  it('prints text diagnostics in the selected language', () => {
    const zh = run(['lint', '--locale', 'zh', '-'], '```reactive-md\nstate: {}\n```');
    expect(zh.status).toBe(1);
    expect(zh.stdout).toMatch(/旧版|reactive-md/);
    expect(zh.stdout).toMatch(/error/);
  });

  it('rejects an invalid or missing --locale with exit 2', () => {
    expect(run(['lint', '--locale', 'fr', '-'], '# Hello').status).toBe(2);
    expect(run(['lint', '--locale'], '# Hello').status).toBe(2);
    expect(run(['lint', '--locale=fr', '-'], '# Hello').status).toBe(2);
  });

  it('localizes usage and IO diagnostics', () => {
    const usage = run(['lint', '--locale', 'zh', '--bogus'], '# Hello');
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('未知选项');

    const io = run(['lint', '--locale', 'zh', '--json', join(lintDir(), 'missing.md')]);
    expect(io.status).toBe(2);
    expect(JSON.parse(io.stdout)[0].diagnostics[0]).toMatchObject({ code: 'cli.io' });
    expect(JSON.parse(io.stdout)[0].diagnostics[0].message).toContain('无法读取输入');
    expect(JSON.parse(io.stdout)[0].diagnostics[0].message).not.toMatch(/no such file|permission denied/i);
  });

  it('keeps paths after -- literal, including a file named --locale', () => {
    const literal = join(lintDir(), '--locale');
    writeFileSync(literal, '# Hello');
    const result = run(['lint', '--json', '--', literal]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)[0].file).toBe(literal);
  });
});

/* ------------------------------------------------------------------ */
/* Package check command & version sync                               */
/* ------------------------------------------------------------------ */

describe('rhemlet check', () => {
  const checkDir = () => join(tempRoot, 'check');

  function createPreset(name: string): string {
    const target = join(checkDir(), name);
    const result = run(['init', 'preset', target, '--name', name, '--id', `test/${name}`, '--yes']);
    expect(result.status, result.stderr).toBe(0);
    return target;
  }

  it('checks exports, configuration round-trip, registry and pairing', () => {
    const target = createPreset('working-preset');
    const result = run(['check', target]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Checked preset package "rhemlet-working-preset-preset@0.1.0"');
    expect(result.stdout).toContain('exports: ., ./react');
    expect(result.stdout).toContain('roundtrip: structuredClone ok, JSON ok, registry rebuilt');
    expect(result.stdout).toContain('implementations: 0/0');
    expect(result.stdout).toContain('resources: 0 required, 0 missing');
  });

  it('accepts a package.json path', () => {
    const target = createPreset('manifest-path-preset');
    const result = run(['check', join(target, 'package.json')]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Checked preset package');
  });

  it('fails when a declared export entry is missing', () => {
    const target = createPreset('missing-entry-preset');
    const metadata = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
    metadata.exports['./react'].import = './src/missing-react.js';
    writeFileSync(join(target, 'package.json'), JSON.stringify(metadata, null, 2));
    const result = run(['check', target]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('points to a missing file');
  });

  it('fails when the entry cannot be loaded as a preset', () => {
    const target = createPreset('invalid-preset');
    writeFileSync(join(target, 'src/preset.js'), 'export const preset = { protocol: "wat" };\nexport default preset;\n');
    const result = run(['check', target]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('does not export a preset or component package');
  });

  it('checks a component package and its declared resources', () => {
    const target = join(checkDir(), 'component-package');
    mkdirSync(join(target, 'src'), { recursive: true });
    writeFileSync(join(target, 'package.json'), JSON.stringify({
      name: 'test-component-package',
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': { import: './src/manifest.js' },
        './react': { import: './src/react.js' },
      },
    }, null, 2));
    writeFileSync(join(target, 'src/manifest.js'), `import { defineLocalComponent } from '@rhemlet/engine/sdk';
export const manifest = defineLocalComponent({
  id: 'test/note', name: 'note', version: '1.0.0', protocol: 'rhemlet-component/v1',
  form: 'leaf', props: {}, styles: ['test/note.css'],
  capabilities: { interactive: true, static: true, ssr: true, offline: true },
});
export default manifest;
`);
    writeFileSync(join(target, 'src/react.js'), `import { defineReactComponentPackage } from '@rhemlet/engine/react';
import { manifest } from './manifest.js';
export const componentPackage = defineReactComponentPackage({
  ...manifest, css: '.note { color: red; }', render: () => null,
});
export default componentPackage;
`);
    const result = run(['check', target]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Checked component package "test-component-package@1.0.0"');
    expect(result.stdout).toContain('implementations: 1');
    expect(result.stdout).toContain('resources: 1 required, 0 missing');
  });

  it('fails when the React pairing is missing', () => {
    const target = createPreset('broken-pairing');
    writeFileSync(join(target, 'src/react.js'), "import preset from './preset.js';\nexport default { protocol: 'rhemlet-react-preset/v1', preset, components: [], resources: [] };\n");
    writeFileSync(join(target, 'src/preset.js'), "import { defineLocalPreset } from '@rhemlet/engine/sdk';\nconst component = { id: 'test/note', name: 'note', version: '1.0.0', protocol: 'rhemlet-component/v1', form: 'leaf', props: {}, capabilities: { interactive: true, static: true, ssr: true, offline: true } };\nexport const preset = defineLocalPreset({ protocol: 'rhemlet-preset/v1', id: 'test/broken-pairing', version: '0.1.0', components: [component] });\nexport default preset;\n");
    const result = run(['check', target]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('local.config.implementation-missing');
  });

  it('reports usage errors and bilingual help', () => {
    const missing = run(['check']);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Missing package path');

    const unknown = run(['check', 'x', '--bogus']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unknown option');

    const english = run(['check', '--help']);
    expect(english.status).toBe(0);
    expect(english.stdout).toContain('rhemlet check <package>');
    expect(english.stdout).toContain('structuredClone');

    const chinese = run(['check', '--help', '--locale', 'zh']);
    expect(chinese.status).toBe(0);
    expect(chinese.stdout).toContain('rhemlet check <包>');
    expect(chinese.stdout).toContain('退出码');
  });
});

describe('version sync check', () => {
  it('passes against the current repository metadata', () => {
    const result = spawnSync(process.execPath, [join(rootDir, 'scripts/check-versions.mjs')], {
      encoding: 'utf8', windowsHide: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Versions in sync');
  });
});

/* ------------------------------------------------------------------ */
/* Scaffold init commands (component & preset)                        */
/* ------------------------------------------------------------------ */

const initTarget = (name: string) => join(tempRoot, 'init', name);
const readFile = (root: string, relative: string) => readFileSync(join(root, relative), 'utf8');

describe('rhemlet init component', () => {
  it('rejects a name owned by the default preset before creating files', () => {
    const root = initTarget('reserved-name');
    const result = run(['init', 'component', root, '--name', 'slider', '--yes']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('conflicts with a built-in');
    expect(existsSync(root)).toBe(false);
  });

  it('prints help for both init forms and rejects an unknown target', () => {
    const help = run(['init', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('rhemlet init component <directory>');
    expect(help.stdout).toContain('--capabilities');
    expect(help.stdout).toContain('--props');

    const subHelp = run(['init', 'component', '--help']);
    expect(subHelp.status).toBe(0);
    expect(subHelp.stdout).toContain('defineReactComponentPackage');

    const unknown = run(['init', 'plugin', initTarget('unknown-target')]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unknown init target');
    expect(existsSync(initTarget('unknown-target'))).toBe(false);

    const mainHelp = run(['--help']);
    expect(mainHelp.status).toBe(0);
    expect(mainHelp.stdout).toContain('init component <directory>');
  });

  it('creates a complete component package from explicit options', () => {
    const root = initTarget('explicit-example-counter');
    const result = run([
      'init', 'component', root,
      '--name', 'example-counter',
      '--id', 'acme/example-counter',
      '--form', 'container',
      '--props', '{"label":{"kind":"string","default":"Count"},"limit":{"kind":"number","required":true,"integer":true,"min":1}}',
      '--capabilities', 'interactive,static,ssr',
      '--yes',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('rhemlet:');
    expect(result.stdout).toContain('Created component scaffold "example-counter"');

    const expectedTop = [
      '.gitignore', 'LICENSE', 'README.md', 'extensions.ts', 'main', 'package.json', 'scripts', 'src',
      'tsconfig.build.json', 'tsconfig.json', 'vite.config.ts',
    ];
    expect(readdirSync(root).sort()).toEqual(expectedTop.sort());
    for (const relative of [
      'src/manifest.ts', 'src/example-counter.tsx', 'src/example-counter.css', 'src/env.d.ts',
      'extensions.ts', 'main/index.html', 'main/main.tsx', 'main/sample.rmd',
      'scripts/build.mjs', 'scripts/verify.mjs', 'scripts/build-export.mjs', 'tsconfig.json',
      'tsconfig.build.json', 'vite.config.ts', 'README.md',
    ]) {
      expect(existsSync(join(root, relative)), relative).toBe(true);
    }

    const manifest = readFile(root, 'src/manifest.ts');
    expect(manifest).toContain('const id = "acme/example-counter"');
    expect(manifest).toContain('name: "example-counter"');
    expect(manifest).toContain('form: "container"');
    expect(manifest).toContain("protocol: 'rhemlet-component/v1'");
    expect(manifest).toContain('"label"');
    expect(manifest).toContain('"limit"');
    expect(manifest).toContain("structure: { rule: 'any', label: 'optional' }");
    expect(manifest).toContain('interactive: true');
    expect(manifest).toContain('static: true');
    expect(manifest).toContain('ssr: true');
    expect(manifest).toContain('offline: false');
    expect(manifest).not.toContain("from 'react'");
    expect(manifest).not.toContain('defineReactComponentPackage');

    const component = readFile(root, 'src/example-counter.tsx');
    expect(component).toContain("from '@rhemlet/engine/react'");
    expect(component).toContain("from './manifest.js'");
    expect(component).toContain("from './example-counter.css?inline'");
    expect(component).toContain('export function ExampleCounterView(ctx: LocalComponentContext)');
    expect(component).toContain('defineReactComponentPackage({');
    expect(component).toContain('render: ExampleCounterView');
    expect(component).toContain('data-example-counter');
    expect(component).toContain('ctx.children.render()');
    expect(component).toContain('export const { definition, components, resources } = componentPackage;');
    expect(component).toContain('type="button"');
    expect(component).toContain('className="example-counter-action"');
    expect(component).toContain('data-example-counter-action');
    expect(component).toContain('ctx.runtime.reset(ctx.content)');
    expect(component).not.toContain('md-button');

    const componentCss = readFile(root, 'src/example-counter.css');
    expect(componentCss).toContain('.local-document .example-counter-action {');
    const actionRule = componentCss.slice(componentCss.indexOf('.local-document .example-counter-action'));
    expect(actionRule).toContain('justify-self: start');
    expect(actionRule).toContain('min-width: 6rem');
    expect(actionRule).not.toContain('background');
    expect(actionRule).not.toContain('border');
    expect(actionRule).not.toContain('cursor');

    const extensions = readFile(root, 'extensions.ts');
    expect(extensions).toContain("import { createReactHost } from '@rhemlet/engine/react';");
    expect(extensions).toContain("import { componentPackage } from './src/example-counter.js';");
    expect(extensions).toContain('export const host = createReactHost({ packages: [componentPackage] });');

    const vite = readFile(root, 'vite.config.ts');
    expect(vite).toContain("import { rhemlet } from '@rhemlet/engine/vite';");
    expect(vite).toContain('rhemlet()');
    expect(vite).not.toContain('./extensions.ts');
    expect(readFile(root, 'main/plugin/example-counter/index.ts'))
      .toContain("export { componentPackage as default } from '../../../src/example-counter.js'");

    const main = readFile(root, 'main/main.tsx');
    expect(main).toContain("from 'virtual:rhemlet/host'");
    expect(main).toContain('host.reactConfig');
    expect(main).toContain('LocalReactiveDocument');
    expect(main).toContain("const mode: 'interactive' | 'static' = 'interactive';");

    const verify = readFile(root, 'scripts/verify.mjs');
    expect(verify).toContain('runLocalReactCompliance');
    expect(verify).toContain('runLocalManifestCompliance');
    expect(verify).toContain('createLocalComplianceReport');
    expect(verify).toContain('host.config');
    expect(verify).toContain('data-example-counter');

    const build = readFile(root, 'scripts/build.mjs');
    expect(build).toContain("path.join(root, 'extensions.ts')");
    expect(build).toContain("'src', 'example-counter.tsx'");
    expect(build).toContain('tsconfig.build.json');

    const exportScript = readFile(root, 'scripts/build-export.mjs');
    expect(exportScript).toContain("from 'vite'");
    expect(exportScript).toContain("from '@rhemlet/engine/vite'");
    expect(exportScript).toContain('rhemlet()');

    const sample = readFile(root, 'main/sample.rmd');
    expect(sample).toContain('<example-counter limit="1">');
    expect(sample).toContain('**Markdown** children render here.');
    expect(sample).toContain('</example-counter>');

    const packageInfo = JSON.parse(readFile(root, 'package.json'));
    expect(packageInfo).toMatchObject({
      name: 'rhemlet-example-counter-component',
      type: 'module',
      private: true,
    });
    expect(packageInfo.exports).toMatchObject({
      '.': { types: './dist/types/src/manifest.d.ts', import: './dist/node/manifest.js' },
      './react': { types: './dist/types/src/example-counter.d.ts', import: './dist/node/react.js' },
      './host': { types: './dist/types/extensions.d.ts', import: './dist/node/host.js' },
      './styles.css': './src/example-counter.css',
    });
    expect(Object.keys(packageInfo.peerDependencies).sort()).toEqual(['@rhemlet/engine', 'react', 'react-dom']);
    expect(packageInfo.scripts.test).toContain('scripts/verify.mjs');
    expect(packageInfo.scripts.build).toContain('scripts/build.mjs');
    expect(packageInfo.scripts.export).toBe('node scripts/build-export.mjs');
    expect(packageInfo.scripts.check).toBe('rhemlet check .');

    const readme = readFile(root, 'README.md');
    expect(readme).toContain('@rhemlet/engine@' + packageInfo.peerDependencies['@rhemlet/engine'].slice(1));
    expect(readme).toContain('npm run dev');
    expect(readme).toContain('src/example-counter.tsx');
    expect(readme).toContain('## Edit these files');
    expect(readme).toContain('build plumbing');
    expect(readme).toContain('## Buttons');
    expect(readme).toContain('secondary variant');
    expect(readme).toContain('md-button-primary');
    expect(readme).toContain('md-button-quiet');
    expect(readme).toContain('data-rhm-appearance="custom"');
    expect(readme).toContain('stylesheet order');
    expect(readme).toContain('outside `.md-document` are not styled');
    expect(readme).toContain('## Native controls');
    expect(readme).toContain('md-field');
    expect(readme).toContain('md-hint');
    expect(readme).toContain('md-switch');
    expect(readme).toContain('readonly');
    expect(readme).toContain('md-card-body');
    expect(readme).toContain('md-badge-success');
    expect(readme).toContain('data-rhm-density');
    expect(readme).toContain('### Inline components');
    expect(readme).toMatch(/phrasing\s+content/);
  });

  it('uses documented defaults and derives the tag from the directory', () => {
    const root = initTarget('Default_Widget');
    const result = run(['init', 'component', root]);
    expect(result.status, result.stderr).toBe(0);

    const manifest = readFile(root, 'src/manifest.ts');
    expect(manifest).toContain('const id = "local/default-widget"');
    expect(manifest).toContain('name: "default-widget"');
    expect(manifest).toContain('form: "leaf"');
    expect(manifest).toContain('props: {}');
    expect(manifest).toContain('interactive: true');
    expect(manifest).toContain('static: true');
    expect(manifest).toContain('ssr: true');
    expect(manifest).toContain('offline: true');

    expect(existsSync(join(root, 'src/default-widget.tsx'))).toBe(true);
    expect(readFile(root, 'src/default-widget.tsx')).not.toContain('-children');
    expect(readFile(root, 'main/main.tsx')).toContain("= 'interactive';");
    expect(JSON.parse(readFile(root, 'package.json')).name).toBe('rhemlet-default-widget-component');
  });

  it('generates inline form in an inline element and container form in a block element', () => {
    const inlineRoot = initTarget('inline-note');
    expect(run(['init', 'component', inlineRoot, '--name', 'note', '--form', 'inline']).status).toBe(0);
    expect(readFile(inlineRoot, 'src/manifest.ts')).toContain("structure: { rule: 'inline' }");
    const inlineComponent = readFile(inlineRoot, 'src/note.tsx');
    expect(inlineComponent).toContain('<span className="note" data-note role="group">');
    expect(inlineComponent).toContain('<span className="note-children">{ctx.children.render()}</span>');
    expect(readFile(inlineRoot, 'main/sample.rmd'))
      .toContain('Preview text before <note>inline content</note> and after.');

    const staticRoot = initTarget('static-note');
    expect(run(['init', 'component', staticRoot, '--name', 'note', '--capabilities', 'static']).status).toBe(0);
    expect(readFile(staticRoot, 'main/main.tsx')).toContain("= 'static';");
    expect(readFile(staticRoot, 'scripts/verify.mjs')).toContain("['static', 'ssr'].filter");
  });

  it('writes ready-to-use values for required props without defaults', () => {
    const root = initTarget('required-props');
    const result = run([
      'init', 'component', root,
      '--name', 'field',
      '--props', JSON.stringify({
        label: { kind: 'string', required: true, pattern: '^[A-Za-z]+$' },
        count: { kind: 'number', required: true, integer: true, min: 2 },
        active: { kind: 'boolean', required: true },
        mode: { kind: 'enum', required: true, enum: ['compact', 'wide'] },
        optional: { kind: 'string', default: 'hello' },
      }),
    ]);
    expect(result.status, result.stderr).toBe(0);
    const sample = readFile(root, 'main/sample.rmd');
    expect(sample).toContain('label="example"');
    expect(sample).toContain('count="2"');
    expect(sample).toContain('active="true"');
    expect(sample).toContain('mode="compact"');
    expect(sample).not.toContain('optional=');
  });

  it('refuses an existing directory and leaves its contents untouched', () => {
    const root = initTarget('existing');
    mkdirSync(root);
    writeFileSync(join(root, 'keep.txt'), 'keep me');

    const result = run(['init', 'component', root, '--name', 'thing']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Refusing to overwrite existing path');
    expect(readFileSync(join(root, 'keep.txt'), 'utf8')).toBe('keep me');
    expect(readdirSync(root)).toEqual(['keep.txt']);
  });

  it('refuses an existing file and leaves it untouched', () => {
    const file = initTarget('existing-file');
    writeFileSync(file, 'not a directory');

    const result = run(['init', 'component', file, '--name', 'thing']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Refusing to overwrite existing path');
    expect(readFileSync(file, 'utf8')).toBe('not a directory');
  });

  const invalidCases: Array<[string, string[]]> = [
    ['invalid-name-uppercase', ['--name', 'Thing']],
    ['invalid-name-leading-digit', ['--name', '1thing']],
    ['invalid-name-spaces', ['--name', 'my thing']],
    ['invalid-id', ['--id', 'Bad/Id']],
    ['invalid-form', ['--form', 'block']],
    ['invalid-props-json', ['--props', 'not json']],
    ['invalid-props-array', ['--props', '[]']],
    ['invalid-props-null', ['--props', 'null']],
    ['invalid-prop-name', ['--props', '{"Bad":{} }']],
    ['invalid-prop-kind', ['--props', '{"x":{"kind":"wat"}}']],
    ['invalid-prop-range', ['--props', '{"x":{"kind":"number","min":5,"max":1}}']],
    ['invalid-prop-default', ['--props', '{"x":{"kind":"string","default":1}}']],
    ['invalid-prop-enum', ['--props', '{"x":{"kind":"enum","enum":[]}}']],
    ['invalid-capability', ['--capabilities', 'interactive,banana']],
    ['duplicate-capability', ['--capabilities', 'static,static']],
    ['empty-capability', ['--capabilities', '']],
    ['no-render-capability', ['--capabilities', 'ssr']],
    ['unknown-option', ['--bogus']],
    ['missing-value', ['--name']],
    ['boolean-value', ['--yes=true']],
  ];
  it.each(invalidCases)('rejects %s before creating the target directory', (name, args) => {
    const root = initTarget(name);
    const result = run(['init', 'component', root, ...args]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(existsSync(root)).toBe(false);
  });

  it('rejects missing or multiple target directories', () => {
    const extra = run(['init', 'component', initTarget('one'), initTarget('two')]);
    expect(extra.status).toBe(2);
    expect(existsSync(initTarget('one'))).toBe(false);
    expect(existsSync(initTarget('two'))).toBe(false);
    const missing = run(['init', 'component']);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('Missing component directory');
  });

  it('accepts --option=value and --yes without prompting', () => {
    const root = initTarget('equals');
    const result = run(['init', 'component', root, '--name=tagged', '--form=leaf', '--yes']);
    expect(result.status, result.stderr).toBe(0);
    expect(readFile(root, 'src/manifest.ts')).toContain('name: "tagged"');
    expect(readFile(root, 'src/manifest.ts')).toContain('const id = "local/tagged"');
  });

  it('treats paths after -- literally', () => {
    const root = initTarget('--literal-name');
    const result = run(['init', 'component', '--', root]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, 'src/manifest.ts'))).toBe(true);
  });
});

describe('rhemlet init preset', () => {
  it('creates a semantic preset and its React pairing', () => {
    const root = initTarget('example-preset');
    const result = run([
      'init', 'preset', root,
      '--name', 'example-preset',
      '--id', 'acme/example-preset',
      '--version', '1.2.3',
      '--yes',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Created preset scaffold "example-preset"');

    const expectedTop = ['.gitignore', 'LICENSE', 'README.md', 'package.json', 'scripts', 'src', 'tsconfig.json'];
    expect(readdirSync(root).sort()).toEqual(expectedTop.sort());
    for (const relative of [
      'src/preset.js', 'src/preset.d.ts', 'src/react.js', 'src/react.d.ts',
      'scripts/build-export.mjs', 'README.md', 'tsconfig.json',
    ]) {
      expect(existsSync(join(root, relative)), relative).toBe(true);
    }

    const preset = readFile(root, 'src/preset.js');
    expect(preset).toContain("from '@rhemlet/engine/sdk'");
    expect(preset).toContain('defineLocalPreset({');
    expect(preset).toContain("protocol: 'rhemlet-preset/v1'");
    expect(preset).toContain('id: "acme/example-preset"');
    expect(preset).toContain('version: "1.2.3"');
    expect(preset).toContain('components: []');
    expect(preset).not.toContain("from 'react'");

    const react = readFile(root, 'src/react.js');
    expect(react).toContain("from '@rhemlet/engine/react'");
    expect(react).toContain('defineReactPreset({');
    expect(react).toContain("protocol: 'rhemlet-react-preset/v1'");
    expect(react).toContain("import preset from './preset.js'");

    expect(readFile(root, 'src/preset.d.ts')).toContain('LocalPresetPackage');
    expect(readFile(root, 'src/react.d.ts')).toContain('LocalReactPresetPackage');

    const packageInfo = JSON.parse(readFile(root, 'package.json'));
    expect(packageInfo).toMatchObject({
      name: 'rhemlet-example-preset-preset',
      version: '1.2.3',
      type: 'module',
      private: true,
    });
    expect(packageInfo.exports).toMatchObject({
      '.': { types: './src/preset.d.ts', import: './src/preset.js' },
      './react': { types: './src/react.d.ts', import: './src/react.js' },
    });
    expect(packageInfo.scripts).toMatchObject({
      typecheck: 'tsc --noEmit',
      check: 'rhemlet check .',
      export: 'node scripts/build-export.mjs',
    });

    const exportScript = readFile(root, 'scripts/build-export.mjs');
    expect(exportScript).toContain("from '@rhemlet/engine/sdk'");
    expect(exportScript).toContain("from '@rhemlet/engine/react'");
    expect(exportScript).toContain('createReactHost({ presets: [reactPreset] })');
    expect(exportScript).toContain('readLocalConfig');

    const tsconfig = JSON.parse(readFile(root, 'tsconfig.json'));
    expect(tsconfig.compilerOptions).toMatchObject({ strict: true, noEmit: true, checkJs: true });
  });

  it('prints preset help in both languages and rejects unsupported options', () => {
    const english = run(['init', 'preset', '--help']);
    expect(english.status).toBe(0);
    expect(english.stdout).toContain('rhemlet init preset <directory>');
    expect(english.stdout).toContain('defineLocalPreset');
    expect(english.stdout).toContain('--version <semver>');

    const chinese = run(['init', '--help', '--locale', 'zh']);
    expect(chinese.status).toBe(0);
    expect(chinese.stdout).toContain('rhemlet init preset');
    expect(chinese.stdout).toContain('预设');

    const unsupported = run(['init', 'preset', initTarget('preset-props'), '--props', '{}']);
    expect(unsupported.status).toBe(2);
    expect(unsupported.stderr).toContain('only supported by "rhemlet init component"');

    const componentVersion = run(['init', 'component', initTarget('component-version'), '--version', '1.0.0']);
    expect(componentVersion.status).toBe(2);
    expect(componentVersion.stderr).toContain('only supported by "rhemlet init preset"');
  });

  it('refuses an existing preset target and invalid versions before writing', () => {
    const root = initTarget('existing-preset');
    mkdirSync(root);
    writeFileSync(join(root, 'keep.txt'), 'keep me');
    const existing = run(['init', 'preset', root, '--name', 'thing']);
    expect(existing.status).toBe(2);
    expect(existing.stderr).toContain('Refusing to overwrite existing path');
    expect(readdirSync(root)).toEqual(['keep.txt']);

    const invalidVersion = run(['init', 'preset', initTarget('bad-version'), '--name', 'thing', '--version', 'v1']);
    expect(invalidVersion.status).toBe(2);
    expect(existsSync(initTarget('bad-version'))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Published migrate command                                          */
/* ------------------------------------------------------------------ */

const migrateDir = () => join(tempRoot, 'migrate');
const migrateFile = (name: string, content: string) => {
  const target = join(migrateDir(), name);
  writeFileSync(target, content);
  return target;
};

describe('published migrate command usage', () => {
  it('documents migrate in the main help and its own help', () => {
    const main = run(['--help']);
    expect(main.status, main.stderr).toBe(0);
    expect(main.stdout).toContain('migrate');

    const help = run(['migrate', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: rhemlet migrate');
    expect(help.stdout).toContain('--accept-semantic-changes');
    expect(help.stdout).toContain('--check');
    expect(help.stdout).not.toContain('--write');
  });

  it('localizes help, usage and read errors', () => {
    const help = run(['migrate', '--locale', 'zh', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('用法：rhemlet migrate');

    const missing = run(['migrate', '--locale', 'zh']);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('请提供一个输入文档');

    const unreadable = run(['migrate', '--locale', 'zh', join(migrateDir(), 'absent.md')]);
    expect(unreadable.status).toBe(2);
    expect(unreadable.stderr).toContain('无法读取输入');

    expect(run(['migrate', '--locale', 'fr', '--help']).status).toBe(2);
  });

  it('rejects missing, multiple and empty inputs with exit 2', () => {
    expect(run(['migrate']).status).toBe(2);
    const one = migrateFile('one.rmd', '# One\n');
    const two = migrateFile('two.rmd', '# Two\n');
    expect(run(['migrate', one, two]).status).toBe(2);
    expect(run(['migrate', '']).status).toBe(2);
  });

  it('rejects unknown options, invalid revisions, and check with output', () => {
    const input = migrateFile('options.rmd', '# Options\n');
    expect(run(['migrate', '--bogus', input]).status).toBe(2);
    expect(run(['migrate', '--from', 'local-draft-9', input]).status).toBe(2);
    expect(run(['migrate', '--from', input]).status).toBe(2);
    expect(run(['migrate', '--from=local-draft-9', input]).status).toBe(2);
    const conflict = run(['migrate', '--check', '-o', join(migrateDir(), 'never.md'), input]);
    expect(conflict.status).toBe(2);
    expect(conflict.stderr).toContain('--check never writes output');
  });
});

describe('published migrate command migration', () => {
  it('writes the migrated source to stdout and preserves BOM, line endings and body', () => {
    const bom = String.fromCharCode(0xfeff);
    const source = `${bom}<!-- rhemlet: local-draft-1 -->\r\n\r\n# Title\r\n\r\nBody text\r\n`;
    const result = run(['migrate', '-'], source);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.startsWith(bom)).toBe(true);
    expect(result.stdout).toContain('<!-- rhemlet: v1 -->');
    expect(result.stdout).toContain('# Title\r\n\r\nBody text\r\n');
    expect(result.stdout).not.toContain('local-draft-1');
    expect(result.stderr).toBe('');
  });

  it('stamps the directive for an unversioned document with an explicit --from', () => {
    const result = run(['migrate', '--from', 'local-draft-1', '-'], '# Legacy\r\n');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('<!-- rhemlet: v1 -->');
    expect(result.stdout).toContain('# Legacy\r\n');
  });

  it('migrates local-draft-3 metadata and blocks activating else tags', () => {
    const draft3 = migrateFile('draft3.rmd', '<!-- rhemlet: local-draft-3 -->\n\n# Draft three\n');
    const check = run(['migrate', '--check', draft3]);
    expect(check.status).toBe(1);
    expect(check.stdout).toMatch(/local-draft-3 -> v1/);

    const migrated = run(['migrate', draft3]);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout).toContain('<!-- rhemlet: v1 -->');
    expect(migrated.stdout).toContain('# Draft three');

    const withElse = migrateFile('draft3-else.rmd', '<!-- rhemlet: local-draft-3 -->\n\n<else>Old literal</else>\n');
    const blocked = run(['migrate', withElse]);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('becomes active');
    expect(blocked.stderr).toContain('Tag else');
    expect(readFileSync(withElse, 'utf8')).toContain('local-draft-3');
  });

  it('never overwrites the input and creates a new output exclusively', () => {
    const source = '<!-- rhemlet: local-draft-1 -->\n\n# Kept\n';
    const input = migrateFile('input.rmd', source);
    const output = join(migrateDir(), 'migrated.rmd');
    const result = run(['migrate', input, '-o', output]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    expect(readFileSync(input, 'utf8')).toBe(source);
    expect(readFileSync(output, 'utf8')).toContain('v1');

    const again = run(['migrate', input, '-o', output]);
    expect(again.status).toBe(2);
    expect(again.stderr).toMatch(/already exists/i);

    const same = run(['migrate', input, '-o', input]);
    expect(same.status).toBe(2);
    expect(readFileSync(input, 'utf8')).toBe(source);
  });
});

describe('published migrate --check and --json reports', () => {
  it('reports needed changes with exit 1 and current documents with exit 0', () => {
    const old = migrateFile('old.rmd', '<!-- rhemlet: local-draft-1 -->\n\n# Old\n');
    const current = migrateFile('current.rmd', '<!-- rhemlet: v1 -->\n\n# Current\n');
    const unversioned = migrateFile('unversioned.rmd', '# Unversioned\n');

    const needs = run(['migrate', '--check', old]);
    expect(needs.status, needs.stderr).toBe(1);
    expect(needs.stdout).toMatch(/Migration needed: local-draft-1 -> v1/);
    expect(readFileSync(old, 'utf8')).toContain('local-draft-1');

    const upToDate = run(['migrate', '--check', current]);
    expect(upToDate.status).toBe(0);
    expect(upToDate.stdout).toMatch(/Already current: v1/);
    const alias = migrateFile('alias.rmd', '<!-- rhemlet: local-draft-4 + macros -->\n\n# Current\n');
    for (const from of ['v1', 'local-draft-4']) {
      const report = run(['migrate', '--check', '--from', from, '--json', alias]);
      expect(report.status).toBe(0);
      expect(JSON.parse(report.stdout)).toMatchObject({ needsMigration: false, toVersion: 'v1' });
    }

    const implicit = run(['migrate', '--check', unversioned]);
    expect(implicit.status).toBe(1);
    expect(implicit.stdout).toMatch(/Migration needed/);
  });

  it('returns a structured check report without mixing source into JSON', () => {
    const old = migrateFile('json-check.rmd', '<!-- rhemlet: local-draft-1 -->\n\n# Json\n');
    const result = run(['migrate', '--check', '--json', old]);
    expect(result.status).toBe(1);
    expect(result.stdout.trimStart().startsWith('{')).toBe(true);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      mode: 'check',
      ok: expect.any(Boolean),
      needsMigration: true,
      fromVersion: 'local-draft-1',
      toVersion: 'v1',
    });
    expect(Array.isArray(report.diagnostics)).toBe(true);
    expect(report).not.toHaveProperty('source');
    expect(report).not.toHaveProperty('edits');
  });

  it('returns the migrated source as a JSON field in migration mode', () => {
    const result = run(['migrate', '--json', '-'], '<!-- rhemlet: local-draft-1 -->\n\n# Json\n');
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      mode: 'migrate',
      ok: true,
      changed: true,
      fromVersion: 'local-draft-1',
      toVersion: 'v1',
    });
    expect(Array.isArray(report.edits)).toBe(true);
    expect(report.source).toContain('<!-- rhemlet: v1 -->');
    expect(report.source).toContain('# Json');
  });

  it('reports an output path instead of source when writing a file', () => {
    const input = migrateFile('json-output.rmd', '<!-- rhemlet: local-draft-1 -->\n\n# Out\n');
    const output = join(migrateDir(), 'json-output.migrated.md');
    const result = run(['migrate', '--json', input, '-o', output]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.output).toBe(output);
    expect(report).not.toHaveProperty('source');
    expect(readFileSync(output, 'utf8')).toContain('v1');
  });
});

/* ------------------------------------------------------------------ */
/* Shareable build CLI helpers                                        */
/* ------------------------------------------------------------------ */

describe('CLI asset URL policy', () => {
  it('rejects remote, absolute, protocol-relative, backslash and scheme URLs', async () => {
    const { classifyAssetUrl } = await loadCli('assets.mjs');
    for (const url of ['https://example.com/a.png', 'http://example.com/a.png']) {
      expect(classifyAssetUrl(url)).toMatchObject({ ok: false, reason: 'remote' });
    }
    const cases: [string, string][] = [
      ['//cdn.example.com/a.png', 'protocol-relative'],
      ['/abs/a.png', 'absolute'],
      ['C:/abs/a.png', 'absolute'],
      ['C:\\abs\\a.png', 'backslash'],
      ['images\\a.png', 'backslash'],
      ['data:image/png;base64,AAAA', 'scheme'],
      ['javascript:alert(1)', 'scheme'],
      ['%2Fetc%2Fpasswd', 'absolute'],
      ['images/%00.png', 'control'],
      ['', 'empty'],
    ];
    for (const [url, reason] of cases) {
      expect(classifyAssetUrl(url), url).toMatchObject({ ok: false, reason });
    }
  });

  it('keeps the trimmed URL key and decodes only the file path', async () => {
    const { classifyAssetUrl } = await loadCli('assets.mjs');
    expect(classifyAssetUrl('  images/pic%20one.png?cache=1#frag  ')).toMatchObject({
      ok: true,
      url: 'images/pic%20one.png?cache=1#frag',
      path: 'images/pic one.png',
    });
    expect(classifyAssetUrl('../outside.png')).toMatchObject({ ok: true, path: '../outside.png' });
  });
});

describe('CLI PDF arguments', () => {
  it('selects static output and validates print options', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    const args = ['budget.rmd', '-o', 'budget.pdf'];
    expect(parseBuildArgs([...args, '--format', 'pdf', '--pdf-landscape', '--pdf-margin', '12mm'])).toMatchObject({
      mode: 'static', format: 'pdf', pdf: { landscape: true, margin: { top: '12mm' } },
    });
    expect(() => parseBuildArgs([...args, '--format', 'pdf', '--mode', 'interactive'])).toThrow('static mode');
    expect(() => parseBuildArgs([...args, '--pdf-landscape'])).toThrow('--format pdf');
  });

  it('accepts paper names in any case and passes the canonical spelling to Playwright', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    const args = ['budget.rmd', '-o', 'budget.pdf', '--format', 'pdf'];
    const expected: Record<string, string> = { a4: 'A4', letter: 'Letter', legal: 'Legal', a5: 'A5' };
    for (const value of ['A4', 'a4', 'A4 ', 'Letter', 'letter', 'LETTER', 'legal', 'a5']) {
      expect(parseBuildArgs([...args, '--pdf-paper', value]).pdf.format, value)
        .toBe(expected[value.trim().toLowerCase()]);
    }
    expect(parseBuildArgs(args).pdf.format).toBe('A4');
  });

  it('rejects unknown and empty paper names', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    const args = ['budget.rmd', '-o', 'budget.pdf', '--format', 'pdf'];
    for (const bad of ['A9', 'A4x', '', '   ']) {
      expect(() => parseBuildArgs([...args, '--pdf-paper', bad])).toThrow(/"--pdf-paper"/);
    }
    expect(() => parseBuildArgs(['budget.rmd', '-o', 'budget.html', '--pdf-paper', 'A4']))
      .toThrow('--format pdf');
  });
});

describe('CLI PDF diagnostics', () => {
  it('prints adapter diagnostics as warnings by default', async () => {
    const { reportPdfDiagnostics } = await loadCli('build.mjs');
    const lines: string[] = [];
    reportPdfDiagnostics({ write: (line: string) => lines.push(line) }, 'doc.rmd', [
      { code: 'local.pdf.image-decode', message: 'broken.png could not be decoded.' },
    ], 'warning');
    expect(lines).toEqual([
      'rhemlet: warning: doc.rmd: local.pdf.image-decode: broken.png could not be decoded.\n',
    ]);
  });

  it('keeps the strict severity so the same diagnostic reads as an error', async () => {
    const { reportPdfDiagnostics } = await loadCli('build.mjs');
    const lines: string[] = [];
    reportPdfDiagnostics({ write: (line: string) => lines.push(line) }, 'doc.rmd', [
      { code: 'local.pdf.image-decode', message: 'broken.png could not be decoded.' },
    ], 'error');
    expect(lines[0]).toMatch(/^rhemlet: error: .*local\.pdf\.image-decode/);
  });

  it('normalizes adapter diagnostics and bounds missing fields', async () => {
    const { readPdfDiagnostic } = await loadCli('build.mjs');
    expect(readPdfDiagnostic({ code: 'local.pdf.image-decode', message: 'line one\nline two' }))
      .toEqual({ code: 'local.pdf.image-decode', message: 'line one line two' });
    expect(readPdfDiagnostic({ code: '  local.pdf.image-decode  ' }))
      .toEqual({ code: 'local.pdf.image-decode', message: 'The PDF adapter reported a problem without a message.' });
    expect(readPdfDiagnostic(undefined))
      .toEqual({ code: 'local.pdf.diagnostic', message: 'The PDF adapter reported a problem without a message.' });
    expect(readPdfDiagnostic({ code: '', message: '   ' }))
      .toEqual({ code: 'local.pdf.diagnostic', message: 'The PDF adapter reported a problem without a message.' });
  });
});

describe('CLI image magic detection', () => {
  it('recognizes PNG, JPEG, GIF and WebP from bytes', async () => {
    const { detectImageMime } = await loadCli('assets.mjs');
    expect(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectImageMime(Buffer.from('GIF87a....'))).toBe('image/gif');
    expect(detectImageMime(Buffer.from('GIF89a....'))).toBe('image/gif');
    expect(detectImageMime(Buffer.from('RIFF0000WEBP'))).toBe('image/webp');
    expect(detectImageMime(Buffer.from('RIFF0000WAVE'))).toBeNull();
    expect(detectImageMime(Buffer.from('not an image'))).toBeNull();
  });

  it('detects SVG so the build can explain the rejection', async () => {
    const { detectImageMime, looksLikeSvg } = await loadCli('assets.mjs');
    const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(detectImageMime(svg)).toBeNull();
    expect(looksLikeSvg(svg)).toBe(true);
    expect(looksLikeSvg(Buffer.from('<html></html>'))).toBe(false);
  });
});

describe('CLI glob matching', () => {
  it('supports *, ? and ** without crossing separators for single-star', async () => {
    const { globToRegExp } = await loadCli('glob.mjs');
    const recursive = globToRegExp('**/*.rmd');
    expect(recursive.test('a.rmd')).toBe(true);
    expect(recursive.test('x/y/a.rmd')).toBe(true);
    expect(recursive.test('x/y/a.md')).toBe(false);

    const single = globToRegExp('*.md');
    expect(single.test('a.md')).toBe(true);
    expect(single.test('x/a.md')).toBe(false);

    const question = globToRegExp('docs/?.md');
    expect(question.test('docs/a.md')).toBe(true);
    expect(question.test('docs/ab.md')).toBe(false);

    const middle = globToRegExp('a/**/b.md');
    expect(middle.test('a/b.md')).toBe(true);
    expect(middle.test('a/x/y/b.md')).toBe(true);
    expect(middle.test('a/x/y/c.md')).toBe(false);
  });
});

describe('CLI title extraction', () => {
  it('uses the first heading and strips inline Markdown formatting', async () => {
    const { extractDocumentTitle } = await loadCli('document.mjs');
    const compiled = compileLocal('# Hello *World* and `code`\n\n# Second');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(extractDocumentTitle(compiled.document, 'fallback.rmd')).toBe('Hello World and code');
  });

  it('falls back to the file name when no heading exists', async () => {
    const { extractDocumentTitle } = await loadCli('document.mjs');
    const compiled = compileLocal('Just a paragraph.');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(extractDocumentTitle(compiled.document, 'fallback.rmd')).toBe('fallback.rmd');
  });
});

describe('CLI build arguments', () => {
  it('parses options and defaults deterministically', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    expect(parseBuildArgs(['doc.rmd', '-o', 'doc.html'])).toMatchObject({
      help: false,
      input: 'doc.rmd',
      output: 'doc.html',
      mode: 'interactive',
      assets: 'inline',
      locale: 'en',
      colorScheme: 'auto',
      strict: false,
    });

    expect(parseBuildArgs([
      'doc.rmd', '--output=doc.html', '--mode', 'static', '--assets', 'omit',
      '--locale', 'zh', '--color-scheme=dark', '--title', 'My title', '--strict',
    ])).toMatchObject({
      mode: 'static', assets: 'omit', locale: 'zh', colorScheme: 'dark', title: 'My title', strict: true,
    });
  });

  it('accepts component state options for interactive output', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    expect(parseBuildArgs([
      'doc.rmd', '-o', 'doc.html', '--component-state-file', 'game.state.json',
      '--document-id', 'stable-doc', '--random-seed', '4294967295',
    ])).toMatchObject({
      mode: 'interactive',
      componentStateFile: 'game.state.json',
      documentId: 'stable-doc',
      randomSeed: 4294967295,
    });
  });

  it('rejects component state with static output and invalid identity values', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    expect(() => parseBuildArgs([
      'doc.rmd', '-o', 'doc.html', '--mode', 'static', '--component-state-file', 'game.state.json',
    ])).toThrow(/requires "--mode interactive"/);
    expect(() => parseBuildArgs(['doc.rmd', '-o', 'doc.html', '--document-id', ''])).toThrow(/--document-id/);
    expect(() => parseBuildArgs(['doc.rmd', '-o', 'doc.html', '--random-seed', '4294967296']))
      .toThrow(/32-bit unsigned integer/);
    expect(() => parseBuildArgs(['doc.rmd', '-o', 'doc.html', '--random-seed', '-1']))
      .toThrow(/32-bit unsigned integer/);
  });

  it('rejects invalid modes and URL asset roots with usage errors', async () => {
    const { parseBuildArgs } = await loadCli('args.mjs');
    expect(() => parseBuildArgs(['doc.rmd', '-o', 'doc.html', '--mode', 'print'])).toThrow(/Invalid value/);
    expect(() => parseBuildArgs(['doc.rmd', '-o', 'doc.html', '--asset-root', 'https://example.com/assets']))
      .toThrow(/URLs are not supported/);
    expect(() => parseBuildArgs(['doc.rmd'])).toThrow(/Missing required option "--output"/);
  });
});
