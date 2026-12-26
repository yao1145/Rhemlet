import { localComponentDigest, localJsonByteLength, MAX_LOCAL_SDK_COMPONENTS, readLocalComponentManifest } from '../sdk/manifest';
import { readAssemblyConfig } from '../assemblies/config-core';
import type { LocalComponentDefinition, LocalConfig, LocalExtensionRequirements } from '../sdk/types';
import type { Diagnostic, LocalDocument, LocalNode } from '../local/types';

const MAX_CARRIED_DEFINITIONS = MAX_LOCAL_SDK_COMPONENTS + 64;
const MAX_CARRIED_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_SCANNED_NODES = 500_000;

export const extensionDiagnostic = (code: string, message: string): Diagnostic => ({
  code, message, severity: 'error', range: { start: 0, end: 0 }, line: 1, column: 1,
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const matchesContract = (def: LocalComponentDefinition, e: { id: string; name?: string; version: string; digest: string }) =>
  def.id === e.id && (e.name === undefined || def.name === e.name) && def.version === e.version && localComponentDigest(def) === e.digest;
const isRequirementEntry = (e: unknown, maxLen = Infinity): e is { id: string; name: string; version: string; digest: string } =>
  isRecord(e) && ['id', 'name', 'version', 'digest'].every((k) => typeof e[k] === 'string' && (e[k] as string).length <= maxLen);

/** Requirements select installed implementations; they never load or execute code. */
export function validateLocalExtensionRequirements(
  requirements: unknown,
  config?: LocalConfig,
  readConfig: (value: unknown) => LocalConfig = readAssemblyConfig,
): Diagnostic[] {
  if (requirements === undefined) return [];
  const diagnostics: Diagnostic[] = [];
  const fail = (message: string) => diagnostics.push(extensionDiagnostic('local.extension.requirements', message));
  try {
    if (!isRecord(requirements)) { fail('Extension requirements must be a plain object.'); return diagnostics; }
    const value = requirements as unknown as LocalExtensionRequirements;
    if (value.protocol !== 'reactive-md-extensions/v1' || !Array.isArray(value.components) || value.components.length > MAX_LOCAL_SDK_COMPONENTS) {
      fail('Unsupported or oversized extension requirements.');
      return diagnostics;
    }
    const installed = config === undefined ? undefined : readConfig(config);
    const seen = new Set<string>();
    for (const entry of value.components) {
      if (!isRequirementEntry(entry, 256) || seen.has(entry.id)) { fail('Invalid or duplicate component requirement.'); continue; }
      seen.add(entry.id);
      const def = installed?.registry.find((item) => item.id === entry.id);
      if (!def) fail(`Component ${entry.id}@${entry.version} is not installed in this host.`);
      else if (!matchesContract(def, entry)) fail(`Component ${entry.id}@${entry.version} does not match the installed component contract.`);
    }
  } catch (error) { fail(errorMessage(error)); }
  return diagnostics;
}

export interface LocalComponentContractCheck {
  readonly document: LocalDocument;
  readonly installed: readonly LocalComponentDefinition[];
  readonly externalNames?: ReadonlySet<string>;
}

function readCarriedDefinitions(document: LocalDocument) {
  const diagnostics: Diagnostic[] = [];
  const fail = (message: string) => diagnostics.push(extensionDiagnostic('local.extension.contract-metadata', message));
  const raw = (document as { componentDefinitions?: unknown }).componentDefinitions;
  if (raw === undefined) return { definitions: [] as LocalComponentDefinition[], diagnostics };
  if (!Array.isArray(raw)) { fail('Carried component definitions must be an array.'); return { definitions: [], diagnostics }; }
  if (raw.length > MAX_CARRIED_DEFINITIONS) { fail(`Carried component definitions exceed the ${MAX_CARRIED_DEFINITIONS}-entry budget.`); return { definitions: [], diagnostics }; }
  const bytes = localJsonByteLength(raw);
  if (!Number.isFinite(bytes) || bytes > MAX_CARRIED_METADATA_BYTES) {
    fail(`Carried component definitions exceed the ${MAX_CARRIED_METADATA_BYTES}-byte budget.`);
    return { definitions: [], diagnostics };
  }
  const definitions: LocalComponentDefinition[] = [];
  raw.forEach((item, index) => {
    try { definitions.push(readLocalComponentManifest(item)); }
    catch (error) { fail(`Carried component definition ${index} is invalid: ${errorMessage(error)}`); }
  });
  return { definitions, diagnostics };
}

function collectHostComponentNodes(document: LocalDocument) {
  const names = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  if (!Array.isArray(document.nodes)) {
    diagnostics.push(extensionDiagnostic('local.extension.contract-metadata', 'Document nodes must be an array.'));
    return { names, diagnostics };
  }
  const stack: LocalNode[] = [...document.nodes];
  let visited = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (++visited > MAX_SCANNED_NODES) {
      diagnostics.push(extensionDiagnostic('local.extension.contract-metadata', 'Document component scan exceeded its node budget.'));
      break;
    }
    if ((node.type === 'hostComponent' || node.type === 'component') && typeof node.name === 'string' && node.name) names.add(node.name);
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return { names, diagnostics };
}

/** Preflight compiled component contracts against installed manifests. */
export function validateLocalComponentContracts(check: LocalComponentContractCheck): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const fail = (message: string) => diagnostics.push(extensionDiagnostic('local.extension.contract', message));
  try {
    const { document, installed, externalNames } = check;
    const carried = readCarriedDefinitions(document);
    diagnostics.push(...carried.diagnostics);

    const byId = new Map(installed.map((d) => [d.id, d]));
    const byName = new Map(installed.map((d) => [d.name, d]));
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const def of carried.definitions) {
      if (seenIds.has(def.id) || seenNames.has(def.name)) { fail(`Carried component definition ${def.id} is declared more than once.`); continue; }
      seenIds.add(def.id);
      seenNames.add(def.name);
      const target = byId.get(def.id) ?? byName.get(def.name);
      if (!target) fail(`Carried component ${def.id}@${def.version} is not installed in this host.`);
      else if (!matchesContract(target, { id: def.id, name: def.name, version: def.version, digest: localComponentDigest(def) })) {
        fail(`Carried component ${def.id}@${def.version} does not match the installed component contract.`);
      }
    }

    if (externalNames && externalNames.size > 0) {
      const used = collectHostComponentNodes(document);
      diagnostics.push(...used.diagnostics);
      const requirements = new Map<string, { id: string; name: string; version: string; digest: string }>();
      const raw = document.extensions as unknown;
      if (isRecord(raw) && raw.protocol === 'reactive-md-extensions/v1' && Array.isArray(raw.components) && raw.components.length <= MAX_LOCAL_SDK_COMPONENTS) {
        for (const entry of raw.components) if (isRequirementEntry(entry)) requirements.set(entry.name, entry);
      }
      for (const name of used.names) {
        if (!externalNames.has(name)) continue;
        const target = byName.get(name);
        if (!target) { fail(`Component <${name}> is used but no matching installed component contract exists.`); continue; }
        const req = requirements.get(name);
        if (!req) fail(`Component <${name}> is used but the document has no extension requirement for ${target.id}@${target.version}.`);
        else if (!matchesContract(target, { id: req.id, version: req.version, digest: req.digest })) {
          fail(`Component <${name}> requirement does not match the installed ${target.id}@${target.version}.`);
        }
      }
    }
  } catch (error) { fail(errorMessage(error)); }
  return diagnostics;
}
