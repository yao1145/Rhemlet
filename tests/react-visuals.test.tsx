import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileLocal } from '../src/local/compilation/compiler';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import {
  compileLatex,
  compilePlotFormula,
  localLatexReferences,
  plotFormulaKind,
} from '../src/local/evaluation/math/latex';
import { samplePolar } from '../src/local/evaluation/math/sample';
import { analyzeLocalSource, renameLocalBinding } from '../src/local/source/authoring';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { LocalVisual } from '../src/react/rendering/visuals';
import { renderLegacyComponent } from '../src/react/rendering/legacy-component-adapter';
import { formatChartValue } from '../src/components/chart/default-chart';
import type { LocalDocument, LocalNode, LocalRuntime, LocalValue } from '../src/local/types';
import type { LocalRenderMode } from '../src/react/rendering/render-types';

let serial = 0;
const range = { start: 0, end: 0 };

function node(type: string, extra: Partial<LocalNode> = {}): LocalNode {
  return { type, id: `visual-node-${serial++}`, range, ...extra };
}

const text = (value: string): LocalNode => node('text', { value });
const cell = (...children: LocalNode[]): LocalNode => node('tableCell', { children });
const row = (...cells: LocalNode[]): LocalNode => node('tableRow', { children: cells });
const table = (...rows: LocalNode[]): LocalNode => node('table', { children: rows });
const component = (
  name: string,
  attrs: Record<string, string>,
  children: LocalNode[] = [],
): LocalNode => node('component', { name, attrs, children });
const paragraph = (...children: LocalNode[]): LocalNode => node('paragraph', { children });

interface MockRuntime extends LocalRuntime {
  writes: LocalValue[];
}

/**
 * Minimal runtime for hand-built AST visual tests. Selection uses the normal
 * public `get`/`set` pair; without a `bind` the compiler-owned internal key
 * `@node.id` stands in, matching unbound controls.
 */
