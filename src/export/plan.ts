import type { LocalExtensionRequirements } from '../sdk/types';
import type { LocalExportPlan, LocalExportPlanOptions } from './index';
import { validateDocumentConfig } from '../assemblies/config-core';
import { localAssemblyIdentity, localAssemblySeal, localConfigKeyMatches } from '../sdk/assembly';
import { LOCAL_SDK_VERSION } from '../sdk/version';
import { LOCAL_STYLE_LAYER_ORDER } from '../themes/contract';
import { declaresExpressions, readDocumentExpressionOption } from '../sdk/document-expressions';
import { compatibleDocumentExpressions } from './document-expressions';
import { validateLocalExtensionRequirements, validateLocalComponentContracts, extensionDiagnostic } from './contract-check';
import { localExportContentDigest, localThemeContractDigest } from './restoration-core';
import { readLocalExportResources } from './resources';

/** Preflight a target before state serialization or any output is generated. */
export function planWithValidatedConfig(options: LocalExportPlanOptions): LocalExportPlan {
  const { config, document, target } = options;
  if (!['static', 'ssr', 'offline'].includes(target)) throw new TypeError('Unknown export target.');
  const requirements: LocalExtensionRequirements = document.extensions ?? { protocol: 'reactive-md-extensions/v1', components: [] };
  const diagnostics = validateLocalExtensionRequirements(requirements, config);
  const fail = (code: string, message: string) => diagnostics.push(extensionDiagnostic(code, message));

  if (((document.documentExpressions || document.documentExpressionsV2) && target !== 'ssr')
    || (options.compileOptions && declaresExpressions(options.compileOptions))) {
    let valid = false;
    try {
      const contract = options.compileOptions && readDocumentExpressionOption(options.compileOptions);
      valid = compatibleDocumentExpressions(document, contract, config.registry);
    } catch { /* report invalid envelopes without executing user code */ }
    if (!valid) fail('local.extension.document-expressions', 'Document expressions require a matching declaration contract and lowering dependencies.');
  }

  diagnostics.push(
    ...validateDocumentConfig(document, config),
    ...validateLocalComponentContracts({
      document,
      installed: config.registry,
      externalNames: new Set(config.components.map((definition) => definition.name)),
    }),
  );

  const requiredResources = new Set(options.requiredResources ?? []);
  const needed = target === 'offline' ? ['static', 'interactive', 'offline'] as const : [target] as const;
  for (const requirement of requirements.components) {
    const component = config.registry.find((item) => item.id === requirement.id);
    if (!component) continue;
    for (const id of component.styles ?? []) requiredResources.add(id);
    for (const capability of needed) {
      if (!component.capabilities[capability]) {
        fail('local.extension.export-capability', `${component.id}@${component.version} does not support ${capability} for ${target} export.`);
      }
    }
  }

  const themeName = document.theme ?? 'default';
  const theme = config.themes.find((item) => item.name === themeName);
  if (target === 'offline') {
    const bundle = options.bundle;
    if (!bundle?.script?.trim()) {
      fail('local.extension.bundle-missing', 'Offline output requires an explicitly built standalone bundle.');
    } else {
      diagnostics.push(...validateLocalExtensionRequirements(bundle.extensions, config));
      const manifest = bundle.seal;
      if (manifest && (manifest.protocol !== 'reactive-md-bundle/v1' || manifest.sdkVersion !== LOCAL_SDK_VERSION
        || !localConfigKeyMatches(config, manifest.configKey)
        || manifest.scriptDigest !== localExportContentDigest(bundle.script))) {
        fail('local.extension.bundle-integrity', 'The bundle script or installed configuration differs from its sealed build manifest.');
      }
      if (manifest?.assembly !== undefined
        && (JSON.stringify(manifest.assembly) !== JSON.stringify(localAssemblyIdentity(config))
          || (manifest.seal !== undefined && manifest.seal !== localAssemblySeal(config)))) {
        fail('local.extension.bundle-assembly', 'The bundle assembly identity differs from the installed assembly.');
      }
      for (const entry of requirements.components) {
        if (!bundle.extensions.components.some((item) => item.id === entry.id && item.digest === entry.digest)) {
          fail('local.extension.bundle-mismatch', `The standalone bundle does not include ${entry.id}@${entry.version}.`);
        }
      }
      if (theme && manifest && (!Array.isArray(manifest.themes) || !manifest.themes.some((item) =>
        item.id === theme.id && item.name === theme.name && item.version === theme.version && item.digest === localThemeContractDigest(theme)))) {
        fail('local.extension.bundle-theme', `Bundle theme ${theme.id}@${theme.version} differs from the selected export theme. Rebuild the bundle.`);
      }
    }
  }

  if (themeName !== 'default' && !theme) fail('local.extension.theme-missing', `Theme ${themeName} is not installed for export.`);
  const checked = readLocalExportResources([...(options.resources ?? []), ...(theme?.css ?? [])]);
  diagnostics.push(...checked.diagnostics);
  const resources = new Map(checked.resources.map((resource) => [resource.id, resource]));
  for (const id of requiredResources) {
    if (!resources.has(id)) fail('local.extension.resource-missing', `Required style resource ${id} is missing.`);
  }
  const collected = Object.freeze([...resources.values()]);
  return Object.freeze({
    target,
    extensions: requirements,
    resources: collected,
    css: `${LOCAL_STYLE_LAYER_ORDER}\n${collected.map((item) => item.css).join('\n')}`,
    diagnostics: Object.freeze(diagnostics),
    ok: diagnostics.length === 0,
  });
}
