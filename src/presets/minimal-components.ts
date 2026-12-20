import type { LocalComponentDefinition } from '../sdk/types';
import { minimalManifestAuthoring } from './minimal-authoring';
import { defineMinimalComponents } from './minimal-semantics';

/**
 * Authored assembly of the 19-component minimal preset, decoupled from the
 * remaining 30 default component manifests.
 */
export const MINIMAL_COMPONENT_DEFINITIONS: readonly LocalComponentDefinition[] =
  defineMinimalComponents(minimalManifestAuthoring);
