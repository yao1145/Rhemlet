import { visualsPack } from '../../presets/packs';
import { visualsViews } from './visuals-views';
import { mountOfficialPreset } from '../mount-preset';
import visualBaseCss from 'virtual:rhm-visual-styles/shared';
import graphicsCss from 'virtual:rhm-visual-styles/visuals';
import chartCss from '../chart/chart.css?inline';
import diagramCss from '../diagram/diagram.css?inline';
import mafsCoreCss from 'mafs/core.css?inline';
import mafsCss from '../plot/mafs.css?inline';

export const visualsReactPack = mountOfficialPreset(visualsPack, visualsViews, [
  { id: 'rhemlet/visual-base.css', css: visualBaseCss },
  { id: 'rhemlet/graphics.css', css: graphicsCss },
  { id: 'rhemlet/chart.css', css: chartCss },
  { id: 'rhemlet/diagram.css', css: diagramCss },
  { id: 'rhemlet/mafs-core.css', css: `@layer rhm.reset { ${mafsCoreCss} }` },
  { id: 'rhemlet/mafs.css', css: mafsCss },
]);
export default visualsReactPack;
