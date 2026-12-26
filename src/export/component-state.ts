/**
 * Validate a component-state sidecar for a single-file export.
 */

import { walkLocalNodes } from '../local/source/source-context';
import type { Diagnostic, LocalDocument } from '../local/types';
import {
  LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
  parseLocalComponentStateDocument,
  type LocalComponentStateDocument,
  type LocalComponentStateRecord,
} from '../runtime-services/component-state';
import { componentStateKey, localSourceDigest, resolveDocumentId } from '../runtime-services/identity';

export type LocalComponentStateExportOutcome =
  | {
    readonly ok: true;
    readonly componentState: LocalComponentStateDocument;
    readonly diagnostics: Diagnostic[];
  }
  | { readonly ok: false; readonly diagnostics: Diagnostic[] };

const warning = (code: string, message: string): Diagnostic => ({
  code, message, severity: 'warning', range: { start: 0, end: 0 }, line: 1, column: 1,
});

function documentStateKeys(document: LocalDocument, documentId: string): Set<string> {
  const sourceDigest = localSourceDigest(document.source);
  const keys = new Set<string>();
  for (const node of walkLocalNodes(document.nodes)) {
    if (node.name !== undefined) {
      keys.add(componentStateKey({ documentId, sourceDigest, nodeId: node.id, stateKey: node.attrs?.['state-key'] }));
    }
  }
  return keys;
}

export interface ResolveLocalComponentStateExportOptions {
  readonly documentId?: string;
  readonly configKey?: string;
  readonly legacyConfigKeys?: readonly string[];
}

/**
 * Resolve the component-state sidecar embedded in an interactive export.
 */
export function resolveLocalComponentStateExport(
  document: LocalDocument,
  input: unknown,
  options?: ResolveLocalComponentStateExportOptions,
): LocalComponentStateExportOutcome {
  const parsed = parseLocalComponentStateDocument(input);
  if (!parsed.ok) return parsed;

  const sourceDigest = localSourceDigest(document.source);
  const documentId = resolveDocumentId({ documentId: options?.documentId, sourceDigest });
  const knownKeys = documentStateKeys(document, documentId);
  const diagnostics: Diagnostic[] = [...parsed.diagnostics];
  const records: Record<string, LocalComponentStateRecord> = {};
  const configKey = options?.configKey;
  const savedConfigKey = parsed.document.configKey;
  const effectiveConfigKey = configKey ?? savedConfigKey;

  if (savedConfigKey !== undefined && configKey !== undefined
    && savedConfigKey !== configKey && !(options?.legacyConfigKeys ?? []).includes(savedConfigKey)) {
    diagnostics.push(warning(
      'local.runtime.state.config-mismatch',
      `Saved component state belongs to configuration "${savedConfigKey}", not "${configKey}".`,
    ));
    return {
      ok: true,
      componentState: Object.freeze({ format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT, configKey, records: Object.freeze({}) }),
      diagnostics,
    };
  }

  for (const [key, record] of Object.entries(parsed.records)) {
    if (record.documentId !== undefined && record.documentId !== documentId) {
      diagnostics.push(warning(
        'local.runtime.state.document-mismatch',
        `Saved state key "${key}" belongs to a different document identity (${record.documentId}).`,
      ));
    } else if (!knownKeys.has(key)) {
      diagnostics.push(warning(
        'local.runtime.state.unknown-component',
        `Saved state key "${key}" does not match any component in this document.`,
      ));
    } else {
      records[key] = record;
    }
  }

  return {
    ok: true,
    componentState: Object.freeze({
      format: LOCAL_COMPONENT_STATE_DOCUMENT_FORMAT,
      ...(effectiveConfigKey === undefined ? {} : { configKey: effectiveConfigKey }),
      records: Object.freeze(records),
    }),
    diagnostics,
  };
}
