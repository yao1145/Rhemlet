import { LOCAL_KERNEL_DECLARATIONS } from '../contracts/schema-core';
import type { LocalComponentRender, LocalReactPreset } from '../react/component-api';
import defaultPreset from '../presets/default';
import { mountOfficialPreset } from './mount-preset';
import { controlsViews } from './packs/controls-views';
import { layoutViews } from './packs/layout-views';
import { dataViews } from './packs/data-views';
import { visualsViews } from './packs/visuals-views';

function NullView() {
  return null;
}

/** Standard uses the same implementations as the independently installable packs. */
export const DEFAULT_COMPONENT_VIEWS: Readonly<Record<string, LocalComponentRender>> = Object.freeze({
  ...controlsViews,
  ...layoutViews,
  ...dataViews,
  ...visualsViews,
  ...Object.fromEntries(LOCAL_KERNEL_DECLARATIONS.map(({ name }) => [name, NullView])),
});

export const defaultReactPresetPackage = mountOfficialPreset(defaultPreset, DEFAULT_COMPONENT_VIEWS);

export const defaultReactPreset: LocalReactPreset = Object.freeze({
  id: defaultPreset.id,
  version: defaultPreset.version,
  components: defaultReactPresetPackage.components,
});

export function createDefaultReactPreset(): LocalReactPreset {
  return defaultReactPreset;
}
