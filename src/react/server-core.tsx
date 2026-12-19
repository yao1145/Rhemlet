import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from './rendering/document/LocalDocumentViewCore';
import type { RMDViewServices } from '../engine-plugins';
import type { LocalReactConfig } from './sdk-core';
import { planWithValidatedConfig } from '../export/plan';
import {
  extensionDiagnostic,
  validateLocalComponentContracts,
  validateLocalExtensionRequirements,
} from '../export/contract-check';
import type { Diagnostic } from '../local/types';
import { createTransformStage, withTransformStage } from '../local/evaluation/expression/transform-budget';
import type { LocalStyleResource } from '../sdk/theme';
import { validateDocumentConfig } from '../assemblies/config-core';
import { validateLocalReactExtensions } from './sdk-core';
import type { LocalStaticRenderResult } from './static-server';

/** Strict server execution: preflight capabilities, then return markup or diagnostics. */
export type ServerDocumentOptions = Omit<LocalDocumentViewProps, 'mode' | 'staticFirst'> & {
  readonly resources?: readonly LocalStyleResource[];
  readonly views?: RMDViewServices;
};

export function renderWithServices(
  options: ServerDocumentOptions, views: RMDViewServices, getBaseConfig: () => LocalReactConfig,
): LocalStaticRenderResult {
  const { resources, views: _ignoredViews, ...viewOptions } = options;
  const config = (options.reactConfig ?? getBaseConfig()).config;
  const diagnostics: Diagnostic[] = validateDocumentConfig(options.document, config);
  diagnostics.push(...(options.reactConfig
    ? validateLocalReactExtensions(options.reactConfig, options.document.extensions)
    : validateLocalExtensionRequirements(options.document.extensions, undefined)));
  diagnostics.push(...validateLocalComponentContracts({
    document: options.document,
    installed: config.registry,
    externalNames: new Set(
      options.reactConfig?.config.components.map(definition => definition.name) ?? [],
    ),
  }));
  if (diagnostics.length) return { ok: false, diagnostics };
  if (options.reactConfig) {
    const plan = planWithValidatedConfig({ document: options.document, config: options.reactConfig.config, target: 'ssr', resources });
    diagnostics.push(...plan.diagnostics);
    if (!plan.ok) return { ok: false, diagnostics };
  }
  try {
    // Retain React's text boundaries for static-first standalone hydration.
    // The controls still render in read-only static mode.
    const markup = withTransformStage(createTransformStage(), () => renderToString(createElement(LocalDocumentViewCore, {
      ...viewOptions, views, getBaseConfig, mode: 'static', staticFirst: false,
      onDiagnostics(items) { diagnostics.push(...items); options.onDiagnostics?.(items); },
    })));
    if (diagnostics.some(item => item.severity === 'error')) return { ok: false, diagnostics };
    return { ok: true, markup, diagnostics };
  } catch (error) {
    const ids = options.document.extensions?.components.map(item => item.id).join(', ');
    diagnostics.push(extensionDiagnostic('local.extension.ssr-render',
      `Server rendering failed${ids ? ` (document extensions: ${ids})` : ''}: ${error instanceof Error ? error.message : String(error)}`));
    return { ok: false, diagnostics };
  }
}
