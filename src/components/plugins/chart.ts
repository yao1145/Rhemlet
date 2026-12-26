import { ChartView } from '../shared/chart-view';
import { ColumnView } from '../layout/structural-views';
import { selectOfficialPreset } from '../../presets/plugin-packs';
import { mountOfficialPreset } from '../mount-preset';
import visualsCss from '../shared/visuals.css?inline';
import chartCss from '../chart/chart.css?inline';

const views = {
  chart: ChartView,
  column: ColumnView,
};
const preset = selectOfficialPreset('rhemlet/chart', Object.keys(views));

export default mountOfficialPreset(preset, views, [
  { id: 'rhemlet/visuals.css', css: visualsCss },
  { id: 'rhemlet/chart.css', css: chartCss },
]);
