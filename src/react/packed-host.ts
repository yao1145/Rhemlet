import { LOCAL_PRESET_PROTOCOL, LOCAL_REACT_PRESET_PROTOCOL } from '../sdk/version';
import { createReactHostWithBase, deriveLocalReactPreset, type LocalReactHostInput, type LocalReactPresetPackage } from './package-core';
import type { LocalReactComponent } from './component-api';

const empty: LocalReactPresetPackage = {
  protocol: LOCAL_REACT_PRESET_PROTOCOL,
  preset: { protocol: LOCAL_PRESET_PROTOCOL, id: 'reactive-md/empty', version: '1.0.0', components: [] },
  components: [],
};

export type LocalPackedReactHostInput = Omit<LocalReactHostInput, 'presets'> & {
  readonly presets?: readonly LocalReactPresetPackage[];
};

export function createReactHost(input: LocalPackedReactHostInput = {}) {
  const installed = new Map<string, LocalReactComponent>();
  const presets = (input.presets ?? []).map(pack => {
    const repeated: string[] = [];
    for (const component of pack.components) {
      const { id, name } = component.definition;
      const previous = installed.get(id);
      if (previous === undefined) installed.set(id, component);
      else if (previous.digest === component.digest && previous.render === component.render && previous.renderStatic === component.renderStatic) repeated.push(name);
    }
    return repeated.length ? deriveLocalReactPreset(pack, { exclude: repeated }) : pack;
  });
  return createReactHostWithBase({ ...input, presets }, empty);
}
