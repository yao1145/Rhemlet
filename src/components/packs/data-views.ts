import { ColumnView } from '../layout/structural-views';
import { DataTableView } from '../table/data-table';
import { TableView, TimelineView } from '../shared/data-visuals';

export const dataViews = Object.freeze({
  column: ColumnView, 'data-table': DataTableView, table: TableView, timeline: TimelineView,
});
