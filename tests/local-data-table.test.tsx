import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compileLocal } from '../src/local';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import {
  DataTableView,
  renderLegacyComponent,
} from '../src/react/rendering/legacy-component-adapter';
import {
  buildDataTableModel,
  buildDataTablePage,
  cycleDataTableSort,
  dataTableEmptyMessage,
  dataTableNumericColumns,
  dataTableSelectionText,
  dataTableSummaries,
  selectedDataTableRow,
  writeDataTableSelection,
  type DataTableColumnFormat,
  type DataTableColumnSpec,
  type DataTableModel,
  type DataTableSortState,
} from '../src/components/table/data-table-model';
import {
  encodeDataTableKey,
  evaluateDataTableRows,
} from '../src/react/rendering/table/data-table';
import {
  formatCurrency,
  formatNumber,
  formatPercent,
  formatScientific,
} from '../src/local/evaluation/expression/formatting';
import { defaultLocalize } from '../src/react/localization';
import type { LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../src/local/types';

const SUBJECTS = [
  '<multi-select bind="subjects" label="Subjects">',
  '<option value="chemistry">Chemistry</option>',
  '<option value="physics">Physics</option>',
  '</multi-select>',
].join('\n');

function compile(source: string): LocalDocument {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
  }
  return result.document;
}

function codes(source: string): string[] {
  return compileLocal(source).diagnostics.map((d) => d.code);
}

function allNodes(nodes: LocalNode[]): LocalNode[] {
  return nodes.flatMap((node) => [node, ...allNodes(node.children ?? [])]);
}

function findComponentNode(nodes: LocalNode[], name: string): LocalNode | null {
  for (const node of nodes) {
    if (node.type === 'component' && node.name === name) return node;
    const found = findComponentNode(node.children ?? [], name);
    if (found) return found;
  }
  return null;
}

function tables(count: number, columns: number, maxRows = 100): string[] {
  return Array.from({ length: count }, (_, index) => [
    `<data-table label="Table ${index}" rows="{{ subjects }}" key="{{ item }}" max-rows="${maxRows}">`,
    ...Array.from({ length: columns }, (_, column) => `<column label="C${column}" value="{{ item }}">`),
    '</data-table>',
  ].join('\n'));
}

function fakeRuntime(values: Record<string, LocalValue>): Pick<LocalRuntime, 'evaluate'> {
  return {
    evaluate(name: string): LocalValue {
      if (!Object.hasOwn(values, name)) throw new Error(`Unknown value "${name}"`);
      return values[name];
    },
  };
}

const noGlobals = fakeRuntime({});

function build(
  rows: LocalValue[],
  columns: DataTableColumnSpec[],
  keyExpression = 'item',
): ReturnType<typeof buildDataTableModel> {
  return buildDataTableModel({ rows, columns, keyExpression, runtime: noGlobals });
}

function modelOf(rows: LocalValue[], columns: DataTableColumnSpec[]): DataTableModel {
  const result = build(rows, columns);
  if (!result.ok) throw new Error(result.failure);
  return result.model;
}

function pageOf(model: DataTableModel, options: Parameters<typeof buildDataTablePage>[1] = {}) {
  return buildDataTablePage(model, options);
}

function columnNode(
  index: number,
  label: string,
  value: string,
  attrs: Record<string, string> = {},
): LocalNode {
  return {
    type: 'component',
    id: `column-${index}`,
    name: 'column',
    range: { start: 10 + index * 10, end: 15 + index * 10 },
    attrs: { label, value, ...attrs },
  };
}

function dataTableNode(options: {
  attrs?: Record<string, string | undefined>;
  children?: LocalNode[];
} = {}): LocalNode {
  const attrs: Record<string, string> = {
    label: 'Selected topics',
    rows: '{{ subjects }}',
    key: '{{ item }}',
  };
  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    if (value !== undefined) attrs[name] = value;
  }
  return {
    type: 'component',
    id: 'table-1',
    name: 'data-table',
    range: { start: 0, end: 9 },
    attrs,
    children: options.children ?? [columnNode(0, 'Topic', '{{ item }}')],
  };
}

function renderTable(node: LocalNode, values: Record<string, LocalValue> = {}): string {
  return renderToStaticMarkup(
    <DataTableView node={node} visible runtime={fakeRuntime(values)} t={defaultLocalize} />,
  );
}

function statefulRuntime(
  values: Record<string, LocalValue>,
  state: Record<string, LocalValue> = {},
): LocalRuntime {
  const store: Record<string, LocalValue> = { ...state };
  return {
    get: (node: LocalNode): LocalValue => (Object.hasOwn(store, node.id) ? store[node.id] : null),
    set: (node: LocalNode, next: LocalValue): [] => {
      store[node.id] = next;
      return [];
    },
    setMany: (node: LocalNode, next: Record<string, LocalValue>): [] => {
      for (const [slot, value] of Object.entries(next)) store[`${node.id}:${slot}`] = value;
      return [];
    },
    evaluate: (name: string): LocalValue => {
      if (!Object.hasOwn(values, name)) throw new Error(`Unknown value "${name}"`);
      return values[name];
    },
    snapshot: () => ({ revision: 0, state: {} }),
    validate: () => [],
    text: (template: string) => template,
    reset: (node: LocalNode) => { delete store[node.id]; },
    resetToken: () => 0,
  } as unknown as LocalRuntime;
}

function renderStateful(
  node: LocalNode,
  values: Record<string, LocalValue>,
  state: Record<string, LocalValue> = {},
  mode: 'interactive' | 'static' = 'interactive',
): string {
  return renderToStaticMarkup(
    <>
      {renderLegacyComponent('data-table', {
        node,
        runtime: statefulRuntime(values, state),
        mode,
        visible: true,
        t: defaultLocalize,
      })}
    </>,
  );
}

const ASC: DataTableSortState = { column: 0, direction: 'asc' };
const DESC: DataTableSortState = { column: 0, direction: 'desc' };

// ---------------------------------------------------------------------------
// Compilation & schema validation
// ---------------------------------------------------------------------------

