import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import postcss from 'postcss';
import { localComponentConfigKey } from './src/assemblies/default-config';
import { sdkChunkGroups } from './scripts/sdk-chunks';
import { bundleAuthorWorker } from './scripts/bundle-author-worker';
import { packVisualStyles } from './scripts/pack-visual-styles';
import { packComponentEntries, packedComponentInputs } from './scripts/pack-component-entries';

const pluginEntries = Object.fromEntries(
  ['standard', 'forms', 'network', 'navigation', 'data', 'chart', 'plot', 'diagram', 'gallery'].map((name) => [
    `rhemlet-plugin-${name}`, fileURLToPath(new URL(`./src/components/plugins/${name}.ts`, import.meta.url)),
  ]),
);
const reactPackEntries = Object.fromEntries(['controls', 'layout', 'data', 'visuals'].map(name => [
  `rhemlet-react-pack-${name}`, fileURLToPath(new URL(`./src/components/packs/${name}.ts`, import.meta.url)),
]));

const compilerWasm = readFileSync(new URL('./compiler-v3/prebuilt.wasm', import.meta.url));
const layerBootstrapPath = fileURLToPath(new URL('./src/themes/layers.css', import.meta.url));

function resolveCssImport(specifier: string, fromFile: string): string {
  if (specifier.startsWith('.')) return resolve(dirname(fromFile), specifier);
  return fileURLToPath(import.meta.resolve(specifier));
}

