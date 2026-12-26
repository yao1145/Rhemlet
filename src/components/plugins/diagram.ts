import { EdgeView } from '../layout/layout';
import { DiagramView, NodeView } from '../shared/diagram-view';
import { selectOfficialPreset } from '../../presets/plugin-packs';
import { mountOfficialPreset } from '../mount-preset';
import visualsCss from '../shared/visuals.css?inline';
import diagramCss from '../diagram/diagram.css?inline';

const views = {
  edge: EdgeView,
  diagram: DiagramView,
  node: NodeView,
};
const preset = selectOfficialPreset('rhemlet/diagram', Object.keys(views));

export default mountOfficialPreset(preset, views, [
  { id: 'rhemlet/visuals.css', css: visualsCss },
  { id: 'rhemlet/diagram.css', css: diagramCss },
]);
