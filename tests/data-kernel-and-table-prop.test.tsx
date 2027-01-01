import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  compileExpression,
  compileLocal,
  createLocalRuntime,
  createLocalStateFile,
  type LocalTable,
  type LocalValue,
  type LocalValueKind,
} from '../src';
import { createLocalCapabilityManifest, completeLocalSource } from '../src/authoring';
import { BUILTIN_FUNCTIONS, VARIABLE_FUNCTION_NAMES } from '../src/contracts/expression-vocabulary';
import { MAX_LOCAL_DATA_TABLE_COLUMNS, MAX_LOCAL_DATA_TABLE_ROWS } from '../src/contracts/limits';
import { createLocalExportPlan, createLocalShareableHtml } from '../src/export';
import { LocalExpressionError, MAX_TRANSFORM_DEPTH } from '../src/local/evaluation/expression/compile';
import { snapshot } from '../src/local/evaluation/structured';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { createReactConfig, defineReactComponent } from '../src/react/sdk';
import { renderLocalStaticDocument } from '../src/react/server';
import {
  createLocalConfig,
  defineLocalComponent,
  readLocalComponentManifest,
  resolveLocalComponentProp,
  type LocalComponentPropsOf,
  type LocalField,
  type LocalRecord,
  type LocalScalar,
  type LocalTable as SdkLocalTable,
} from '../src/sdk';
import { runLocalManifestCompliance } from '../src/testing';
import { snapshotCompileOptions } from '../src/compiler/transport/worker-job';
import type { LocalCompileOptions } from '../src/local/types';

function failure(run: () => unknown): LocalExpressionError {
  try {
    run();
  } catch (error) {
    if (error instanceof LocalExpressionError) return error;
    throw error;
  }
  throw new Error('Expected a LocalExpressionError.');
}

function makeTable(
  fields: readonly LocalField[],
  rows: readonly (readonly LocalScalar[])[],
): LocalTable {
  return snapshot({ kind: 'table', fields, rows });
}

function tableKind(fields: readonly LocalField[]): LocalValueKind {
  return `table:${JSON.stringify(fields)}` as LocalValueKind;
}

