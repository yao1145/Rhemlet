import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_CAPABILITY_MANIFEST_FORMAT,
  completeLocalSource,
  createLocalCapabilityManifest,
  type LocalCompileOptions,
} from '../src/authoring';
import { buildLocalProjectHost } from '../src/build';
import { BUILTIN_FUNCTIONS, RESERVED_NAMES, VARIABLE_FUNCTION_NAMES } from '../src/contracts/expression-vocabulary';
import { compileLocal, LOCAL_SYNTAX_VERSION } from '../src/local';
import { defaultPreset } from '../src/presets/default';
import { minimalPreset } from '../src/presets/minimal';
import {
  createLocalConfig,
  negotiateLocalDocumentExpressions,
  type LocalDocumentExpressionOffer,
  type LocalDocumentExpressionOfferV2,
} from '../src/sdk';
import { LOCAL_ENGINE_VERSION, LOCAL_SDK_VERSION } from '../src/sdk/version';
import fixture from './fixtures/p4-document-expressions.json';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI = fileURLToPath(new URL('../bin/reactive-md.mjs', import.meta.url));
const DISCOUNT_EXAMPLE = join(REPO_ROOT, 'examples', 'p4-discount-selector');
const SCI_FI_THEME = resolve(REPO_ROOT, '..', 'RMD-Market', 'theme', 'sci-fi');

const offer = fixture.offer as LocalDocumentExpressionOfferV2;
const runCli = (args: string[], input?: string) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: 'utf8',
  input,
  windowsHide: true,
});

let tempRoot: string;
let projectRoot: string;
let hasSciFiTheme: boolean;

beforeAll(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'rmd-capabilities-test-')));
  projectRoot = join(tempRoot, 'custom-project');
  await mkdir(join(projectRoot, 'plugin', 'discount-selector'), { recursive: true });
  await cp(join(DISCOUNT_EXAMPLE, 'src'), join(projectRoot, 'plugin', 'discount-selector', 'src'), { recursive: true });
  await writeFile(
    join(projectRoot, 'plugin', 'discount-selector', 'index.ts'),
    "export { reactPreset as default } from './src/react';\n",
    'utf8',
  );
  hasSciFiTheme = existsSync(SCI_FI_THEME);
  if (hasSciFiTheme) {
    await mkdir(join(projectRoot, 'theme', 'sci-fi'), { recursive: true });
    await cp(SCI_FI_THEME, join(projectRoot, 'theme', 'sci-fi'), { recursive: true });
  } else {
    await mkdir(join(projectRoot, 'theme', 'paper'), { recursive: true });
    await writeFile(
      join(projectRoot, 'theme', 'paper', 'theme.json'),
      JSON.stringify({ id: 'example/theme-paper', name: 'paper', version: '1.0.0', fonts: { display: 'Georgia' } }),
      'utf8',
    );
    await writeFile(join(projectRoot, 'theme', 'paper', 'theme.css'), '[data-rmd-theme="paper"]{--rmd-ink:#111}', 'utf8');
  }
});

