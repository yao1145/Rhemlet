import { dataPack } from '../../presets/packs';
import { dataViews } from './data-views';
import { mountOfficialPreset } from '../mount-preset';
import visualBaseCss from 'virtual:rmd-visual-styles/shared';
import dataCss from 'virtual:rmd-visual-styles/data';

export const dataReactPack = mountOfficialPreset(dataPack, dataViews, [
  { id: 'reactive-md/visual-base.css', css: visualBaseCss },
  { id: 'reactive-md/data-visuals.css', css: dataCss },
]);
export default dataReactPack;
