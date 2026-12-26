import { controlsPack } from '../../presets/packs';
import { controlsViews } from './controls-views';
import { mountOfficialPreset } from '../mount-preset';
import controlsCss from '../controls/controls.css?inline';
import mafsCoreCss from 'mafs/core.css?inline';
import mafsCss from '../plot/mafs.css?inline';

export const controlsReactPack = mountOfficialPreset(controlsPack, controlsViews, [
  { id: 'rhemlet/controls.css', css: controlsCss },
  { id: 'rhemlet/mafs-core.css', css: `@layer rhm.reset { ${mafsCoreCss} }` },
  { id: 'rhemlet/mafs.css', css: mafsCss },
]);
export default controlsReactPack;
