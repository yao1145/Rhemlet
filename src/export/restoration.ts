import { restorationForConfig, checkRestorationRequirements, localThemeContractDigest } from './restoration-core';
import type { Diagnostic, LocalDocument } from '../local/types';
import { createLocalConfig, readLocalConfig } from '../assemblies/default-config';
import { localAssemblyIdentity, localAssemblySeal, type LocalAssemblyIdentity } from '../sdk/assembly';
import { localHash } from '../sdk/hash';
import type { LocalConfig, LocalComponentRequirement } from '../sdk/types';
import type { LocalStyleResource } from '../sdk/theme';
import { LOCAL_SDK_VERSION } from '../sdk/version';

export interface LocalResourceRequirement { readonly id: string; readonly digest: string }
export interface LocalVersionedComponentRequirement extends LocalComponentRequirement { readonly range: string }
export interface LocalThemeRequirement { readonly id: string; readonly name: string; readonly version: string; readonly digest: string }
export interface LocalRestorationRequirements {
  readonly protocol: 'reactive-md-restore/v1';
  readonly sdk: string;
  readonly configKey: string;
  readonly sourceDigest: string;
  readonly target: 'static' | 'ssr' | 'offline';
  readonly components: readonly LocalVersionedComponentRequirement[];
  readonly themes: readonly LocalThemeRequirement[];
  readonly resources: readonly LocalResourceRequirement[];
  readonly assembly?: LocalAssemblyIdentity;
}
export interface LocalStandaloneBundleManifest {
  readonly protocol: 'reactive-md-bundle/v1';
  readonly sdkVersion: string;
  readonly configKey: string;
  readonly scriptDigest: string;
  readonly themes: readonly LocalThemeRequirement[];
  readonly assembly?: LocalAssemblyIdentity;
  readonly seal?: string;
}

export { localExportContentDigest, localThemeContractDigest } from './restoration-core';

export function createLocalBundleManifest(script: string, config: LocalConfig): LocalStandaloneBundleManifest {
  const installed = readLocalConfig(config);
  return Object.freeze({
    protocol: 'reactive-md-bundle/v1',
    sdkVersion: LOCAL_SDK_VERSION,
    configKey: installed.key,
    scriptDigest: localHash(script),
    assembly: localAssemblyIdentity(installed),
    seal: localAssemblySeal(installed),
    themes: Object.freeze(installed.themes.map((t) => Object.freeze({
      id: t.id, name: t.name, version: t.version, digest: localThemeContractDigest(t),
    }))),
  });
}

export const createLocalRestorationRequirements = (
  document: LocalDocument, config: LocalConfig, target: LocalRestorationRequirements['target'], resources: readonly LocalStyleResource[] = [],
): LocalRestorationRequirements => restorationForConfig(document, readLocalConfig(config), target, resources);

export const validateLocalRestorationRequirements = (
  value: unknown,
  options: { readonly config?: LocalConfig; readonly source: string; readonly resources?: readonly LocalStyleResource[]; readonly document?: LocalDocument },
): Diagnostic[] => checkRestorationRequirements((c) => (c === undefined ? createLocalConfig() : readLocalConfig(c)), value, options);
