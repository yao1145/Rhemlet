import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { findUnavailableExtensionMarkup } from '../export/render-markup';
import { compileLocal } from '../local/compilation/compiler';
import { createLocalRuntime } from '../local/runtime/runtime';
import type { Diagnostic } from '../local/types';
import { readLocalConfig } from '../assemblies/default-config';
import { getLocalComponentRegistry } from '../assemblies/default-registry';
import type { LocalConfig } from '../sdk/types';
import type { LocalStyleResource } from '../sdk/theme';
import type { LocalReactConfig } from '../react/sdk';
import { LocalDocumentView } from '../react/rendering/document/LocalDocumentView';
import { renderLocalStaticDocument } from '../react/server';
import { failed, passed, skipped, unsupported } from './cases';
import {
  LOCAL_REACT_SPEC_PROTOCOL, MAX_LOCAL_COMPLIANCE_MARKUP_PATTERNS,
  MAX_LOCAL_COMPLIANCE_SOURCE_LENGTH, MAX_LOCAL_COMPLIANCE_STRING_LENGTH,
  type LocalComplianceCaseResult, type LocalComplianceSuiteResult,
} from './types';
import {
  COMPONENT_NAME, checkKeys, componentRefOf, findComponentNodes, readErrorMessage,
  readNonEmptyString, readString, readStringList, requireRecord, suiteResult,
} from './values';

export interface LocalReactErrorProbe {
  readonly source: string;
  readonly config?: LocalConfig;
  readonly reactConfig?: LocalReactConfig;
  readonly code?: string;
  readonly messageIncludes?: string;
}

export interface LocalReactComplianceSpec {
  readonly protocol: typeof LOCAL_REACT_SPEC_PROTOCOL;
  readonly source: string;
  readonly staticMarkupIncludes?: readonly string[];
  readonly staticMarkupExcludes?: readonly string[];
  readonly ssrMarkupIncludes?: readonly string[];
  readonly ssrMarkupExcludes?: readonly string[];
  readonly error?: LocalReactErrorProbe;
}

export interface LocalReactComplianceOptions {
  readonly resources?: readonly LocalStyleResource[];
  readonly config: LocalConfig | unknown;
  readonly reactConfig: LocalReactConfig;
  readonly component: string;
  readonly spec: LocalReactComplianceSpec | unknown;
  readonly locale?: 'en' | 'zh';
}

const SPEC_KEYS = new Set(['protocol', 'source', 'staticMarkupIncludes', 'staticMarkupExcludes', 'ssrMarkupIncludes', 'ssrMarkupExcludes', 'error']);
const ERROR_KEYS = new Set(['source', 'config', 'reactConfig', 'code', 'messageIncludes']);
const hasError = (diagnostics: readonly Diagnostic[]): boolean => diagnostics.some((item) => item.severity === 'error');

function readPatterns(value: unknown, path: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const patterns = readStringList(value, path, MAX_LOCAL_COMPLIANCE_MARKUP_PATTERNS);
  if (patterns.some((p) => p.length === 0)) throw new TypeError(`${path} must not contain empty strings.`);
  return patterns;
}

function readErrorProbe(value: unknown): LocalReactErrorProbe {
  const record = requireRecord(value, 'spec.error');
  checkKeys(record, ERROR_KEYS, 'spec.error');
  if (record.source === undefined) throw new TypeError('spec.error.source is required.');
  const source = readNonEmptyString(record.source, 'spec.error.source', MAX_LOCAL_COMPLIANCE_SOURCE_LENGTH);
  const config = record.config === undefined ? undefined : readLocalConfig(record.config);
  let reactConfig: LocalReactConfig | undefined;
  if (record.reactConfig !== undefined) {
    if (!(requireRecord(record.reactConfig, 'spec.error.reactConfig') as Partial<LocalReactConfig>).config) {
      throw new TypeError('spec.error.reactConfig must expose a config object.');
    }
    reactConfig = record.reactConfig as LocalReactConfig;
  }
  return Object.freeze({
    source,
    ...(config === undefined ? {} : { config }),
    ...(reactConfig === undefined ? {} : { reactConfig }),
    ...(record.code === undefined ? {} : { code: readString(record.code, 'spec.error.code', 128) }),
    ...(record.messageIncludes === undefined ? {} : { messageIncludes: readString(record.messageIncludes, 'spec.error.messageIncludes', MAX_LOCAL_COMPLIANCE_STRING_LENGTH) }),
  });
}

