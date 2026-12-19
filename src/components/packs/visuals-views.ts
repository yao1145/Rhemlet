import { EdgeView } from '../layout/structural-views';
import { ChartView, DiagramView, NodeView, PlotView } from '../shared/visuals';

export const visualsViews = Object.freeze({
  chart: ChartView, plot: PlotView, diagram: DiagramView, node: NodeView, edge: EdgeView,
});
