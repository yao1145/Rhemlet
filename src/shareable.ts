import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { OFFLINE_IR_PIN, sealOfflineIr } from './precompiled';
import { compileLocal } from './local/compilation/compiler';
import { readLocalCompileOptions } from './assemblies/default-options';
import { portableCompileOptions } from './local/configuration/portable-options';
import { compatibleDocumentExpressions } from './export/document-expressions';
import { getLocalComponentRegistry } from './assemblies/default-registry';
import type { LocalExtensionRequirements } from './sdk/types';
import { validateLocalExtensionRequirements } from './export/requirements';
import { validateLocalRestorationRequirements, type LocalRestorationRequirements } from './export/restoration';
import type { LocalStyleResource } from './sdk/theme';
import { sha256Utf16 } from './contracts/sha256-utf16';
import { createLocalRuntime } from './local/runtime/runtime';
import { resolveStateBaseline, type LocalStateBaselineOutcome } from './local/runtime/state-baseline';
export type { LocalStateBaselineOutcome, LocalStateBaselineResult } from './local/runtime/state-baseline';
import {
  localSourceDigest,
  parseLocalMacroState,
  type LocalMacroStateFile,
  type LocalStateFile,
  type LocalStateGenerator,
} from './local/runtime/state';
import type { LocalCompileOptions, LocalCompileResult, LocalDocument, LocalHtmlPolicy } from './local/types';
import { parseLocalComponentStateDocument, type LocalComponentStateDocument } from './runtime-services/component-state';
import { normalizeDocumentId } from './runtime-services/identity';
import { compressStandaloneRuntime } from './export/compact-runtime';
import { renderLocalMathDisplay } from './local/evaluation/math/display';
import { walkLocalNodes } from './local/source/source-context';
import { CORE_STYLE_CDN, KATEX_CDN, hasPublishedCoreStyles, type ExportStylesheet } from './export/cdn-styles';
import { staticMathKey, STATIC_MATH_SLOT, inspectShareableExport, ShareableFullRuntimeRequiredError,
  type ShareableProfileSelection, type ShareableRuntimeProfile, type SimplifyExportAssets } from './export/simplify-profile';
export { inspectShareableExport, ShareableFullRuntimeRequiredError } from './export/simplify-profile';
export type { ShareableProfileSelection, ShareableRuntimeProfile, SimplifyExportAssets } from './export/simplify-profile';

/** Version of the single-file HTML envelope, not of the document syntax. */
export const SHAREABLE_HTML_FORMAT = 'rhemlet-html/v1' as const;
export const SHAREABLE_HTML_FORMAT_V2 = 'rhemlet-html/v2' as const;

export type ShareableHtmlMode = 'interactive' | 'static';
export type ShareableAssetMode = 'inline' | 'omit';

export interface ShareableMountPayload {
  version: 1 | 2;
  precompiled?: string;
  sourceSemantics?: 'mixed-rmd-v1';
  target: string;
  source: string;
  state: LocalStateFile;
  macroState?: LocalMacroStateFile;
  locale: 'en' | 'zh';
  colorScheme: 'light' | 'dark' | 'auto';
  hydrate: boolean;
  compileOptions?: LocalCompileOptions;
  extensions?: LocalExtensionRequirements;
  restoration?: LocalRestorationRequirements;
  resources?: readonly LocalStyleResource[];
  images?: Readonly<Record<string, string>>;
  documentId?: string;
  randomSeed?: number;
  componentState?: LocalComponentStateDocument;
}

export interface ShareableHtmlOptions {
  title: string;
  source: string;
  state: LocalStateFile;
  macroState?: LocalMacroStateFile;
  staticMarkup: string;
  css: string;
  mode?: ShareableHtmlMode;
  runtimeScript?: string;
  /** Compress large inline runtimes by default; plain preserves a directly inspectable script. */
  runtimeEncoding?: 'gzip' | 'plain';
  /** Full (default), or use the smaller first-party offline profile when the entire document is supported. */
  profile?: ShareableRuntimeProfile;
  simplifyAssets?: SimplifyExportAssets;
  onProfileResolved?: (selection: ShareableProfileSelection) => void;
  compiled?: Extract<LocalCompileResult, { ok: true }>;
  locale?: 'en' | 'zh';
  colorScheme?: 'light' | 'dark' | 'auto';
  generator?: LocalStateGenerator;
  assets?: ShareableAssetMode;
  imageCount?: number;
  images?: Readonly<Record<string, string>>;
  documentId?: string;
  randomSeed?: number;
  componentState?: LocalComponentStateDocument;
  notices?: string;
  targetId?: string;
  compileOptions?: LocalCompileOptions;
  extensions?: LocalExtensionRequirements;
  restoration?: LocalRestorationRequirements;
  resources?: readonly LocalStyleResource[];
}