/** Validate a React/SSR compliance spec before rendering anything. */
export function readLocalReactSpec(value: unknown): LocalReactComplianceSpec {
  const record = requireRecord(value, 'spec');
  checkKeys(record, SPEC_KEYS, 'spec');
  if (record.protocol !== LOCAL_REACT_SPEC_PROTOCOL) throw new TypeError(`spec.protocol must be "${LOCAL_REACT_SPEC_PROTOCOL}".`);
  const source = readNonEmptyString(record.source, 'spec.source', MAX_LOCAL_COMPLIANCE_SOURCE_LENGTH);
  const staticMarkupIncludes = readPatterns(record.staticMarkupIncludes, 'spec.staticMarkupIncludes');
  const staticMarkupExcludes = readPatterns(record.staticMarkupExcludes, 'spec.staticMarkupExcludes');
  const ssrMarkupIncludes = readPatterns(record.ssrMarkupIncludes, 'spec.ssrMarkupIncludes');
  const ssrMarkupExcludes = readPatterns(record.ssrMarkupExcludes, 'spec.ssrMarkupExcludes');
  for (const [inc, exc] of [[staticMarkupIncludes, staticMarkupExcludes], [ssrMarkupIncludes, ssrMarkupExcludes]] as const) {
    const conflict = inc?.find((p) => exc?.includes(p));
    if (conflict !== undefined) throw new TypeError(`spec requires and forbids markup "${conflict}" at the same time.`);
  }
  return Object.freeze({
    protocol: LOCAL_REACT_SPEC_PROTOCOL, source,
    ...(staticMarkupIncludes === undefined ? {} : { staticMarkupIncludes }),
    ...(staticMarkupExcludes === undefined ? {} : { staticMarkupExcludes }),
    ...(ssrMarkupIncludes === undefined ? {} : { ssrMarkupIncludes }),
    ...(ssrMarkupExcludes === undefined ? {} : { ssrMarkupExcludes }),
    ...(record.error === undefined ? {} : { error: readErrorProbe(record.error) }),
  });
}

function checkMarkup(markup: string, includes: readonly string[] | undefined, excludes: readonly string[] | undefined, label: string): string[] {
  const issues: string[] = [];
  if (markup.trim() === '') issues.push(`${label} markup is empty.`);
  if (findUnavailableExtensionMarkup(markup)) issues.push(`${label} markup contains an unavailable component placeholder.`);
  for (const pattern of includes ?? []) if (!markup.includes(pattern)) issues.push(`${label} markup does not include ${JSON.stringify(pattern)}.`);
  for (const pattern of excludes ?? []) if (markup.includes(pattern)) issues.push(`${label} markup unexpectedly includes ${JSON.stringify(pattern)}.`);
  return issues;
}

