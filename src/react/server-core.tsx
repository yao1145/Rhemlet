import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { LocalDocumentViewCore, type LocalDocumentViewProps } from './rendering/document/LocalDocumentViewCore';
import type { RhemletViewServices } from '../engine-plugins';
import { validateLocalReactExtensions, type LocalReactConfig } from './sdk-core';
import { planWithValidatedConfig } from '../export/plan';
import {
  extensionDiagnostic, validateLocalComponentContracts, validateLocalExtensionRequirements,
} from '../export/contract-check';
import type { Diagnostic } from '../local/types';
import { createTransformStage, withTransformStage } from '../local/evaluation/expression/transform-budget';
import type { LocalStyleResource } from '../sdk/theme';
import { validateDocumentConfig } from '../assemblies/config-core';
import type { LocalStaticRenderResult } from './static-server';

/** Strict server execution: preflight capabilities, then return markup or diagnostics. */
export type ServerDocumentOptions = Omit<LocalDocumentViewProps, 'mode' | 'staticFirst'> & {
  readonly resources?: readonly LocalStyleResource[];
  readonly views?: RhemletViewServices;
};

export function renderWithServices(
  options: ServerDocumentOptions, views: RhemletViewServices, getBaseConfig: () => LocalReactConfig,
): LocalStaticRenderResult {
  const { resources, views: _ignoredViews, ...viewOptions } = options;
  const { document, reactConfig } = options;
  const config = (reactConfig ?? getBaseConfig()).config;
  const diagnostics: Diagnostic[] = [
    ...validateDocumentConfig(document, config),
    ...(reactConfig
      ? validateLocalReactExtensions(reactConfig, document.extensions)
      : validateLocalExtensionRequirements(document.extensions, undefined)),
    ...validateLocalComponentContracts({
      document, installed: config.registry,
      externalNames: new Set(reactConfig?.config.components.map(def => def.name) ?? []),
    }),
  ];
  if (diagnostics.length) return { ok: false, diagnostics };
  if (reactConfig) {
    const plan = planWithValidatedConfig({ document, config: reactConfig.config, target: 'ssr', resources });
    diagnostics.push(...plan.diagnostics);
    if (!plan.ok) return { ok: false, diagnostics };
  }
  try {
    const markup = withTransformStage(createTransformStage(), () => renderToString(createElement(LocalDocumentViewCore, {
      ...viewOptions, views, getBaseConfig, mode: 'static', staticFirst: false,
      onDiagnostics(items) { diagnostics.push(...items); options.onDiagnostics?.(items); },
    })));
    return diagnostics.some(item => item.severity === 'error')
      ? { ok: false, diagnostics }
      : { ok: true, markup, diagnostics };
  } catch (error) {
    const ids = document.extensions?.components.map(item => item.id).join(', ');
    diagnostics.push(extensionDiagnostic(
      'local.extension.ssr-render',
      `Server rendering failed${ids ? ` (document extensions: ${ids})` : ''}: ${error instanceof Error ? error.message : String(error)}`,
    ));
    return { ok: false, diagnostics };
  }
}