const TARGET_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const LANG_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_TEXT = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_EMBEDDED_IMAGES = 64;
const MAX_EMBEDDED_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_KEY_LENGTH = 4096;

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const SCRIPT_JSON_ESCAPES: Readonly<Record<string, string>> = {
  '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029',
};

const escapeHtml = (value: string, attribute = false): string =>
  value.replace(attribute ? /[&<>"']/g : /[&<>]/g, (ch) => HTML_ESCAPES[ch]);

const escapeStyle = (css: string): string => css.replace(/<\/style/gi, '<\\/style');
const escapeMeta = (value: string): string => escapeHtml(value, true);

/** Escape JavaScript source for an inline `<script>` element. */
export const escapeInlineScript = (script: string): string =>
  script
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\u0021--')
    .replace(/<script/gi, '<\\u0073cript');

/** Escape JSON so it cannot terminate its script element or form HTML text. */
export function serializeForScript(value: unknown): string {
  const json = JSON.stringify(value);
  if (typeof json !== 'string') throw new TypeError('Cannot serialize a non-JSON value for an inline script.');
  return json.replace(/[<>&\u2028\u2029]/g, (ch) => SCRIPT_JSON_ESCAPES[ch]);
}

function normalizeCompileOptions(input: LocalCompileOptions | undefined): LocalCompileOptions | undefined {
  try { return portableCompileOptions(input); }
  catch (error) {
    throw new TypeError(`createShareableHtml received invalid compileOptions: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function envelopePolicy(interactive: boolean, policy: LocalHtmlPolicy, links: readonly ExportStylesheet[] = []): string {
  const frame = policy.enableExtendedHtml ? 'frame-src about: data: blob:' : "frame-src 'none'";
  const script = interactive
    ? `script-src 'unsafe-inline'${policy.enableJavaScript ? " 'wasm-unsafe-eval'" : ''}`
    : "script-src 'none'";
  const workers = interactive && policy.enableJavaScript ? 'worker-src blob:' : "worker-src 'none'";
  const network = interactive ? "connect-src 'none'; media-src 'none'; " : '';
  const styles = links.map(link => ' ' + link.url).join('');
  const fonts = links.includes(KATEX_CDN) ? ' ' + KATEX_CDN.fonts : '';
  return `default-src 'none'; img-src data:; style-src 'unsafe-inline'${styles}; ${script}; font-src data:${fonts}; ${network}object-src 'none'; ${frame}; ${workers}; base-uri 'none'; form-action 'none'`;
}

function checkSnapshotCapabilities(markup: string, policy: LocalHtmlPolicy): void {
  if ((policy.enableCss && policy.enableExtendedHtml) || !/data-(?:rhm-(?:snapshot|author)-css|extended-html)/i.test(markup)) return;
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(markup).childNodes];
  while (pending.length) {
    const node = pending.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    for (const { name, value } of node.attrs) {
      if (!policy.enableCss && (name === 'data-rhm-snapshot-css' || (node.tagName === 'style' && name === 'data-rhm-author-css'))) {
        throw new TypeError('Render staticMarkup with author CSS disabled before exporting with enableCss: false.');
      }
      if (!policy.enableExtendedHtml && name === 'data-extended-html' && (value === 'direct' || value === 'sandbox')) {
        throw new TypeError('Render staticMarkup with Extended HTML disabled before exporting with enableExtendedHtml: false.');
      }
    }
    pending.push(...node.childNodes);
  }
}

function embeddedImages(images: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (images === undefined) return undefined;
  if (!images || typeof images !== 'object' || Array.isArray(images)) {
    throw new TypeError('images must be an object mapping relative URLs to data: image URLs.');
  }
  const entries = Object.entries(images);
  if (entries.length > MAX_EMBEDDED_IMAGES) throw new RangeError(`images cannot contain more than ${MAX_EMBEDDED_IMAGES} entries.`);
  let total = 0;
  for (const [key, value] of entries) {
    if (!key || key.length > MAX_IMAGE_KEY_LENGTH || CONTROL_TEXT.test(key) || key === '__proto__') {
      throw new TypeError('Every image key must be a bounded, control-free URL.');
    }
    if (typeof value !== 'string' || !DATA_IMAGE.test(value)) {
      throw new TypeError(`The image map for "${key}" must contain a base64 PNG, JPEG, GIF or WebP data URL.`);
    }
    total += value.length;
    if (total > MAX_EMBEDDED_IMAGE_BYTES) throw new RangeError('The embedded image map exceeds the 40 MiB budget.');
  }
  return Object.fromEntries(entries);
}

export const resolveLocalStateBaseline = (
  document: LocalDocument,
  state: LocalStateFile,
  macroState?: unknown,
): LocalStateBaselineOutcome => resolveStateBaseline(createLocalRuntime, document, state, macroState);

const EXPORT_SHELL_CSS = `
:root { color-scheme: light; background: #f5f7fb; }
html, body { margin: 0; }
body.rhemlet-export {
  min-height: 100vh;
  padding: clamp(16px, 4vw, 48px);
  background: #f5f7fb;
  color: #17233d;
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
}
.rhemlet-export-root { max-width: 840px; margin: 0 auto; }
.rhemlet-export-root .md-document { background-color: transparent; }
@media screen {
  :root:has(.rhemlet-export-root .md-document[data-color-scheme="dark"]),
  body.rhemlet-export:has(.md-document[data-color-scheme="dark"]) {
    color-scheme: dark;
    background: #141517;
    color: #f5f7fb;
  }
}
@media print {
  :root, html, body.rhemlet-export { background: #fff !important; }
  body.rhemlet-export { min-height: 0; padding: 0 !important; }
  .rhemlet-export-root { max-width: none !important; margin: 0 !important; }
}
`;

/** Build the deterministic single-file HTML envelope. */
export function createShareableHtml(options: ShareableHtmlOptions): string {
  const compileOptions = normalizeCompileOptions(options.compileOptions);
  const supplied = options.compiled;
  const declarations = compileOptions?.documentExpressionsV2 ?? compileOptions?.documentExpressions;
  const projection = supplied ?? (declarations && compileLocal(options.source, compileOptions));
  if (declarations || (supplied?.ok && (supplied.document.documentExpressions || supplied.document.documentExpressionsV2))) {
    if (!projection?.ok || projection.document.source !== options.source
      || !compatibleDocumentExpressions(projection.document, declarations, getLocalComponentRegistry(compileOptions?.config))) {
      throw new TypeError('Document expressions require a matching compiled source, declaration contract and dependencies.');
    }
  }
  const targetId = options.targetId ?? 'rhemlet-document';
  if (!TARGET_ID.test(targetId)) {
    throw new TypeError('targetId must start with a letter and contain only letters, digits, underscores or hyphens.');
  }
  const mode: ShareableHtmlMode = options.mode === 'static' ? 'static' : 'interactive';
  const interactive = mode === 'interactive';
  if (!options.staticMarkup.trim()) throw new TypeError('createShareableHtml requires rendered document markup.');
  if (!options.css.trim()) throw new TypeError('createShareableHtml requires the document stylesheet.');
  if (options.state.sourceDigest !== localSourceDigest(options.source)) {
    throw new Error('The state file does not belong to the exported source.');
  }

  let macroState: LocalMacroStateFile | undefined;
  if (interactive && options.macroState !== undefined) {
    const parsed = parseLocalMacroState(options.macroState);
    if (!parsed.ok) throw new TypeError(parsed.diagnostics.map((item) => item.message).join(' '));
    if (parsed.file.sourceDigest !== sha256Utf16(options.source)) {
      throw new TypeError('The macro state belongs to a different source.');
    }
    macroState = parsed.file;
  }

  const extensionErrors = [
    ...validateLocalExtensionRequirements(options.extensions, compileOptions?.config),
    ...validateLocalRestorationRequirements(options.restoration, {
      config: compileOptions?.config, source: options.source, resources: options.resources,
    }),
  ];
  if (extensionErrors.length) throw new TypeError(extensionErrors.map((item) => item.message).join(' '));

  const optionCheck = readLocalCompileOptions(compileOptions);
  if (!optionCheck.ok) throw new TypeError(`createShareableHtml received invalid compileOptions: ${optionCheck.message}`);
  checkSnapshotCapabilities(options.staticMarkup, optionCheck.html);

  const documentId = options.documentId === undefined ? undefined : normalizeDocumentId(options.documentId);
  if (options.documentId !== undefined && documentId === undefined) {
    throw new TypeError('createShareableHtml received an invalid documentId.');
  }
  if (options.randomSeed !== undefined
    && (!Number.isInteger(options.randomSeed) || options.randomSeed < 0 || options.randomSeed > 0xffffffff)) {
    throw new TypeError('createShareableHtml received an invalid randomSeed; expected a 32-bit unsigned integer.');
  }

  let componentState: LocalComponentStateDocument | undefined;
  if (options.componentState !== undefined) {
    const parsed = parseLocalComponentStateDocument(options.componentState);
    if (!parsed.ok || parsed.diagnostics.length > 0) {
      const detail = parsed.diagnostics.map((item) => item.message).join(' ');
      throw new TypeError(`createShareableHtml received an invalid component state${detail ? `: ${detail}` : '.'}`);
    }
    componentState = parsed.document;
  }

  const locale = options.locale === 'zh' ? 'zh' : 'en';
  const lang = locale === 'zh' ? 'zh-CN' : 'en';
  const colorScheme = options.colorScheme === 'light' || options.colorScheme === 'dark' ? options.colorScheme : 'auto';
  const assets = options.assets === 'omit' ? 'omit' : 'inline';
  const generator = options.generator ?? { name: 'rhemlet', version: 'unknown' };
  const images = embeddedImages(options.images);
  const imageCount = Number.isSafeInteger(options.imageCount) && (options.imageCount ?? 0) > 0
    ? String(options.imageCount)
    : String(Object.keys(images ?? {}).length);

  const payload: ShareableMountPayload = {
    version: options.restoration ? 2 : 1,
    sourceSemantics: 'mixed-rmd-v1',
    target: targetId,
    source: options.source,
    state: options.state,
    ...(macroState === undefined ? {} : { macroState }),
    locale,
    colorScheme,
    hydrate: true,
    compileOptions: { ...compileOptions, ...optionCheck.html },
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
    ...(options.restoration === undefined ? {} : { restoration: options.restoration, resources: options.resources ?? [] }),
    ...(images ? { images } : {}),
    ...(documentId === undefined ? {} : { documentId }),
    ...(options.randomSeed === undefined ? {} : { randomSeed: options.randomSeed }),
    ...(componentState === undefined ? {} : { componentState }),
  };

  let script = options.runtimeScript ?? '', css = options.css, noticeText = options.notices;
  const requestedProfile = options.profile ?? 'full';
  let profile: ShareableRuntimeProfile = 'full';
  let assembly: ShareableProfileSelection['assembly'] = interactive ? 'standard' : 'static';
  let reason: string | undefined, note: string | undefined;
  let checked = projection || undefined;
  const maySeal = options.compileOptions?.sourcePhase !== 'streaming' && !/\]\([ \t]*<?data:image\//i.test(options.source);
  let sealed: ReturnType<typeof sealOfflineIr>;
  const links: ExportStylesheet[] = [];
  // Share the exact same feature decision in both delivery profiles. Custom hosts keep
  // the supplied runtime and CSS. Unrecognized features never silently lose behavior.
  if (options.simplifyAssets || requestedProfile === 'simplify') {
    const assets = options.simplifyAssets;
    checked ??= compileLocal(options.source, payload.compileOptions);
    const plan = inspectShareableExport({ ...options, compiled: checked });
    reason = plan.reason;
    if (!reason && !assets) reason = 'The same-version adaptive export assets were not supplied.';
    if (!reason && checked?.ok && assets) {
      const reader = plan.assembly === 'static';
      const formulas = new Map<string, string>();
      let hasMath = false, formulaBytes = 0;
      for (const node of walkLocalNodes(checked.document.nodes)) {
        if (node.type !== 'math' && node.type !== 'inlineMath') continue;
        hasMath = true;
        if (reader) continue; // All formulas are already present in the SSR HTML.
        const tex = node.value ?? '', display = node.type === 'math', key = staticMathKey(tex, display);
        if (formulas.has(key)) continue;
        // Even initially hidden branches receive exact, trusted markup for later updates.
        const rendered = renderLocalMathDisplay(tex, display);
        if (!rendered.html || rendered.issues.length || (formulaBytes += rendered.html.length) > 512 * 1024) {
          reason = 'The math renderer or the pre-rendered formula budget requires the full host.'; break;
        }
        formulas.set(key, rendered.html);
      }
      if (!reason && !reader && (!assets.runtimeScript?.includes(OFFLINE_IR_PIN) || !assets.runtimeScript.includes(STATIC_MATH_SLOT))) {
        reason = 'The official precompiled playback runtime was not supplied.';
      }
      if (!reason && hasMath && !assets.mathCss && requestedProfile === 'full' && assets.css) {
        reason = 'The offline KaTeX stylesheet was not supplied.';
      }
      if (!reason && !reader) {
        sealed = maySeal ? sealOfflineIr(checked, options.source, payload.compileOptions) : undefined;
        if (!sealed) reason = 'The exact precompiled document cannot be restored by the smaller playback runtime.';
      }
      if (!reason) {
        profile = requestedProfile;
        assembly = reader ? 'static' : 'basic';
        if (assets.notices && (!hasMath || assets.notices.math?.trim())) {
          const subset = reader ? assets.notices.reader : assets.notices.basic;
          if (subset?.trim()) noticeText = subset + (hasMath ? '\n\n' + assets.notices.math : '');
        }
        const core = assets.css?.trim() ? assets.css : undefined;
        css = core ?? options.css;
        if (core && hasPublishedCoreStyles(core)) {
          if (profile === 'simplify') { links.push(...CORE_STYLE_CDN); css = ''; }
          // The exact published styles have no continued CSS strings; fold formatting
          // only in that verified artifact. Preserve custom CSS byte-for-byte.
          else css = core.replace(/[\r\n]+[\t ]*/g, ' ');
        }
        if (profile === 'simplify' && !links.length) {
          note = 'Core and print styles are kept inline: no byte-identical published stylesheet matches the supplied assets.';
        }
        if (hasMath && core) {
          if (profile === 'simplify') links.push(KATEX_CDN);
          else css = `${assets.mathCss}\n${css}`;
        }
        if (!reader) {
          const bytes = new TextEncoder().encode(JSON.stringify([...formulas]));
          const parts: string[] = [];
          for (let i = 0; i < bytes.length; i += 0x6000) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000))));
          script = assets.runtimeScript.replaceAll(STATIC_MATH_SLOT, parts.join(''));
        }
      }
    }
  }
  const live = interactive && assembly !== 'static';
  if (live && !script.trim()) {
    if (reason) throw new ShareableFullRuntimeRequiredError(reason);
    throw new TypeError('Interactive HTML requires the standalone runtime script.');
  }
  if (live && maySeal && script.includes(OFFLINE_IR_PIN)) {
    sealed ??= sealOfflineIr(checked ?? compileLocal(options.source, payload.compileOptions), options.source, payload.compileOptions);
    if (sealed) {
      payload.precompiled = sealed.file;
      script = script.replaceAll(OFFLINE_IR_PIN, sealed.pin);
    }
  }

  const runtimeMarkup = live
    ? (options.runtimeEncoding === 'plain' ? undefined : compressStandaloneRuntime(script, escapeInlineScript))
      ?? `<script>${escapeInlineScript(script)}</script>`
    : '';
  const payloadScript = live
    ? `<script type="application/rhemlet+json" data-rhemlet-auto>${serializeForScript(payload)}</script>
${runtimeMarkup}`
    : interactive ? `<template id="rhemlet-reader-source">${escapeHtml(JSON.stringify(payload))}</template>` : '';
  options.onProfileResolved?.({ profile, assembly, requiresNetwork: links.length > 0, ...(reason ? { reason } : {}), ...(note ? { note } : {}) });
  const linkedStyles = links.map(item => `<link rel="stylesheet" href="${item.url}" integrity="${item.integrity}" crossorigin="anonymous" referrerpolicy="no-referrer">`).join('\n');
  const notices = noticeText?.trim()
    ? `<template id="rhemlet-notices"><pre>${escapeHtml(noticeText)}</pre></template>`
    : '';
  const extensionMetadata = !interactive && options.extensions
    ? `<template id="rhemlet-extensions">${escapeHtml(JSON.stringify(options.extensions))}</template>`
    : '';

  return `<!doctype html>
<html lang="${escapeHtml(LANG_TAG.test(lang) ? lang : 'en', true)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${escapeMeta(envelopePolicy(live, optionCheck.html, links))}">
<meta name="generator" content="${escapeMeta(`${generator.name} ${generator.version}`)}">
<meta name="rhemlet-html-format" content="${options.restoration ? SHAREABLE_HTML_FORMAT_V2 : SHAREABLE_HTML_FORMAT}">
<meta name="rhemlet-syntax" content="${escapeMeta(options.state.syntax)}">
<meta name="rhemlet-output" content="${mode}">${options.profile || options.simplifyAssets ? `\n<meta name="rhemlet-export-profile" content="${profile}">\n<meta name="rhemlet-export-assembly" content="${assembly}">` : ''}
<meta name="rhemlet-state" content="${escapeMeta(options.state.sourceDigest)}">
<meta name="rhemlet-images" content="${assets}">
<meta name="rhemlet-image-count" content="${imageCount}">
<title>${escapeHtml(options.title || 'Rhemlet document')}</title>
${linkedStyles}<style>${escapeStyle(css)}${EXPORT_SHELL_CSS}</style>
</head>
<body class="rhemlet-export">
<div id="${targetId}" class="rhemlet-export-root">${options.staticMarkup}</div>
${payloadScript}
${extensionMetadata}
${notices}
</body>
</html>
`;
}