/** Execute static rendering, strict SSR and an optional server error probe. */
export function runLocalReactCompliance(input: LocalReactComplianceOptions): LocalComplianceSuiteResult {
  if (!input || typeof input !== 'object') throw new TypeError('runLocalReactCompliance requires an options object.');
  const config = readLocalConfig(input.config);
  const spec = readLocalReactSpec(input.spec);
  const component = readString(input.component, 'component', 128);
  if (!COMPONENT_NAME.test(component)) throw new TypeError('component must be a lowercase kebab-case tag name.');
  const { reactConfig } = input;
  if (!reactConfig || typeof reactConfig !== 'object' || !reactConfig.config) throw new TypeError('reactConfig must be a LocalReactConfig.');
  if (readLocalConfig(reactConfig.config).key !== config.key) throw new TypeError('reactConfig was built for a different LocalConfig.');
  const definition = getLocalComponentRegistry(config).find((item) => item.name === component);
  const cases: LocalComplianceCaseResult[] = [];
  const finish = () => suiteResult('react', config.key, definition ? componentRefOf(definition) : null, cases);

  if (!definition) { cases.push(failed('react.component', 'react', `Component <${component}> is not installed in this configuration.`)); return finish(); }
  const compiled = compileLocal(spec.source, { config });
  if (!compiled.ok) {
    cases.push(
      failed('react.compile', 'react', 'The compliance source did not compile.', compiled.diagnostics),
      skipped('react.static', 'react', 'Skipped because the source did not compile.', ['static']),
      skipped('react.ssr', 'react', 'Skipped because the source did not compile.', ['ssr']),
    );
    return finish();
  }
  cases.push(passed('react.compile', 'react'));
  if (findComponentNodes(compiled.document.nodes, component).length === 0) {
    cases.push(failed('react.node', 'react', `The source does not use <${component}>.`));
    return finish();
  }
  cases.push(passed('react.node', 'react'));

  const runtime = createLocalRuntime(compiled.document);
  const locale = input.locale === 'zh' ? 'zh' : 'en';
  try {
    if (definition.capabilities.static !== true) {
      cases.push(unsupported('react.static', 'react', 'The manifest does not declare static rendering.', ['static']));
    } else {
      const diagnostics: Diagnostic[] = [];
      try {
        const markup = renderToString(createElement(LocalDocumentView, {
          document: compiled.document, runtime, reactConfig, mode: 'static', staticFirst: false, locale,
          onDiagnostics: (items) => { diagnostics.push(...items); },
        }));
        const issues = checkMarkup(markup, spec.staticMarkupIncludes, spec.staticMarkupExcludes, 'Static');
        if (hasError(diagnostics)) issues.push(`Static rendering reported ${diagnostics.length} diagnostics.`);
        cases.push(issues.length === 0
          ? passed('react.static', 'react', { capabilities: ['static'], observed: { bytes: markup.length } })
          : failed('react.static', 'react', issues.join(' '), diagnostics));
      } catch (error) {
        cases.push(failed('react.static', 'react', `Static rendering threw: ${readErrorMessage(error)}`));
      }
    }

    if (definition.capabilities.ssr !== true) {
      cases.push(unsupported('react.ssr', 'react', 'The manifest does not declare SSR.', ['ssr']));
    } else {
      const renderOnce = () => {
        const diagnostics: Diagnostic[] = [];
        return {
          diagnostics,
          result: renderLocalStaticDocument({ document: compiled.document, runtime, reactConfig, locale, resources: input.resources, onDiagnostics: (items) => { diagnostics.push(...items); } }),
        };
      };
      try {
        const [first, second] = [renderOnce(), renderOnce()];
        if (!first.result.ok || !second.result.ok) {
          cases.push(failed('react.ssr', 'react', 'Strict SSR execution failed.', [...first.result.diagnostics, ...second.result.diagnostics]));
        } else {
          const issues = checkMarkup(first.result.markup, spec.ssrMarkupIncludes, spec.ssrMarkupExcludes, 'SSR');
          if (first.result.markup !== second.result.markup) issues.unshift('Two SSR executions produced different markup.');
          if (hasError(first.diagnostics) || hasError(second.diagnostics)) issues.push('SSR reported error diagnostics.');
          cases.push(issues.length === 0
            ? passed('react.ssr', 'react', { capabilities: ['ssr'], observed: { bytes: first.result.markup.length } })
            : failed('react.ssr', 'react', issues.join(' ')));
        }
      } catch (error) {
        cases.push(failed('react.ssr', 'react', `SSR threw instead of returning diagnostics: ${readErrorMessage(error)}`));
      }
    }

    if (!spec.error) {
      cases.push(skipped('react.error-isolation', 'react', 'No server error probe was supplied; error isolation is not claimed.'));
    } else {
      const probe = spec.error;
      const probeCompiled = compileLocal(probe.source, { config: probe.config ?? config });
      if (!probeCompiled.ok) {
        cases.push(failed('react.error-isolation', 'react', 'The error probe source did not compile.', probeCompiled.diagnostics));
      } else {
        const probeRuntime = createLocalRuntime(probeCompiled.document);
        try {
          const result = renderLocalStaticDocument({ document: probeCompiled.document, runtime: probeRuntime, reactConfig: probe.reactConfig ?? reactConfig, locale, resources: input.resources });
          const expectedCode = probe.code ?? 'local.extension.ssr-render';
          const matched = !result.ok && result.diagnostics.some((item) => item.code === expectedCode && (probe.messageIncludes === undefined || item.message.includes(probe.messageIncludes)));
          cases.push(matched
            ? passed('react.error-isolation', 'react')
            : failed('react.error-isolation', 'react', `Expected a ${expectedCode} diagnostic from the server error probe.`, result.ok ? [] : result.diagnostics));
        } catch (error) {
          cases.push(failed('react.error-isolation', 'react', `The server error probe threw instead of returning diagnostics: ${readErrorMessage(error)}`));
        } finally { probeRuntime.dispose(); }
      }
    }
  } finally { runtime.dispose(); }
  return finish();
}

/** Exposed for adapters that need the same markup contract. */
export const checkLocalComplianceMarkup = (
  markup: string, includes?: readonly string[], excludes?: readonly string[],
): readonly string[] => Object.freeze(checkMarkup(markup, includes, excludes, 'Rendered'));

export const REACT_COMPLIANCE_CAPABILITIES = Object.freeze(['static', 'ssr'] as const);
