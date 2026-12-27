import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { KATEX_CDN } from './src/export/cdn-styles';
import { fileURLToPath } from 'node:url';
import { localComponentConfigKey } from './src/assemblies/default-config';
import { buildAdaptiveNotices } from './scripts/build-export-notices';
import { bundleAuthorWorker } from './scripts/bundle-author-worker';

/** Only this audited, precompiled-only profile omits the author VM. */
function simplifyProfile(): Plugin {
  const disabled = '\0rhemlet:simplify/no-author-worker';
  return {
    name: 'rhemlet-simplify-export', enforce: 'pre',
    resolveId(source, importer) {
      if (source.endsWith('/author-script.worker?worker&inline') && importer?.replaceAll('\\', '/').endsWith('/use-author-script.ts')) return disabled;
    },
    load(id) {
      if (id === disabled) return 'export default class { constructor() { throw new Error("Author code requires the full Rhemlet runtime."); } }';
    },
    generateBundle(_options, bundle) {
      const dir = dirname(fileURLToPath(import.meta.resolve('katex/package.json')));
      const source = readFileSync(join(dir, 'dist/katex.min.css'));
      if ('sha384-' + createHash('sha384').update(source).digest('base64') !== KATEX_CDN.integrity) this.error('Review and update the immutable KaTeX CDN pin.');
      // Preserve the exact release stylesheet; replace only font source lists with their offline WOFF2 data.
      const body = source.toString('utf8').replace(/src:url\(fonts\/(KaTeX_[A-Za-z0-9_-]+\.woff2)\) format\("woff2"\)[^}]*?(?=;|})/g,
        (_match, file: string) => `src:url(data:font/woff2;base64,${readFileSync(join(dir, 'dist/fonts', file)).toString('base64')}) format("woff2")`);
      if (/url\((?!data:)/i.test(body) || !body.includes('data:font/woff2')) this.error('Unexpected external resource in the offline KaTeX stylesheet.');
      this.emitFile({ type: 'asset', fileName: 'rhemlet-offline-math.css', source: '@layer rhm.reset{' + body + '}' });
      const ids = Object.values(bundle).flatMap(entry => entry.type === 'chunk' ? Object.entries(entry.modules).filter(([, mod]) => mod.renderedLength > 0).map(([id]) => id) : []);
      this.emitFile({ type: 'asset', fileName: 'rhemlet-adaptive-notices.json', source: JSON.stringify(buildAdaptiveNotices(ids)) });
      const forbidden = /\/(?:node_modules\/(?:elkjs|katex|mafs|lowlight|highlight\.js|quickjs-emscripten-core|@jitl\/quickjs[^/]*)\/|src\/compiler\/frontends\/wasm\/)/;
      for (const entry of Object.values(bundle)) if (entry.type === 'chunk') {
        for (const [id, module] of Object.entries(entry.modules)) if (module.renderedLength && forbidden.test(id.replaceAll('\\', '/'))) {
          this.error(`Simplify unexpectedly embeds an optional dependency: ${id}`);
        }
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const simple = mode === 'simplify';
  const base = simple ? 'rhemlet-standalone-simplify' : 'rhemlet-standalone';
  return {
    plugins: [simple ? simplifyProfile() : bundleAuthorWorker()],
    // This dependency's browser entry touches document at import time; its default entry is universal.
    resolve: { alias: { 'decode-named-character-reference': fileURLToPath(import.meta.resolve('decode-named-character-reference')) } },
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      __RHM_V3_WASM__: JSON.stringify(simple ? '' : readFileSync(new URL('./compiler-v3/prebuilt.wasm', import.meta.url)).toString('base64')),
      __RHM_DEFAULT_COMPONENT_KEY__: JSON.stringify(localComponentConfigKey()),
    },
    build: {
      outDir: 'dist-standalone', emptyOutDir: !simple, target: 'es2022', minify: true, cssCodeSplit: false, sourcemap: false,
      lib: {
        entry: fileURLToPath(new URL(simple ? './src/standalone/simplify.tsx' : './src/standalone/index.tsx', import.meta.url)),
        name: 'Rhemlet', formats: ['iife'], fileName: () => base + '.js', cssFileName: base,
      },
    },
  };
});
