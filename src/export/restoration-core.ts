import type { Diagnostic, LocalDocument } from '../local/types';
import { localAssemblyIdentity, localConfigKeyMatches } from '../sdk/assembly';
import { localHash } from '../sdk/hash';
import { localComponentDigest, localJsonByteLength } from '../sdk/manifest';
import type { LocalConfig } from '../sdk/types';
import type { LocalStyleResource, LocalThemePackage } from '../sdk/theme';
import { LOCAL_SDK_VERSION, localVersionSatisfies, parseLocalVersionRange } from '../sdk/version';
import { readLocalExportResources } from './resources';
import type { LocalRestorationRequirements } from './restoration';

/** Content identities detect mismatches; they are not a code sandbox or signature. */
export const localExportContentDigest = localHash;

export const localThemeContractDigest = (theme: LocalThemePackage): string => localHash(JSON.stringify([
  theme.id, theme.name, theme.version, theme.protocol, theme.colorSchemes,
  theme.css.map(({ id, css }) => [id, css]), ...(theme.fonts ? [theme.fonts] : []),
]));

export function restorationForConfig(
  document: LocalDocument,
  installed: LocalConfig,
  target: LocalRestorationRequirements['target'],
  resources: readonly LocalStyleResource[] = [],
): LocalRestorationRequirements {
  const used = new Set<string>();
  const stack = [...document.nodes];
  while (stack.length) {
    const node = stack.pop()!;
    if ((node.type === 'component' || node.type === 'hostComponent') && node.name) used.add(node.name);
    if (node.children) stack.push(...node.children);
  }
  const components = installed.registry
    .filter((c) => used.has(c.name))
    .map((c) => Object.freeze({ id: c.id, name: c.name, version: c.version, range: c.version, digest: localComponentDigest(c) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const themes = installed.themes
    .filter((t) => t.name === document.theme)
    .map((t) => Object.freeze({ id: t.id, name: t.name, version: t.version, digest: localThemeContractDigest(t) }));
  return Object.freeze({
    protocol: 'reactive-md-restore/v1',
    sdk: `^${LOCAL_SDK_VERSION}`,
    configKey: installed.key,
    sourceDigest: localHash(document.source),
    target,
    components: Object.freeze(components),
    themes: Object.freeze(themes),
    assembly: localAssemblyIdentity(installed),
    resources: Object.freeze(resources.map((r) => Object.freeze({ id: r.id, digest: localHash(r.css) }))),
  });
}

const ALLOWED_KEYS = new Set(['protocol', 'sdk', 'configKey', 'sourceDigest', 'target', 'components', 'themes', 'resources', 'assembly']);
const COMPONENT_FIELDS = ['id', 'name', 'version', 'range', 'digest'] as const;
const THEME_FIELDS = ['id', 'name', 'version', 'digest'] as const;
const RESOURCE_FIELDS = ['id', 'digest'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const boundedString = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;

function forEachUnique(
  list: readonly unknown[],
  fields: readonly string[],
  label: string,
  fail: (kind: string, message: string) => void,
  visit: (entry: Record<string, string>) => void,
): Set<string> {
  const seen = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry) || !fields.every((k) => boundedString(entry[k])) || seen.has(entry.id as string)
      || (fields.includes('range') && !parseLocalVersionRange(entry.range as string))) {
      fail('metadata', `Invalid or duplicate ${label} restoration requirement.`);
      continue;
    }
    seen.add(entry.id as string);
    visit(entry as Record<string, string>);
  }
  return seen;
}

export function checkRestorationRequirements(
  readConfig: (value?: LocalConfig) => LocalConfig,
  value: unknown,
  options: { readonly config?: LocalConfig; readonly source: string; readonly resources?: readonly LocalStyleResource[]; readonly document?: LocalDocument },
): Diagnostic[] {
  if (value === undefined) return [];
  const diagnostics: Diagnostic[] = [];
  const fail = (kind: string, message: string) => diagnostics.push({
    code: `local.extension.restore-${kind}`, message, severity: 'error', range: { start: 0, end: 0 }, line: 1, column: 1,
  } as Diagnostic);
  try {
    if (!isRecord(value) || localJsonByteLength(value) > 256 * 1024 || value.protocol !== 'reactive-md-restore/v1'
      || !boundedString(value.sdk) || !boundedString(value.configKey) || !boundedString(value.sourceDigest)
      || !['static', 'ssr', 'offline'].includes(value.target as string)
      || !Array.isArray(value.components) || value.components.length > 192
      || !Array.isArray(value.themes) || value.themes.length > 16
      || !Array.isArray(value.resources) || value.resources.length > 128) {
      fail('metadata', 'Invalid or oversized restoration requirements.');
      return diagnostics;
    }
    if (Object.keys(value).some((k) => !ALLOWED_KEYS.has(k))) fail('metadata', 'Unknown restoration requirement field.');
    const config = readConfig(options.config);
    const target = value.target as LocalRestorationRequirements['target'];
    if (!parseLocalVersionRange(value.sdk) || !localVersionSatisfies(LOCAL_SDK_VERSION, value.sdk)) {
      fail('sdk', `SDK ${LOCAL_SDK_VERSION} does not satisfy ${value.sdk}.`);
    }
    if (!localConfigKeyMatches(config, value.configKey)) {
      fail('config', 'The installed configuration differs from the exported configuration.');
    }
    if (value.assembly !== undefined) {
      if (!isRecord(value.assembly) || value.assembly.protocol !== 'reactive-md-assembly-seal/v1'
        || !boundedString(value.assembly.configKey) || !localConfigKeyMatches(config, value.assembly.configKey)) {
        fail('assembly', 'The exported assembly identity is invalid or belongs to another configuration.');
      } else if (value.assembly.fontDigest !== undefined && value.assembly.fontDigest !== localAssemblyIdentity(config).fontDigest) {
        fail('assembly', 'Host font aliases differ from the exported configuration.');
      }
    }
    if (localHash(options.source) !== value.sourceDigest) {
      fail('source', 'The source differs from the exported source. Recompile before restoring state.');
    }

    const expected = options.document ? restorationForConfig(options.document, config, target) : undefined;
    const caps = target === 'offline' ? ['interactive', 'static', 'offline'] as const : [target] as const;
    const seenComponents = forEachUnique(value.components, COMPONENT_FIELDS, 'component', fail, (entry) => {
      const installed = config.registry.find((c) => c.id === entry.id);
      if (!installed) { fail('component-missing', `Required component ${entry.id}@${entry.version} is not installed.`); return; }
      if (!localVersionSatisfies(installed.version, entry.range)) {
        fail('version', `Component ${entry.id}@${installed.version} does not satisfy ${entry.range}.`);
      }
      if (installed.version !== entry.version || installed.name !== entry.name || localComponentDigest(installed) !== entry.digest) {
        fail('contract', `Component ${entry.id}@${entry.version} differs from the installed contract. Recompile and validate state before upgrading.`);
      }
      for (const cap of caps) if (!installed.capabilities[cap]) fail('capability', `Component ${entry.id} cannot render ${cap}.`);
    });
    for (const c of expected?.components ?? []) {
      if (!seenComponents.has(c.id)) fail('component-missing', `Used component ${c.id} is missing from restoration requirements.`);
    }

    const seenThemes = forEachUnique(value.themes, THEME_FIELDS, 'theme', fail, (entry) => {
      const theme = config.themes.find((t) => t.id === entry.id);
      if (!theme || theme.name !== entry.name || theme.version !== entry.version || localThemeContractDigest(theme) !== entry.digest) {
        fail('theme', `Required theme ${entry.id}@${entry.version} does not match the installed theme.`);
      }
    });
    const selectedTheme = options.document ? config.themes.find((t) => t.name === options.document!.theme) : undefined;
    if (selectedTheme && !seenThemes.has(selectedTheme.id)) {
      fail('theme', `Selected theme ${selectedTheme.id} is missing from restoration requirements.`);
    }

    const checked = readLocalExportResources(options.resources ?? []);
    diagnostics.push(...checked.diagnostics);
    const resources = new Map(checked.resources.map((r) => [r.id, r.css]));
    const seenResources = forEachUnique(value.resources, RESOURCE_FIELDS, 'style', fail, (entry) => {
      const css = resources.get(entry.id);
      if (css === undefined) fail('resource-missing', `Required style resource ${entry.id} is missing before state restoration.`);
      else if (localHash(css) !== entry.digest) fail('resource-digest', `Style resource ${entry.id} differs from the exported content.`);
    });
    if (expected && options.document) {
      const usedIds = new Set(expected.components.map((c) => c.id));
      const required = [
        ...config.registry.filter((c) => usedIds.has(c.id)).flatMap((c) => c.styles ?? []),
        ...config.themes.filter((t) => t.name === options.document!.theme).flatMap((t) => t.css.map((r) => r.id)),
      ];
      for (const id of required) {
        if (!seenResources.has(id) || !resources.has(id)) {
          fail('resource-missing', `Used style resource ${id} is required before state restoration.`);
        }
      }
    }
  } catch (error) {
    fail('metadata', error instanceof Error ? error.message : String(error));
  }
  return diagnostics;
}
