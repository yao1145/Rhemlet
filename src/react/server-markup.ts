import { extensionDiagnostic } from '../export/contract-check';
import { findUnavailableExtensionMarkup, unavailableExtensionMessage } from '../export/render-markup';
import type { LocalStaticRenderResult } from './static-server';

/** Validate the rendered tree, including placeholders produced by a custom React component. */
export function checkServerMarkup(result: LocalStaticRenderResult): LocalStaticRenderResult {
  if (!result.ok) return result;
  const marker = findUnavailableExtensionMarkup(result.markup);
  if (!marker) return result;
  return { ok: false, diagnostics: [...result.diagnostics,
    extensionDiagnostic('local.extension.ssr-render', unavailableExtensionMessage(marker))] };
}
