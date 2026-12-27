import { MINIMAL_COMPONENT_INPUTS } from '../presets/minimal-semantics';
import { walkLocalNodes } from '../local/source/source-context';
import type { LocalCompileOptions, LocalCompileResult, LocalDocument } from '../local/types';

export type ShareableRuntimeProfile = 'full' | 'simplify';
export interface ShareableProfileSelection {
  readonly profile: ShareableRuntimeProfile;
  readonly assembly: 'static' | 'basic' | 'standard';
  readonly requiresNetwork: boolean;
  /** A nonfatal delivery adjustment, such as preserving locally modified styles inline. */
  readonly note?: string;
  /** Present only when a requested Simplify export needs the full implementation. */
  readonly reason?: string;
}
export interface SimplifyExportAssets {
  /** Official assets/standalone-simplify.js, from the same engine version. */
  readonly runtimeScript: string;
  /** Optional replacement for the complete document stylesheet (core + print CSS). */
  readonly css?: string;
  /** Same-version KaTeX CSS with embedded WOFF2 fonts, needed for a compact offline math export. */
  readonly mathCss?: string;
  /** Replacements for unmodified stock notices. If supplying your own notices, omit this or include them in each subset. */
  readonly notices?: { readonly reader: string; readonly basic: string; readonly math: string };
}

/** Deliberately a positive list: new language features default to the full host. */
const supportedNodes = new Set([
  'root', 'heading', 'paragraph', 'text', 'strong', 'emphasis', 'delete', 'inlineCode',
  'blockquote', 'break', 'thematicBreak', 'list', 'listItem', 'link', 'image', 'table',
  'tableRow', 'tableCell', 'footnoteReference', 'footnoteDefinition', 'definition', 'comment',
  'interpolation', 'math', 'inlineMath',
]);

export function unsupportedSimplifyDocument(document: LocalDocument): string | undefined {
  const capabilities = document.capabilities;
  if (document.extensions || document.documentExpressions || document.documentExpressionsV2 || document.macroConfigKey
    || document.externals && Object.keys(document.externals).length) return 'The document needs macros, external bindings, or an extension contract.';
  if (document.html?.enableJavaScript || document.html?.enableExtendedHtml || capabilities?.policy.enableJavaScript
    || capabilities?.policy.enableExtendedHtml || capabilities?.styles.length || capabilities?.scripts.length
    || Object.keys(capabilities?.componentStyles ?? {}).length || Object.keys(capabilities?.actionTargets ?? {}).length) {
    return 'The document needs author CSS, JavaScript, or extended HTML.';
  }
  for (const name of document.usedComponents ?? []) {
    if (!Object.hasOwn(MINIMAL_COMPONENT_INPUTS, name)) return `Component <${name}> requires the full renderer.`;
  }
  for (const node of walkLocalNodes(document.nodes)) {
    if ((node.type === 'math' || node.type === 'inlineMath') && /\{\{/.test(node.value ?? '')) return 'A dynamic formula requires the full renderer.';
    if (node.macroUseRange || node.macroMathScope || node.fallback) return 'Recovered or macro-expanded content requires the full renderer.';
    if (node.type === 'component' && node.name && Object.hasOwn(MINIMAL_COMPONENT_INPUTS, node.name)) continue;
    if (!supportedNodes.has(node.type)) return `Node "${node.name ?? node.type}" requires the full renderer.`;
  }
}

export function unsupportedSimplifyOptions(options: LocalCompileOptions | undefined): string | undefined {
  if (options?.sourcePhase === 'streaming' || options?.config !== undefined || options?.hostComponents !== undefined
    || options?.documentExpressions || options?.documentExpressionsV2 || options?.enableJavaScript || options?.enableExtendedHtml) {
    return 'Streaming, custom registries, expression contracts, or author-code grants require the full renderer.';
  }
}

export function unsupportedSimplifyResult(result: LocalCompileResult | undefined, source: string): string | undefined {
  if (!result?.ok || result.document.source !== source) return 'A matching final compilation is required.';
  if (result.diagnostics.length || result.recoveries?.length || (result.status && result.status !== 'valid')) {
    return 'Recovered or diagnostic-bearing content requires the full renderer.';
  }
  return unsupportedSimplifyDocument(result.document);
}

const readerNodes = new Set(['root', 'heading', 'paragraph', 'text', 'strong', 'emphasis', 'delete',
  'inlineCode', 'blockquote', 'break', 'thematicBreak', 'list', 'listItem', 'link', 'table', 'tableRow',
  'tableCell', 'definition', 'comment', 'math', 'inlineMath']);

/** Do not elide controls, copy buttons, image viewers, host behavior, or unresolved branches. */
export function staticReaderDocument(document: LocalDocument): boolean {
  if (document.requiresRuntime !== false || Object.keys(document.bindings).length) return false;
  for (const n of walkLocalNodes(document.nodes)) if (!readerNodes.has(n.type) || n.checked != null) return false;
  return true;
}

export const STATIC_MATH_SLOT = '__RHM_PRERENDERED_MATH_V1_903E__';
export type FrozenMathTable = readonly (readonly [string, string])[];
export const staticMathKey = (source: string, display = false) => (display ? 'B:' : 'I:') + source;

/** Plan before fetching any export assets. Asset and pin validation still run in the exporter. */
export function inspectShareableExport(options: {
  readonly compiled?: LocalCompileResult;
  readonly source: string;
  readonly mode?: 'interactive' | 'static';
  readonly compileOptions?: LocalCompileOptions;
  readonly extensions?: unknown;
  readonly restoration?: unknown;
  readonly resources?: readonly unknown[];
  readonly macroState?: unknown;
}): { assembly: ShareableProfileSelection['assembly']; hasMath: boolean; reason?: string } {
  const reason = options.extensions || options.restoration || options.resources?.length || options.macroState
    ? 'A configured host, restoration resources or macro state require the full renderer.'
    : unsupportedSimplifyOptions(options.compileOptions) ?? unsupportedSimplifyResult(options.compiled, options.source);
  if (reason || !options.compiled?.ok) return { assembly: 'standard', hasMath: true, reason: reason ?? 'A final compilation is required.' };
  const doc = options.compiled.document;
  let hasMath = false;
  for (const node of walkLocalNodes(doc.nodes)) if (node.type === 'math' || node.type === 'inlineMath') { hasMath = true; break; }
  return { assembly: options.mode === 'static' || staticReaderDocument(doc) ? 'static' : 'basic', hasMath };
}

export class ShareableFullRuntimeRequiredError extends TypeError {
  readonly code = 'RHEMLET_FULL_RUNTIME_REQUIRED';
  constructor(reason: string) {
    super(`Cannot use smaller playback: ${reason} Supply runtimeScript for the full offline fallback.`);
    this.name = 'ShareableFullRuntimeRequiredError';
  }
}
