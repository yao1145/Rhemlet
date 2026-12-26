import { dataPack } from '../../presets/packs';
import { dataViews } from './data-views';
import { mountOfficialPreset } from '../mount-preset';
import visualBaseCss from 'virtual:rhm-visual-styles/shared';
import dataCss from 'virtual:rhm-visual-styles/data';

export const dataReactPack = mountOfficialPreset(dataPack, dataViews, [
  { id: 'rhemlet/visual-base.css', css: visualBaseCss },
  { id: 'rhemlet/data-visuals.css', css: dataCss },
]);
export default dataReactPack;