function inlineCssFile(file: string, emittedFonts: Map<string, Buffer>, seenLayers: { done: boolean }): postcss.Root {
  const source = readFileSync(file, 'utf8');
  const root = postcss.parse(source, { from: file });
  const isKatex = file.replaceAll('\\', '/').endsWith('/katex/dist/katex.min.css');
  if (isKatex) {
    root.walkAtRules('font-face', rule => {
      rule.walkDecls('font-display', decl => { decl.value = 'swap'; });
      rule.walkDecls('src', decl => {
        const woff2 = /url\(["']?(fonts\/[^"')]+\.woff2)["']?\)\s*format\(["']?woff2["']?\)/.exec(decl.value);
        if (!woff2) return;
        const rel = woff2[1];
        const fontFile = resolve(dirname(file), rel);
        if (!emittedFonts.has(rel)) emittedFonts.set(rel, readFileSync(fontFile));
        decl.value = `url(./${rel}) format("woff2")`;
      });
    });
  }
  const nodes: postcss.ChildNode[] = [];
  for (const node of root.nodes) {
    if (node.type === 'atrule' && node.name === 'import') {
      const match = /^['"]([^'"]+)['"](?:\s+layer\(([^)]+)\))?/.exec(node.params.trim());
      if (match) {
        const target = resolveCssImport(match[1], file);
        const layer = match[2]?.trim();
        if (target === layerBootstrapPath) {
          if (seenLayers.done) continue;
          seenLayers.done = true;
        }
        const child = inlineCssFile(target, emittedFonts, seenLayers);
        if (layer) {
          const wrapped = postcss.atRule({ name: 'layer', params: layer });
          wrapped.append(child.nodes);
          nodes.push(wrapped);
        } else {
          nodes.push(...child.nodes);
        }
        continue;
      }
    }
    nodes.push(node);
  }
  const result = postcss.root();
  result.append(nodes);
  return result;
}

function buildSplitStyles(): { css: Record<string, string>; fonts: Map<string, Buffer> } {
  const fonts = new Map<string, Buffer>();
  const css: Record<string, string> = {};
  for (const name of ['core', 'math', 'visuals']) {
    const entry = fileURLToPath(new URL(`./src/styles/${name}.css`, import.meta.url));
    const root = inlineCssFile(entry, fonts, { done: false });
    root.walkComments(comment => { comment.remove(); });
    css[`rhemlet-${name}.css`] = root.toString();
  }
  return { css, fonts };
}

export default defineConfig({
  define: {
    __RHM_V3_WASM__: JSON.stringify(compilerWasm.toString('base64')),
    __RHM_V3_INTEGRITY__: JSON.stringify('sha256-' + createHash('sha256').update(compilerWasm).digest('base64')),
  },
  plugins: [bundleAuthorWorker(), packVisualStyles(), packComponentEntries(), {
    name: 'default-component-key',
    config(config) {
      if (config.build?.watch) return;
      return { define: { __RHM_DEFAULT_COMPONENT_KEY__: JSON.stringify(localComponentConfigKey()) } };
    },
  }, {
    name: 'optional-print-css',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'rhemlet-compiler-v3.wasm', source: compilerWasm });
      this.emitFile({ type: 'asset', fileName: 'rhemlet-print.css', source: readFileSync(new URL('./src/print.css', import.meta.url), 'utf8') });
      const split = buildSplitStyles();
      for (const [fileName, source] of Object.entries(split.css)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
      for (const [rel, source] of split.fonts) {
        this.emitFile({ type: 'asset', fileName: rel, source });
      }
    },
  }],
  // This dependency's browser entry touches document at import time; its default entry is universal.
  resolve: { alias: { 'decode-named-character-reference': fileURLToPath(import.meta.resolve('decode-named-character-reference')) } },
  build: {
    outDir: 'dist-library',
    lib: {
      entry: {
        'rhemlet-lite-worker': fileURLToPath(new URL('./src/lite-worker.ts', import.meta.url)),
        'rhemlet-lite-server': fileURLToPath(new URL('./src/lite-server.ts', import.meta.url)),
        'rhemlet-lite-standalone': fileURLToPath(new URL('./src/standalone/host.tsx', import.meta.url)),
        'rhemlet-lite-compiler': fileURLToPath(new URL('./src/lite-compiler.ts', import.meta.url)),
        ...Object.fromEntries(['math', 'highlight', 'html', 'gfm', 'planner', 'compiler-v3', 'compiler-v3-external']
          .map(name => ['rhemlet-plugin-' + name, fileURLToPath(new URL('./src/plugins/' + name + '.ts', import.meta.url))])),
        'rhemlet-lite': fileURLToPath(new URL('./src/lite.tsx', import.meta.url)),
        'rhemlet': fileURLToPath(new URL('./src/index.ts', import.meta.url)),
        'rhemlet-observability': fileURLToPath(new URL('./src/observability.ts', import.meta.url)),
        'rhemlet-worker-pool': fileURLToPath(new URL('./src/local/transport/worker-pool.ts', import.meta.url)),
        'rhemlet-prepared-view': fileURLToPath(new URL('./src/react/prepared.tsx', import.meta.url)),
        'rhemlet-worker-render': fileURLToPath(new URL('./src/react/worker-render.ts', import.meta.url)),
        'rhemlet-react': fileURLToPath(new URL('./src/react/library.ts', import.meta.url)),
        'rhemlet-react-runtime': fileURLToPath(new URL('./src/react/runtime/index.ts', import.meta.url)),
        'rhemlet-runtime': fileURLToPath(new URL('./src/runtime-services/index.ts', import.meta.url)),
        'rhemlet-runtime-browser': fileURLToPath(new URL('./src/runtime-services/browser/index.ts', import.meta.url)),
        'rhemlet-code-highlights': fileURLToPath(new URL('./src/react/rendering/code/code-preparation.ts', import.meta.url)),
        'rhemlet-react-unstyled': fileURLToPath(new URL('./src/react/index.ts', import.meta.url)),
        'rhemlet-react-minimal': fileURLToPath(new URL('./src/react/minimal.tsx', import.meta.url)),
        'rhemlet-react-packed': fileURLToPath(new URL('./src/react/packed.tsx', import.meta.url)),
        'rhemlet-authoring': fileURLToPath(new URL('./src/authoring/index.ts', import.meta.url)),
        'rhemlet-sdk': fileURLToPath(new URL('./src/sdk/index.ts', import.meta.url)),
        'rhemlet-contracts': fileURLToPath(new URL('./src/contracts/index.ts', import.meta.url)),
        'rhemlet-testing': fileURLToPath(new URL('./src/testing/index.ts', import.meta.url)),
        'rhemlet-testing-react': fileURLToPath(new URL('./src/testing/react.tsx', import.meta.url)),
        'rhemlet-testing-browser': fileURLToPath(new URL('./src/testing/browser.ts', import.meta.url)),
        'rhemlet-default-preset': fileURLToPath(new URL('./src/presets/default.ts', import.meta.url)),
        'rhemlet-default-packs': fileURLToPath(new URL('./src/presets/packs.ts', import.meta.url)),
        'rhemlet-minimal-preset': fileURLToPath(new URL('./src/presets/minimal.ts', import.meta.url)),
        'rhemlet-minimal-react-preset': fileURLToPath(new URL('./src/components/minimal-preset.ts', import.meta.url)),
        ...pluginEntries,
        ...reactPackEntries,
        ...packedComponentInputs,
        'rhemlet-export': fileURLToPath(new URL('./src/export/index.ts', import.meta.url)),
        'rhemlet-react-server': fileURLToPath(new URL('./src/react/server.tsx', import.meta.url)),
        'rhemlet-react-static': fileURLToPath(new URL('./src/react/rendering/document/LocalStaticDocumentView.tsx', import.meta.url)),
        'rhemlet-react-static-server': fileURLToPath(new URL('./src/react/static-server.tsx', import.meta.url)),
        'rhemlet-standalone-host': fileURLToPath(new URL('./src/standalone/library.ts', import.meta.url)),
        'rhemlet-standalone-configured': fileURLToPath(new URL('./src/standalone/standard-host.ts', import.meta.url)),
        'rhemlet-compiler': fileURLToPath(new URL('./src/compiler/index.ts', import.meta.url)),
        'rhemlet-compiler-standard': fileURLToPath(new URL('./src/compiler/standard.ts', import.meta.url)),
        'rhemlet-compiler-session': fileURLToPath(new URL('./src/compiler/session.ts', import.meta.url)),
        'rhemlet-compiler-v2': fileURLToPath(new URL('./src/compiler/v2.ts', import.meta.url)),
        'rhemlet-worker-client': fileURLToPath(new URL('./src/worker-client.ts', import.meta.url)),
        'rhemlet-compiler-v3': fileURLToPath(new URL('./src/compiler/v3.ts', import.meta.url)),
        'rhemlet-compiler-v3-external': fileURLToPath(new URL('./src/compiler/v3-external.ts', import.meta.url)),
        'rhemlet-scan': fileURLToPath(new URL('./src/scan/index.ts', import.meta.url)),
      },
      formats: ['es'], fileName: (_format, name) => `${name}.js`, cssFileName: 'rhemlet',
    },
    rolldownOptions: {
      // Mafs imports KaTeX for its unused LaTeX component. Keep the typesetter
      // only where its exports are consumed. The mhchem registration still runs.
      treeshake: {
        moduleSideEffects: id => id.replaceAll('\\', '/').endsWith('/katex/dist/katex.mjs') ? false : undefined,
      },
      output: { codeSplitting: { groups: sdkChunkGroups } },
      external: ['react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react/jsx-runtime'],
    },
  },
});
