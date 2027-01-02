import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import vm from 'node:vm';
import { build as viteBuild, createServer as createViteServer, resolveConfig, type ViteDevServer } from 'vite';
import * as react from 'react';
import * as reactJsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom';
import * as reactDomClient from 'react-dom/client';
import * as rmdCore from '../src/index';
import * as rmdReact from '../src/react/index';
import * as rmdReactRuntime from '../src/react/runtime/index';
import * as rmdSdk from '../src/sdk/index';
import * as rmdContracts from '../src/contracts/index';
import {
  buildLocalProjectHost,
  discoverLocalProjectExtensions,
  type LocalProjectHostBuild,
} from '../src/build';
import { LOCAL_STYLE_LAYER_ORDER } from '../src/themes/contract';
import { rhemlet } from '../src/vite';
import { discoverDirectories } from '../src/vite/discovery';
import {
  assertUniqueRegistration,
  classifyLocalEntryPackage,
  createDirectoryRegistration,
  discoveredThemes,
  discoveryMetadata,
  mergeDiscoveredAssets,
  readLocalReactPackage,
} from '../src/vite/registration';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DISCOUNT_EXAMPLE = join(REPO_ROOT, 'examples', 'p4-discount-selector');
const SCI_FI_THEME = [
  resolve(REPO_ROOT, '..', 'Rhemlet-Market', 'theme', 'sci-fi'),
  resolve(REPO_ROOT, '..', 'RMD-Market', 'theme', 'sci-fi'),
].find((candidate) => existsSync(candidate)) ?? resolve(REPO_ROOT, '..', 'Rhemlet-Market', 'theme', 'sci-fi');

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'rhm-vite-build-test-')));
});

