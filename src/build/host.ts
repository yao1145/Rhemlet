import { realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Diagnostic } from '../local/types';
import type { LocalReactConfig } from '../react/sdk';
import { readLocalConfig } from '../assemblies/default-config';
import { localComponentDigest } from '../sdk/manifest';
import type { LocalComponentDefinition, LocalConfig } from '../sdk/types';
import { buildDiagnostic, isInside, isRecord, messageOf } from './diagnostics';
import type { LocalBuildNoticeInput } from './notices';
import { readLocalStyleResourceInputs, type LocalStyleResourceInput } from './resources';

/** Options accepted by the Node host reader. Root and allowlist come from the host module. */
export interface LocalBuildHostOptions {
  readonly entry: string | URL;
  readonly resources?: readonly LocalStyleResourceInput[];
  readonly notices?: readonly LocalBuildNoticeInput[] | string;
}

export interface LocalBuildHost {
  readonly entry: string;
  readonly root: string;
  readonly allowlist: readonly string[];
  readonly config: LocalConfig;
  readonly reactConfig: LocalReactConfig;
  readonly declared: readonly LocalStyleResourceInput[];
  readonly notices: readonly unknown[];
}

export interface LocalBuildHostResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly host?: LocalBuildHost;
}

const pick = (source: Record<string, unknown>, key: string): unknown => (Object.hasOwn(source, key) ? source[key] : undefined);

function fileUrlToPath(value: URL, label: string, diagnostics: Diagnostic[]): string | null {
  if (value.protocol !== 'file:') {
    diagnostics.push(buildDiagnostic('local.build.host', `${label} must be a file: URL or a path.`));
    return null;
  }
  const clean = new URL(value.href);
  clean.search = '';
  clean.hash = '';
  try { return fileURLToPath(clean); }
  catch { diagnostics.push(buildDiagnostic('local.build.host', `${label} is not a valid file: URL.`)); return null; }
}

function pathFromValue(value: unknown, base: string, label: string, diagnostics: Diagnostic[]): string | null {
  if (value instanceof URL) return fileUrlToPath(value, label, diagnostics);
  if (typeof value === 'string' && value.trim().length > 0) {
    if (!value.startsWith('file:')) return resolve(base, value);
    try { return fileUrlToPath(new URL(value), label, diagnostics); }
    catch { diagnostics.push(buildDiagnostic('local.build.host', `${label} is not a valid file: URL.`)); return null; }
  }
  diagnostics.push(buildDiagnostic('local.build.host', `${label} must be a file: URL or a path.`));
  return null;
}

async function resolveRealDirectory(
  value: unknown,
  base: string,
  label: string,
  notDirMsg: string,
  unreadablePrefix: string,
  diagnostics: Diagnostic[],
): Promise<string | null> {
  const candidate = pathFromValue(value, base, label, diagnostics);
  if (!candidate) return null;
  try {
    const real = await realpath(candidate);
    if (!(await stat(real)).isDirectory()) {
      diagnostics.push(buildDiagnostic('local.build.host', notDirMsg));
      return null;
    }
    return real;
  } catch (error) {
    diagnostics.push(buildDiagnostic('local.build.host', `${unreadablePrefix}: ${messageOf(error)}`));
    return null;
  }
}

function readImplementation(definition: LocalComponentDefinition, components: readonly unknown[], diagnostics: Diagnostic[]): void {
  const fail = (message: string) => diagnostics.push(buildDiagnostic('local.build.config', message));
  const implementation = components.find((entry) => isRecord(entry) && isRecord(entry.definition) && entry.definition.id === definition.id);
  if (!isRecord(implementation) || !isRecord(implementation.definition)) {
    return void fail(`reactConfig is missing an implementation for ${definition.id}@${definition.version}.`);
  }
  const manifest = implementation.definition as unknown as LocalComponentDefinition;
  if (manifest.name !== definition.name || manifest.version !== definition.version) {
    return void fail(`reactConfig implementation ${definition.id} does not match the declared name or version.`);
  }
  let digest: string;
  try { digest = localComponentDigest(manifest); }
  catch (error) { return void fail(`reactConfig implementation ${definition.id} has an invalid manifest: ${messageOf(error)}`); }
  if (digest !== localComponentDigest(definition)) {
    return void fail(`reactConfig implementation ${definition.id} does not match the declared manifest contract.`);
  }
  if (implementation.digest !== undefined && implementation.digest !== digest) {
    fail(`reactConfig implementation ${definition.id} has a stale digest.`);
  }
}

function mergeDeclared(lists: readonly (readonly LocalStyleResourceInput[])[], diagnostics: Diagnostic[]): LocalStyleResourceInput[] {
  const key = (r: LocalStyleResourceInput) => JSON.stringify({ id: r.id, css: r.css, path: r.path, base: r.base });
  const byId = new Map<string, LocalStyleResourceInput>();
  for (const list of lists) {
    for (const input of list) {
      const previous = byId.get(input.id);
      if (previous) {
        if (key(previous) !== key(input)) {
          diagnostics.push(buildDiagnostic('local.build.resource-conflict', `Resource "${input.id}" is declared by the host and the build options with different contents.`));
        }
        continue;
      }
      byId.set(input.id, input);
    }
  }
  return [...byId.values()];
}