describe('data kernel builtins', () => {
  const salesFields: LocalField[] = [
    { name: 'id', type: 'string' },
    { name: 'group', type: 'string' },
    { name: 'value', type: 'number' },
    { name: 'active', type: 'boolean' },
  ];

  const sales = makeTable(salesFields, [
    ['r1', 'A', 10, true],
    ['r2', 'B', 20, false],
    ['r3', 'A', null, true],
  ]);

  const emptySales = makeTable(salesFields, []);

  describe('select(table, col1, col2, ...)', () => {
    it('projects columns in argument order, preserves row order, and returns a frozen snapshot', () => {
      const expr = compileExpression("select(sales, 'active', 'value', 'id')");
      expect(expr.inferType({ sales: tableKind(salesFields) })).toBe(
        tableKind([
          { name: 'active', type: 'boolean' },
          { name: 'value', type: 'number' },
          { name: 'id', type: 'string' },
        ]),
      );
      const result = expr.evaluate({ sales }) as LocalTable;
      expect(result.fields.map((f) => f.name)).toEqual(['active', 'value', 'id']);
      expect(result.rows).toEqual([
        [true, 10, 'r1'],
        [false, 20, 'r2'],
        [true, null, 'r3'],
      ]);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.fields)).toBe(true);
      expect(Object.isFrozen(result.rows)).toBe(true);
      expect(Object.isFrozen(result.rows[0])).toBe(true);
    });

    it('infers and evaluates cleanly on empty tables', () => {
      const expr = compileExpression("select(emptySales, 'value', 'id')");
      expect(expr.inferType({ emptySales: tableKind(salesFields) })).toBe(
        tableKind([
          { name: 'value', type: 'number' },
          { name: 'id', type: 'string' },
        ]),
      );
      const result = expr.evaluate({ emptySales }) as LocalTable;
      expect(result.fields).toEqual([
        { name: 'value', type: 'number' },
        { name: 'id', type: 'string' },
      ]);
      expect(result.rows).toEqual([]);
    });

    it('reports diagnostics pointing to duplicate, missing, or non-literal column arguments', () => {
      const dupSource = "select(sales, 'id', 'id')";
      const dupOffset = dupSource.lastIndexOf("'id'");
      const dupInfer = failure(() => compileExpression(dupSource).inferType({ sales: tableKind(salesFields) }));
      expect(dupInfer.code).toBe('expression-type');
      expect(dupInfer.offset).toBe(dupOffset);
      const dupEval = failure(() => compileExpression(dupSource).evaluate({ sales }));
      expect(dupEval.code).toBe('expression-type');
      expect(dupEval.offset).toBe(dupOffset);

      const missSource = "select(sales, 'id', 'missing')";
      const missOffset = missSource.indexOf("'missing'");
      const missInfer = failure(() => compileExpression(missSource).inferType({ sales: tableKind(salesFields) }));
      expect(missInfer.code).toBe('expression-type');
      expect(missInfer.offset).toBe(missOffset);

      const varSource = "select(sales, col)";
      const varInfer = failure(() => compileExpression(varSource).inferType({ sales: tableKind(salesFields), col: 'string' }));
      expect(varInfer.code).toBe('expression-type');
      expect(varInfer.offset).toBe(varSource.indexOf('col'));

      expect(failure(() => compileExpression('select(sales)')).code).toBe('expression-arity');
      expect(failure(() => compileExpression("select(42, 'id')").inferType({})).code).toBe('expression-type');
    });

    it('reports document compile diagnostics at the exact UTF-16 offset', () => {
      const doc = [
        '<dataset name="sales" key="id" types="string,number">',
        '',
        '| id | amount |',
        '| --- | --- |',
        '| r1 | 10 |',
        '',
        '</dataset>',
        '',
        `<computed name="bad" value="{{ select(sales, 'id', 'nope') }}">`,
      ].join('\n');
      const result = compileLocal(doc);
      expect(result.ok).toBe(false);
      const diag = result.diagnostics.find((d) => d.code === 'local.expression.expression-type');
      expect(diag).toBeDefined();
      expect(diag?.range.start).toBe(doc.indexOf("'nope'"));
    });
  });

  describe('derive(table, colName, expr)', () => {
    it('evaluates row-scoped expressions with item and index, appending the column at the end', () => {
      const expr = compileExpression("derive(sales, 'score', (item['value'] ?? 0) + index * 100)");
      expect(expr.dependencies).toEqual(['sales']);
      expect(expr.inferType({ sales: tableKind(salesFields) })).toBe(
        tableKind([...salesFields, { name: 'score', type: 'number' }]),
      );
      const result = expr.evaluate({ sales }) as LocalTable;
      expect(result.fields.map((f) => f.name)).toEqual(['id', 'group', 'value', 'active', 'score']);
      expect(result.rows).toEqual([
        ['r1', 'A', 10, true, 10],
        ['r2', 'B', 20, false, 120],
        ['r3', 'A', null, true, 200],
      ]);
      expect(Object.isFrozen(result)).toBe(true);
    });

    it('supports string, boolean, and nullable branches with inferable base type', () => {
      const nullable = compileExpression("derive(sales, 'big', item['active'] ? item['value'] : null)");
      expect(nullable.inferType({ sales: tableKind(salesFields) })).toBe(
        tableKind([...salesFields, { name: 'big', type: 'number' }]),
      );
      const res = nullable.evaluate({ sales }) as LocalTable;
      expect(res.rows.map((r) => r[4])).toEqual([10, null, null]);

      // All-null runtime evaluation still infers the base scalar type from the expression.
      const allNull = compileExpression("derive(sales, 'bonus', false ? item['value'] : null)");
      const allNullRes = allNull.evaluate({ sales }) as LocalTable;
      expect(allNullRes.fields[4]).toEqual({ name: 'bonus', type: 'number' });
      expect(allNullRes.rows.map((r) => r[4])).toEqual([null, null, null]);

      const labeled = compileExpression("derive(sales, 'tag', item['group'] + ':' + string(index))");
      expect((labeled.evaluate({ sales }) as LocalTable).rows.map((r) => r[4])).toEqual(['A:0', 'B:1', 'A:2']);

      const flagged = compileExpression("derive(sales, 'hasVal', item['value'] != null)");
      expect((flagged.evaluate({ sales }) as LocalTable).rows.map((r) => r[4])).toEqual([true, true, false]);
    });

    it('infers and preserves schema on empty tables', () => {
      const expr = compileExpression("derive(emptySales, 'doubled', (item['value'] ?? 0) * 2)");
      expect(expr.inferType({ emptySales: tableKind(salesFields) })).toBe(
        tableKind([...salesFields, { name: 'doubled', type: 'number' }]),
      );
      const result = expr.evaluate({ emptySales }) as LocalTable;
      expect(result.fields[4]).toEqual({ name: 'doubled', type: 'number' });
      expect(result.rows).toEqual([]);
    });

    describe('keeps the compiled column type when no row has a value', () => {
      const document = (expression: string) => [
        '<dataset name="sales" key="id" types="string,number">',
        '',
        '| id | amount |',
        '| --- | --- |',
        '| a | 1 |',
        '| b | 2 |',
        '',
        '</dataset>',
        '',
        '<input bind="q" label="Query" initial="">',
        '',
        '<multi-select bind="picked" label="Picked">',
        '<option value="a">A</option>',
        '<option value="b">B</option>',
        '</multi-select>',
        '',
        '<computed name="shown" value="{{ filter(sales, startsWith(item[\'id\'], q)) }}">',
        '<computed name="mean" value="{{ average(map(shown, item[\'amount\'] ?? 0)) }}">',
        '<computed name="firstId" value="{{ len(shown) > 0 ? \'a\' : null }}">',
        `<computed name="out" value="{{ ${expression} }}">`,
        '',
        '{{ len(out) }}',
      ].join('\n');

      it.each([
        ["derive(shown, 'x', contains(picked, item['id']))", 'boolean', 0],
        ["derive(shown, 'x', (item['amount'] ?? 0) - mean)", 'number', 0],
        ["derive(shown, 'x', mean)", 'number', 0],
        ["derive(shown, 'x', firstId)", 'string', 0],
        ["derive(sales, 'x', mean)", 'number', 2],
      ])('%s', (expression, type, rows) => {
        const compiled = compileLocal(document(expression));
        if (!compiled.ok) throw new Error(compiled.diagnostics.map((item) => item.message).join('\n'));
        const runtime = createLocalRuntime(compiled.document);
        expect((runtime.evaluate('out') as LocalTable).rows).toHaveLength(2);
        expect(runtime.setParameter('q', 'none')).toEqual([]);
        const out = runtime.evaluate('out') as LocalTable;
        expect(out.fields.at(-1)).toEqual({ name: 'x', type });
        expect(out.rows).toHaveLength(rows);
        expect(tableKind(out.fields)).toBe(compiled.document.computations!.out.type);
        // Expressions evaluated by components share the same environment.
        expect((runtime.evaluate(expression) as LocalTable).fields).toEqual(out.fields);
      });
    });

    it('rejects pure null, duplicate/invalid/overlong column names, and structured values', () => {
      expect(failure(() => compileExpression("derive(sales, 'n', null)").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'n', null)").evaluate({ sales })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'id', 1)").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, '', 1)").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-value');
      const longName = 'c'.repeat(129);
      expect(failure(() => compileExpression(`derive(sales, '${longName}', 1)`).inferType({ sales: tableKind(salesFields) })).code).toBe('expression-value');
      expect(failure(() => compileExpression("derive(sales, col, 1)").inferType({ sales: tableKind(salesFields), col: 'string' })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'arr', [1, 2])").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'rec', item)").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'tbl', sales)").inferType({ sales: tableKind(salesFields) })).code).toBe('expression-type');
      expect(failure(() => compileExpression("derive(sales, 'arr', [1, 2])").evaluate({ sales })).code).toBe('expression-type');
    });

    it('respects transform nesting depth and column limits', () => {
      const deep = "derive(sales, 'a', derive(sales, 'b', derive(sales, 'c', derive(sales, 'd', 1))))";
      expect(MAX_TRANSFORM_DEPTH).toBe(3);
      expect(failure(() => compileExpression(deep)).code).toBe('local.transform.depth');

      const maxFields: LocalField[] = Array.from({ length: MAX_LOCAL_DATA_TABLE_COLUMNS }, (_, i) => ({
        name: `c${i}`,
        type: 'number',
      }));
      const fullTable = makeTable(maxFields, [Array.from({ length: MAX_LOCAL_DATA_TABLE_COLUMNS }, () => 1)]);
      expect(failure(() => compileExpression("derive(t, 'extra', 1)").inferType({ t: tableKind(maxFields) })).code).toBe('expression-budget');
      expect(failure(() => compileExpression("derive(t, 'extra', 1)").evaluate({ t: fullTable })).code).toBe('expression-budget');
    });

    it('supports dataset field completions inside derive', () => {
      const src = [
        '<dataset name="sales" key="id" types="string,number">',
        '',
        '| id | amount |',
        '| --- | --- |',
        '| r1 | 10 |',
        '',
        '</dataset>',
        '',
        `<computed name="derived" value="{{ derive(sales, 'double', item['`,
      ].join('\n');
      const doc = `${src}']) }}">`;
      const items = completeLocalSource(doc, src.length);
      expect(items.map((item) => item.label)).toEqual(['id', 'amount']);
    });
  });

  describe('variance(nums[, mode]) & stddev(nums[, mode])', () => {
    it('computes sample and population variance and stddev with high numerical stability', () => {
      const shifted = [1e12 + 1, 1e12 + 2, 1e12 + 3];
      const v = compileExpression('variance(xs)').evaluate({ xs: shifted }) as number;
      expect(Math.abs(v - 1)).toBeLessThanOrEqual(1e-12);
      const s = compileExpression('stddev(xs)').evaluate({ xs: shifted }) as number;
      expect(Math.abs(s - 1)).toBeLessThanOrEqual(1e-12);

      const vp = compileExpression("variance(xs, 'population')").evaluate({ xs: [1, 2, 3] }) as number;
      expect(vp).toBeCloseTo(2 / 3, 12);
      const sp = compileExpression("stddev(xs, 'population')").evaluate({ xs: [1, 2, 3] }) as number;
      expect(sp).toBeCloseTo(Math.sqrt(2 / 3), 12);
    });

    it('handles empty and single-element arrays according to mode', () => {
      expect(compileExpression('variance([])').evaluate({})).toBeNull();
      expect(compileExpression('variance([42])').evaluate({})).toBeNull();
      expect(compileExpression("variance([42], 'sample')").evaluate({})).toBeNull();
      expect(compileExpression("stddev([42], 'sample')").evaluate({})).toBeNull();
      expect(compileExpression("variance([], 'population')").evaluate({})).toBeNull();
      expect(compileExpression("variance([42], 'population')").evaluate({})).toBe(0);
      expect(compileExpression("stddev([42], 'population')").evaluate({})).toBe(0);
    });

    it('rejects invalid modes and non-finite overflow with expression-domain', () => {
      const badSrc = "variance(xs, 'unbiased')";
      const badInfer = failure(() => compileExpression(badSrc).inferType({ xs: 'number-array' }));
      expect(badInfer.code).toBe('expression-domain');
      expect(badInfer.offset).toBe(badSrc.indexOf("'unbiased'"));

      const dynErr = failure(() => compileExpression('stddev(xs, m)').evaluate({ xs: [1, 2, 3], m: 'bad' }));
      expect(dynErr.code).toBe('expression-domain');
      expect(dynErr.offset).toBe('stddev(xs, m)'.indexOf('m'));

      expect(failure(() => compileExpression('variance(xs)').evaluate({ xs: [1e200, -1e200] })).code).toBe('expression-domain');
      expect(failure(() => compileExpression('stddev(xs)').evaluate({ xs: [1e308, -1e308] })).code).toBe('expression-domain');
    });
  });

  describe('median(nums) & quantile(nums, p)', () => {
    it('computes linear-interpolated quantiles without mutating input arrays', () => {
      const input = [4, 1, 3, 2];
      const before = [...input];
      expect(compileExpression('median(xs)').evaluate({ xs: input })).toBe(2.5);
      expect(compileExpression('quantile(xs, 0.5)').evaluate({ xs: input })).toBe(2.5);
      expect(compileExpression('quantile(xs, 0.25)').evaluate({ xs: input })).toBe(1.75);
      expect(compileExpression('quantile(xs, 0)').evaluate({ xs: input })).toBe(1);
      expect(compileExpression('quantile(xs, 1)').evaluate({ xs: input })).toBe(4);
      expect(input).toEqual(before);

      expect(compileExpression('median([])').evaluate({})).toBeNull();
      expect(compileExpression('quantile([], 0.5)').evaluate({})).toBeNull();
      expect(compileExpression('median([9])').evaluate({})).toBe(9);
      expect(compileExpression('quantile([9], 0.25)').evaluate({})).toBe(9);
    });

    it('rejects out-of-range probabilities and non-finite inputs', () => {
      expect(failure(() => compileExpression('quantile(xs, -0.01)').evaluate({ xs: [1, 2] })).code).toBe('expression-domain');
      expect(failure(() => compileExpression('quantile(xs, 1.01)').evaluate({ xs: [1, 2] })).code).toBe('expression-domain');
      expect(failure(() => compileExpression('quantile([], 1.5)').evaluate({})).code).toBe('expression-domain');
      expect(failure(() => compileExpression('median(xs)').evaluate({ xs: [1, Number.NaN] })).code).toBe('expression-value');
      expect(failure(() => compileExpression('median(xs)').evaluate({ xs: [1, Number.POSITIVE_INFINITY] })).code).toBe('expression-value');
    });

    it('handles max-size arrays within transform work budget', () => {
      const large = Array.from({ length: MAX_LOCAL_DATA_TABLE_ROWS }, (_, i) => MAX_LOCAL_DATA_TABLE_ROWS - i);
      expect(compileExpression('median(xs)').evaluate({ xs: large })).toBe((MAX_LOCAL_DATA_TABLE_ROWS + 1) / 2);
    });
  });

  describe('vocabulary compatibility and capability manifest', () => {
    const newNames = ['select', 'derive', 'variance', 'stddev', 'median', 'quantile'] as const;

    it('keeps all 6 names usable as bare binding identifiers', () => {
      for (const name of newNames) {
        expect(BUILTIN_FUNCTIONS).toContain(name);
        expect(VARIABLE_FUNCTION_NAMES.has(name)).toBe(true);
      }
      const doc = [
        '<const name="select" value="{{ 1 }}">',
        '<const name="derive" value="{{ 2 }}">',
        '<const name="variance" value="{{ 3 }}">',
        '<const name="stddev" value="{{ 4 }}">',
        '<const name="median" value="{{ 5 }}">',
        '<const name="quantile" value="{{ 6 }}">',
        '',
        'Sum: {{ select + derive + variance + stddev + median + quantile }}',
      ].join('\n');
      const compiled = compileLocal(doc);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;
      const runtime = createLocalRuntime(compiled.document);
      expect(runtime.evaluate('select + derive + variance + stddev + median + quantile')).toBe(21);
    });

    it('exposes metadata for all 6 builtins in the capability manifest', () => {
      const manifest = createLocalCapabilityManifest();
      for (const name of newNames) {
        const entry = manifest.functions.builtin.find((fn) => fn.name === name);
        expect(entry, `missing capability entry for ${name}`).toBeDefined();
        expect(entry?.reusableAsBindingName).toBe(true);
      }
    });
  });
});

