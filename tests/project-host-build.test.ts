import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { build as viteBuild } from 'vite';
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

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DISCOUNT_EXAMPLE = join(REPO_ROOT, 'examples', 'p4-discount-selector');
const SCI_FI_THEME = resolve(REPO_ROOT, '..', 'RMD-Market', 'theme', 'sci-fi');

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'rmd-project-host-test-')));
});

afterAll(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function createWebviewModules() {
  return {
    react,
    'react/jsx-runtime': reactJsxRuntime,
    'react-dom': reactDom,
    'react-dom/client': reactDomClient,
    'reactive-md': rmdCore,
    'reactive-md/react': rmdReact,
    'reactive-md/react/runtime': rmdReactRuntime,
    'reactive-md/sdk': rmdSdk,
    'reactive-md/contracts': rmdContracts,
  };
}

function executeWebviewBundle(script: string): {
  host: { config: { registry: readonly { name: string }[]; themes: readonly { name: string }[] }; css: string };
  css: string;
} {
  const received: unknown[] = [];
  const globals = globalThis as Record<string, unknown>;
  const previousModules = globals.__RMD_WEBVIEW_MODULES__;
  const previousCallback = globals.__RMD_ON_PROJECT_HOST__;
  const previousHost = globals.__RMD_PROJECT_HOST__;
  globals.__RMD_WEBVIEW_MODULES__ = createWebviewModules();
  globals.__RMD_ON_PROJECT_HOST__ = (payload: unknown) => received.push(payload);
  delete globals.__RMD_PROJECT_HOST__;
  try {
    vm.runInThisContext(script, { filename: 'webview-host.js' });
    expect(received).toHaveLength(1);
    expect(globals.__RMD_PROJECT_HOST__).toBe(received[0]);
    return received[0] as ReturnType<typeof executeWebviewBundle>;
  } finally {
    if (previousModules === undefined) delete globals.__RMD_WEBVIEW_MODULES__;
    else globals.__RMD_WEBVIEW_MODULES__ = previousModules;
    if (previousCallback === undefined) delete globals.__RMD_ON_PROJECT_HOST__;
    else globals.__RMD_ON_PROJECT_HOST__ = previousCallback;
    if (previousHost === undefined) delete globals.__RMD_PROJECT_HOST__;
    else globals.__RMD_PROJECT_HOST__ = previousHost;
  }
}

describe('discoverLocalProjectExtensions & buildLocalProjectHost', () => {
  it('rejects path traversal and remote URLs for manual extensions', async () => {
    const root = join(tempRoot, 'reject-test');
    await mkdir(root, { recursive: true });
    await expect(buildLocalProjectHost({
      projectRoot: root,
      extensions: '../outside.ts',
    })).rejects.toThrow(/relative path/);
    await expect(buildLocalProjectHost({
      projectRoot: root,
      extensions: 'https://example.com/extensions.ts',
    })).rejects.toThrow(/relative path/);
    await expect(buildLocalProjectHost({
      projectRoot: root,
      extensions: './extensions.ts',
      themeDir: 'theme',
    } as never)).rejects.toThrow(/cannot mix/);
  });

  it('builds directory mode with p4-discount-selector plugin and sci-fi theme without polluting projectRoot', async () => {
    const root = join(tempRoot, 'directory-project');
    await mkdir(join(root, 'plugin', 'discount-selector'), { recursive: true });
    await cp(
      join(DISCOUNT_EXAMPLE, 'src'),
      join(root, 'plugin', 'discount-selector', 'src'),
      { recursive: true },
    );
    await writeFile(
      join(root, 'plugin', 'discount-selector', 'index.ts'),
      "export { reactPreset as default } from './src/react';\n",
      'utf8',
    );
    const hasSciFi = existsSync(SCI_FI_THEME);
    if (hasSciFi) {
      await mkdir(join(root, 'theme', 'sci-fi'), { recursive: true });
      await cp(SCI_FI_THEME, join(root, 'theme', 'sci-fi'), { recursive: true });
    } else {
      await mkdir(join(root, 'theme', 'paper'), { recursive: true });
      await writeFile(join(root, 'theme', 'paper', 'theme.css'), '[data-rmd-theme="paper"]{--rmd-ink:#111}', 'utf8');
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

    // projectRoot stays clean; temp subdir inside cacheDir is cleaned up.
    expect((await readdir(root)).sort()).toEqual(beforeEntries);
    expect(await readdir(cacheDir)).toEqual([]);

    expect(built.mode).toBe('directories');
    expect(built.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(built.host.config.themes.some((item) => item.name === (hasSciFi ? 'sci-fi' : 'paper'))).toBe(true);
    expect(built.watchFiles.some((file) => file.endsWith('/plugin/discount-selector/index.ts'))).toBe(true);
    expect(built.watchFiles.some((file) => file.endsWith('/plugin/discount-selector/src/react.tsx'))).toBe(true);
    expect(built.standaloneBundle || built.standaloneDiagnostics?.length).toBeTruthy();

    expect(built.webviewBundle).toBeDefined();
    expect(built.webviewBundle).toContain('__RMD_WEBVIEW_MODULES__');
    const webviewPayload = executeWebviewBundle(built.webviewBundle!);
    expect(webviewPayload.host.config.registry.some((item) => item.name === 'discount-selector')).toBe(true);
    expect(webviewPayload.host.config.themes.some((item) => item.name === (hasSciFi ? 'sci-fi' : 'paper'))).toBe(true);
  }, 60_000);

  it('supports manual extensions entry mode with webviewBundle and standaloneBundle', async () => {
    const root = join(tempRoot, 'manual-project');
    await mkdir(join(root, 'src'), { recursive: true });
    await cp(join(DISCOUNT_EXAMPLE, 'src'), join(root, 'src'), { recursive: true });
    await writeFile(
      join(root, 'extensions.ts'),
      [
        "import { createReactHost } from 'reactive-md/react';",
        "import { reactPreset } from './src/react';",
        "export const host = createReactHost({ presets: ['default', reactPreset] });",
        '',
      ].join('\n'),
      'utf8',
    );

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
    const root = join(tempRoot, 'injected-project');
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, 'extensions.ts'),
      [
        "import { createReactHost } from 'reactive-md/react';",
        "export const host = createReactHost({ presets: ['default'] });",
        '',
      ].join('\n'),
      'utf8',
    );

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
        if (specifier === 'reactive-md/react') {
          return join(REPO_ROOT, 'dist-library', 'reactive-md-react.js');
        }
        if (specifier === 'react' || specifier.startsWith('react/')) {
          return req.resolve(specifier);
        }
        return null;
      },
    });

    expect(viteFactoryCalls).toBe(1);
    expect(resolvedSpecifiers).toContain('reactive-md/react');
    expect(built.host).toBeDefined();
    expect(built.standaloneBundle || built.standaloneDiagnostics?.length).toBeTruthy();
  }, 60_000);
});
