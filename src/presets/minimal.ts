import { defineLocalPreset } from '../sdk/preset-core';
import { LOCAL_PRESET_PROTOCOL } from '../sdk/version';
import { DEFAULT_PRESET_VERSION, MINIMAL_PRESET_ID } from './identity';
import { MINIMAL_COMPONENT_DEFINITIONS } from './minimal-components';

export const minimalPreset = defineLocalPreset({
  id: MINIMAL_PRESET_ID,
  version: DEFAULT_PRESET_VERSION,
  protocol: LOCAL_PRESET_PROTOCOL,
  components: MINIMAL_COMPONENT_DEFINITIONS,
  dependencies: [],
});

export default minimalPreset;
