import { readFileSync } from 'node:fs';

/** Node-only build-time manifest for files hosts embed in exported HTML. */
export const EXPORT_ASSETS_PROTOCOL = 'rhemlet-export-assets/v1';

export type ExportAssetId = 'base-css' | 'print-css' | 'notices' | 'package-json' | 'runtime' | 'simplify-runtime' | 'core-css' | 'offline-math-css' | 'adaptive-notices';

export interface ExportAssetEntry {
  readonly id: ExportAssetId;
  readonly specifier: string;
  readonly description: string;
}

export interface ExportAssetsManifest {
  readonly protocol: typeof EXPORT_ASSETS_PROTOCOL;
  readonly assets: readonly ExportAssetEntry[];
}

const ASSETS: readonly ExportAssetEntry[] = Object.freeze([
  ['base-css', '@rhemlet/engine/styles.css', 'Document stylesheet used by exported HTML and standalone pages.'],
  ['print-css', '@rhemlet/engine/print.css', 'Print stylesheet appended after the base stylesheet.'],
  ['notices', '@rhemlet/engine/notices', 'Third-party license notices embedded in exported HTML.'],
  ['package-json', '@rhemlet/engine/package.json', 'Installed package metadata; exports record its version as the generator version.'],
  ['runtime', '@rhemlet/engine/assets/standalone.js', 'Standalone browser runtime embedded in interactive exports.'],
  ['simplify-runtime', '@rhemlet/engine/assets/standalone-simplify.js', 'Interactive offline playback for supported basic documents.'],
  ['adaptive-notices', '@rhemlet/engine/assets/adaptive-notices.json', 'Complete third-party notices for the retained reader, basic runtime, and math resources.'],
  ['offline-math-css', '@rhemlet/engine/assets/offline-math.css', 'KaTeX CSS with offline WOFF2 fonts.'],
  ['core-css', '@rhemlet/engine/styles/core.css', 'Core document styles without KaTeX fonts and heavy visual packs.'],
].map(([id, specifier, description]) => Object.freeze({ id: id as ExportAssetId, specifier, description })));

const MANIFEST: ExportAssetsManifest = Object.freeze({ protocol: EXPORT_ASSETS_PROTOCOL, assets: ASSETS });

/** The frozen manifest. Identical object on every call. */
export const listExportAssets = (): ExportAssetsManifest => MANIFEST;

function entryFor(id: ExportAssetId): ExportAssetEntry {
  const entry = ASSETS.find((asset) => asset.id === id);
  if (!entry) {
    throw new TypeError(`Unknown rhemlet export asset: ${String(id)}. Known ids: ${ASSETS.map((asset) => asset.id).join(', ')}.`);
  }
  return entry;
}

/** File URL of an asset, resolved through the installed package exports. */
export const resolveExportAsset = (id: ExportAssetId): URL => new URL(import.meta.resolve(entryFor(id).specifier));

/** UTF-8 contents of an asset. */
export const readExportAsset = (id: ExportAssetId): string => readFileSync(resolveExportAsset(id), 'utf8');
