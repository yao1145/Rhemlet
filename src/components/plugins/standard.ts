import { defaultReactPresetPackage } from '../default-preset';
import controls from '../packs/controls';
import layout from '../packs/layout';
import data from '../packs/data';
import visuals from '../packs/visuals';
import { defineReactPreset } from '../../react/package-core';

/** Preserve the Standard identity, including its manifest order and config key. */
export default defineReactPreset({
  ...defaultReactPresetPackage,
  resources: [controls, layout, data, visuals].flatMap(pack => pack.resources ?? []),
});