function createMockRuntime(initial: Record<string, LocalValue> = {}): MockRuntime {
  const state: Record<string, LocalValue> = { ...initial };
  const writes: LocalValue[] = [];
  const listeners = new Set<() => void>();
  let revision = 0;

  const evaluate = (expression: string): LocalValue => {
    const source = expression.trim();
    if (Object.hasOwn(state, source)) return state[source];
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(source)) return Number(source);
    const product = /^([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(-?\d+(?:\.\d+)?)$/.exec(source);
    if (product && typeof state[product[1]] === 'number') {
      return (state[product[1]] as number) * Number(product[2]);
    }
    throw new Error(`unknown expression: ${source}`);
  };

  return {
    document: {
      syntax: 'local',
      source: '',
      nodes: [],
      initialState: { ...initial },
      bindings: {},
    } as LocalDocument,
    snapshot: () => ({ revision, state }),
    get: (target) => state[target.attrs?.bind ?? `@${target.id}`] ?? null,
    set: (target, value) => {
      writes.push(value);
      state[target.attrs?.bind ?? `@${target.id}`] = value;
      revision += 1;
      for (const listener of listeners) listener();
      return [];
    },
    evaluate,
    validate: () => [],
    setMany: (target, values) => {
      for (const [slot, value] of Object.entries(values)) {
        writes.push(`${slot}:${String(value)}`);
        state[`${target.attrs?.bind ?? `@${target.id}`}:${slot}`] = value;
      }
      revision += 1;
      for (const listener of listeners) listener();
      return [];
    },
    parameterNames: () => [],
    getParameter: () => undefined,
    getParameters: () => Object.freeze({}),
    setParameter: () => [],
    setParameters: () => [],
    getExternal: () => undefined,
    getExternalValues: () => Object.freeze({}),
    setExternalValues: () => [],
    text: (template) =>
      template.replace(/\{\{([\s\S]*?)\}\}/g, (_match, expression: string) => {
        const value = evaluate(expression);
        return value === null ? '' : Array.isArray(value) ? '' : String(value);
      }),
    reset: () => {},
    resetToken: () => 0,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {},
    writes,
  };
}

function compile(source: string): { document: LocalDocument; runtime: LocalRuntime } {
  const result = compileLocal(source);
  if (!result.ok) {
    throw new Error(result.diagnostics.map((item) => item.message).join('; '));
  }
  return { document: result.document, runtime: createLocalRuntime(result.document) };
}

function findVisual(nodes: LocalNode[], name: string): LocalNode {
  for (const item of nodes) {
    if (item.type === 'component' && item.name === name) return item;
    if (item.children) {
      try {
        return findVisual(item.children, name);
      } catch {
        // Keep looking in sibling nodes.
      }
    }
  }
  throw new Error(`Missing visual component <${name}>`);
}

function renderNodes(runtime: LocalRuntime, wrapChildren = false) {
  const render = (nodes: LocalNode[] = []): ReactNode =>
    nodes.map((child) => {
      if (
        child.type === 'text' ||
        child.type === 'inlineCode' ||
        child.type === 'code' ||
        child.type === 'inlineMath' ||
        child.type === 'math'
      ) {
        return child.value ?? '';
      }
      if (child.type === 'interpolation') {
        try {
          const value = runtime.evaluate((child.value ?? '').trim());
          if (value === null) return '';
          return Array.isArray(value) ? '' : String(value);
        } catch {
          return 'Cannot compute';
        }
      }
      if (child.children && child.children.length > 0) {
        return wrapChildren ? <span key={child.id}>{render(child.children)}</span> : render(child.children);
      }
      return child.value ?? null;
    });
  return render;
}

function mountNode(visual: LocalNode, runtime: LocalRuntime): string {
  return renderToStaticMarkup(
    <LocalVisual node={visual} runtime={runtime} render={renderNodes(runtime)} visible />,
  );
}

function mountCompiled(source: string, name: string, mode: LocalRenderMode = 'interactive'): string {
  const { document, runtime } = compile(source);
  try {
    const visual = findVisual(document.nodes, name);
    return renderToStaticMarkup(
      <LocalVisual
        node={visual}
        runtime={runtime}
        mode={mode}
        visible
        render={renderNodes(runtime, true)}
      />,
    );
  } finally {
    runtime.dispose();
  }
}

function mountLegacyChart(visual: LocalNode, runtime: LocalRuntime, locale: 'en' | 'zh'): string {
  return renderToStaticMarkup(
    renderLegacyComponent('chart', {
      node: visual,
      runtime,
      mode: 'interactive',
      visible: true,
      locale,
    }) as ReactNode,
  );
}

/** Hydration comment separators are irrelevant to visible text assertions. */
function stripComments(html: string): string {
  return html.replace(/<!-- -->/g, '');
}

function count(html: string, pattern: RegExp): number {
  return html.match(pattern)?.length ?? 0;
}

describe('core visual components', () => {
  it('renders a searchable, sortable table with page-size pagination', () => {
    const runtime = createMockRuntime();
    const names = ['slider', 'toggle', 'choices', 'chart', 'plot', 'diagram', 'checklist', 'timer'];
    const rows = names.map((name, index) =>
      row(cell(text(name)), cell(text('分类')), cell(text(String((index + 1) * 10)))),
    );
    const visual = component('table', { label: '组件目录', 'page-size': '4' }, [
      table(row(cell(text('名称')), cell(text('分类')), cell(text('价格'))), ...rows),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('Search 组件目录');
    expect(stripComments(html)).toContain('Page 1 of 2 · 8 rows');
    expect(html).toContain('slider');
    expect(html).toContain('chart');
    expect(html).not.toContain('checklist');
    expect(html).toContain('aria-sort="none"');
    expect(html).not.toContain('View data table');
  });

  it('renders bar charts with series legend and keyboard marks', () => {
    const runtime = createMockRuntime();
    const visual = component('chart', { kind: 'bar', title: '费用与预算' }, [
      table(
        row(cell(text('项目')), cell(text('实际')), cell(text('预算'))),
        row(cell(text('内容')), cell(text('120')), cell(text('150'))),
        row(cell(text('视觉')), cell(text('230')), cell(text('200'))),
      ),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('<svg');
    expect(html).toContain('费用与预算');
    expect(html).toContain('实际');
    expect(html).toContain('预算');
    expect(html).not.toContain('rhm-chart-readout');
    expect(html).toContain('aria-describedby=');
    expect(html).toContain('data-chart-mark');
    expect(html).not.toContain('View data table');
  });

  it('shows the donut empty state when every value is zero', () => {
    const runtime = createMockRuntime();
    const visual = component('chart', { kind: 'donut', title: '占比' }, [
      table(
        row(cell(text('项目')), cell(text('数值'))),
        row(cell(text('甲')), cell(text('0'))),
        row(cell(text('乙')), cell(text('0'))),
      ),
    ]);

    expect(mountNode(visual, runtime)).toContain('No share to display');
  });

  it('sorts timeline items by start time and shows the configured unit', () => {
    const runtime = createMockRuntime();
    const visual = component('timeline', { title: '计划', unit: 'min' }, [
      table(
        row(cell(text('Task')), cell(text('Start')), cell(text('Duration')), cell(text('Notes'))),
        row(cell(text('后段')), cell(text('30')), cell(text('10')), cell(text('后段说明'))),
        row(cell(text('前段')), cell(text('0')), cell(text('20')), cell(text('前段说明'))),
      ),
    ]);

    const html = mountNode(visual, runtime);
    expect(stripComments(html).indexOf('前段')).toBeLessThan(stripComments(html).indexOf('后段'));
    expect(stripComments(html)).toContain('Started 0 min');
    expect(stripComments(html)).toContain('Ended 20 min');
    expect(html).not.toContain('local-visual-timeline-detail');
  });

  it('reads diagram selection from the runtime and exposes node inspection', () => {
    const runtime = createMockRuntime({ selected: 'compute' });
    const visual = component('diagram', { bind: 'selected', label: '状态流' }, [
      component('node', { id: 'input', label: '输入' }, [paragraph(text('读者改变参数。'))]),
      component('node', { id: 'compute', label: '计算' }, [paragraph(text('重新计算公式与结果。'))]),
      component('node', { id: 'view', label: '显示' }, [paragraph(text('更新正文与图表。'))]),
      component('edge', { from: 'input', to: 'compute', label: '状态变化' }),
      component('edge', { from: 'compute', to: 'view', label: '更新结果' }),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('<svg');
    expect(html).toMatch(
      /class="local-visual-node[^"]*is-selected"[^>]*aria-pressed="true"[^>]*aria-label="计算"/,
    );
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('rhm-diagram-hint');
    expect(html).toContain('状态变化');
    expect(html).toContain('data-diagram-node');
  });

  it('reserves layer spacing for edge labels and paints labels above node cards', () => {
    const runtime = createMockRuntime();
    const visual = component('diagram', { label: '流程' }, [
      component('node', { id: 'a', label: '输入' }),
      component('node', { id: 'b', label: '计算' }),
      component('node', { id: 'c', label: '显示' }),
      component('edge', { from: 'a', to: 'b', label: '参数变化' }),
      component('edge', { from: 'b', to: 'c', label: '更新结果' }),
    ]);

    const html = mountNode(visual, runtime);
    const viewBox = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(html);
    expect(viewBox).not.toBeNull();
    expect(Number(viewBox![1])).toBeGreaterThan(520);
    expect(html).toContain('local-visual-edge-label');
    expect(html).toContain('参数变化');
    expect(html).not.toContain('local-visual-edge-label-plate');
    expect(html.indexOf('local-visual-edge-label-group')).toBeGreaterThan(
      html.lastIndexOf('data-diagram-node'),
    );
    expect(html).not.toContain('View nodes and edges');
    expect(html).toContain('aria-describedby="local-diagram-description-');
    expect(html).toContain('local-visual-sr-only');
    expect(html).toContain('输入 → 计算 (参数变化)');
    expect(html).toContain('计算 → 显示 (更新结果)');
  });

  it('wraps long diagram edge labels and keeps their full description accessible', () => {
    const runtime = createMockRuntime();
    const longLabel = '这是一段非常非常长的连线标签文字';
    const visual = component('diagram', { label: '长标签' }, [
      component('node', { id: 'a', label: '输入' }),
      component('node', { id: 'b', label: '计算' }),
      component('edge', { from: 'a', to: 'b', label: longLabel }),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('local-visual-sr-only');
    expect(html).toContain(longLabel);
    expect(count(html, /<tspan/g)).toBeGreaterThanOrEqual(4);
  });

  it('renders parametric and implicit plot curves', () => {
    const runtime = createMockRuntime();
    const visual = component('plot', { min: '-2', max: '2', samples: '80' }, [
      node('math', { value: String.raw`\begin{cases} x = t \\ y = t^2 \end{cases}` }),
      node('math', { value: 'x^2 + y^2 = 1' }),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('<svg');
    expect(html).toContain('local-visual-plot-legend');
    expect(count(html, /local-visual-plot-line/g)).toBeGreaterThan(1);
    expect(html).not.toContain('No plottable values');
  });

  it('renders plots with a lightweight curve legend and no endpoint readout', () => {
    const runtime = createMockRuntime();
    const visual = component('plot', { min: '0', max: '2', samples: '20' }, [
      node('math', { value: 'y = x^2' }),
    ]);

    const html = mountNode(visual, runtime);
    expect(html).toContain('<svg');
    expect(html).toContain('local-visual-plot-legend');
    expect(html).toContain('local-visual-plot-formula');
    expect(html).toContain('<math');
    expect(html).toContain('y = x^2');
    expect(html).not.toContain('local-visual-readout');
    expect(html).not.toContain('Endpoint x = ');
    expect(html).not.toContain('local-visual-endpoint');
    expect(html).not.toContain('View data table');
  });
});

function selectionTable(attrs: Record<string, string> = {}): LocalNode {
  return component('table', { label: '人员', ...attrs }, [
    table(
      row(cell(text('姓名')), cell(text('角色'))),
      row(cell(text('甲')), cell(text('设计'))),
      row(cell(text('乙')), cell(text('开发'))),
      row(cell(text('丙')), cell(text('测试'))),
    ),
  ]);
}

describe('table selection', () => {
  it('keeps the legacy table markup when no key column is configured', () => {
    const runtime = createMockRuntime();
    const html = mountNode(selectionTable({ bind: 'picked' }), runtime);

    expect(html).not.toContain('local-visual-select');
    expect(html).not.toContain('aria-pressed');
    expect(runtime.writes).toEqual([]);
  });

  it('adds one accessible button per row and marks the initial runtime selection', () => {
    const runtime = createMockRuntime({ picked: '乙' });
    const html = mountNode(selectionTable({ key: '姓名', bind: 'picked' }), runtime);

    expect(count(html, /local-visual-select-button/g)).toBe(3);
    expect(count(html, /aria-pressed="true"/g)).toBe(1);
    expect(stripComments(html)).toMatch(/aria-pressed="true"[^>]*aria-label="Select row 乙"/);
    expect(stripComments(html)).toMatch(/aria-pressed="false"[^>]*aria-label="Select row 甲"/);
    // The stable source value is written as the selection, never a page or sort index.
    expect(html).not.toContain('Select row 0');
    expect(html).not.toContain('Select row 1');
    expect(runtime.writes).toEqual([]);
  });

  it('supports key-only internal selection without an explicit bind', () => {
    const visual = selectionTable({ key: '姓名' });
    const runtime = createMockRuntime({ [`@${visual.id}`]: '丙' });
    const html = mountNode(visual, runtime);

    expect(count(html, /local-visual-select-button/g)).toBe(3);
    expect(stripComments(html)).toMatch(/aria-pressed="true"[^>]*aria-label="Select row 丙"/);
    expect(count(html, /aria-pressed="true"/g)).toBe(1);
  });

  it('does not activate selection when the key names a missing column', () => {
    const runtime = createMockRuntime();
    const html = mountNode(selectionTable({ key: '不存在', bind: 'picked' }), runtime);

    expect(html).not.toContain('local-visual-select');
    expect(html).not.toContain('aria-pressed');
  });
});

describe('chart selection', () => {
  const rows = (): LocalNode[] => [
    row(cell(text('项目')), cell(text('横轴')), cell(text('值'))),
    row(cell(text('A')), cell(text('1')), cell(text('10'))),
    row(cell(text('B')), cell(text('2')), cell(text('20'))),
    row(cell(text('C')), cell(text('3')), cell(text('30'))),
  ];

  const chart = (attrs: Record<string, string>): LocalNode =>
    component('chart', attrs, [table(...rows())]);

  it('keeps legacy mark roles when no key column is configured', () => {
    const runtime = createMockRuntime();
    const html = mountNode(
      chart({ kind: 'bar', title: '读数', x: '项目', y: '值', bind: 'picked' }),
      runtime,
    );

    expect(html).not.toContain('data-chart-selectable');
    expect(html).not.toContain('role="button"');
    expect(count(html, /role="img"/g)).toBeGreaterThan(0);
  });

  it.each([
    ['bar', { kind: 'bar', x: '项目', y: '值' }, 'local-visual-bar is-selected'],
    ['line', { kind: 'line', x: '项目', y: '值' }, 'local-visual-point is-selected'],
    ['area', { kind: 'area', x: '项目', y: '值' }, 'local-visual-point is-selected'],
    ['scatter', { kind: 'scatter', x: '横轴', y: '值' }, 'local-visual-point is-selected'],
    ['donut', { kind: 'donut', x: '项目', y: '值' }, 'local-visual-donut-slice is-selected'],
  ] as [string, Record<string, string>, string][])(
    '%s marks are keyboard/click selectable through the stable row key',
    (kind, attrs, selectedClass) => {
      const runtime = createMockRuntime({ picked: 'B' });
      const html = mountNode(
        chart({ ...attrs, title: `${kind} 图`, key: '项目', bind: 'picked' }),
        runtime,
      );

      expect(html).toContain('data-chart-mark="" data-chart-selectable="" tabindex="0" role="button" aria-pressed="true"');
      // Legend buttons also expose aria-pressed; scope selection checks to selectable marks.
      expect(count(html, /data-chart-selectable=""[^>]*aria-pressed="true"/g)).toBe(1);
      expect(count(html, /data-chart-selectable=""[^>]*aria-pressed="false"/g)).toBeGreaterThan(0);
      expect(html).toContain(selectedClass);
      expect(stripComments(html)).toMatch(/aria-label="[^"]*B[^"]*: 20(?:,[^"]*)?"/);
    },
  );

  it('renders selected donut slices by source key even when other slices are hidden', () => {
    const runtime = createMockRuntime({ picked: 'A' });
    const html = mountNode(
      chart({ kind: 'donut', title: '占比', x: '项目', y: '值', key: '项目', bind: 'picked' }),
      runtime,
    );

    expect(html).toContain('local-visual-donut-slice is-selected');
    expect(count(html, /data-chart-selectable=""[^>]*aria-pressed="true"/g)).toBe(1);
    expect(stripComments(html)).toMatch(/aria-pressed="true"[^>]*aria-label="A: 10, 16\.7%"/);
  });

  it('does not activate selection when the key names a missing column', () => {
    const runtime = createMockRuntime();
    const html = mountNode(
      chart({ kind: 'line', title: '折线', x: '项目', y: '值', key: '不存在', bind: 'picked' }),
      runtime,
    );

    expect(html).not.toContain('data-chart-selectable');
    expect(html).not.toContain('role="button"');
  });
});

const STATIC_TABLE_SOURCE = `<table label="人员" key="姓名" initial="乙" bind="picked" page-size="3" searchable="true" sortable="true">
| 姓名 | 角色 | 分数 |
| --- | --- | ---: |
| 甲 | 设计 | 10 |
| 乙 | 开发 | 20 |
| 丙 | 测试 | 30 |
| 丁 | 产品 | 40 |
| 戊 | 运营 | 50 |
| 己 | 财务 | 60 |
| 庚 | 法务 | 70 |
</table>`;

const STATIC_CHART_SOURCE = `<chart kind="bar" title="费用对比" key="项目" initial="B" bind="picked" x="项目" y="实际,预算">
| 项目 | 实际 | 预算 |
| --- | ---: | ---: |
| A | 120 | 150 |
| B | 230 | 200 |
| C | 180 | 220 |
</chart>`;

const STATIC_TIMELINE_SOURCE = `<timeline title="计划" unit="min">
| Task | Start | Duration | Notes |
| --- | ---: | ---: | --- |
| 后段 | 30 | 10 | 后段说明 |
| 前段 | 0 | 20 | 前段说明 |
</timeline>`;

const STATIC_DIAGRAM_SOURCE = `<diagram label="状态流">
<node id="input" label="输入">
读者改变参数。
</node>

<node id="compute" label="计算">
重新计算公式与结果。
</node>

<node id="view" label="显示">
更新正文与图表。
</node>

<edge from="input" to="compute" label="状态变化">
<edge from="compute" to="view" label="更新结果">
</diagram>`;

describe('static and interactive visual modes', () => {
  it('renders every static table row without search, sort, selection or pagination controls', () => {
    const html = mountCompiled(STATIC_TABLE_SOURCE, 'table', 'static');
    const visible = stripComments(html);

    for (const name of ['甲', '乙', '丙', '丁', '戊', '己', '庚']) {
      expect(visible).toContain(name);
    }
    expect(html).toContain('class="local-visual-table local-static-table"');
    expect(html).toContain('<caption class="local-visual-sr-only">人员</caption>');
    expect(html).toMatch(/<th scope="col" class="is-numeric">分数<\/th>/);
    expect(html).toMatch(/<td class="is-numeric">70<\/td>/);
    expect(html).toContain('class="is-selected local-static-selected"');

    expect(html).not.toContain('<input');
    expect(html).not.toContain('type="search"');
    expect(html).not.toContain('local-visual-search');
    expect(html).not.toContain('local-visual-sort-button');
    expect(html).not.toContain('local-visual-select-button');
    expect(html).not.toContain('local-visual-pagination');
    expect(html).not.toContain('aria-sort');
    expect(html).not.toContain('aria-pressed');
  });

  it('keeps empty static tables readable', () => {
    const source = `<table label="空表" searchable="true" sortable="true">
| 名称 | 数量 |
| --- | ---: |
</table>`;
    const html = mountCompiled(source, 'table', 'static');

    expect(stripComments(html)).toContain('No rows to display');
    expect(html).not.toContain('local-visual-pagination');
  });

  it('renders a static chart SVG with plain-text legend labels and no mark controls', () => {
    const html = mountCompiled(STATIC_CHART_SOURCE, 'chart', 'static');
    const visible = stripComments(html);

    expect(html).toContain('<svg');
    expect(html).toContain('费用对比');
    expect(visible).toContain('实际');
    expect(visible).toContain('预算');
    expect(html).toContain('local-static-legend-item');
    expect(html).toContain('local-visual-bar is-selected');

    expect(html).not.toContain('<button');
    expect(html).not.toContain('aria-pressed');
    expect(html).not.toContain('data-chart-selectable');
    expect(html).not.toContain('data-chart-mark');
    expect(html).not.toContain('tabindex');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('Focus or point at a mark');
    expect(html).not.toContain('local-visual-readout');
  });

  it('preserves compact static diagram geometry and its two-line labels', () => {
    const source = `<diagram label="Long label"><node id="a" label="AlphaBetaGammaDeltaEpsilon">Description.</node></diagram>`;
    const html = mountCompiled(source, 'diagram', 'static');
    expect(html).toMatch(/class="local-visual-node-shape"[^>]*width="120" height="46" rx="10"/);
    expect(html).toContain('<tspan x="0" y="-4">AlphaBet</tspan>');
    expect(html).toContain('<tspan x="0" y="12">aGammaD…</tspan>');
    const interactive = mountCompiled(source, 'diagram', 'interactive');
    expect(interactive).toMatch(/class="local-visual-node-shape"[^>]*width="164" height="64" rx="12"/);
  });

  it('renders static timeline notes inline without focus or hover instructions', () => {
    const html = mountCompiled(STATIC_TIMELINE_SOURCE, 'timeline', 'static');
    const visible = stripComments(html);

    expect(visible).toContain('前段说明');
    expect(visible).toContain('后段说明');
    expect(html).toContain('local-static-timeline-item');
    expect(html).toContain('<ol class="local-visual-timeline-list">');
    expect(html).not.toContain('tabindex');
    expect(html).not.toContain('aria-live');
    expect(html).not.toContain('Focus or point at an item');
  });

  it('renders every static diagram node description and keeps edges with no node controls', () => {
    const html = mountCompiled(STATIC_DIAGRAM_SOURCE, 'diagram', 'static');
    const visible = stripComments(html);

    expect(visible).toContain('读者改变参数。');
    expect(visible).toContain('重新计算公式与结果。');
    expect(visible).toContain('更新正文与图表。');
    expect(html).toContain('local-static-diagram-nodes');
    expect(html).toMatch(/<dt>输入<\/dt>/);
    expect(html).toMatch(/<dt>计算<\/dt>/);
    expect(html).toMatch(/<dt>显示<\/dt>/);
    expect(visible).toContain('状态变化');
    expect(visible).toContain('更新结果');
    expect(visible).toContain('输入 → 计算 (状态变化)');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('tabindex');
    expect(html).not.toContain('data-diagram-node');
    expect(html).not.toContain('aria-pressed');
    expect(html).not.toContain('Click a node');
    expect(html).not.toContain('press Tab');
  });

  it('keeps interactive table search, sort, selection and pagination controls', () => {
    const html = mountCompiled(STATIC_TABLE_SOURCE, 'table', 'interactive');

    expect(html).toContain('Search 人员');
    expect(html).toContain('local-visual-search');
    expect(html).toContain('local-visual-sort-button');
    expect(html).toContain('local-visual-select-button');
    expect(html).toContain('local-visual-pagination');
    expect(stripComments(html)).toContain('Page 1 of 3 · 7 rows');
    expect(html).toContain('aria-sort="none"');
    expect(html).toContain('aria-pressed="true"');
  });

  it('keeps interactive chart legend buttons and mark affordances', () => {
    const html = mountCompiled(STATIC_CHART_SOURCE, 'chart', 'interactive');

    expect(html).toContain('<button');
    expect(html).toContain('rhm-chart-legend-item');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-chart-selectable');
    expect(html).toContain('data-chart-mark');
    expect(html).not.toContain('Hover or focus a single bar');
    expect(html).toContain('tabindex="0"');
    expect(html).not.toContain('local-static-legend-item');
  });
});

const REVENUE_CHART = [
  '<const name="months" value="{{ range(1, 4) }}">',
  '<chart kind="bar" title="Revenue" rows="{{ months }}" x="Month" y="Revenue">',
  '<column label="Month" value="{{ item }}">',
  '<column label="Revenue" value="{{ item * 10 }}">',
  '</chart>',
].join('\n');

const CURRENCY_CHART = [
  '<const name="months" value="{{ range(1, 3) }}">',
  '<chart kind="bar" title="Sales" rows="{{ months }}" x="Month" y="Revenue">',
  '<column label="Month" value="{{ item }}">',
  '<column label="Revenue" value="{{ item * 1000 }}" format="currency" currency="USD" digits="2">',
  '</chart>',
].join('\n');

describe('generated chart rows', () => {
  it('uses dataset lookups in generated columns and in the selection key', () => {
    const source = [
      '<dataset name="stations" key="id">',
      '| id | Name | Jobs |',
      '| --- | --- | --- |',
      '| bikes | Bikes | 8 |',
      '</dataset>',
      '',
      '<chart kind="bar" rows="{{ column(stations, \'id\') }}" x="Station" y="Jobs" key="Station" bind="picked" initial="Bikes">',
      '<column label="Station" value="{{ row(stations, item)[1] }}">',
      '<column label="Jobs" value="{{ number(row(stations, item)[2] ?? \'0\') }}">',
      '</chart>',
    ].join('\n');
    const { document, runtime } = compile(source);
    try {
      const html = mountLegacyChart(findVisual(document.nodes, 'chart'), runtime, 'en');
      expect(html).toContain('aria-label="Jobs, Bikes: 8"');
      expect(html).toContain('local-visual-bar is-selected');
    } finally {
      runtime.dispose();
    }
  });

  it('renders bars, legend and labels from rows and column declarations', () => {
    const html = mountCompiled(REVENUE_CHART, 'chart');

    expect(html).toContain('<svg');
    expect(html).toContain('rhm-chart-legend');
    expect(html).toContain('Revenue');
    expect(count(html, /data-rhm-part="bar"/g)).toBe(3);
    expect(html).toContain('aria-label="Revenue, 1: 10"');
    expect(html).toContain('aria-label="Revenue, 2: 20"');
    expect(html).toContain('aria-label="Revenue, 3: 30"');
    expect(html).not.toContain('chart body requires');
    expect(html).not.toContain('Rows must evaluate to a list.');
  });

  it('keeps the same generated graphics in static mode', () => {
    const html = mountCompiled(REVENUE_CHART, 'chart', 'static');

    expect(html).toContain('<svg');
    expect(html).toContain('local-static-legend-item');
    expect(count(html, /class="local-visual-bar/g)).toBe(3);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('tabindex');
  });

  it('formats static SVG titles with the column format', () => {
    const html = mountCompiled(CURRENCY_CHART, 'chart', 'static');

    expect(html).toContain('<title>Revenue, 1: $1,000.00</title>');
    expect(html).toContain('<title>Revenue, 2: $2,000.00</title>');
  });

  it('keeps category axis labels unformatted when the x column declares a format', () => {
    const source = [
      '<const name="amounts" value="{{ range(1000, 1003) }}">',
      '<chart kind="bar" rows="{{ amounts }}" x="Amount" y="Revenue">',
      '<column label="Amount" value="{{ item }}" format="number" digits="0">',
      '<column label="Revenue" value="{{ item }}">',
      '</chart>',
    ].join('\n');
    const html = mountCompiled(source, 'chart');

    expect(html).toMatch(/rhm-chart-axis-label[^>]*>1000</);
    expect(html).not.toMatch(/rhm-chart-axis-label[^>]*>1,000</);
  });

  it('formats the interactive readout values with the column format', () => {
    const html = mountCompiled(CURRENCY_CHART, 'chart');

    expect(html).toContain('aria-label="Revenue, 1: $1,000.00"');
    expect(html).toContain('aria-label="Revenue, 2: $2,000.00"');

    expect(
      formatChartValue(1234.5, {
        label: 'Revenue',
        value: 'item',
        format: 'currency',
        currency: 'USD',
        digits: 2,
      }),
    ).toBe('$1,234.50');
    expect(formatChartValue(0.125, { label: 'Share', value: 'item', format: 'percent' })).toBe(
      '13%',
    );
    expect(formatChartValue(1234.5, { label: 'Revenue', value: 'item' })).toBe('1234.5');
    expect(
      formatChartValue(1234.5, {
        label: 'Revenue',
        value: 'item',
        format: 'currency',
        currency: 'usd',
      }),
    ).toBe('1234.5');
  });

  it('shows the empty state for an empty row list', () => {
    const html = mountCompiled(
      [
        '<const name="none" value="{{ [] }}">',
        '<chart kind="bar" title="Empty" rows="{{ none }}" x="Month" y="Revenue">',
        '<column label="Month" value="{{ item }}">',
        '<column label="Revenue" value="{{ item }}">',
        '</chart>',
      ].join('\n'),
      'chart',
    );

    expect(html).toContain('No data rows to plot');
  });

  it('reports invalid rows, columns and max-rows with localized messages', () => {
    const columns = [component('column', { label: 'Month', value: '{{ item }}' })];
    const invalidRows = component('chart', { kind: 'bar', rows: '{{ data }}' }, columns);
    const rowsFailure = mountLegacyChart(invalidRows, createMockRuntime({ data: 42 }), 'zh');
    expect(rowsFailure).toContain('行数据必须计算为列表。');

    const invalidColumns = component('chart', { kind: 'bar', rows: '{{ data }}' });
    const columnsFailure = mountLegacyChart(
      invalidColumns,
      createMockRuntime({ data: [1, 2] }),
      'zh',
    );
    expect(columnsFailure).toContain('列定义');

    const tooManyRows = mountCompiled(
      [
        '<const name="months" value="{{ range(1, 4) }}">',
        '<chart kind="bar" title="Limited" rows="{{ months }}" max-rows="2" x="Month" y="Revenue">',
        '<column label="Month" value="{{ item }}">',
        '<column label="Revenue" value="{{ item }}">',
        '</chart>',
      ].join('\n'),
      'chart',
    );
    expect(tooManyRows).toContain('Too many rows for this table.');
  });

  it('selects generated rows by the configured key column', () => {
    const visual = component(
      'chart',
      {
        kind: 'bar',
        title: 'Picked',
        rows: '{{ data }}',
        x: 'Month',
        y: 'Revenue',
        key: 'Month',
        bind: 'picked',
      },
      [
        component('column', { label: 'Month', value: '{{ item }}' }),
        component('column', { label: 'Revenue', value: '{{ item * 10 }}' }),
      ],
    );
    const html = mountLegacyChart(
      visual,
      createMockRuntime({ data: [1, 2, 3], picked: '2' }),
      'en',
    );

    expect(html).toContain('data-chart-selectable');
    expect(count(html, /data-chart-selectable=""[^>]*aria-pressed="true"/g)).toBe(1);
    expect(html).toContain('aria-label="Revenue, 2: 20"');
    expect(html).toContain('local-visual-bar is-selected');
  });

  it('selects by raw key values when the key column is formatted', () => {
    const source = [
      '<const name="values" value="{{ [1000, 2000] }}">',
      '<chart kind="bar" rows="{{ values }}" key="Key" bind="picked" initial="1000">',
      '<column label="Key" value="{{ item }}" format="number" digits="0">',
      '<column label="Revenue" value="{{ item }}">',
      '</chart>',
    ].join('\n');
    const { document, runtime } = compile(source);
    try {
      const html = mountLegacyChart(findVisual(document.nodes, 'chart'), runtime, 'en');
      expect(html).toContain('data-chart-selectable');
      expect(count(html, /data-chart-selectable=""[^>]*aria-pressed="true"/g)).toBe(1);
      expect(html).toContain('local-visual-bar is-selected');
    } finally {
      runtime.dispose();
    }
  });
});

const POLAR_CIRCLE = 'r = a';
const POLAR_RADIUS = '<slider bind="a" label="Radius" initial="2" min="1" max="5">';

describe('polar plot authoring', () => {
  it.each([
    'r = a',
    String.raw`r = a(1 + \cos\theta)`,
    String.raw`r = a\cos(3\theta)`,
    String.raw`r = a(1 + \cos θ)`,
    String.raw`r = a\cos(3θ)`,
  ])('parses and samples %s', (source) => {
    expect(plotFormulaKind(source)).toBe('polar');
    const formula = compilePlotFormula(source);
    expect(formula.kind).toBe('polar');
    expect(formula.dependencies).toEqual(['a']);
    const result = samplePolar(formula.expression, { a: 2 }, 0, 2 * Math.PI, 1000);
    expect(result.points).toHaveLength(1000);
    expect(result.points[0].x).toBe(source.includes('1 +') ? 4 : 2);
    expect(result.points[0].y).toBe(0);
    expect(result.points.at(-1)?.x).toBeCloseTo(result.points[0].x);
    expect(result.points.at(-1)?.y).toBeCloseTo(0);
    expect(result.points.at(-1)?.theta).toBe(2 * Math.PI);
    expect(compileLocal(`${POLAR_RADIUS}\n<plot min="0" max="7">$$${source}$$</plot>`).ok).toBe(
      true,
    );
  });

  it.each([String.raw`\theta`, 'θ'])(
    'keeps %s local and preserves binding references and rename ranges',
    (angle) => {
      const formula = String.raw` r = a + a\cos${angle} `;
      const references = localLatexReferences(formula);
      expect(references.map((ref) => ref.name)).toEqual(['a', 'a']);
      expect(references.map((ref) => formula.slice(ref.range.start, ref.range.end))).toEqual([
        'a',
        'a',
      ]);
      const source = `${POLAR_RADIUS}\n<input bind="theta" label="Unrelated">\n<plot>$$${formula}$$</plot>`;
      expect(compileLocal(source).ok).toBe(true);
      const analysis = analyzeLocalSource(source);
      const binding = analysis.bindings.find((item) => item.name === 'a')!;
      expect(binding.references.map((r) => source.slice(r.start, r.end))).toEqual(['a', 'a']);
      expect(analysis.bindings.find((item) => item.name === 'theta')!.references).toEqual([]);
      const renamed = renameLocalBinding(source, 'a', 'radius').source;
      expect(renamed).toContain(String.raw`r = \mathrm{radius} + \mathrm{radius}\cos${angle}`);
      expect(compileLocal(renamed).ok).toBe(true);
      expect(renameLocalBinding(source, 'theta', 'phase').source).toContain(formula);
    },
  );

  it('treats Unicode and LaTeX theta identically, including mixed spelling and implicit multiplication', () => {
    const latex = compilePlotFormula(String.raw`r=2\theta+\cos\theta`);
    for (const source of [String.raw`r=2θ+\cos θ`, String.raw`r=2θ+\cos\theta`]) {
      const unicode = compilePlotFormula(source);
      expect(unicode.dependencies).toEqual(latex.dependencies);
      expect(samplePolar(unicode.expression, {}, 0, 2 * Math.PI, 101)).toEqual(
        samplePolar(latex.expression, {}, 0, 2 * Math.PI, 101),
      );
    }
  });

  it('preserves the source span of a Unicode theta used as a document parameter', () => {
    expect(compileLatex('θx').evaluate(2, { theta: 3 })).toBe(6);
    const source = 'y=θx';
    const references = localLatexReferences(source);
    expect(references).toEqual([{ name: 'theta', range: { start: 2, end: 3 } }]);
    const document = '<number bind="theta" label="Theta" initial="3">\n<plot>$$y=θx$$</plot>';
    const renamed = renameLocalBinding(document, 'theta', 'angle').source;
    expect(renamed).toContain(String.raw`y=\mathrm{angle}x`);
    expect(compileLocal(renamed).ok).toBe(true);
  });

  it.each(['r=x', 'r=y', 'r=r+1', 'r=', String.raw`r=\theta=1`, 'r=b', 'r=t'])(
    'rejects invalid polar formulas: %s',
    (formula) => {
      expect(compileLocal(`<plot>$$${formula}$$</plot>`).ok).toBe(false);
    },
  );

  it('preserves the original parametric syntax and reverts the added spellings', () => {
    expect(compileLocal(String.raw`<plot>$$\begin{cases} x=t \\ y=t^2 \end{cases}$$</plot>`).ok).toBe(
      true,
    );
    expect(
      compileLocal(String.raw`<plot>$$\begin{cases} x(t)&=t \\ y(t)&=t^2 \end{cases}$$</plot>`).ok,
    ).toBe(false);
    expect(
      compileLocal(String.raw`<plot>$$\begin{aligned} x=t \\ y=t^2 \end{aligned}$$</plot>`).ok,
    ).toBe(false);
  });

  it('preserves r as a document parameter in existing Cartesian equations', () => {
    const formula = compilePlotFormula('(r) = x');
    expect(plotFormulaKind('(r) = x')).toBe('implicit');
    expect(formula.kind).toBe('implicit');
    expect(formula.dependencies).toEqual(['r']);
    expect(compilePlotFormula('y = r x').dependencies).toEqual(['r']);
  });

  it('samples radians, negative radii and a document parameter t without shadowing it', () => {
    const formula = compilePlotFormula(String.raw`r=-t`);
    expect(formula.dependencies).toEqual(['t']);
    const env = { t: 2, theta: 'unrelated' };
    const sample = samplePolar(formula.expression, env, 0, 2 * Math.PI, 5);
    expect(sample.points[0].x).toBe(-2);
    expect(sample.points[1].y).toBeCloseTo(-2);
    expect(sample.points[2].x).toBeCloseTo(2);
    expect(sample.points.at(-1)?.theta).toBe(2 * Math.PI);
    expect(env).toEqual({ t: 2, theta: 'unrelated' });
    expect(compileLocal('<number bind="t" label="t" initial="2">\n<plot>$$r=t$$</plot>').ok).toBe(
      true,
    );
  });

  it('breaks undefined radii and enforces sampling and evaluation budgets', () => {
    const radiusExpr = compilePlotFormula(String.raw`r=\frac{1}{\theta}`).expression;
    const sample = samplePolar(radiusExpr, {}, 0, 1, 5);
    expect(sample.points[0].y).toBeNull();
    expect(Number.isNaN(sample.points[0].x)).toBe(true);
    expect(sample.points[1].y).not.toBeNull();
    expect(() => samplePolar(radiusExpr, {}, 1, 0, 5)).toThrow();
    expect(() => samplePolar(radiusExpr, {}, 0, 1, 2001)).toThrow();
    const budget = { steps: 0, limit: 2 };
    expect(() => samplePolar(radiusExpr, {}, 0, 1, 5, budget)).toThrow();
    expect(budget.steps).toBeGreaterThan(0);
  });
});

describe('plot points attribute', () => {
  it.each([
    ['points="1000"', 1000],
    ['points="2"', 2],
    ['points="2000"', 2000],
    ['samples="50"', 50],
    ['', 200],
    ['samples="50" points="1000"', 1000],
  ])('uses %s in compilation and rendering', (attributes, expected) => {
    const result = compileLocal(
      `${POLAR_RADIUS}\n<plot min="0" max="7" ${attributes}>$$${POLAR_CIRCLE}$$</plot>`,
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    if (!result.ok) throw new Error('Compilation failed');
    const runtime = createLocalRuntime(result.document);
    try {
      const render = () =>
        renderToStaticMarkup(<LocalDocumentView document={result.document} runtime={runtime} />);
      const html = render();
      expect(html).toContain(`${expected} samples`);
      const paths = [...html.matchAll(/class="local-visual-plot-line" d="([^"]+)"/g)];
      expect(paths).toHaveLength(1);
      expect(paths[0][1].match(/[ML] /g)).toHaveLength(expected);
      expect(runtime.setParameter('a', 3)).toEqual([]);
      expect(render()).toContain(`${expected} samples`);
      expect(render()).not.toContain('Cannot compute');
    } finally {
      runtime.dispose();
    }
  });

  it.each(['1', '2001', '2.5', 'NaN', '{{ 1000 }}'])(
    'rejects invalid or dynamic points=%s',
    (points) => {
      expect(compileLocal(`<plot points="${points}">$$y=x$$</plot>`).ok).toBe(false);
    },
  );

  it('counts points toward the document budget with the same precedence as rendering', () => {
    const curves = '$$y=x$$\n\n'.repeat(11);
    const over = compileLocal(`<plot samples="2" points="2000">${curves}</plot>`);
    expect(
      over.diagnostics.some((diagnostic) => diagnostic.code === 'local.budget.plot.points'),
    ).toBe(true);
    expect(compileLocal(`<plot samples="2000" points="2">${curves}</plot>`).ok).toBe(true);
    const hidden = compileLocal(`<if when="{{ false }}"><plot points="2000">${curves}</plot></if>`);
    expect(
      hidden.diagnostics.some((diagnostic) => diagnostic.code === 'local.budget.plot.points'),
    ).toBe(true);
  });

  it('applies the implicit grid budget when points overrides samples', () => {
    const implicit = '$$x^2+y^2=1$$\n\n'.repeat(3);
    expect(compileLocal(`<plot samples="2" points="1000">${implicit}</plot>`).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'local.budget.plot.points' }));
    expect(compileLocal(`<plot samples="1000" points="2">${implicit}</plot>`).ok).toBe(true);
  });
});