afterAll(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function assertExamplesCompile(manifest: ReturnType<typeof createLocalCapabilityManifest>, compileOptions?: LocalCompileOptions) {
  expect(manifest.examples?.length ?? 0).toBeGreaterThan(0);
  for (const example of manifest.examples ?? []) {
    const result = compileLocal(example.source, { ...compileOptions, strict: true });
    expect(result.ok, `Example "${example.id}" failed: ${JSON.stringify(result.diagnostics)}`).toBe(true);
    expect(result.diagnostics.filter((item) => item.severity === 'error'), `Example "${example.id}" errors`).toEqual([]);
  }
}

function assertCompletionParity(manifest: ReturnType<typeof createLocalCapabilityManifest>, compileOptions?: LocalCompileOptions) {
  const tags = completeLocalSource('<', 1, compileOptions)
    .filter((item) => item.kind === 'tag')
    .map((item) => item.label);
  const manifestTags = new Set(manifest.components.map((item) => item.name));
  const macroTags = new Set<string>(manifest.syntax.macros.tags);
  // css and javascript are document-level raw declarations offered by completion.
  const authorDeclarations = new Set(['css', 'javascript']);
  for (const tag of tags) {
    expect(
      manifestTags.has(tag) || macroTags.has(tag) || authorDeclarations.has(tag),
      `Completion tag <${tag}> missing from manifest.components / syntax.macros.tags`,
    ).toBe(true);
  }
  const fnNames = completeLocalSource('{{ ', 3, compileOptions, { includeFunctions: true })
    .filter((item) => item.kind === 'function')
    .map((item) => item.label)
    .sort();
  const manifestHostFnNames = manifest.functions.host.map((item) => item.name).sort();
  expect(fnNames).toEqual(manifestHostFnNames);
}

describe('createLocalCapabilityManifest', () => {
  it('emits a deterministic, frozen, JSON-serializable manifest for the default preset', () => {
    const manifest = createLocalCapabilityManifest();
    const repeat = createLocalCapabilityManifest();

    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.config)).toBe(true);
    expect(Object.isFrozen(manifest.syntax)).toBe(true);
    expect(Object.isFrozen(manifest.components)).toBe(true);
    expect(Object.isFrozen(manifest.functions)).toBe(true);
    expect(JSON.stringify(manifest)).toBe(JSON.stringify(repeat));

    expect(manifest.format).toBe(LOCAL_CAPABILITY_MANIFEST_FORMAT);
    expect(manifest.engineVersion).toBe(LOCAL_ENGINE_VERSION);
    expect(manifest.sdkVersion).toBe(LOCAL_SDK_VERSION);
    expect(manifest.syntaxVersion).toBe(LOCAL_SYNTAX_VERSION);
    expect(manifest.locale).toBe('en');
    expect(manifest.config.preset).toBe('default');
    expect(manifest.config.themes.some((theme) => theme.name === 'default')).toBe(true);
    expect(manifest.config.fonts).toEqual(['sans', 'serif', 'mono']);
    expect(manifest.syntax.macros.enabledByDefault).toBe(true);
    expect(manifest.syntax.macros.tags).toEqual(['macro', 'use']);
    expect(manifest.syntax.fieldScope.itemBinding).toBe('item');
    expect(manifest.syntax.fieldScope.indexBinding).toBe('index');
    expect(manifest.syntax.typedDatasets.tableTransforms.summarize.returnColumns.map((col) => col.name))
      .toEqual(['group', 'count', 'sum', 'average']);

    expect(manifest.functions.builtin).toHaveLength(BUILTIN_FUNCTIONS.length);
    const summarize = manifest.functions.builtin.find((fn) => fn.name === 'summarize');
    expect(summarize?.returnColumns).toEqual(['group', 'count', 'sum', 'average']);
    expect(manifest.functions.reservedNames).toEqual([...RESERVED_NAMES].sort());
    expect(manifest.functions.variableFunctionNames).toEqual([...VARIABLE_FUNCTION_NAMES].sort());

    for (const decl of ['const', 'computed', 'external', 'dataset']) {
      expect(manifest.components.find((entry) => entry.name === decl)?.kind).toBe('declaration');
    }
    expect(manifest.diagnostics?.length ?? 0).toBeGreaterThan(0);

    assertCompletionParity(manifest);
    assertExamplesCompile(manifest);
  });

  it('supports minimal preset and excludes diagnostics/examples when requested', () => {
    const compileOptions: LocalCompileOptions = {
      config: createLocalConfig({ presets: [minimalPreset] }),
    };
    const manifest = createLocalCapabilityManifest({
      compileOptions,
      includeDiagnostics: false,
      includeExamples: false,
    });

    expect(manifest.config.preset).toBe('minimal');
    expect(manifest.diagnostics).toBeUndefined();
    expect(manifest.examples).toBeUndefined();
    expect(manifest.components.some((entry) => entry.name === 'dataset')).toBe(true);
    expect(manifest.components.some((entry) => entry.name === 'chart')).toBe(false);
    assertCompletionParity(manifest, compileOptions);

    const withExamples = createLocalCapabilityManifest({ compileOptions });
    assertExamplesCompile(withExamples, compileOptions);
  });

  it('includes negotiated host documentExpressionsV2 functions and matches completion', () => {
    const compileOptions: LocalCompileOptions = {
      documentExpressionsV2: negotiateLocalDocumentExpressions(offer),
    };
    const manifest = createLocalCapabilityManifest({ compileOptions });
    expect(manifest.functions.host.length).toBe(offer.functions.length);
    expect(manifest.functions.host[0]).toMatchObject({
      name: 'discount',
      protocol: 'reactive-md-document-expressions/v2',
      result: 'number',
    });
    expect(manifest.examples?.some((example) => example.id === 'host-function')).toBe(true);
    assertCompletionParity(manifest, compileOptions);
    assertExamplesCompile(manifest, compileOptions);
  });

  it('includes custom project plugin components and theme font aliases without polluting projectRoot', async () => {
    const before = (await readdir(projectRoot)).sort();
    const project = await buildLocalProjectHost({
      projectRoot,
      defaultPreset: true,
      includeWebviewBundle: false,
      includeStandaloneBundle: false,
    });
    const after = (await readdir(projectRoot)).sort();
    expect(after).toEqual(before);

    const activeTheme = hasSciFiTheme ? 'sci-fi' : 'paper';
    const manifest = createLocalCapabilityManifest({
      compileOptions: project.host.compileOptions,
      theme: activeTheme,
      locale: 'zh',
    });
    expect(manifest.locale).toBe('zh');
    expect(manifest.config.themes.some((theme) => theme.name === activeTheme)).toBe(true);
    const custom = manifest.components.find((entry) => entry.name === 'discount-selector');
    expect(custom).toMatchObject({
      id: 'example/discount-selector',
      kind: 'component',
      form: 'leaf',
    });
    const text = manifest.components.find((entry) => entry.name === 'text');
    expect(text?.props.font?.values).toContain('display');
    expect(manifest.examples?.some((example) => example.id === 'custom-component')).toBe(true);
    assertCompletionParity(manifest, project.host.compileOptions);
    assertExamplesCompile(manifest, project.host.compileOptions);
  });

  it('rejects invalid compile options loudly', () => {
    expect(() => createLocalCapabilityManifest({
      compileOptions: { strict: 'yes' as unknown as boolean },
    })).toThrow(/Invalid compile options/);
  });

  it('resolves preset config when compileOptions.config is omitted and rejects contradictions or unknown themes', () => {
    const noneManifest = createLocalCapabilityManifest({ preset: 'none' });
    expect(noneManifest.config.preset).toBe('none');
    expect(noneManifest.components).toHaveLength(4);
    expect(noneManifest.components.map((entry) => entry.name).sort())
      .toEqual(['computed', 'const', 'dataset', 'external']);
    assertExamplesCompile(noneManifest, { config: createLocalConfig({ presets: [] }) });

    const minimalManifest = createLocalCapabilityManifest({ preset: 'minimal' });
    expect(minimalManifest.config.preset).toBe('minimal');
    expect(minimalManifest.components).toHaveLength(23);
    assertExamplesCompile(minimalManifest, { config: createLocalConfig({ presets: [minimalPreset] }) });

    const defaultConfig = createLocalConfig({ presets: [defaultPreset] });
    expect(() => createLocalCapabilityManifest({ preset: 'custom' })).toThrow(TypeError);
    expect(() => createLocalCapabilityManifest({
      preset: 'none',
      compileOptions: { config: defaultConfig },
    })).toThrow(TypeError);
    expect(() => createLocalCapabilityManifest({
      preset: 'minimal',
      compileOptions: { config: defaultConfig },
    })).toThrow(TypeError);
    expect(() => createLocalCapabilityManifest({
      preset: 'default',
      compileOptions: { config: createLocalConfig({ presets: [] }) },
    })).toThrow(TypeError);
    expect(() => createLocalCapabilityManifest({ theme: 'nonexistent' })).toThrow(TypeError);
    expect(() => createLocalCapabilityManifest({ theme: '' })).toThrow(TypeError);

    const hostOnlyOptions: LocalCompileOptions = {
      hostComponents: [{ name: 'callout-box', form: 'leaf', props: { title: { kind: 'string' } } }],
    };
    const hostManifest = createLocalCapabilityManifest({ preset: 'custom', compileOptions: hostOnlyOptions });
    expect(hostManifest.config.preset).toBe('custom');
  });

  it('handles V1 inline-only and V2 captured-dependency host functions while preserving version and typed dependencies', () => {
    const v1Offer: LocalDocumentExpressionOffer = {
      target: 'document',
      protocols: ['reactive-md-document-expressions/v1'],
      sdkRange: '^0.7.0',
      functions: [
        {
          name: 'withTax',
          version: '1.2.3',
          parameter: { name: 'amount', kind: 'number' },
          dependencies: [{ name: 'taxRate', kind: 'number' }],
          result: 'number',
          body: 'amount * (1 + taxRate / 100)',
        },
      ],
    };
    const v1Options: LocalCompileOptions = {
      documentExpressions: negotiateLocalDocumentExpressions(v1Offer),
    };
    const v1Manifest = createLocalCapabilityManifest({ compileOptions: v1Options });
    expect(v1Manifest.functions.host).toHaveLength(1);
    expect(v1Manifest.functions.host[0]).toMatchObject({
      name: 'withTax',
      version: '1.2.3',
      protocol: 'reactive-md-document-expressions/v1',
      parameters: [{ name: 'amount', kind: 'number' }],
      dependencies: [{ name: 'taxRate', kind: 'number' }],
      result: 'number',
    });
    const v1Example = v1Manifest.examples?.find((ex) => ex.id === 'host-function');
    expect(v1Example?.source).toContain('{{ withTax(1) }}');
    expect(v1Example?.source).toContain('<number bind="taxRate"');
    expect(v1Example?.source).not.toContain('<computed');
    assertExamplesCompile(v1Manifest, v1Options);

    // V1 under preset: 'none' declares dependencies with <const> instead of <number>.
    const v1NoneManifest = createLocalCapabilityManifest({ preset: 'none', compileOptions: v1Options });
    const v1NoneExample = v1NoneManifest.examples?.find((ex) => ex.id === 'host-function');
    expect(v1NoneExample?.source).toContain('<const name="taxRate" value="{{ 10 }}">');
    expect(v1NoneExample?.source).not.toContain('<computed');
    assertExamplesCompile(v1NoneManifest, { ...v1Options, config: createLocalConfig({ presets: [] }) });

    const v2DepOffer: LocalDocumentExpressionOfferV2 = {
      target: 'document',
      protocols: ['reactive-md-document-expressions/v2'],
      sdkRange: '^0.7.0',
      functions: [
        {
          name: 'applyMargin',
          version: '2.0.1',
          parameters: [
            { name: 'cost', kind: 'number' },
            { name: 'units', kind: 'number' },
          ],
          dependencies: [{ name: 'result', kind: 'number' }],
          result: 'number',
          body: 'cost * units + result',
        },
      ],
    };
    const v2DepOptions: LocalCompileOptions = {
      documentExpressionsV2: negotiateLocalDocumentExpressions(v2DepOffer),
    };
    const v2Manifest = createLocalCapabilityManifest({ compileOptions: v2DepOptions });
    expect(v2Manifest.functions.host[0]).toMatchObject({
      name: 'applyMargin',
      version: '2.0.1',
      protocol: 'reactive-md-document-expressions/v2',
      parameters: [
        { name: 'cost', kind: 'number' },
        { name: 'units', kind: 'number' },
      ],
      dependencies: [{ name: 'result', kind: 'number' }],
      result: 'number',
    });
    const v2Example = v2Manifest.examples?.find((ex) => ex.id === 'host-function');
    expect(v2Example?.source).toContain('<computed name="output" value="{{ applyMargin(1, 2) }}">');
    assertExamplesCompile(v2Manifest, v2DepOptions);
  });

  it('exposes accurate signatures, structured parameters and returns for all built-in functions', () => {
    const manifest = createLocalCapabilityManifest();
    expect(manifest.functions.builtin).toHaveLength(51);
    for (const fn of manifest.functions.builtin) {
      expect(fn.parameters.length, fn.name).toBeGreaterThanOrEqual(fn.minArity);
      expect(typeof fn.returns, fn.name).toBe('string');
      expect(fn.returns.length, fn.name).toBeGreaterThan(0);
    }

    const byName = new Map(manifest.functions.builtin.map((fn) => [fn.name, fn] as const));
    expect(byName.get('formatNumber')?.signature).toBe('formatNumber(value, digits?, locale?, grouping?)');
    expect(byName.get('formatNumber')?.parameters).toEqual([
      { name: 'value', type: 'number | null' },
      { name: 'digits', type: 'number', optional: true, defaultValue: 2 },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
      { name: 'grouping', type: 'boolean', optional: true, defaultValue: true },
    ]);
    expect(byName.get('formatDate')?.signature).toBe('formatDate(date, locale?)');
    expect(byName.get('formatDate')?.parameters).toEqual([
      { name: 'date', type: 'string' },
      { name: 'locale', type: 'string', optional: true, defaultValue: 'en-US' },
    ]);
    expect(byName.get('dateDiff')?.signature).toBe('dateDiff(left, right, unit?)');
    expect(byName.get('dateDiff')?.parameters).toEqual([
      { name: 'left', type: 'string' },
      { name: 'right', type: 'string' },
      { name: 'unit', type: 'string', optional: true, defaultValue: 'days' },
    ]);
    expect(byName.get('average')?.returns).toBe('number | null');
    expect(byName.get('minOf')?.returns).toBe('number | null');
    expect(byName.get('maxOf')?.returns).toBe('number | null');
    expect(byName.get('ifBlank')?.parameters[0]).toEqual({ name: 'text', type: 'string' });
    expect(byName.get('lookup')?.returns).toBe('string | string[] | null');

    const compileCheck = compileLocal('Formatted: {{ formatNumber(42, 2, \'en-US\', false) }}', { strict: true });
    expect(compileCheck.ok).toBe(true);
    expect(compileCheck.diagnostics).toEqual([]);
  });
});