describe('SDK read-only table prop contract', () => {
  const tableViewerProps = {
    rows: { kind: 'table', required: true },
    caption: { kind: 'string', dynamic: true, default: 'Summary' },
  } as const;

  const tableViewerDef = defineLocalComponent<typeof tableViewerProps>({
    id: 'example/table-viewer',
    name: 'table-viewer',
    version: '1.0.0',
    protocol: 'rhemlet-component/v1',
    form: 'leaf',
    props: tableViewerProps,
    capabilities: { interactive: true, static: true, ssr: true, offline: true },
  });

  // Compile-time type checks for external packages importing from @rhemlet/engine/sdk.
  it('exports table data types from sdk and infers LocalTable | null via LocalComponentPropsOf', () => {
    expectTypeOf<LocalComponentPropsOf<typeof tableViewerDef>['rows']>().toEqualTypeOf<SdkLocalTable | null>();
    expectTypeOf<LocalField>().not.toBeNever();
    expectTypeOf<LocalRecord>().not.toBeNever();
    expectTypeOf<LocalScalar>().not.toBeNever();
  });

  it('validates kind: table manifests and rejects static/default/dynamic:false', () => {
    expect(tableViewerDef.props.rows.dynamic).toBe(true);
    const compliance = runLocalManifestCompliance(tableViewerDef);
    expect(compliance.cases.every((c) => c.status === 'passed')).toBe(true);

    const base = {
      id: 'example/bad-table',
      name: 'bad-table',
      version: '1.0.0',
      protocol: 'rhemlet-component/v1',
      form: 'leaf',
      capabilities: { interactive: true, static: true, ssr: true, offline: true },
    } as const;

    expect(() => readLocalComponentManifest({ ...base, props: { rows: { kind: 'table', static: true } } })).toThrow(/static/i);
    expect(() => readLocalComponentManifest({ ...base, props: { rows: { kind: 'table', dynamic: false } } })).toThrow(/dynamic/i);
    expect(() => readLocalComponentManifest({ ...base, props: { rows: { kind: 'table', default: 'x' } } })).toThrow(/default/i);
  });

  it('resolves table props to frozen readonly LocalTable snapshots', () => {
    const rawTable: LocalTable = {
      kind: 'table',
      fields: [{ name: 'x', type: 'number' }],
      rows: [[1], [2]],
    };
    const resolved = resolveLocalComponentProp(tableViewerDef, 'rows', '{{ t }}', {
      evaluate: () => rawTable as LocalValue,
      text: (s) => s,
    }) as LocalTable;
    expect(resolved.rows).toEqual([[1], [2]]);
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.fields)).toBe(true);
    expect(Object.isFrozen(resolved.rows)).toBe(true);
    expect(Object.isFrozen(resolved.rows[0])).toBe(true);

    expect(() => resolveLocalComponentProp(tableViewerDef, 'rows', 'literal', {
      evaluate: () => rawTable as LocalValue,
      text: (s) => s,
    })).toThrow(/table interpolation/i);
  });

  it('type-checks table props at compile time and rejects literals and non-tables', () => {
    const config = createLocalConfig({ components: [tableViewerDef] });
    const header = [
      '<dataset name="sales" key="id" types="string,number">',
      '',
      '| id | value |',
      '| --- | --- |',
      '| a | 10 |',
      '| b | 20 |',
      '',
      '</dataset>',
      '',
    ].join('\n');

    expect(compileLocal(`${header}<table-viewer rows="{{ sales }}">`, { config }).ok).toBe(true);
    expect(compileLocal(`${header}<table-viewer rows="{{ select(sales, 'value') }}">`, { config }).ok).toBe(true);

    const literal = compileLocal(`${header}<table-viewer rows="sales">`, { config });
    expect(literal.ok).toBe(false);
    expect(literal.diagnostics.some((d) =>
      (d.code === 'local.attribute.type' || d.code === 'local.host.attribute')
      && /table/i.test(d.message),
    )).toBe(true);

    const scalar = compileLocal(`${header}<table-viewer rows="{{ 42 }}">`, { config });
    expect(scalar.ok).toBe(false);
    expect(scalar.diagnostics.some((d) => d.code === 'local.type')).toBe(true);

    const array = compileLocal(`${header}<table-viewer rows="{{ map(sales, item['value']) }}">`, { config });
    expect(array.ok).toBe(false);
    expect(array.diagnostics.some((d) => d.code === 'local.type')).toBe(true);
  });

  it('renders interactively, statically, in SSR, survives Worker snapshot, and exports cleanly', () => {
    const config = createLocalConfig({ components: [tableViewerDef] });
    const reactConfig = createReactConfig(config, {
      components: [
        defineReactComponent(tableViewerDef, {
          render: ({ props }) => {
            expectTypeOf(props.rows).toEqualTypeOf<SdkLocalTable | null>();
            if (!props.rows) return createElement('div', { className: 'table-viewer-empty' }, 'empty');
            const summary = `${props.caption}:${props.rows.fields.map((f) => f.name).join(',')}:${props.rows.rows.length}`;
            return createElement('div', { className: 'table-viewer' }, summary);
          },
          renderStatic: ({ props }) => {
            if (!props.rows) return createElement('div', { className: 'table-viewer-static-empty' }, 'empty');
            return createElement('div', { className: 'table-viewer-static' }, `${props.caption}:${props.rows.rows.length}`);
          },
        }),
      ],
    });

    const source = [
      '<dataset name="data" key="id" types="string,number">',
      '',
      '| id | x |',
      '| --- | --- |',
      '| p1 | 10 |',
      '| p2 | 20 |',
      '| p3 | 30 |',
      '',
      '</dataset>',
      '',
      '<number bind="minX" initial="15" label="Min X">',
      `<computed name="used" value="{{ derive(filter(data, item['x'] >= minX), 'sq', item['x'] * item['x']) }}">`,
      '<table-viewer rows="{{ used }}" caption="Filtered">',
    ].join('\n');

    const options: LocalCompileOptions = { config };
    const snapshotOptions = snapshotCompileOptions(options);
    const compiled = compileLocal(source, snapshotOptions);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const runtime = createLocalRuntime(compiled.document);
    const interactiveHtml = renderToStaticMarkup(createElement(LocalDocumentView, {
      document: compiled.document,
      runtime,
      mode: 'interactive',
      reactConfig,
    }));
    expect(interactiveHtml).toContain('Filtered:id,x,sq:2');

    const ssr = renderLocalStaticDocument({ document: compiled.document, runtime, reactConfig });
    expect(ssr.diagnostics).toEqual([]);
    expect(ssr.ok).toBe(true);
    if (!ssr.ok) return;
    expect(ssr.markup).toContain('Filtered:2');

    const exportPlan = createLocalExportPlan({
      document: compiled.document,
      config,
      target: 'static',
    });
    expect(exportPlan.ok).toBe(true);

    const shareable = createLocalShareableHtml({
      source,
      document: compiled.document,
      config,
      mode: 'static',
      title: 'Table prop test',
      staticMarkup: ssr.markup,
      css: 'body {}',
      state: createLocalStateFile(compiled.document, runtime.snapshot().state),
    });
    expect(shareable).toContain('Filtered:2');
  });
});