describe('data-table compilation', () => {
  it('accepts the canonical generated table and keeps plain nodes only', () => {
    const document = compile([
      SUBJECTS,
      '<data-table label="Selected topics" rows="{{ subjects }}" key="{{ item }}" max-rows="100">',
      '<column label="Topic" value="{{ item }}">',
      "<column label=\"Fee\" value=\"{{ item == 'chemistry' ? 100 : 80 }}\">",
      '<column label="Position" value="{{ index + 1 }}">',
      '</data-table>',
    ].join('\n'));
    const components = allNodes(document.nodes).filter((node) => node.type === 'component');
    expect(components.filter((node) => node.name === 'data-table')).toHaveLength(1);
    expect(components.filter((node) => node.name === 'column')).toHaveLength(3);
    expect(document.validations).toBeUndefined();
    expect(() => structuredClone(document)).not.toThrow();
  });

  it('lets row locals shadow same-named globals', () => {
    const document = compile([
      '<number bind="item" label="Item" initial="1" min="0" max="5">',
      SUBJECTS,
      '<data-table label="Rows" rows="{{ subjects }}" key="{{ item }}">',
      "<column label=\"Topic\" value=\"{{ item == 'chemistry' ? 'yes' : 'no' }}\">",
      '</data-table>',
    ].join('\n'));
    expect(allNodes(document.nodes).filter((node) => node.name === 'data-table')).toHaveLength(1);
  });

  it('supports numeric rows and keeps generated values scoped', () => {
    const document = compile([
      '<computed name="nums" value="{{ [1, 2, 3] }}">',
      '<data-table label="Numbers" rows="{{ nums }}" key="{{ item }}">',
      '<column label="Value" value="{{ item + 1 }}">',
      '<column label="Index" value="{{ index }}">',
      '</data-table>',
    ].join('\n'));
    expect(allNodes(document.nodes).filter((node) => node.name === 'data-table')).toHaveLength(1);
    expect(codes([
      '<computed name="nums" value="{{ [1, 2, 3] }}">',
      '<data-table label="Numbers" rows="{{ nums }}" key="{{ item }}">',
      '<column label="All" value="{{ nums }}">',
      '</data-table>',
    ].join('\n'))).toContain('local.data-table.value');
  });

  it('validates table structure and column labels', () => {
    expect(codes([SUBJECTS, '<data-table label="Empty" rows="{{ subjects }}" key="{{ item }}">', '</data-table>'].join('\n'))).toContain('local.structure.children');
    expect(codes([SUBJECTS, '<data-table label="Wrong" rows="{{ subjects }}" key="{{ item }}"><panel></panel></data-table>'].join('\n'))).toContain('local.structure.children');
    expect(codes([
      SUBJECTS,
      '<data-table label="Too many" rows="{{ subjects }}" key="{{ item }}">',
      ...Array.from({ length: 21 }, (_, index) => `<column label="C${index}" value="{{ item }}">`),
      '</data-table>',
    ].join('\n'))).toContain('local.budget.data-table.columns');
    expect(codes([SUBJECTS, '<data-table label="No label" rows="{{ subjects }}" key="{{ item }}">', '<column label="" value="{{ item }}">', '</data-table>'].join('\n'))).toContain('local.data-table.column');
    expect(codes([SUBJECTS, '<data-table label="{{ item }}" rows="{{ subjects }}" key="{{ item }}">', '<column label="C" value="{{ item }}">', '</data-table>'].join('\n'))).toContain('local.attribute.static');
    expect(codes([SUBJECTS, '<data-table label="Interpolated" rows="{{ subjects }}" key="{{ item }}">', '<column label="{{ item }}" value="{{ item }}">', '</data-table>'].join('\n'))).toContain('local.attribute.static');
    expect(codes([SUBJECTS, '<data-table label="Empty text" rows="{{ subjects }}" key="{{ item }}" empty="{{ item }}">', '<column label="C" value="{{ item }}">', '</data-table>'].join('\n'))).toContain('local.attribute.static');
  });

  it('validates rows, value and key expressions', () => {
    const base = (attributes: string, column = '<column label="C" value="{{ item }}">') => [
      SUBJECTS, `<data-table label="T" ${attributes}>`, column, '</data-table>',
    ].join('\n');
    expect(codes(base('key="{{ item }}"'))).toContain('local.attribute.required');
    expect(codes(base('rows="{{ subjects }}"'))).toContain('local.attribute.required');
    expect(codes(base('rows="subjects" key="{{ item }}"'))).toContain('local.data-table.rows');
    expect(codes(base('rows="{{ 3 }}" key="{{ item }}"'))).toContain('local.data-table.rows');
    expect(codes(base('rows="{{ missing }}" key="{{ item }}"'))).toContain('local.binding.unknown');
    expect(codes(base('rows="{{ item }}" key="{{ item }}"'))).toContain('local.binding.unknown');
    expect(codes(base("rows=\"{{ subjects }}\" key=\"{{ 'fixed' }}\""))).toContain('local.data-table.key');
    expect(codes(base('rows="{{ subjects }}" key="{{ index }}"'))).toContain('local.data-table.key');
    expect(codes(base('rows="{{ subjects }}" key="{{ item + suffix }}"'))).toContain('local.binding.unknown');
    expect(codes(["<const name=\"suffix\" value=\"{{ 'x' }}\">", base('rows="{{ subjects }}" key="{{ item + suffix }}"')].join('\n'))).toContain('local.data-table.key');
    expect(codes(base("rows=\"{{ subjects }}\" key=\"{{ item == 'chemistry' }}\""))).toContain('local.data-table.key');
    expect(codes(base('rows="{{ subjects }}" key="{{ item }}"', '<column label="C" value="{{ subjects }}">'))).toContain('local.data-table.value');
    expect(codes(base('rows="{{ subjects }}" key="{{ item }}"', '<column label="C" value="literal">'))).toContain('local.data-table.value');
  });

  it('validates max-rows bounds while keeping the default at 100', () => {
    const table = (maxRows: string) => [
      SUBJECTS,
      `<data-table label="T" rows="{{ subjects }}" key="{{ item }}" max-rows="${maxRows}">`,
      '<column label="C" value="{{ item }}">', '</data-table>',
    ].join('\n');
    expect(codes(table('1001'))).toContain('local.attribute.range');
    expect(codes(table('0'))).toContain('local.attribute.type');
    expect(codes(table('1.5'))).toContain('local.attribute.type');
  });

  it('enforces document row and cell budgets including hidden tables', () => {
    const rowCodes = codes([SUBJECTS, '<if when="{{ true }}">', ...tables(21, 1), '</if>'].join('\n'));
    expect(rowCodes).toContain('local.budget.data-table.rows');

    const cellCodes = codes([SUBJECTS, ...tables(11, 10)].join('\n'));
    expect(cellCodes).toContain('local.budget.data-table.cells');
    expect(cellCodes).not.toContain('local.budget.data-table.rows');
  });
});

// ---------------------------------------------------------------------------
// Model: typed cells, keys, selection, view state, budgets & empty state
// ---------------------------------------------------------------------------