describe('reactive-md capabilities and lint --project-root / --preset CLI', () => {
  it('outputs capability manifests for default, minimal, zh, -o file, and --project-root', async () => {
    const defaultRun = runCli(['capabilities']);
    expect(defaultRun.status, defaultRun.stderr).toBe(0);
    const defaultManifest = JSON.parse(defaultRun.stdout);
    expect(defaultManifest.format).toBe(LOCAL_CAPABILITY_MANIFEST_FORMAT);
    expect(defaultManifest.config.preset).toBe('default');

    const minimalRun = runCli(['capabilities', '--preset', 'minimal', '--no-diagnostics', '--no-examples']);
    expect(minimalRun.status, minimalRun.stderr).toBe(0);
    const minimalManifest = JSON.parse(minimalRun.stdout);
    expect(minimalManifest.config.preset).toBe('minimal');
    expect(minimalManifest.diagnostics).toBeUndefined();
    expect(minimalManifest.examples).toBeUndefined();

    const zhOut = join(tempRoot, 'caps-zh.json');
    const zhRun = runCli(['capabilities', '--locale', 'zh', '-o', zhOut]);
    expect(zhRun.status, zhRun.stderr).toBe(0);
    const zhManifest = JSON.parse(await readFile(zhOut, 'utf8'));
    expect(zhManifest.locale).toBe('zh');

    const projectRun = runCli(['capabilities', '--project-root', projectRoot]);
    expect(projectRun.status, projectRun.stderr).toBe(0);
    const projectManifest = JSON.parse(projectRun.stdout);
    expect(projectManifest.components.some((entry: { name: string }) => entry.name === 'discount-selector')).toBe(true);
    expect(projectManifest.config.themes.some((theme: { name: string }) => theme.name === (hasSciFiTheme ? 'sci-fi' : 'paper'))).toBe(true);

    expect(runCli(['capabilities', '--bogus']).status).toBe(2);
    expect(runCli(['capabilities', '--preset', 'unknown']).status).toBe(2);
    expect(runCli(['capabilities', '--theme-dir', 'theme']).status).toBe(2);
    expect(runCli(['capabilities', '--project-root', join(tempRoot, 'missing-dir')]).status).toBe(3);

    // Reject empty option values and unknown --theme with exit code 2.
    for (const badArgs of [
      ['capabilities', '--project-root='],
      ['capabilities', '--project-root', ''],
      ['capabilities', '--document-expressions='],
      ['capabilities', '--theme-dir='],
      ['capabilities', '--plugin-dir='],
      ['capabilities', '--extensions='],
      ['capabilities', '--preset='],
      ['capabilities', '--locale='],
      ['capabilities', '--theme='],
      ['capabilities', '--theme=nonexistent'],
      ['capabilities', '--theme', 'nonexistent'],
      ['capabilities', '-o='],
      ['capabilities', '--output='],
      ['capabilities', '--output', ''],
      ['lint', '--project-root=', '-'],
      ['lint', '--document-expressions=', '-'],
      ['lint', '--preset=', '-'],
      ['lint', '--theme-dir=', '-'],
      ['lint', '--plugin-dir=', '-'],
      ['lint', '--extensions=', '-'],
    ]) {
      const result = runCli(badArgs, badArgs[0] === 'lint' ? 'Hello' : undefined);
      expect(result.status, `Expected exit 2 for ${badArgs.join(' ')} (stderr: ${result.stderr})`).toBe(2);
      expect(result.stderr.length, `Expected stderr message for ${badArgs.join(' ')}`).toBeGreaterThan(0);
    }

    const noneRun = runCli(['capabilities', '--preset', 'none']);
    expect(noneRun.status, noneRun.stderr).toBe(0);
    const noneManifest = JSON.parse(noneRun.stdout);
    expect(noneManifest.config.preset).toBe('none');
    expect(noneManifest.components).toHaveLength(4);
  });

  it('reports missing contract files as I/O errors with and without project discovery', () => {
    const missing = join(tempRoot, 'missing.json');
    for (const flags of [[], ['--project-root', projectRoot]]) {
      const result = runCli(['capabilities', ...flags, '--document-expressions', missing]);
      expect(result.status, result.stderr).toBe(4);
      expect(result.stderr).toContain('missing.json');
      expect(result.stdout).toBe('');
    }
  });

  it('keeps JSON valid for synchronous and late project logs', async () => {
    const noisyProject = join(tempRoot, 'noisy-project');
    await mkdir(join(noisyProject, 'plugin', 'noisy'), { recursive: true });
    await writeFile(
      join(noisyProject, 'plugin', 'noisy', 'index.ts'),
      [
        "import { defineReactComponentPackage } from 'reactive-md/react';",
        "console.log('Project ready');",
        "console.info('Project info');",
        "process.once('beforeExit', () => {",
        "  console.log('Late console');",
        "  process.stdout.write('Late raw\\n');",
        "});",
        "process.stdout.write('Raw noise\\n');",
        "export default defineReactComponentPackage({",
        "  id: 'example/noisy-box',",
        "  name: 'noisy-box',",
        "  version: '1.0.0',",
        "  capabilities: { interactive: false, static: true, ssr: true, offline: true },",
        "  render: () => 'ok',",
        "});",
        '',
      ].join('\n'),
      'utf8',
    );

    const capsRun = runCli(['capabilities', '--project-root', noisyProject]);
    expect(capsRun.status, capsRun.stderr).toBe(0);
    expect(capsRun.stdout).not.toContain('Project ready');
    expect(capsRun.stdout).not.toContain('Raw noise');
    const capsJson = JSON.parse(capsRun.stdout);
    expect(capsJson.components.some((entry: { name: string }) => entry.name === 'noisy-box')).toBe(true);
    expect(capsRun.stderr).toContain('Project ready');
    expect(capsRun.stderr).toContain('Raw noise');
    expect(capsRun.stderr).toContain('Late console');
    expect(capsRun.stderr).toContain('Late raw');

    const lintRun = runCli(['lint', '--json', '--strict', '--project-root', noisyProject, '-'], '<noisy-box>');
    expect(lintRun.status, lintRun.stderr).toBe(0);
    expect(lintRun.stdout).not.toContain('Project ready');
    expect(lintRun.stdout).not.toContain('Raw noise');
    const lintJson = JSON.parse(lintRun.stdout);
    expect(lintJson[0].ok).toBe(true);
    expect(lintRun.stderr).toContain('Project ready');
    expect(lintRun.stderr).toContain('Raw noise');
    expect(lintRun.stderr).toContain('Late console');
    expect(lintRun.stderr).toContain('Late raw');
  });

  it('lints custom components with --project-root and enforces --preset minimal', () => {
    const customDoc = '<discount-selector bind="rate" label="Rate" state-key="quote" initial="15">\n\nRate: {{ rate }}%';
    const defaultLint = runCli(['lint', '--json', '--strict', '-'], customDoc);
    expect(defaultLint.status).toBe(1);
    const defaultReport = JSON.parse(defaultLint.stdout)[0];
    expect(defaultReport.ok).toBe(false);
    expect(defaultReport.diagnostics.some((d: { code: string }) => d.code === 'local.html' || d.code === 'local.tag.unclosed' || d.code === 'local.component.unknown')).toBe(true);

    const projectLint = runCli(['lint', '--json', '--strict', '--project-root', projectRoot, '-'], customDoc);
    expect(projectLint.status, projectLint.stderr).toBe(0);
    const projectReport = JSON.parse(projectLint.stdout)[0];
    expect(projectReport.ok).toBe(true);
    expect(projectReport.diagnostics).toEqual([]);

    const minimalOnlyDoc = '<chart kind="bar" title="Sales" rows="{{ [] }}"></chart>';
    const minimalLint = runCli(['lint', '--json', '--preset', 'minimal', '--strict', '-'], minimalOnlyDoc);
    expect(minimalLint.status).toBe(1);
    expect(JSON.parse(minimalLint.stdout)[0].ok).toBe(false);
  });
});
