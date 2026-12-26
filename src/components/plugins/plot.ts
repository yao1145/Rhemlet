import { CoordinateView } from '../plot/coordinate';
import { PlotView } from '../shared/plot-view';
import { selectOfficialPreset } from '../../presets/plugin-packs';
import { mountOfficialPreset } from '../mount-preset';
import visualsCss from '../shared/visuals.css?inline';
import mafsCoreCss from 'mafs/core.css?inline';
import mafsCss from '../plot/mafs.css?inline';

const views = {
  coordinate: CoordinateView,
  plot: PlotView,
};
const preset = selectOfficialPreset('rhemlet/plot', Object.keys(views));

export default mountOfficialPreset(preset, views, [
  { id: 'rhemlet/visuals.css', css: visualsCss },
  { id: 'rhemlet/mafs-core.css', css: `@layer rhm.reset { ${mafsCoreCss} }` },
  { id: 'rhemlet/mafs.css', css: mafsCss },
]);