afterAll(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

async function tempProject(name: string): Promise<string> {
  const root = join(tempRoot, name);
  await mkdir(root, { recursive: true });
  return root;
}

async function writeProjectFile(root: string, relativePath: string, content = ''): Promise<string> {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return target;
}

/* ------------------------------------------------------------------ */
/* Project host build                                                 */
/* ------------------------------------------------------------------ */

function createWebviewModules() {
  return {
    react,
    'react/jsx-runtime': reactJsxRuntime,
    'react-dom': reactDom,
    'react-dom/client': reactDomClient,
    '@rhemlet/engine': rmdCore,
    '@rhemlet/engine/react': rmdReact,
    '@rhemlet/engine/react/runtime': rmdReactRuntime,
    '@rhemlet/engine/sdk': rmdSdk,
    '@rhemlet/engine/contracts': rmdContracts,
  };
}

function executeWebviewBundle(script: string): {
  host: { config: { registry: readonly { name: string }[]; themes: readonly { name: string }[] }; css: string };
  css: string;
} {
  const received: unknown[] = [];
  const globals = globalThis as Record<string, unknown>;
  const previousModules = globals.__RHM_WEBVIEW_MODULES__;
  const previousCallback = globals.__RHM_ON_PROJECT_HOST__;
  const previousHost = globals.__RHM_PROJECT_HOST__;
  globals.__RHM_WEBVIEW_MODULES__ = createWebviewModules();
  globals.__RHM_ON_PROJECT_HOST__ = (payload: unknown) => received.push(payload);
  delete globals.__RHM_PROJECT_HOST__;
  try {
    vm.runInThisContext(script, { filename: 'webview-host.js' });
    expect(received).toHaveLength(1);
    expect(globals.__RHM_PROJECT_HOST__).toBe(received[0]);
    return received[0] as ReturnType<typeof executeWebviewBundle>;
  } finally {
    if (previousModules === undefined) delete globals.__RHM_WEBVIEW_MODULES__;
    else globals.__RHM_WEBVIEW_MODULES__ = previousModules;
    if (previousCallback === undefined) delete globals.__RHM_ON_PROJECT_HOST__;
    else globals.__RHM_ON_PROJECT_HOST__ = previousCallback;
    if (previousHost === undefined) delete globals.__RHM_PROJECT_HOST__;
    else globals.__RHM_PROJECT_HOST__ = previousHost;
  }
}

describe('discoverLocalProjectExtensions & buildLocalProjectHost', () => {
  it('rejects path traversal and remote URLs for manual extensions', async () => {
    const root = await tempProject('reject-test');
    await expect(buildLocalProjectHost({ projectRoot: root, extensions: '../outside.ts' }))
      .rejects.toThrow(/relative path/);
    await expect(buildLocalProjectHost({ projectRoot: root, extensions: 'https://example.com/extensions.ts' }))
      .rejects.toThrow(/relative path/);
    await expect(buildLocalProjectHost({ projectRoot: root, extensions: './extensions.ts', themeDir: 'theme' } as never))
      .rejects.toThrow(/cannot mix/);
  });

  it('builds directory mode with p4-discount-selector plugin and sci-fi theme without polluting projectRoot', async () => {
    const root = await tempProject('directory-project');
    await mkdir(join(root, 'plugin', 'discount-selector'), { recursive: true });
    await cp(join(DISCOUNT_EXAMPLE, 'src'), join(root, 'plugin', 'discount-selector', 'src'), { recursive: true });
    await writeProjectFile(root, 'plugin/discount-selector/index.ts', "export { reactPreset as default } from './src/react';\n");
    const hasSciFi = existsSync(SCI_FI_THEME);
    if (hasSciFi) {
      await mkdir(join(root, 'theme', 'sci-fi'), { recursive: true });
      await cp(SCI_FI_THEME, join(root, 'theme', 'sci-fi'), { recursive: true });
    } else {
      await writeProjectFile(root, 'theme/paper/theme.css', '[data-rhm-theme="paper"]{--rhm-ink:#111}');
    }

    const beforeEntries = (await readdir(root)).sort();
    const discovery = await discoverLocalProjectExtensions(root);
    expect(discovery.plugins).toHaveLength(1);
    expect(discovery.themes).toHaveLength(1);

    const cacheDir = join(tempRoot, 'custom-cache');
    const built: LocalProjectHostBuild = await buildLocalProjectHost({
      projectRoot: root,
      cacheDir,
      includeWebviewBundle: true,
      includeStandaloneBundle: true,
    });

    expect((await readdir(root)).sort()).toEqual(beforeEntries);
    expect(await readdir(cacheDir)).toEqual([]);

    expect(built.mode).toBe('directories');
    expect(built.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(built.host.config.themes.some((item) => item.name === (hasSciFi ? 'sci-fi' : 'paper'))).toBe(true);
    expect(built.watchFiles.some((file) => file.endsWith('/plugin/discount-selector/index.ts'))).toBe(true);
    expect(built.watchFiles.some((file) => file.endsWith('/plugin/discount-selector/src/react.tsx'))).toBe(true);
    expect(built.standaloneBundle || built.standaloneDiagnostics?.length).toBeTruthy();

    expect(built.webviewBundle).toBeDefined();
    expect(built.webviewBundle).toContain('__RHM_WEBVIEW_MODULES__');
    const webviewPayload = executeWebviewBundle(built.webviewBundle!);
    expect(webviewPayload.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(webviewPayload.host.config.themes.some((item) => item.name === (hasSciFi ? 'sci-fi' : 'paper'))).toBe(true);
  }, 60_000);

  it('supports manual extensions entry mode with webviewBundle and standaloneBundle', async () => {
    const root = await tempProject('manual-project');
    await mkdir(join(root, 'src'), { recursive: true });
    await cp(join(DISCOUNT_EXAMPLE, 'src'), join(root, 'src'), { recursive: true });
    await writeProjectFile(root, 'extensions.ts', [
      "import { createReactHost } from '@rhemlet/engine/react';",
      "import { reactPreset } from './src/react';",
      "export const host = createReactHost({ presets: ['default', reactPreset] });",
      '',
    ].join('\n'));

    const beforeEntries = (await readdir(root)).sort();
    const built = await buildLocalProjectHost({
      projectRoot: root,
      extensions: './extensions.ts',
      includeWebviewBundle: true,
      includeStandaloneBundle: true,
    });

    expect((await readdir(root)).sort()).toEqual(beforeEntries);
    expect(built.mode).toBe('manual');
    expect(built.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(built.watchFiles.some((file) => file.endsWith('/extensions.ts'))).toBe(true);
    expect(built.webviewBundle).toBeDefined();
    const webviewPayload = executeWebviewBundle(built.webviewBundle!);
    expect(webviewPayload.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(built.standaloneBundle || built.standaloneDiagnostics?.length).toBeTruthy();
  }, 60_000);

  it('forwards the resolved vite facade to standaloneBundle and honors resolveExternal', async () => {
    const root = await tempProject('injected-project');
    await writeProjectFile(root, 'extensions.ts', [
      "import { createReactHost } from '@rhemlet/engine/react';",
      "export const host = createReactHost({ presets: ['default'] });",
      '',
    ].join('\n'));

    const req = createRequire(import.meta.url);
    const resolvedSpecifiers: string[] = [];
    let viteFactoryCalls = 0;

    const built = await buildLocalProjectHost({
      projectRoot: root,
      extensions: './extensions.ts',
      includeStandaloneBundle: true,
      vite: async () => {
        viteFactoryCalls += 1;
        return { build: (config: unknown) => viteBuild(config as Parameters<typeof viteBuild>[0]) };
      },
      resolveExternal: (specifier) => {
        resolvedSpecifiers.push(specifier);
        if (specifier === '@rhemlet/engine/react') {
          return join(REPO_ROOT, 'dist-library', 'rhemlet-react.js');
        }
        if (specifier === 'react' || specifier.startsWith('react/')) {
          return req.resolve(specifier);
        }
        return null;
      },
    });

    expect(viteFactoryCalls).toBe(1);
    expect(resolvedSpecifiers).toContain('@rhemlet/engine/react');
    expect(built.host).toBeDefined();
    expect(built.standaloneBundle || built.standaloneDiagnostics?.length).toBeTruthy();
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* Directory stylesheet ownership                                     */
/* ------------------------------------------------------------------ */

describe('directory stylesheet ownership', () => {
  it.each(['package', 'preset'])('keeps component.css for an unstyled %s manifest', async (kind) => {
    const parent = resolve('artifacts/vite-directory-resources');
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, 'consumer-'));
    await writeProjectFile(root, 'package.json', '{"type":"module"}');
    await writeProjectFile(root, 'plugin/board/index.ts', kind === 'package'
      ? 'export default { components: [] };'
      : `import { defineReactPreset } from '@rhemlet/engine/react';
import { defineLocalPreset } from '@rhemlet/engine/sdk';
export default defineReactPreset({
  protocol: 'rhemlet-react-preset/v1',
  preset: defineLocalPreset({ protocol: 'rhemlet-preset/v1', id: 'fixture/board', version: '1.0.0', components: [] }),
  components: [],
});`);
    await writeProjectFile(root, 'plugin/board/component.css', '.local-document .board { display: grid; }');
    const server = await createViteServer({
      root, configFile: false, logLevel: 'silent',
      plugins: [rhemlet({ defaultPreset: false })],
      resolve: { alias: [
        { find: /^@rhemlet\/engine\/react$/, replacement: resolve('src/react/index.ts') },
        { find: /^@rhemlet\/engine\/sdk$/, replacement: resolve('src/sdk/index.ts') },
      ] },
      server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true },
    });
    try {
      const { host } = await server.ssrLoadModule('virtual:rhemlet/host');
      expect(host.config.registry).toEqual([]);
      expect(host.resources).toEqual([
        { id: 'directory-plugin/board.css', css: '.local-document .board { display: grid; }' },
      ]);
      expect(host.css).toContain('display: grid');
      expect(host.css.startsWith(`${LOCAL_STYLE_LAYER_ORDER}\n`)).toBe(true);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

/* ------------------------------------------------------------------ */
/* Directory discovery                                                */
/* ------------------------------------------------------------------ */

const folderOf = (file: string): string => basename(dirname(file));

describe('discoverDirectories', () => {
  const project = (name: string) => tempProject(`discovery-${name}`);

  it('returns empty results but keeps absent root paths for watches', async () => {
    const root = await project('missing-roots');
    const discovery = await discoverDirectories(root);
    expect(discovery.themes).toEqual([]);
    expect(discovery.plugins).toEqual([]);
    expect(discovery.files).toEqual([]);
    expect(discovery.assets).toEqual([]);
    expect(discovery.directories).toEqual([join(root, 'plugin'), join(root, 'theme')].sort());
  });

  it('honors custom directory names and omits missing ones from files', async () => {
    const root = await project('custom-dirs');
    const discovery = await discoverDirectories(root, { themeDir: 'styles/theme', pluginDir: 'extensions' });
    expect(discovery.directories).toEqual([join(root, 'extensions'), join(root, 'styles/theme')].sort());
    expect(discovery.files).toEqual([]);
  });

  it('emits identical diagnostics in two roots without changing the paths Vite resolves', async () => {
    const registrations = [];
    for (const root of [await project('one'), await project('两处 报价')]) {
      const pluginDir = join('extensions', 'nested plugins');
      const one = await writeProjectFile(root, join(pluginDir, 'one', 'index.ts'));
      const two = await writeProjectFile(root, join(pluginDir, 'two', 'index.ts'));
      const sheet = await writeProjectFile(root, 'theme/paper/theme.css', '[data-rhm-theme="paper"]{color:red}');
      const snapshot = await discoverDirectories(root, { pluginDir });
      const metadata = discoveryMetadata(snapshot, snapshot.projectPath);
      expect(snapshot.files).toEqual(expect.arrayContaining([one, two, sheet]));
      expect(metadata.plugins.map(p => p.file)).toEqual([
        'extensions/nested plugins/one/index.ts', 'extensions/nested plugins/two/index.ts',
      ]);
      expect(metadata.files).toContain('extensions/nested plugins/one/component.css');
      expect(metadata.directories).toContain('extensions/nested plugins/two');
      expect(metadata.themes[0].file).toBe('theme/paper/theme.css');
      const { code, files, forExport } = createDirectoryRegistration(snapshot, root);
      expect(files).toContain(one.replaceAll('\\', '/'));
      expect(code).toContain('from ' + JSON.stringify(two.replaceAll('\\', '/')));
      expect(code).toContain(JSON.stringify(one.replaceAll('\\', '/')));
      const body = forExport().split('\n').filter(line => !line.startsWith('import ')).join('\n');
      expect(body).not.toContain(root.replaceAll('\\', '/'));
      registrations.push(body);
    }
    expect(registrations[0]).toBe(registrations[1]);
  });

  it('discovers a minimal theme, scopes and freezes it, and records watch candidates', async () => {
    const root = await project('minimal-theme');
    const stylesheet = await writeProjectFile(
      root,
      'theme/paper/theme.css',
      '[data-rhm-theme="paper"]{--paper-ink:#111}\n[data-rhm-theme="paper"][data-color-scheme="dark"]{--paper-ink:#eee}\n',
    );
    const discovery = await discoverDirectories(root);

    expect(discovery.themes).toHaveLength(1);
    const discovered = discovery.themes[0];
    expect(discovered.file).toBe(stylesheet);
    expect(discovered.theme.id).toBe('local/theme/paper');
    expect(discovered.theme.name).toBe('paper');
    expect(discovered.theme.version).toBe('0.0.0');
    expect(discovered.theme.protocol).toBe('rhemlet-theme-1');
    expect(discovered.theme.colorSchemes).toEqual(['light', 'dark']);
    expect(discovered.theme.css.map((resource) => resource.id)).toEqual(['directory-theme/paper.css']);
    expect(discovered.theme.css[0].css).toContain('[data-rhm-theme="paper"]');
    expect(discovered.theme.css[0].css).toContain('[data-color-scheme="dark"]');
    expect(Object.isFrozen(discovered.theme)).toBe(true);
    expect(Object.isFrozen(discovered.theme.css[0])).toBe(true);

    expect(discovery.files).toContain(stylesheet);
    expect(discovery.files).toContain(join(root, 'theme/paper/theme.json'));
    expect(discovery.assets.map((asset) => asset.path)).toEqual(['theme/paper/theme.css']);
    expect(discovery.directories).toContain(join(root, 'theme/paper'));
  });

  it('lets theme.json override identity metadata and leaves dark mode to the author', async () => {
    const root = await project('theme-metadata');
    await writeProjectFile(root, 'theme/custom/theme.css', '.surface{color:var(--ink)}');
    const metadata = await writeProjectFile(root, 'theme/custom/theme.json', JSON.stringify({
      id: 'acme/night-paper',
      name: 'night-paper',
      version: '1.2.3',
      protocol: 'rhemlet-theme-1',
      colorSchemes: ['dark', 'light'],
    }));
    const discovery = await discoverDirectories(root);

    expect(discovery.themes).toHaveLength(1);
    const theme = discovery.themes[0].theme;
    expect(theme.id).toBe('acme/night-paper');
    expect(theme.name).toBe('night-paper');
    expect(theme.version).toBe('1.2.3');
    expect(theme.colorSchemes).toEqual(['dark', 'light']);
    expect(theme.css[0].id).toBe('directory-theme/custom.css');
    expect(theme.css[0].css).toContain('[data-rhm-theme="night-paper"]');
    expect(discovery.files).toContain(metadata);
  });

  it('sorts themes, plugins, files and directories by code-unit order', async () => {
    const root = await project('sorting');
    await writeProjectFile(root, 'theme/b/theme.css', '[data-rhm-theme="b"]{color:red}');
    await writeProjectFile(root, 'theme/a/theme.css', '[data-rhm-theme="a"]{color:blue}');
    await writeProjectFile(root, 'plugin/z/index.ts', 'not evaluated');
    await writeProjectFile(root, 'plugin/y/index.mjs', 'not evaluated');

    const discovery = await discoverDirectories(root);
    expect(discovery.themes.map((item) => folderOf(item.file))).toEqual(['a', 'b']);
    expect(discovery.plugins.map((item) => folderOf(item.file))).toEqual(['y', 'z']);
    expect(discovery.files).toEqual([...discovery.files].sort());
    expect(discovery.directories).toEqual([...discovery.directories].sort());
    expect(discovery.themes.map((item) => item.theme.name)).toEqual(['a', 'b']);
  });

  it('only inspects conventional entries, theme.css and component.css', async () => {
    const root = await project('conventional-only');
    await writeProjectFile(root, 'theme/skip/style.css', '[data-rhm-theme="skip"]{color:red}');
    await writeProjectFile(root, 'plugin/skip/other.ts', 'export default {}');
    await writeProjectFile(root, 'plugin/skip/component.css', '.skip{display:block}');

    const discovery = await discoverDirectories(root);
    expect(discovery.themes).toEqual([]);
    expect(discovery.plugins).toEqual([]);
    expect(discovery.files).toEqual([]);
  });

  it('rejects ambiguous plugin entries and names every candidate', async () => {
    const root = await project('ambiguous-entry');
    const directory = join(root, 'plugin', 'dupe');
    await writeProjectFile(root, 'plugin/dupe/index.ts', 'export default {}');
    await writeProjectFile(root, 'plugin/dupe/index.js', 'export default {}');

    await expect(discoverDirectories(root)).rejects.toThrow(
      /Plugin directory .*dupe declares more than one entry: .*index\.ts.*index\.js/,
    );
    await expect(discoverDirectories(root)).rejects.toThrow(directory);
  });

  it('reports both files when two themes declare the same name', async () => {
    const root = await project('duplicate-theme-name');
    await writeProjectFile(root, 'theme/one/theme.css', '.one{color:red}');
    const first = await writeProjectFile(root, 'theme/one/theme.json', JSON.stringify({ name: 'paper' }));
    await writeProjectFile(root, 'theme/two/theme.css', '.two{color:blue}');
    const second = await writeProjectFile(root, 'theme/two/theme.json', JSON.stringify({ name: 'paper' }));

    await expect(discoverDirectories(root)).rejects.toThrow(/Theme name "paper" is declared by both/);
    await expect(discoverDirectories(root)).rejects.toThrow(first);
    await expect(discoverDirectories(root)).rejects.toThrow(second);
  });

  it('reports both files when two themes declare the same id', async () => {
    const root = await project('duplicate-theme-id');
    await writeProjectFile(root, 'theme/one/theme.css', '.one{color:red}');
    const first = await writeProjectFile(root, 'theme/one/theme.json', JSON.stringify({ id: 'acme/shared' }));
    await writeProjectFile(root, 'theme/two/theme.css', '.two{color:blue}');
    const second = await writeProjectFile(root, 'theme/two/theme.json', JSON.stringify({ id: 'acme/shared' }));

    await expect(discoverDirectories(root)).rejects.toThrow(/Theme id "acme\/shared" is declared by both/);
    await expect(discoverDirectories(root)).rejects.toThrow(first);
    await expect(discoverDirectories(root)).rejects.toThrow(second);
  });

  it('rejects invalid theme.json syntax and points at theme.json', async () => {
    const root = await project('invalid-json');
    await writeProjectFile(root, 'theme/broken/theme.css', '.broken{color:red}');
    const metadata = await writeProjectFile(root, 'theme/broken/theme.json', '{ not json');

    await expect(discoverDirectories(root)).rejects.toThrow(/Invalid theme metadata .*theme\.json/);
    await expect(discoverDirectories(root)).rejects.toThrow(metadata);
  });

  it('rejects invalid metadata values and points at theme.json', async () => {
    const root = await project('invalid-metadata');
    await writeProjectFile(root, 'theme/bad/theme.css', '.bad{color:red}');
    const metadata = await writeProjectFile(root, 'theme/bad/theme.json', JSON.stringify({ version: 3 }));

    await expect(discoverDirectories(root)).rejects.toThrow(/Invalid theme .*theme\.json/);
    await expect(discoverDirectories(root)).rejects.toThrow(metadata);
    await expect(discoverDirectories(root)).rejects.toThrow(/version/);
  });

  it('inlines local imports and url assets and records them as watch dependencies', async () => {
    const root = await project('local-resources');
    const stylesheet = await writeProjectFile(
      root,
      'theme/asset/theme.css',
      '@import "./parts/base.css";\n[data-rhm-theme="asset"]{background:url("./images/tile.svg")}\n',
    );
    const imported = await writeProjectFile(root, 'theme/asset/parts/base.css', '.base{color:blue}');
    const image = await writeProjectFile(root, 'theme/asset/images/tile.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');

    const discovery = await discoverDirectories(root);
    expect(discovery.themes).toHaveLength(1);
    const css = discovery.themes[0].theme.css[0].css;
    expect(css).toContain('.base');
    expect(css).toContain('data:image/svg+xml;base64,');
    expect(css).not.toContain('@import');

    expect(discovery.assets.map((asset) => asset.path)).toEqual([
      'theme/asset/images/tile.svg',
      'theme/asset/parts/base.css',
      'theme/asset/theme.css',
    ]);
    expect(discovery.files).toContain(stylesheet);
    expect(discovery.files).toContain(imported);
    expect(discovery.files).toContain(image);
  });

  it('rejects remote url() and path traversal through the shared budgets', async () => {
    const remote = await project('remote-resource');
    const remoteStylesheet = await writeProjectFile(
      remote,
      'theme/remote/theme.css',
      '[data-rhm-theme="remote"]{background:url("https://example.com/a.png")}',
    );
    await expect(discoverDirectories(remote)).rejects.toThrow(/remote/);
    await expect(discoverDirectories(remote)).rejects.toThrow(remoteStylesheet);

    const escape = await project('traversal-resource');
    const escapeStylesheet = await writeProjectFile(escape, 'theme/escape/theme.css', '@import "../../../../outside.css";');
    await expect(discoverDirectories(escape)).rejects.toThrow(/outside the declared root/);
    await expect(discoverDirectories(escape)).rejects.toThrow(escapeStylesheet);
  });

  it('keeps scan locations inside the project root', async () => {
    const root = await project('path-constraints');
    await expect(discoverDirectories(root, { themeDir: '../outside' }))
      .rejects.toThrow(/themeDir .*outside the project root/);
    await expect(discoverDirectories(root, { pluginDir: resolve(tempRoot, 'elsewhere') }))
      .rejects.toThrow(/pluginDir .*outside the project root/);
    await expect(discoverDirectories(root, { themeDir: '  ' }))
      .rejects.toThrow(/themeDir must be a non-empty directory path/);
  });

  it('returns plugin entry paths without evaluating them and inlines component.css', async () => {
    const root = await project('plugin-package');
    const entry = await writeProjectFile(
      root,
      'plugin/slider/index.ts',
      'throw new Error("the discovery adapter must not evaluate plugin entries");',
    );
    await writeProjectFile(root, 'plugin/slider/component.css', '.slider{gap:4px;background:url("./icon.svg")}');
    const icon = await writeProjectFile(root, 'plugin/slider/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');

    const discovery = await discoverDirectories(root);
    expect(discovery.plugins).toHaveLength(1);
    expect(discovery.plugins[0].file).toBe(entry);
    expect(discovery.plugins[0].resources).toHaveLength(1);
    expect(discovery.plugins[0].resources[0].id).toBe('directory-plugin/slider.css');
    expect(discovery.plugins[0].resources[0].css).toContain('.slider');
    expect(discovery.plugins[0].resources[0].css).toContain('data:image/svg+xml;base64,');
    expect(discovery.files).toContain(entry);
    expect(discovery.files).toContain(join(root, 'plugin/slider/component.css'));
    expect(discovery.files).toContain(icon);
  });

  it('returns empty plugin resources when component.css is absent but still watches it', async () => {
    const root = await project('plugin-no-css');
    const entry = await writeProjectFile(root, 'plugin/plain/index.jsx', 'export default {}');

    const discovery = await discoverDirectories(root);
    expect(discovery.plugins).toEqual([Object.freeze({ file: entry, resources: Object.freeze([]) })]);
    expect(discovery.files).toContain(entry);
    expect(discovery.files).toContain(join(root, 'plugin/plain/component.css'));
  });
});

/* ------------------------------------------------------------------ */
/* Vite plugin adapter                                                */
/* ------------------------------------------------------------------ */

describe('Rhemlet Vite adapter', () => {
  const HOST = '\0virtual:rhemlet/host';
  const REGISTRATION = '\0virtual:rhemlet/registration';

  function createFixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'rhm-vite-'));
    mkdirSync(join(root, 'theme', 'paper'), { recursive: true });
    writeFileSync(join(root, 'theme', 'paper', 'theme.css'), '.paper { color: black; }');
    mkdirSync(join(root, 'plugin', 'card'), { recursive: true });
    writeFileSync(join(root, 'plugin', 'card', 'index.ts'), 'export default { components: [] };');
    writeFileSync(join(root, 'plugin', 'card', 'component.css'), '.card { color: blue; }');
    return root;
  }

  function createFakeServer() {
    const send = vi.fn();
    const invalidateModule = vi.fn();
    const listeners = new Map<string, (file: string) => void>();
    const close = vi.fn();
    const watcher = {
      add: vi.fn(),
      on: vi.fn((event: string, listener: (file: string) => void) => { listeners.set(event, listener); }),
      off: vi.fn(),
      once: vi.fn(),
    };
    const server = {
      ws: { send },
      moduleGraph: { getModuleById: vi.fn(() => undefined), invalidateModule },
      watcher,
      httpServer: { once: vi.fn((_event: string, listener: () => void) => { close.mockImplementation(listener); }) },
      config: { logger: { error: vi.fn() } },
    } as unknown as ViteDevServer;
    return { server, send, invalidateModule, listeners, close, watcher };
  }

  function hotContext(server: ViteDevServer, file: string) {
    return { file, server, modules: [], timestamp: 0, read: async () => '' } as never;
  }

  it('merges dependency settings and supplies a host module with managed styles', async () => {
    const plugin = rhemlet({ extensions: './extensions.ts' });
    const resolved = await resolveConfig({ configFile: false, root: process.cwd(), plugins: [plugin],
      resolve: { dedupe: ['user-package'] }, optimizeDeps: { exclude: ['user-excluded'] } }, 'serve');
    expect(resolved.resolve.dedupe).toEqual(expect.arrayContaining(['user-package', 'react', 'react-dom']));
    expect(resolved.optimizeDeps.exclude).toEqual(expect.arrayContaining(['user-excluded', '@rhemlet/engine/sdk', '@rhemlet/engine/presets/default', '@rhemlet/engine/vite']));
    expect(resolved.optimizeDeps.include).toEqual(expect.arrayContaining(['react', 'react-dom', 'react-dom/client']));
    const watched = vi.fn();
    const load = plugin.load as (this: { addWatchFile(file: string): void }, id: string) => Promise<string | null>;
    const source = await load.call({ addWatchFile: watched }, HOST);
    expect(source).toContain('export {host,extensions}');
    expect(source).toContain('style.textContent=host.css');
    expect(source).toContain('hot.dispose');
    expect(watched).toHaveBeenCalledWith(expect.stringContaining('extensions.ts'));
    expect(await load.call({ addWatchFile: watched }, 'unrelated')).toBeNull();
  });

  it('requires an explicit local registration module', () => {
    expect(() => rhemlet({ extensions: '' })).toThrow('local extensions');
    expect(() => rhemlet({ extensions: 'https://example.com/plugin.js' })).toThrow('local extensions');
  });

  it('defaults to directory mode and rejects mixed or escaping options', () => {
    expect(() => rhemlet()).not.toThrow();
    expect(() => rhemlet({})).not.toThrow();
    expect(() => rhemlet({ themeDir: 'themes', pluginDir: 'plugins' })).not.toThrow();
    expect(() => rhemlet({ defaultPreset: false })).not.toThrow();
    expect(() => rhemlet({ defaultPreset: true, pluginDir: 'plugin' })).not.toThrow();
    expect(() => rhemlet({ includeMinimal: true })).not.toThrow();
    expect(() => rhemlet({ includeMinimal: 'yes' } as never)).toThrow(/includeMinimal must be a boolean/);
    expect(() => rhemlet({ extensions: './extensions.ts', includeMinimal: true })).toThrow(/cannot mix/);
    expect(() => rhemlet({ extensions: './extensions.ts', themeDir: 'theme' })).toThrow(/cannot mix/);
    expect(() => rhemlet({ extensions: './extensions.ts', pluginDir: 'plugin' })).toThrow(/cannot mix/);
    expect(() => rhemlet({ extensions: './extensions.ts', defaultPreset: false })).toThrow(/cannot mix/);
    expect(() => rhemlet({ defaultPreset: 'no' } as never)).toThrow(/must be a boolean/);
    expect(() => rhemlet({ unknown: true } as never)).toThrow(/does not accept/);
    expect(() => rhemlet({ themeDir: '' })).toThrow(/non-empty/);
    expect(() => rhemlet({ themeDir: '../outside' })).toThrow(/relative directory/);
    expect(() => rhemlet({ pluginDir: 'https://example.com/plugin' })).toThrow(/relative directory/);
    expect(() => rhemlet(null as never)).toThrow(/must be an object/);
  });

  it('respects facade source overrides without reintroducing a wide import into ordinary installs', async () => {
    const root = createFixture();
    const old = '@rhemlet/engine/react', narrow = old + '/worker-render', dest = join(root, 'custom.ts');
    const exact = { find: /^@rhemlet\/engine\/react$/, replacement: dest };
    const coversPackage = { find: '@rhemlet/engine', replacement: join(root, 'sdk') };
    const child = { find: narrow, replacement: join(root, 'worker.ts') };
    const cases = [
      [[], narrow], [[exact], old], [[{ find: old, replacement: dest }], old],
      [[coversPackage], narrow], [[exact, coversPackage], old], [[coversPackage, exact], narrow],
      [[child, exact], narrow],
    ] as const;
    try {
      for (const [aliases, expected] of cases) {
        const plugin = rhemlet();
        await resolveConfig({ root, configFile: false, plugins: [plugin], resolve: { alias: [...aliases] } }, 'serve');
        const load = plugin.load as (this: { addWatchFile(file: string): void }, id: string) => Promise<string>;
        const registration = await load.call({ addWatchFile() {} }, REGISTRATION);
        expect(registration).toContain('import { createReactHost } from "' + expected + '";');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('generates one registration module from the default directories', async () => {
    const root = createFixture();
    try {
      const plugin = rhemlet();
      const resolved = await resolveConfig({ configFile: false, root, plugins: [plugin] }, 'serve');
      const addWatchFile = vi.fn();
      const load = plugin.load as (this: { addWatchFile(file: string): void }, id: string) => Promise<string | null>;
      const host = await load.call({ addWatchFile }, HOST);
      expect(host).toContain('virtual:rhemlet/registration');
      const registration = await load.call({ addWatchFile }, REGISTRATION);
      const entry = realpathSync.native(join(root, 'plugin/card/index.ts')).replaceAll('\\', '/');
      expect(registration).toContain('file: ' + JSON.stringify(entry));
      expect(addWatchFile).toHaveBeenCalledWith(entry);
      const styleId = createHash('sha256').update(resolved.root).digest('hex').slice(0, 16);
      expect(registration).toContain('dataset.rhemletHost = ' + JSON.stringify(styleId));
      expect(registration).toContain('theme/paper');
      expect(registration).toContain('directory-plugin/card.css');
      expect(registration).toContain('directory-theme/paper.css');
      expect(registration).toContain('createReactHost');
      expect(registration).toContain('const __rhmInstallDefaultPreset = true;');
      expect(registration).toContain('rhemlet:themes');
      expect(addWatchFile).toHaveBeenCalledWith(expect.stringContaining('theme'));
      expect(await load.call({ addWatchFile }, 'unrelated')).toBeNull();

      const bare = rhemlet({ defaultPreset: false });
      await resolveConfig({ configFile: false, root, plugins: [bare] }, 'serve');
      const bareRegistration = await (bare.load as typeof load).call({ addWatchFile: vi.fn() }, REGISTRATION);
      expect(bareRegistration).toContain('const __rhmInstallDefaultPreset = false;');
      expect(bareRegistration).toContain('__rhmPresetProtocol');

      const minimal = rhemlet({ defaultPreset: 'minimal' });
      await resolveConfig({ configFile: false, root, plugins: [minimal] }, 'serve');
      const minimalRegistration = await (minimal.load as typeof load).call({ addWatchFile: vi.fn() }, REGISTRATION);
      expect(minimalRegistration).toContain('minimalReactPresetPackage');
      expect(minimalRegistration).toContain('plugin/card/index.ts');
      expect(minimalRegistration).toContain('const __rhmInstallDefaultPreset = false;');

      const dual = rhemlet({ includeMinimal: true });
      await resolveConfig({ configFile: false, root, plugins: [dual] }, 'serve');
      const dualLoad = dual.load as typeof load;
      const defaultRegistration = await dualLoad.call({ addWatchFile: vi.fn() }, REGISTRATION);
      const dualMinimal = await dualLoad.call({ addWatchFile: vi.fn() }, '\0virtual:rhemlet/registration-minimal');
      expect(defaultRegistration).toContain('const __rhmInstallDefaultPreset = true;');
      expect(dualMinimal).toContain('minimalReactPresetPackage');
      expect(dualMinimal).toContain('plugin/card/index.ts');
      expect(dualMinimal).toContain('directory-theme/paper.css');
      const dualResolve = dual.resolveId as (id: string) => string | null;
      expect(dualResolve('virtual:rhemlet-minimal-host')).toBe('\0virtual:rhemlet-minimal-host');
      expect(dualResolve('virtual:rhemlet-minimal-bundle')).toBe('\0virtual:rhemlet-minimal-bundle');
      const plainResolve = rhemlet().resolveId as (id: string) => string | null;
      expect(plainResolve('virtual:rhemlet-minimal-host')).toBeNull();
      expect(dualResolve('virtual:rhemlet/host')).toBe('\0virtual:rhemlet/host');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refreshes theme CSS without a full reload and reloads structural entries', async () => {
    const root = createFixture();
    try {
      const plugin = rhemlet();
      await resolveConfig({ configFile: false, root, plugins: [plugin] }, 'serve');
      const { server, send } = createFakeServer();
      const handle = plugin.handleHotUpdate as unknown as (context: never) => Promise<unknown>;
      await handle.call({}, hotContext(server, join(root, 'theme', 'paper', 'theme.css')));
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'custom', event: 'rhemlet:themes' }));
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'full-reload' }));
      const payload = send.mock.calls.at(-1)?.[0] as {
        data: { themes: { file: string; theme: { name: string } }[]; discovery: { files: string[] } };
      };
      const sheet = realpathSync.native(join(root, 'theme/paper/theme.css')).replaceAll('\\', '/');
      expect(payload.data.themes.map((entry) => entry.theme.name)).toContain('paper');
      expect(payload.data.themes[0].file).toBe(sheet);
      expect(payload.data.discovery.files).toContain(sheet);

      await handle.call({}, hotContext(server, join(root, 'plugin', 'card', 'index.ts')));
      expect(send).toHaveBeenCalledWith({ type: 'full-reload' });

      send.mockClear();
      await handle.call({}, hotContext(server, join(root, 'theme', 'paper', '..', 'paper', 'theme.css')));
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'custom', event: 'rhemlet:themes' }));
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'full-reload' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('watches missing roots for creation and removes directory listeners on close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rhm-vite-empty-'));
    try {
      const plugin = rhemlet();
      await resolveConfig({ configFile: false, root, plugins: [plugin] }, 'serve');
      const { server, send, listeners, watcher, close } = createFakeServer();
      (plugin.configureServer as unknown as (server: ViteDevServer) => void).call({}, server);
      const canonicalRoot = realpathSync.native(root);
      expect(watcher.add).toHaveBeenCalledWith(expect.arrayContaining([join(canonicalRoot, 'theme'), join(canonicalRoot, 'plugin')]));
      const onDirectory = listeners.get('addDir');
      expect(onDirectory).toBeTruthy();
      onDirectory?.(join(root, 'theme'));
      expect(send).toHaveBeenCalledWith({ type: 'full-reload' });
      const onAdd = listeners.get('add');
      const onUnlink = listeners.get('unlink');
      onAdd?.(join(root, 'plugin', 'card', 'index.ts'));
      onUnlink?.(join(root, 'plugin', 'card', 'index.ts'));
      expect(send).toHaveBeenCalledTimes(3);
      close();
      expect(watcher.off).toHaveBeenCalledWith('addDir', onDirectory);
      expect(watcher.off).toHaveBeenCalledWith('unlinkDir', onDirectory);
      expect(watcher.off).toHaveBeenCalledWith('add', onAdd);
      expect(watcher.off).toHaveBeenCalledWith('unlink', onUnlink);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Directory registration source generation                           */
/* ------------------------------------------------------------------ */

describe('directory registration source', () => {
  const PROTOCOL = 'rhemlet-react-preset/v1';

  const themePackage = {
    id: 'local/theme/paper',
    name: 'paper',
    version: '0.0.0',
    protocol: 'rhemlet-theme-1',
    colorSchemes: ['light', 'dark'],
    css: [{ id: 'directory-theme/paper.css', css: '[data-rhm-theme="paper"]{color:red}' }],
  };

  const component = {
    definition: { id: 'example.card', name: 'card', version: '1.0.0' },
    render: () => null,
    digest: 'digest',
  };

  const packageA = { components: [component] };
  const packageB = { components: [{ ...component, definition: { id: 'example.other', name: 'other', version: '1.0.0' } }] };
  const presetPackage = {
    protocol: PROTOCOL,
    preset: { id: 'acme/preset', version: '1.0.0' },
    components: [component],
    resources: [{ id: 'preset/a.css', css: '.a{}' }],
  };

  function discovery() {
    return {
      projectPath: (file: string) => file.slice('/root/'.length),
      themes: [{ file: '/root/theme/paper/theme.css', theme: themePackage }],
      plugins: [
        { file: '/root/plugin/a/index.ts', resources: [{ id: 'directory-plugin/a.css', css: '.a { background: url("https://static.example/root/card.png"); }' }] },
        { file: '/root/plugin/b/index.ts', resources: [] },
      ],
      files: ['/root/theme/paper/theme.css', '/root/plugin/a/index.ts'],
      directories: ['/root/theme', '/root/theme/paper', '/root/plugin', '/root/plugin/a'],
      assets: [{ path: 'theme/paper/font.woff2', digest: 'abc', bytes: 12, mime: 'font/woff2' }],
    } as never;
  }

  it('prefers a default LocalReactPackage export', () => {
    expect(readLocalReactPackage({ default: packageA, named: packageB }, 'a.ts')).toBe(packageA);
  });

  it('accepts one distinct named package and deduplicates aliases', () => {
    expect(readLocalReactPackage({ card: packageA, alias: packageA }, 'a.ts')).toBe(packageA);
    expect(readLocalReactPackage({ card: packageA }, 'a.ts')).toBe(packageA);
  });

  it('falls back from a non-package default to one distinct named package', () => {
    expect(readLocalReactPackage({ default: 'not-a-package', card: packageA }, 'a.ts')).toBe(packageA);
  });

  it('rejects several distinct named packages instead of picking one', () => {
    expect(() => readLocalReactPackage({ a: packageA, b: packageB }, 'dir/index.ts'))
      .toThrow(/dir\/index\.ts.*more than one distinct LocalReactPackage/);
  });

  it('rejects entries without a package export', () => {
    expect(() => readLocalReactPackage({ default: { components: 'nope' } }, 'dir/index.ts'))
      .toThrow(/must export a LocalReactPackage/);
  });

  it('classifies preset packages by protocol before component packages', () => {
    expect(classifyLocalEntryPackage({ default: presetPackage }, 'dir/index.ts', PROTOCOL))
      .toEqual({ kind: 'preset', value: presetPackage });
    expect(classifyLocalEntryPackage({ default: packageA }, 'dir/index.ts', PROTOCOL))
      .toEqual({ kind: 'package', value: packageA });
    expect(classifyLocalEntryPackage({ base: presetPackage }, 'dir/index.ts', PROTOCOL))
      .toEqual({ kind: 'preset', value: presetPackage });
    expect(classifyLocalEntryPackage({ base: presetPackage, alias: presetPackage }, 'dir/index.ts', PROTOCOL))
      .toEqual({ kind: 'preset', value: presetPackage });
    expect(() => classifyLocalEntryPackage({ base: presetPackage, other: { ...presetPackage } }, 'dir/index.ts', PROTOCOL))
      .toThrow(/more than one distinct LocalReactPresetPackage/);
  });

  it('rejects an entry that provides both package kinds', () => {
    expect(() => classifyLocalEntryPackage({ default: presetPackage, card: packageA }, 'dir/index.ts', PROTOCOL))
      .toThrow(/exports both a LocalReactPresetPackage.*LocalReactPackage/);
    expect(() => classifyLocalEntryPackage({ default: packageA, base: presetPackage }, 'dir/index.ts', PROTOCOL))
      .toThrow(/exports both a LocalReactPresetPackage.*LocalReactPackage/);
  });

  it('rejects preset-like exports with a missing or unsupported protocol', () => {
    expect(() => classifyLocalEntryPackage({
      default: { ...presetPackage, protocol: 'rhemlet-react-preset/v2' },
    }, 'dir/index.ts', PROTOCOL)).toThrow(/unsupported React preset protocol "rhemlet-react-preset\/v2"/);
    expect(() => classifyLocalEntryPackage({
      default: { preset: presetPackage.preset, components: [component] },
    }, 'dir/index.ts', PROTOCOL)).toThrow(/unsupported React preset protocol undefined/);
    expect(() => classifyLocalEntryPackage({
      default: { protocol: 'rhemlet-react-preset/v2', components: [component] },
    }, 'dir/index.ts', PROTOCOL)).toThrow(/unsupported React preset protocol "rhemlet-react-preset\/v2"/);
    expect(() => classifyLocalEntryPackage({
      default: { protocol: PROTOCOL, components: [component] },
    }, 'dir/index.ts', PROTOCOL)).toThrow(/not a valid LocalReactPresetPackage/);
  });

  it('names both entries for duplicate component and theme identities', () => {
    expect(() => assertUniqueRegistration([
      { file: '/root/plugin/a/index.ts', id: 'example.card', name: 'card' },
      { file: '/root/plugin/b/index.ts', id: 'example.card', name: 'other' },
    ], [])).toThrow(/component id "example\.card".*\/root\/plugin\/a\/index\.ts.*\/root\/plugin\/b\/index\.ts/);
    expect(() => assertUniqueRegistration([
      { file: '/root/plugin/a/index.ts', id: 'example.a', name: 'card' },
      { file: '/root/plugin/b/index.ts', id: 'example.b', name: 'card' },
    ], [])).toThrow(/component tag <card>.*\/root\/plugin\/a\/index\.ts.*\/root\/plugin\/b\/index\.ts/);
    expect(() => assertUniqueRegistration([], [
      { file: '/root/plugin/a/index.ts', id: 'local/theme/paper', name: 'paper' },
      { file: '/root/theme/paper/theme.css', id: 'local/theme/paper', name: 'other' },
    ])).toThrow(/theme id "local\/theme\/paper".*\/root\/plugin\/a\/index\.ts.*\/root\/theme\/paper\/theme\.css/);
    expect(() => assertUniqueRegistration([], [
      { file: '/root/plugin/a/index.ts', id: 'theme/a', name: 'paper' },
      { file: '/root/theme/paper/theme.css', id: 'theme/b', name: 'paper' },
    ])).toThrow(/theme name "paper".*\/root\/plugin\/a\/index\.ts.*\/root\/theme\/paper\/theme\.css/);
  });

  it('emits one browser-safe module with imports, merged resources and metadata', () => {
    const registration = createDirectoryRegistration(discovery(), 'style-id');
    expect(registration.code).toContain('import * as __rhmPlugin0 from "/root/plugin/a/index.ts";');
    expect(registration.code).toContain('import * as __rhmPlugin1 from "/root/plugin/b/index.ts";');
    expect(registration.code).toContain('import { createReactHost } from "@rhemlet/engine/react/worker-render";');
    expect(registration.code).toContain('[...(pkg.resources ?? []), ...entry.resources]');
    expect(registration.code).toContain('__rhmAssertUnique(components, themeOwners)');
    expect(registration.code).toContain('export let discovery');
    expect(registration.code).toContain('rhemlet:themes');
    expect(registration.code).not.toContain('node:fs');
    expect(registration.code).not.toContain("from 'node:");
    expect(registration.files).toEqual(['/root/theme/paper/theme.css', '/root/plugin/a/index.ts']);
  });

  it('keeps optional prepared presentation separate from the eager Standard and offline host', () => {
    const opt = createDirectoryRegistration(discovery(), 'prepared-marker', { prepared: true });
    expect(opt.code).toContain('createPreparedWorkerHost as createReactHost');
    expect(opt.code).toContain('"@rhemlet/engine/react/prepared"');
    expect(opt.code).not.toContain('"@rhemlet/engine/react/worker-render"');
    expect(opt.forExport()).toContain('"@rhemlet/engine/react/worker-render"');
    expect(createDirectoryRegistration(discovery(), 'ordinary-marker').forExport()).not.toContain('@rhemlet/engine/react/prepared');
  });

  it('keeps the normal host and refresh payload absolute, with portable labels only in exports', () => {
    const snapshot = discovery();
    const { code, files, forExport } = createDirectoryRegistration(snapshot, 'project-marker');
    expect(code).toContain('file: "/root/plugin/a/index.ts"');
    expect(code).toContain('dataset.rhemletHost = "project-marker"');
    expect(discoveryMetadata(snapshot).plugins[0].file).toBe('/root/plugin/a/index.ts');
    expect(discoveredThemes(snapshot)[0].file).toBe('/root/theme/paper/theme.css');
    expect(code).toContain('export let discovery = ' + JSON.stringify(discoveryMetadata(snapshot)));
    const standalone = forExport();
    expect(standalone).toContain('import * as __rhmPlugin0 from "/root/plugin/a/index.ts";');
    expect(standalone).toContain('dataset.rhemletHost = "export"');
    const body = standalone.split('\n').filter(line => !line.startsWith('import ')).join('\n');
    expect(files).toEqual(['/root/theme/paper/theme.css', '/root/plugin/a/index.ts']);
    expect(body).not.toContain('/root/plugin/');
    expect(body).not.toContain('/root/theme/');
    expect(body).toContain('https://static.example/root/card.png');
    expect(body).toContain('file: "plugin/a/index.ts"');
    expect(body).toContain('file: "plugin/b/index.ts"');
    expect(body).toContain('"file":"theme/paper/theme.css"');
    expect(body).toContain('"directories":["theme","theme/paper","plugin","plugin/a"]');
    expect(() => assertUniqueRegistration([
      { file: 'nested/plugins/a/index.ts', id: 'local.a', name: 'card' },
      { file: 'nested/plugins/b/index.ts', id: 'local.b', name: 'card' },
    ], [])).toThrow(/nested\/plugins\/a\/index\.ts.*nested\/plugins\/b\/index\.ts/);
  });

  it('emits preset routing and the default preset switch', () => {
    const defaults = createDirectoryRegistration(discovery(), 'style-id');
    expect(defaults.code).toContain('const __rhmInstallDefaultPreset = true;');
    expect(defaults.code).toContain('const __rhmPresetProtocol = "rhemlet-react-preset/v1";');
    expect(defaults.code).toContain('const presets = __rhmInstallDefaultPreset ? ["default"] : [];');
    expect(defaults.code).toContain('presets.push({ ...preset, resources: [...(preset.resources ?? []), ...entry.resources] });');
    expect(defaults.code).toContain('createReactHost({ packages, themes, notices, presets, resources, fonts: undefined })');

    const bare = createDirectoryRegistration(discovery(), 'style-id', { defaultPreset: false, fonts: { display: 'Georgia' } });
    expect(bare.code).toContain('const __rhmInstallDefaultPreset = false;');
    expect(bare.code).toContain('fonts: {"display":"Georgia"}');
    expect(bare.code).not.toContain('const __rhmReadPackage');
  });

  it('merges discovered assets without replacing collector assets', () => {
    const collector = { path: 'theme/existing.css', digest: 'keep', bytes: 1, mime: 'text/css' };
    const bundle = { assets: [collector], manifest: { inlinedAssets: [collector] } } as never;
    const merged = mergeDiscoveredAssets(bundle, [
      { path: 'theme/paper/font.woff2', digest: 'abc', bytes: 12, mime: 'font/woff2' },
      { ...collector },
    ]);
    expect(merged.assets.map((asset) => asset.path)).toEqual(['theme/existing.css', 'theme/paper/font.woff2']);
    expect(merged.assets[0].digest).toBe('keep');
    expect(merged.manifest.inlinedAssets).toBe(merged.assets);
    expect((bundle as { assets: unknown[] }).assets).toHaveLength(1);
    expect(() => mergeDiscoveredAssets(bundle, [{ ...collector, digest: 'conflict' }])).toThrow(/conflicting contents/);
  });
});