describe('data-table typed cells, keys and selection model', () => {
  it('formats typed columns while keeping the raw value and numeric value', () => {
    const model = modelOf([1000.5, 2000], [
      { label: 'Plain', value: 'item' },
      { label: 'Number', value: 'item', format: 'number', digits: 1, locale: 'de-DE' },
      { label: 'Share', value: 'item / 10000', format: 'percent', digits: 2 },
      { label: 'Tiny', value: 'item / 1000000', format: 'scientific', digits: 3 },
      { label: 'Total', value: 'item', format: 'currency', currency: 'USD', digits: 0 },
    ]);

    const first = model.rows[0];
    expect(first.cells[0]).toEqual({ ok: true, text: '1000.5', value: 1000.5, numeric: 1000.5 });
    expect(first.cells[1]).toEqual({ ok: true, text: formatNumber(1000.5, 1, 'de-DE'), value: 1000.5, numeric: 1000.5 });
    expect(first.cells[2].text).toBe(formatPercent(1000.5 / 10000, 2, 'en-US'));
    expect(first.cells[3].text).toBe(formatScientific(1000.5 / 1000000, 3, 'en-US'));
    expect(first.cells[4].text).toBe(formatCurrency(1000.5, 'USD', 0, 'en-US'));
    expect(first.cells.every((cell) => cell.ok)).toBe(true);
    const rawValues = [1000.5, 1000.5, 1000.5 / 10000, 1000.5 / 1000000, 1000.5];
    first.cells.forEach((cell, index) => {
      expect(cell.value).toBe(rawValues[index]);
      expect(cell.numeric).toBe(rawValues[index]);
    });
    expect(model.rows[1].cells[4].text).toBe(formatCurrency(2000, 'USD', 0, 'en-US'));
  });

  it('applies the documented digit defaults and configured currency and locale', () => {
    const model = modelOf([1234.5], [
      { label: 'Number', value: 'item', format: 'number' },
      { label: 'Share', value: '0.125', format: 'percent' },
      { label: 'Tiny', value: 'item', format: 'scientific' },
      { label: 'Total', value: 'item', format: 'currency', currency: 'EUR', locale: 'de-DE' },
    ]);
    const cells = model.rows[0].cells;
    expect(cells[0].text).toBe(formatNumber(1234.5));
    expect(cells[1].text).toBe(formatPercent(0.125));
    expect(cells[2].text).toBe(formatScientific(1234.5));
    expect(cells[3].text).toBe(formatCurrency(1234.5, 'EUR', 2, 'de-DE'));
    expect(cells[0].text).not.toBe('1234.5');
  });

  it('keeps null and empty text as empty cells in formatted columns', () => {
    const model = modelOf([1, 2], [
      { label: 'Null', value: 'item > 1 ? null : item', format: 'number' },
      { label: 'Empty', value: "item > 1 ? '' : item", format: 'number' },
    ]);
    expect(model.rows[0].cells[0]).toMatchObject({ ok: true, text: '1.00', value: 1, numeric: 1 });
    expect(model.rows[0].cells[1]).toMatchObject({ ok: true, text: '1.00', value: 1, numeric: 1 });
    expect(model.rows[1].cells[0]).toEqual({ ok: true, text: '', value: null, numeric: null });
    expect(model.rows[1].cells[1]).toEqual({ ok: true, text: '', value: '', numeric: null });
    expect(dataTableNumericColumns(model)).toEqual([true, true]);
  });

  it('marks one cell as Cannot compute when formatting is incompatible', () => {
    const strings = build(['abc', '12'], [
      { label: 'Topic', value: 'item' },
      { label: 'Amount', value: 'item', format: 'number' },
    ]);
    expect(strings.ok).toBe(true);
    if (!strings.ok) return;
    expect(strings.model.rows).toHaveLength(2);
    expect(strings.model.rows[0].cells[0]).toMatchObject({ ok: true, text: 'abc' });
    expect(strings.model.rows[0].cells[1]).toEqual({ ok: false, text: '', value: 'abc', numeric: null });
    expect(strings.model.rows[1].cells[1]).toMatchObject({ ok: false, value: '12' });

    const booleanValue = build([10], [
      { label: 'Flag', value: 'item > 5' },
      { label: 'Number', value: 'item > 5', format: 'number' },
    ]);
    expect(booleanValue.ok && booleanValue.model.rows[0].cells[0].text).toBe('true');
    expect(booleanValue.ok && booleanValue.model.rows[0].cells[1]).toMatchObject({ ok: false, value: true });

    const invalidLocale = build([10], [{ label: 'Number', value: 'item', format: 'number', locale: 'xx-XX' }]);
    expect(invalidLocale.ok && invalidLocale.model.rows[0].cells[0]).toMatchObject({ ok: false, text: '', value: 10, numeric: 10 });

    const invalidCurrency = build([10], [{ label: 'Total', value: 'item', format: 'currency', currency: 'usd' }]);
    expect(invalidCurrency.ok && invalidCurrency.model.rows[0].cells[0]).toMatchObject({ ok: false, value: 10, numeric: 10 });
  });

  it('falls back to plain text for an unknown column format', () => {
    const model = modelOf([10], [{ label: 'Odd', value: 'item', format: 'bogus' as DataTableColumnFormat }]);
    expect(model.rows[0].cells[0]).toEqual({ ok: true, text: '10', value: 10, numeric: 10 });
  });

  it('keeps typed keys plus a scalar key value for the selection text', () => {
    const numbers = modelOf([1, 2], [{ label: 'Value', value: 'item' }]);
    expect(numbers.rows.map((row) => row.key)).toEqual(['n:1', 'n:2']);
    expect(numbers.rows.map((row) => row.keyValue)).toEqual([1, 2]);

    const strings = modelOf(['1', '2'], [{ label: 'Value', value: 'item' }]);
    expect(strings.rows.map((row) => row.key)).toEqual(['s:1', 's:2']);
    expect(strings.rows.map((row) => row.keyValue)).toEqual(['1', '2']);

    expect(dataTableSelectionText(numbers.rows[0])).toBe('1');
    expect(dataTableSelectionText(strings.rows[0])).toBe('1');
  });

  it('keeps rows stable and raw across column changes and rebuilds', () => {
    const first = modelOf([3, 1, 2], [{ label: 'Value', value: 'item' }]);
    const reformatted = modelOf([3, 1, 2], [{ label: 'Value', value: 'item', format: 'currency' }]);
    expect(reformatted.rows.map((row) => row.key)).toEqual(['n:3', 'n:1', 'n:2']);
    expect(reformatted.rows.map((row) => row.key)).toEqual(first.rows.map((row) => row.key));
    expect(reformatted.rows.map((row) => row.keyValue)).toEqual([3, 1, 2]);
    expect(reformatted.rows.map((row) => row.cells[0].value)).toEqual([3, 1, 2]);
    expect(reformatted.rows.map((row) => row.cells[0].numeric)).toEqual([3, 1, 2]);
  });

  it('writes the row scalar key and resolves stored selection text', () => {
    const model = modelOf([1, 2], [{ label: 'Value', value: 'item' }]);
    const writes: string[] = [];
    expect(writeDataTableSelection(model.rows[1], (value) => writes.push(value))).toBe('2');
    expect(writes).toEqual(['2']);

    expect(selectedDataTableRow(model, '2')?.key).toBe('n:2');
    expect(selectedDataTableRow(model, '1')?.keyValue).toBe(1);
    expect(selectedDataTableRow(model, '')).toBeNull();
    expect(selectedDataTableRow(model, 'n:2')).toBeNull();
    expect(selectedDataTableRow(model, 'missing')).toBeNull();
  });

  it('encodes primitive keys with their type and normalizes negative zero', () => {
    expect(encodeDataTableKey(1)).toBe('n:1');
    expect(encodeDataTableKey('1')).toBe('s:1');
    expect(encodeDataTableKey(-0)).toBe('n:0');
    expect(encodeDataTableKey(0)).toBe('n:0');
    expect(encodeDataTableKey('')).toBeNull();
    expect(encodeDataTableKey(Number.NaN)).toBeNull();
    expect(encodeDataTableKey(Number.POSITIVE_INFINITY)).toBeNull();
    expect(encodeDataTableKey(true)).toBeNull();
    expect(encodeDataTableKey(null)).toBeNull();
  });

  it('resolves rows through dependency getters and enforces key/row/column/text budgets', () => {
    const runtime = fakeRuntime({ subjects: ['a', 'b'] });
    expect(evaluateDataTableRows(runtime, 'subjects')).toEqual(['a', 'b']);
    expect(() => evaluateDataTableRows(runtime, '5')).toThrow();
    expect(() => evaluateDataTableRows(runtime, 'missing')).toThrow();

    const base = { rows: ['a'] as LocalValue[], columns: [{ label: 'A', value: 'item' }], runtime: noGlobals };
    expect(buildDataTableModel({ ...base, keyExpression: 'item' })).toMatchObject({ ok: true });
    expect(buildDataTableModel({ ...base, keyExpression: 'index' })).toEqual({ ok: false, failure: 'key' });
    expect(buildDataTableModel({ ...base, keyExpression: 'item + suffix' })).toEqual({ ok: false, failure: 'key' });
    expect(build(['same', 'same'], [{ label: 'A', value: 'item' }])).toEqual({ ok: false, failure: 'key' });
    expect(build([''], [{ label: 'A', value: 'item' }])).toEqual({ ok: false, failure: 'key' });
    expect(build([Number.NaN], [{ label: 'A', value: 'item' }])).toEqual({ ok: false, failure: 'rows' });

    const cols = (count: number) => Array.from({ length: count }, (_, i) => ({ label: `C${i}`, value: 'item' }));
    expect(buildDataTableModel({ columns: cols(1), runtime: noGlobals, keyExpression: 'item', rows: ['a', 'b', 'c'], maxRows: 2 })).toEqual({ ok: false, failure: 'rows-budget' });
    expect(buildDataTableModel({ columns: cols(1), runtime: noGlobals, keyExpression: 'item', rows: ['a'], maxRows: 0 })).toEqual({ ok: false, failure: 'max-rows' });
    expect(buildDataTableModel({ columns: cols(1), runtime: noGlobals, keyExpression: 'item', rows: ['a'], maxRows: 1_001 })).toEqual({ ok: false, failure: 'max-rows' });
    expect(buildDataTableModel({ rows: ['a'], columns: [], runtime: noGlobals, keyExpression: 'item' })).toEqual({ ok: false, failure: 'columns' });
    expect(buildDataTableModel({ rows: ['a'], columns: cols(21), runtime: noGlobals, keyExpression: 'item' })).toEqual({ ok: false, failure: 'columns' });

    const textRuntime = fakeRuntime({ s1: 'a'.repeat(60_000), s2: 'b'.repeat(60_000) });
    expect(buildDataTableModel({ rows: ['x'], columns: [{ label: 'A', value: 's1' }, { label: 'B', value: 's2' }], keyExpression: 'item', runtime: textRuntime })).toEqual({ ok: false, failure: 'text-budget' });
    expect(buildDataTableModel({ rows: ['x'], columns: [{ label: 'ABC', value: 'item' }], keyExpression: 'item', runtime: noGlobals, budget: 3 })).toEqual({ ok: false, failure: 'text-budget' });
    expect(buildDataTableModel({ rows: ['x'], columns: [{ label: 'AB', value: 'item' }], keyExpression: 'item', runtime: noGlobals, budget: 6 })).toMatchObject({ ok: true });
  });

  it('isolates cell failures and produces an explicit empty model', () => {
    const result = buildDataTableModel({
      rows: ['a', 'b'],
      columns: [
        { label: 'Ratio', value: '10 / index' },
        { label: 'Topic', value: 'item' },
      ],
      keyExpression: 'item',
      runtime: noGlobals,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.model.empty).toBe(false);
    expect(result.model.rows[0].cells[0]).toEqual({ ok: false, text: '', value: null, numeric: null });
    expect(result.model.rows[0].cells[1]).toEqual({ ok: true, text: 'a', value: 'a', numeric: null });
    expect(result.model.rows[1].cells[0]).toEqual({ ok: true, text: '10', value: 10, numeric: 10 });
    expect(result.model.rows[1].cells[1]).toEqual({ ok: true, text: 'b', value: 'b', numeric: null });

    expect(buildDataTableModel({ rows: [], columns: [{ label: 'Topic', value: 'item' }], keyExpression: 'item', runtime: noGlobals })).toEqual({
      ok: true,
      model: { columns: ['Topic'], rows: [], empty: true },
    });
  });
});

describe('data-table view state and empty state', () => {
  it('summarizes matching raw cells before pagination', () => {
    const columns: DataTableColumnSpec[] = [
      { label: 'Name', value: "'Group ' + string(item % 2)", summary: 'count' },
      { label: 'Amount', value: 'item * 2.5', summary: 'sum', format: 'currency' },
    ];
    const result = buildDataTableModel({ rows: [1, 2, 3], columns, keyExpression: 'item', runtime: { evaluate: () => null } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const page = buildDataTablePage(result.model, { search: 'Group 1', pageSize: 1, page: 2 });
    expect(page.rows).toHaveLength(1);
    expect(dataTableSummaries(page.filteredRows, columns)).toEqual(['2', '$10.00']);
  });

  it('averages numeric cells only, formats like the column, and handles empty/non-finite/mixed summaries', () => {
    const columns: DataTableColumnSpec[] = [
      { label: 'Amount', value: "item % 2 == 0 ? 'n/a' : item", summary: 'average', format: 'currency', currency: 'USD' },
      { label: 'Rounded', value: 'item == 2 ? null : item', summary: 'average', format: 'number', digits: 1 },
    ];
    const model = modelOf([1, 2, 3, 4], columns);
    expect(model.rows[1].cells[0]).toMatchObject({ ok: false, text: '' });
    expect(model.rows[1].cells[1]).toEqual({ ok: true, text: '', value: null, numeric: null });
    expect(dataTableSummaries(model.rows, columns)).toEqual([
      formatCurrency(2, 'USD', 2),
      formatNumber((1 + 3 + 4) / 3, 1),
    ]);

    const amount: DataTableColumnSpec = { label: 'Amount', value: 'item', summary: 'average' };
    expect(dataTableSummaries(modelOf([], [amount]).rows, [amount])).toEqual([null]);
    expect(dataTableSummaries(modelOf(['a', 'b'], [amount]).rows, [amount])).toEqual([null]);
    const failedSpec = [{ ...amount, format: 'number' as const }];
    expect(dataTableSummaries(modelOf(['abc', '12'], failedSpec).rows, failedSpec)).toEqual([null]);

    const hugeSpec: DataTableColumnSpec[] = [{ label: 'Huge', value: 'item', summary: 'average' }];
    expect(dataTableSummaries(modelOf([1e308, 1.5e308], hugeSpec).rows, hugeSpec)).toEqual(['']);

    const mixedSpec: DataTableColumnSpec[] = [
      { label: 'Sum', value: "item == 2 ? 'n/a' : item", summary: 'sum' },
      { label: 'Count', value: "item == 2 ? 'n/a' : item", summary: 'count' },
      { label: 'Average', value: "item == 2 ? 'n/a' : item", summary: 'average' },
    ];
    expect(dataTableSummaries(modelOf([1, 2, 3], mixedSpec).rows, mixedSpec)).toEqual(['4', '3', '2']);
  });

  it('cycles header sorting and sorts numeric, text, tied and out-of-range columns', () => {
    expect(cycleDataTableSort(null, 0)).toEqual(ASC);
    expect(cycleDataTableSort(ASC, 0)).toEqual(DESC);
    expect(cycleDataTableSort(DESC, 0)).toBeNull();
    expect(cycleDataTableSort(DESC, 1)).toEqual({ column: 1, direction: 'asc' });

    const numeric = modelOf([10, 2, 1], [{ label: 'Value', value: 'item' }]);
    expect(dataTableNumericColumns(numeric)).toEqual([true]);
    expect(pageOf(numeric, { sort: ASC }).rows.map((r) => r.key)).toEqual(['n:1', 'n:2', 'n:10']);
    expect(pageOf(numeric, { sort: DESC }).rows.map((r) => r.key)).toEqual(['n:10', 'n:2', 'n:1']);

    const text = modelOf(['10', '2', '1'], [{ label: 'Value', value: 'item' }]);
    expect(dataTableNumericColumns(text)).toEqual([false]);
    expect(pageOf(text, { sort: ASC }).rows.map((r) => r.key)).toEqual(['s:1', 's:10', 's:2']);
    expect(pageOf(text, { sort: DESC }).rows.map((r) => r.key)).toEqual(['s:2', 's:10', 's:1']);

    const mixed = modelOf(['9', 'x', '10'], [{ label: 'Value', value: 'item' }]);
    expect(dataTableNumericColumns(mixed)).toEqual([false]);
    expect(pageOf(mixed, { sort: ASC }).rows.map((r) => r.key)).toEqual(['s:10', 's:9', 's:x']);

    const ties = modelOf(['b', 'a', 'c'], [{ label: 'Same', value: '0' }]);
    expect(pageOf(ties, { sort: ASC }).rows.map((r) => r.key)).toEqual(['s:b', 's:a', 's:c']);
    expect(pageOf(ties, { sort: DESC }).rows.map((r) => r.key)).toEqual(['s:b', 's:a', 's:c']);

    const outOfRange = modelOf(['b', 'a'], [{ label: 'Value', value: 'item' }]);
    expect(pageOf(outOfRange, { sort: { column: 3, direction: 'asc' } }).sort).toBeNull();
    expect(pageOf(outOfRange, { sort: { column: 3, direction: 'asc' } }).rows.map((r) => r.key)).toEqual(['s:b', 's:a']);
  });

  it('searches displayed text case-insensitively and pages filtered rows', () => {
    const model = modelOf(['alpha', 'beta', 'gamma'], [{ label: 'Value', value: 'item' }]);
    expect(pageOf(model, { search: 'AM' }).rows.map((r) => r.key)).toEqual(['s:gamma']);
    expect(pageOf(model, { search: '  beta  ' }).rows.map((r) => r.key)).toEqual(['s:beta']);
    expect(pageOf(model, { search: '' }).total).toBe(3);
    expect(pageOf(model, { search: 'zzz' })).toMatchObject({ total: 0, rows: [] });

    const formatted = modelOf([1234.5, 50], [{ label: 'Total', value: 'item', format: 'currency' }]);
    expect(pageOf(formatted, { search: '1,234' }).rows.map((r) => r.key)).toEqual(['n:1234.5']);
    expect(pageOf(formatted, { search: formatCurrency(1234.5) }).rows.map((r) => r.key)).toEqual(['n:1234.5']);
    expect(pageOf(formatted, { search: '$' }).total).toBe(2);

    const paged = modelOf(['a', 'b', 'c', 'd', 'e'], [{ label: 'Value', value: 'item' }]);
    expect(pageOf(paged, { pageSize: 2 })).toMatchObject({ total: 5, page: 1, pageCount: 3 });
    expect(pageOf(paged, { pageSize: 2 }).rows.map((r) => r.key)).toEqual(['s:a', 's:b']);
    expect(pageOf(paged, { pageSize: 2, page: 2 }).rows.map((r) => r.key)).toEqual(['s:c', 's:d']);
    expect(pageOf(paged, { pageSize: 2, page: 3 }).rows.map((r) => r.key)).toEqual(['s:e']);
    expect(pageOf(paged, { pageSize: 2, page: 99 })).toMatchObject({ page: 3 });
    expect(pageOf(paged, { pageSize: 2, page: 0 }).page).toBe(1);
    expect(pageOf(paged, { pageSize: 2, page: Number.NaN }).page).toBe(1);
    expect(pageOf(paged, { pageSize: null })).toMatchObject({ total: 5, page: 1, pageCount: 1, pageSize: null });
    expect(pageOf(paged, { pageSize: null }).rows).toHaveLength(5);
    expect(pageOf(paged, { pageSize: 0 }).pageSize).toBeNull();
    expect(pageOf(paged, { pageSize: 2, search: 'e', page: 2 })).toMatchObject({ total: 1, page: 1, pageCount: 1 });
  });

  it('charges custom empty text against the text budget and selects empty vs no-matching messages', () => {
    const columns: DataTableColumnSpec[] = [{ label: 'C', value: 'item' }];
    const buildEmpty = (options: { emptyText?: string; budget?: number } = {}) =>
      buildDataTableModel({ rows: [], columns, runtime: noGlobals, ...options });

    expect(buildEmpty({ budget: 8 })).toMatchObject({ ok: true });
    expect(buildEmpty({ budget: 7 })).toEqual({ ok: false, failure: 'text-budget' });
    expect(buildEmpty({ emptyText: 'x'.repeat(10), budget: 10 })).toEqual({ ok: false, failure: 'text-budget' });
    expect(buildEmpty({ emptyText: 'x'.repeat(10), budget: 11 })).toMatchObject({ ok: true });
    expect(buildEmpty({ emptyText: '', budget: 8 })).toMatchObject({ ok: true });

    const english = (message: string): string => message;
    const chinese = (_message: string, translated: string): string => translated;
    const nonEmpty = modelOf(['a'], [{ label: 'Value', value: 'item' }]);
    expect(pageOf(nonEmpty, { search: 'zzz' }).total).toBe(0);
    expect(dataTableEmptyMessage(nonEmpty, 'Nothing here', english)).toBe('No matching results');
    expect(dataTableEmptyMessage(nonEmpty, undefined, chinese)).toBe('没有匹配结果');

    const empty = modelOf([], [{ label: 'Value', value: 'item' }]);
    expect(dataTableEmptyMessage(empty, 'Nothing here', english)).toBe('Nothing here');
    expect(dataTableEmptyMessage(empty, undefined, english)).toBe('No rows');
    expect(dataTableEmptyMessage(empty, undefined, chinese)).toBe('没有数据');
    expect(dataTableEmptyMessage(empty, '', english)).toBe('No rows');
  });
});

// ---------------------------------------------------------------------------
// Renderer: semantics, errors, typed display, alignment, compiled docs & interactions
// ---------------------------------------------------------------------------

describe('data-table rendering', () => {
  it('renders native table semantics, an accessible label and horizontal scrolling', () => {
    const html = renderTable(dataTableNode(), { subjects: ['chemistry', 'physics'] });
    expect(html).toContain('class="md-table-scroll local-data-table-scroll"');
    expect(html).toContain('<table class="md-table local-data-table" aria-label="Selected topics">');
    expect(html).toContain('<thead>');
    expect(html).toContain('<th scope="col" data-align="center">Topic</th>');
    expect(html).toContain('<tbody>');
    expect(html).toContain('chemistry');
    expect(html).toContain('physics');
  });

  it('shows error blocks for invalid rows, max-rows, duplicate keys, stray children and missing labels', () => {
    const badRows = renderTable(dataTableNode({ attrs: { rows: '{{ 5 }}' } }));
    expect(badRows).toContain('local-data-table-error');
    expect(badRows).toContain('Rows must evaluate to a list.');
    expect(badRows).not.toContain('<table');

    const tooMany = renderTable(dataTableNode({ attrs: { 'max-rows': '2' } }), { subjects: ['one', 'two', 'three'] });
    expect(tooMany).toContain('Too many rows for this table.');
    expect(tooMany).not.toContain('<table');

    const dupKeys = renderTable(dataTableNode(), { subjects: ['same', 'same'] });
    expect(dupKeys).toContain('Every row needs a unique, non-empty key.');
    expect(dupKeys).not.toContain('<table');

    const badChild = renderTable(
      dataTableNode({ children: [columnNode(0, 'Topic', '{{ item }}'), { type: 'text', id: 'stray', range: { start: 30, end: 35 }, value: 'stray' }] }),
      { subjects: ['a'] },
    );
    expect(badChild).toContain('column definitions');
    expect(badChild).not.toContain('<table');

    expect(renderTable(dataTableNode({ attrs: { label: ' ' } }), { subjects: ['a'] })).toContain('Data table requires a label.');
    const invalidMax = renderTable(dataTableNode({ attrs: { 'max-rows': '0' } }), { subjects: ['a'] });
    expect(invalidMax).toContain('max-rows must be a positive integer');
    expect(invalidMax).not.toContain('<table');
  });

  it('keeps independent cells when one cell expression fails', () => {
    const html = renderTable(
      dataTableNode({
        children: [columnNode(0, 'Topic', '{{ item }}'), columnNode(1, 'Ratio', '{{ 10 / index }}')],
      }),
      { subjects: ['alpha', 'beta', 'gamma'] },
    );
    expect(html.match(/local-data-table-cell-error/g)).toHaveLength(1);
    expect(html).toContain('Cannot compute');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html).toContain('gamma');
    expect(html).toContain('>10<');
    expect(html).toContain('>5<');
  });

  it('renders default, custom and filtered empty states', () => {
    const empty = renderTable(dataTableNode(), { subjects: [] });
    expect(empty).toContain('<th scope="col" data-align="center">Topic</th>');
    expect(empty).toContain('local-data-table-empty');
    expect(empty).toContain('No rows');

    const customNode = dataTableNode({ attrs: { empty: '  No topics yet  ' } });
    expect(renderTable(customNode, { subjects: [] })).toContain('>No topics yet</td>');
    expect(renderStateful(customNode, { subjects: [] }, {}, 'static')).toContain('>No topics yet</td>');
    expect(renderTable(dataTableNode({ attrs: { empty: '   ' } }), { subjects: [] })).toContain('No rows');

    const searchableNode = dataTableNode({ attrs: { empty: 'No topics yet', searchable: 'true' } });
    const html = renderTable(searchableNode, { subjects: ['chemistry', 'physics'] });
    expect(html).toContain('chemistry');
    expect(html).not.toContain('No topics yet');
    const result = buildDataTableModel({ rows: ['chemistry', 'physics'], columns: [{ label: 'Topic', value: 'item' }], keyExpression: 'item', runtime: noGlobals });
    if (!result.ok) throw new Error(result.failure);
    expect(result.model.empty).toBe(false);
    expect(buildDataTablePage(result.model, { search: 'math' }).total).toBe(0);
    expect(dataTableEmptyMessage(result.model, 'No topics yet', defaultLocalize)).toBe('No matching results');
  });

  it('renders formatted typed columns, summaries and incompatible formatted cells', () => {
    const footer = renderTable(dataTableNode({
      children: [
        columnNode(0, 'Topic', '{{ item }}', { summary: 'count' }),
        columnNode(1, 'Fee', '{{ (index + 1) * 10 }}', { summary: 'sum', format: 'currency' }),
      ],
    }), { subjects: ['Math', 'Chemistry'] });
    expect(footer).toMatch(/<tfoot>.*Summary.*2.*\$30\.00.*<\/tfoot>/);

    const typed = renderTable(
      dataTableNode({
        children: [
          columnNode(0, 'Topic', '{{ item }}'),
          columnNode(1, 'Total', '{{ item }}', { format: 'currency', currency: 'USD', digits: '2' }),
          columnNode(2, 'Share', '{{ 0.125 }}', { format: 'percent', digits: '1', locale: 'de-DE' }),
          columnNode(3, 'Plain', '{{ item }}'),
        ],
      }),
      { subjects: [1234.5] },
    );
    expect(typed).toContain(`<td data-align="center" class="is-numeric">${formatCurrency(1234.5)}</td>`);
    expect(typed).toContain(`<td data-align="center" class="is-numeric">${formatPercent(0.125, 1, 'de-DE')}</td>`);
    expect(typed).toContain('>1234.5<');

    const incompatible = renderTable(
      dataTableNode({
        children: [columnNode(0, 'Topic', '{{ item }}'), columnNode(1, 'Amount', '{{ item }}', { format: 'number' })],
      }),
      { subjects: ['alpha', 'beta'] },
    );
    expect(incompatible.match(/local-data-table-cell-error/g)).toHaveLength(2);
    expect(incompatible).toContain('Cannot compute');
    expect(incompatible).toContain('alpha');
    expect(incompatible).toContain('beta');
  });
});

describe('data-table alignment', () => {
  it('centers headers, body cells and the summary row by default', () => {
    const html = renderTable(
      dataTableNode({
        children: [
          columnNode(0, 'Topic', '{{ item }}', { summary: 'count' }),
          columnNode(1, 'Fee', '{{ (index + 1) * 10 }}', { summary: 'sum' }),
        ],
      }),
      { subjects: ['Math', 'Chemistry'] },
    );
    expect(html).toContain('<th scope="col" data-align="center">Topic</th>');
    expect(html).toContain('<th scope="col" data-align="center" class="is-numeric">Fee</th>');
    expect(html).toContain('<td data-align="center">Math</td>');
    expect(html).toContain('<td data-align="center">Chemistry</td>');
    expect(html).toMatch(/<tfoot><tr><th scope="row" data-align="center">Summary 2<\/th><td data-align="center">30<\/td><\/tr><\/tfoot>/);
  });

  it('applies table align, sortable header align, column override and row-align precedence', () => {
    const left = renderTable(
      dataTableNode({ attrs: { align: 'left' }, children: [columnNode(0, 'Topic', '{{ item }}', { summary: 'count' })] }),
      { subjects: ['Math'] },
    );
    expect(left).toContain('<th scope="col" data-align="left">Topic</th>');
    expect(left).toContain('<td data-align="left">Math</td>');
    expect(left).toMatch(/<th scope="row" data-align="left">Summary 1<\/th>/);

    const sortable = renderTable(dataTableNode({ attrs: { align: 'right', sortable: 'true' } }), { subjects: ['chemistry'] });
    expect(sortable).toContain('<th scope="col" data-align="right" aria-sort="none">');

    const colOverride = renderTable(
      dataTableNode({
        attrs: { align: 'left' },
        children: [columnNode(0, 'Topic', '{{ item }}'), columnNode(1, 'Fee', '{{ (index + 1) * 10 }}', { align: 'right', summary: 'sum' })],
      }),
      { subjects: ['Math'] },
    );
    expect(colOverride).toContain('<th scope="col" data-align="right" class="is-numeric">Fee</th>');
    expect(colOverride).toContain('<td data-align="right" class="is-numeric">10</td>');
    expect(colOverride).toMatch(/<tfoot><tr><th scope="row" data-align="left">Summary<\/th><td data-align="right">10<\/td><\/tr><\/tfoot>/);

    const rowAlign = renderTable(
      dataTableNode({
        attrs: { 'row-align': "{{ index % 2 == 0 ? 'left' : 'right' }}" },
        children: [columnNode(0, 'Topic', '{{ item }}', { summary: 'count' })],
      }),
      { subjects: ['alpha', 'beta'] },
    );
    expect(rowAlign).toContain('<th scope="col" data-align="center">Topic</th>');
    expect(rowAlign).toContain('<td data-align="left">alpha</td>');
    expect(rowAlign).toContain('<td data-align="right">beta</td>');
    expect(rowAlign).toMatch(/<th scope="row" data-align="center">Summary 2<\/th>/);

    const colOverRow = renderTable(
      dataTableNode({
        attrs: { 'row-align': "{{ index == 0 ? 'left' : 'right' }}" },
        children: [columnNode(0, 'Topic', '{{ item }}', { align: 'center' }), columnNode(1, 'Position', '{{ index }}')],
      }),
      { subjects: ['alpha', 'beta'] },
    );
    expect(colOverRow).toContain('<td data-align="center">alpha</td>');
    expect(colOverRow).toContain('<td data-align="left" class="is-numeric">0</td>');
    expect(colOverRow).toContain('<td data-align="center">beta</td>');
    expect(colOverRow).toContain('<td data-align="right" class="is-numeric">1</td>');
  });

  it('falls back on invalid/failing row-align and keeps selection, empty and average summary cells aligned', () => {
    expect(renderTable(dataTableNode({ attrs: { align: 'right', 'row-align': "{{ 'justify' }}" } }), { subjects: ['alpha'] })).toContain('<td data-align="right">alpha</td>');
    expect(renderTable(dataTableNode({ attrs: { 'row-align': '{{ missing }}' } }), { subjects: ['alpha'] })).toContain('<td data-align="center">alpha</td>');

    const sel = renderTable(dataTableNode({ attrs: { align: 'left', bind: 'picked', 'row-align': "{{ 'right' }}" } }), { subjects: ['alpha'] });
    expect(sel).toContain('<th scope="col" data-align="center" class="local-visual-select-column">');
    expect(sel).toContain('<td class="local-visual-select-cell" data-align="center">');

    expect(renderTable(dataTableNode({ attrs: { align: 'left' } }), { subjects: [] })).toContain('class="local-data-table-empty" data-align="center"');

    const avg = renderTable(dataTableNode({ children: [columnNode(0, 'Fee', '{{ item * 2 }}', { summary: 'average' })] }), { subjects: [1, 2] });
    expect(avg).toMatch(/<tfoot><tr><th scope="row" data-align="center">Summary 3<\/th><\/tr><\/tfoot>/);
  });
});

describe('data-table compiled document path and interactions', () => {
  it('reads datasets from row sources, row alignment and column expressions in both modes', () => {
    const result = compileLocal([
      '<dataset name="stations" key="id">',
      '| id | Lead | Align |',
      '| --- | --- | --- |',
      '| bikes | Sam | right |',
      '</dataset>',
      '',
      "<data-table label=\"Rows\" rows=\"{{ column(stations, 'id') }}\" key=\"{{ item }}\"",
      " row-align=\"{{ column(stations, 'Align')[index] }}\">",
      '<column label="Lead" value="{{ row(stations, item)[1] }}">',
      '</data-table>',
    ].join('\n'));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const table = findComponentNode(result.document.nodes, 'data-table')!;
    const runtime = createLocalRuntime(result.document);
    try {
      for (const mode of ['interactive', 'static'] as const) {
        const html = renderToStaticMarkup(renderLegacyComponent('data-table', { node: table, runtime, mode, visible: true, t: defaultLocalize }));
        expect(html).toContain('<td data-align="right">Sam</td>');
      }
    } finally { runtime.dispose(); }
  });

  it('resolves scoped row-align without eager evaluation, renders average summaries and static empty text', () => {
    const result = compileLocal([
      '<const name="values" value="{{ [1, 2] }}">',
      "<data-table label=\"Rows\" rows=\"{{ values }}\" key=\"{{ item }}\" align=\"left\" row-align=\"{{ index % 2 == 0 ? 'left' : 'right' }}\">",
      '<column label="Value" value="{{ item }}">',
      '<column label="Double" value="{{ item * 2 }}" summary="average" format="number" digits="0">',
      '</data-table>',
    ].join('\n'));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const table = findComponentNode(result.document.nodes, 'data-table')!;
    const runtime = createLocalRuntime(result.document);
    try {
      const html = renderToStaticMarkup(<>{renderLegacyComponent('data-table', { node: table, runtime, mode: 'interactive', visible: true, t: defaultLocalize })}</>);
      expect(html).toContain('<th scope="col" data-align="left" class="is-numeric">Value</th>');
      expect(html).toContain('<td data-align="left" class="is-numeric">1</td>');
      expect(html).toContain('<td data-align="right" class="is-numeric">4</td>');
      expect(html).toMatch(/<tfoot><tr><th scope="row" data-align="left">Summary<\/th><td data-align="left">3<\/td><\/tr><\/tfoot>/);
      expect(html).not.toContain('local-error');
    } finally { runtime.dispose(); }

    const emptyResult = compileLocal([
      '<const name="values" value="{{ [] }}">',
      '<data-table label="Rows" rows="{{ values }}" key="{{ item }}" empty="No entries yet">',
      '<column label="Value" value="{{ item }}">',
      '</data-table>',
    ].join('\n'));
    if (!emptyResult.ok) throw new Error(JSON.stringify(emptyResult.diagnostics));
    const emptyTable = findComponentNode(emptyResult.document.nodes, 'data-table')!;
    const emptyRuntime = createLocalRuntime(emptyResult.document);
    try {
      for (const mode of ['interactive', 'static'] as const) {
        const html = renderToStaticMarkup(<>{renderLegacyComponent('data-table', { node: emptyTable, runtime: emptyRuntime, mode, visible: true, t: defaultLocalize })}</>);
        expect(html).toMatch(/<td class="local-data-table-empty"[^>]*>No entries yet<\/td>/);
        expect(html).not.toContain('No rows');
      }
    } finally { emptyRuntime.dispose(); }
  });

  it('renders search, sort and pagination controls only when configured', () => {
    const values = { subjects: ['chemistry', 'physics', 'biology'] };
    expect(renderTable(dataTableNode(), values)).not.toContain('local-visual-search');
    const searchable = renderTable(dataTableNode({ attrs: { searchable: 'true' } }), values);
    expect(searchable).toContain('class="local-visual-search"');
    expect(searchable).toContain('type="search"');
    expect(searchable).toContain('aria-label="Search Selected topics"');

    expect(renderTable(dataTableNode(), values)).not.toContain('local-visual-sort-button');
    expect(renderTable(dataTableNode(), values)).not.toContain('aria-sort');
    const sortable = renderTable(dataTableNode({ attrs: { sortable: 'true' } }), values);
    expect(sortable).toContain('class="local-visual-sort-button"');
    expect(sortable).toContain('aria-sort="none"');
    expect(sortable).toContain('Click to cycle ascending, descending and original order');

    const paged = renderTable(dataTableNode({ attrs: { 'page-size': '2' } }), values);
    expect(paged).toContain('chemistry');
    expect(paged).toContain('physics');
    expect(paged).not.toContain('biology');
    expect(paged).toContain('class="local-visual-pagination"');
    expect(paged).toContain('Page 1 of 2 · 3 rows');
    expect(paged).toContain('disabled=""');

    const unpaged = renderTable(dataTableNode(), values);
    expect(unpaged).toContain('biology');
    expect(unpaged).not.toContain('local-visual-pagination');
  });

  it('renders selection columns, highlights, static mode and unmatched selection cleanly', () => {
    const single = { subjects: ['chemistry'] };
    expect(renderTable(dataTableNode(), single)).not.toContain('local-visual-select-column');
    expect(renderTable(dataTableNode({ attrs: { bind: 'picked' } }), single)).toContain('local-visual-select-column');
    expect(renderTable(dataTableNode({ attrs: { initial: 'chemistry' } }), single)).toContain('local-visual-select-column');

    const node = dataTableNode({ attrs: { bind: 'picked' } });
    const pair = { subjects: ['chemistry', 'physics'] };

    const idle = renderStateful(node, pair);
    expect(idle.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(idle).toContain('aria-label="Select row chemistry"');
    expect(idle).not.toContain('data-state="selected"');

    const first = renderStateful(node, pair, { 'table-1': 'chemistry' });
    expect(first).toMatch(/<tr[^>]*data-state="selected"[^>]*>.*?Select row chemistry.*?<\/tr>/s);
    expect(first.match(/aria-pressed="true"/g)).toHaveLength(1);

    const second = renderStateful(node, pair, { 'table-1': 'physics' });
    expect(second).toMatch(/<tr[^>]*data-state="selected"[^>]*>.*?Select row physics.*?<\/tr>/s);
    expect(second.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(second).toContain('local-visual-select-button is-selected');

    const staticSelected = renderStateful(node, pair, { 'table-1': 'physics' }, 'static');
    expect(staticSelected).toContain('data-state="selected"');
    expect(staticSelected).toContain('local-visual-select-button is-selected');
    expect(staticSelected).not.toContain('<button');

    const missing = renderStateful(node, single, { 'table-1': 'missing' });
    expect(missing).not.toContain('aria-pressed="true"');
    expect(missing).not.toContain('data-state="selected"');
    expect(missing).toContain('aria-pressed="false"');
  });
});
