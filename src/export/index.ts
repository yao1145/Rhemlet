import { planWithValidatedConfig } from './plan';
import { createShareableHtml, type ShareableHtmlOptions } from '../shareable';
import { resolveLocalState } from '../local/runtime/state';
import { readLocalConfig } from '../assemblies/default-config';
import { localComponentDigest } from '../sdk/manifest';
import type { LocalStyleResource } from '../sdk/theme';
import type { LocalConfig, LocalExtensionRequirements } from '../sdk/types';
import type { Diagnostic, LocalDocument, LocalValue } from '../local/types';
import {
  createLocalBundleManifest,
  createLocalRestorationRequirements,
  type LocalStandaloneBundleManifest,
} from './restoration';
export * from './restoration';
export * from './component-state';
export { escapeInlineScript } from '../shareable';
export { readLocalExportResources } from './resources';
export { prepareLocalPrintHtml, waitForLocalPrintImages } from './print-document';
import { findUnavailableExtensionMarkup, unavailableExtensionMessage } from './render-markup';

export {
  validateLocalComponentContracts,
  validateLocalExtensionRequirements,
} from './requirements';

export type LocalExportTarget = 'static' | 'ssr' | 'offline';

/** A trusted host build artifact, never reconstructed from function.toString(). */
export interface LocalStandaloneBundle {
  readonly script: string;
  readonly extensions: LocalExtensionRequirements;
  /** Present on bundles sealed by the public build/export API. */
  readonly seal?: LocalStandaloneBundleManifest;
}

export interface LocalExportPlan {
  readonly target: LocalExportTarget;
  readonly extensions: LocalExtensionRequirements;
  readonly resources: readonly LocalStyleResource[];
  readonly css: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly ok: boolean;
}

export interface LocalExportPlanOptions {
  /** The same data-only function declarations used for compilation. */
  readonly compileOptions?: ShareableHtmlOptions['compileOptions'];
  readonly document: LocalDocument;
  readonly config: LocalConfig;
  readonly target: LocalExportTarget;
  readonly resources?: readonly LocalStyleResource[];
  /** Resource identities declared by the host build's component style manifest. */
  readonly requiredResources?: readonly string[];
  readonly bundle?: LocalStandaloneBundle;
}

/** Bind an explicitly built standalone script to the installed manifest set. */
export function defineLocalStandaloneBundle(script: string, config: LocalConfig): LocalStandaloneBundle {
  const installed = readLocalConfig(config);
  if (typeof script !== 'string' || !script.trim() || script.length > 32 * 1024 * 1024) {
    throw new TypeError('A standalone bundle must contain a nonempty script of at most 32 MiB.');
  }
  return Object.freeze({
    script,
    seal: createLocalBundleManifest(script, installed),
    extensions: Object.freeze({
      protocol: 'reactive-md-extensions/v1' as const,
      components: Object.freeze(installed.registry.map(definition => Object.freeze({
        id: definition.id, name: definition.name, version: definition.version, digest: localComponentDigest(definition),
      }))),
    }),
  });
}

export function createLocalExportPlan(options: LocalExportPlanOptions): LocalExportPlan {
  return planWithValidatedConfig({ ...options, config: readLocalConfig(options.config) });
}

export interface LocalExtensionShareableOptions extends Omit<ShareableHtmlOptions, 'runtimeScript' | 'extensions'> {
  readonly document: LocalDocument;
  readonly config: LocalConfig;
  /** Host data used to validate state for static markup rendered with the same values. */
  readonly externalValues?: Readonly<Record<string, LocalValue>>;
  readonly bundle?: LocalStandaloneBundle;
  readonly resources?: readonly LocalStyleResource[];
  readonly requiredResources?: readonly string[];
}

/** First-phase export: the host supplies its prebuilt implementation bundle. */
export function createLocalShareableHtml(options: LocalExtensionShareableOptions): string {
  if (options.document.source !== options.source) throw new TypeError('The compiled document does not belong to this source.');
  const staticOutput = options.mode === 'static';
  const state = resolveLocalState(options.document, options.state, staticOutput
    ? { externalValues: options.externalValues }
    : { macroState: options.macroState });
  if (!state.ok) throw new TypeError(state.diagnostics.map(item => `[${item.code}] ${item.message}`).join('\n'));
  const config = readLocalConfig(options.config);
  if (options.compileOptions?.hostComponents !== undefined
    || (options.compileOptions?.config && readLocalConfig(options.compileOptions.config).key !== config.key)) {
    throw new TypeError('Conflicting export component configuration.');
  }
  const plan = createLocalExportPlan({ ...options, target: staticOutput ? 'static' : 'offline' });
  if (!plan.ok) throw new TypeError(plan.diagnostics.map(item => `[${item.code}] ${item.message}`).join('\n'));
  const unavailable = findUnavailableExtensionMarkup(options.staticMarkup);
  if (unavailable) {
    throw new TypeError(unavailableExtensionMessage(unavailable));
  }
  const html = createShareableHtml({
    ...options,
    state: state.file,
    compileOptions: { ...options.compileOptions, config },
    extensions: plan.extensions,
    restoration: createLocalRestorationRequirements(options.document, config, plan.target, plan.resources),
    resources: plan.resources,
    runtimeScript: options.bundle?.script,
    css: `${options.css}\n${plan.css}`,
  });
  return html;
}