/** Load and validate the explicit Node-loadable host module before resource collection. */
export async function readLocalBuildHost(options: LocalBuildHostOptions): Promise<LocalBuildHostResult> {
  const diagnostics: Diagnostic[] = [];
  const entryPath = pathFromValue(options.entry, process.cwd(), 'entry', diagnostics);
  if (!entryPath) return { diagnostics: Object.freeze(diagnostics) };

  let module: Record<string, unknown>;
  try {
    const stamp = await stat(entryPath).then((info) => Math.trunc(info.mtimeMs)).catch(() => 0);
    module = await import(`${pathToFileURL(entryPath).href}?rmd=${stamp}`) as Record<string, unknown>;
  } catch (error) {
    diagnostics.push(buildDiagnostic('local.build.host-import', `The host entry could not be imported by Node: ${messageOf(error)}`));
    return { diagnostics: Object.freeze(diagnostics) };
  }

  const rawConfig = pick(module, 'config');
  const rawReactConfig = pick(module, 'reactConfig');
  const rawRoot = pick(module, 'root');
  const rawAllowlist = pick(module, 'allowlist');

  let config: LocalConfig | null = null;
  if (rawConfig === undefined) {
    diagnostics.push(buildDiagnostic('local.build.host', 'The host entry must export "config".'));
  } else {
    try {
      config = readLocalConfig(rawConfig);
      if (isRecord(rawConfig) && typeof rawConfig.key === 'string' && rawConfig.key !== config.key) {
        diagnostics.push(buildDiagnostic('local.build.config-key', 'The host config.key is stale; use the key computed by createLocalConfig or readLocalConfig.'));
      }
    } catch (error) {
      diagnostics.push(buildDiagnostic('local.build.config', `The host config is invalid: ${messageOf(error)}`));
    }
  }

  let reactConfig: LocalReactConfig | null = null;
  if (rawReactConfig === undefined) {
    diagnostics.push(buildDiagnostic('local.build.host', 'The host entry must export a prepared "reactConfig".'));
  } else if (!isRecord(rawReactConfig) || rawReactConfig.config === undefined) {
    diagnostics.push(buildDiagnostic('local.build.host', 'reactConfig must expose its LocalConfig as reactConfig.config.'));
  } else {
    let reactConfigConfig: LocalConfig | null = null;
    try { reactConfigConfig = readLocalConfig(rawReactConfig.config); }
    catch (error) { diagnostics.push(buildDiagnostic('local.build.config', `reactConfig.config is invalid: ${messageOf(error)}`)); }
    if (reactConfigConfig && config) {
      if (reactConfigConfig.key !== config.key) {
        diagnostics.push(buildDiagnostic('local.build.config', 'reactConfig.config.key does not match the exported LocalConfig key.'));
      }
      if (JSON.stringify(reactConfigConfig.themes) !== JSON.stringify(config.themes)) {
        diagnostics.push(buildDiagnostic('local.build.config', 'reactConfig.config themes do not match the exported LocalConfig themes.'));
      }
    }
    if (!Array.isArray(rawReactConfig.components)) {
      diagnostics.push(buildDiagnostic('local.build.host', 'reactConfig.components must be an array.'));
    } else if (config) {
      for (const definition of config.components) readImplementation(definition, rawReactConfig.components, diagnostics);
    }
    reactConfig = rawReactConfig as unknown as LocalReactConfig;
  }

  const root = rawRoot === undefined
    ? (diagnostics.push(buildDiagnostic('local.build.host', 'The host entry must export an explicit "root".')), null)
    : await resolveRealDirectory(rawRoot, dirname(entryPath), 'root', 'root must be a directory.', 'root is not readable', diagnostics);

  let entry: string | null = null;
  try { entry = await realpath(entryPath); }
  catch (error) { diagnostics.push(buildDiagnostic('local.build.host', `entry is not readable: ${messageOf(error)}`)); }
  if (root && entry && !isInside(root, entry)) {
    diagnostics.push(buildDiagnostic('local.build.host', 'The host entry must be inside the declared root.'));
  }

  let allowlist: string[] = [];
  if (rawAllowlist === undefined) {
    diagnostics.push(buildDiagnostic('local.build.host', 'The host entry must export an explicit "allowlist".'));
  } else if (!Array.isArray(rawAllowlist) || rawAllowlist.length === 0) {
    diagnostics.push(buildDiagnostic('local.build.host', 'allowlist must be a non-empty array of directories.'));
  } else if (root) {
    for (const item of rawAllowlist) {
      const real = await resolveRealDirectory(
        item, root, 'allowlist entry', 'Every allowlist entry must be a directory.', 'An allowlist directory is not readable', diagnostics,
      );
      if (!real) continue;
      if (!isInside(root, real)) {
        diagnostics.push(buildDiagnostic('local.build.host', 'Every allowlist directory must be inside root.'));
        continue;
      }
      allowlist.push(real);
    }
    allowlist = [...new Set(allowlist)];
  }

  const declared = mergeDeclared([
    readLocalStyleResourceInputs(pick(module, 'resources') ?? pick(module, 'styles'), 'resources', diagnostics),
    readLocalStyleResourceInputs(options.resources, 'options.resources', diagnostics),
  ], diagnostics);
  const hostNotices = pick(module, 'notices');
  const notices = [options.notices, hostNotices].filter((value): value is readonly unknown[] | string => value !== undefined);

  if (!config || !reactConfig || !root || !entry || allowlist.length === 0) {
    return { diagnostics: Object.freeze(diagnostics) };
  }
  return {
    diagnostics: Object.freeze(diagnostics),
    host: Object.freeze({ entry, root, allowlist: Object.freeze(allowlist), config, reactConfig, declared: Object.freeze(declared), notices: Object.freeze(notices) }),
  };
}
