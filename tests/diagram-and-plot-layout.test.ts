import { describe, expect, it, vi } from 'vitest';
import {
  normalizeGridRange,
  plotGridLayout,
  type PlotGridLayout,
} from '../src/components/plot/mafs-plot-grid';
import {
  createDiagramLayoutFallback,
  diagramEdgePath,
  layoutDiagram,
  type DiagramGeometry,
  type DiagramLayoutInput,
  type DiagramLayoutResult,
} from '../src/components/diagram/layout';
import { INTERACTIVE_CARD, tryOrderedDiagramLayout } from '../src/components/diagram/ordered-layout';

function cellSizes(layout: PlotGridLayout, width: number, height: number): { x: number; y: number } {
  return {
    x: (layout.xLines * width) / (layout.xRange.max - layout.xRange.min),
    y: (layout.yLines * height) / (layout.yRange.max - layout.yRange.min),
  };
}

function expectContains(
  layout: PlotGridLayout,
  xDomain: { min: number; max: number },
  yDomain: { min: number; max: number },
): void {
  expect(layout.xRange.min).toBeLessThanOrEqual(xDomain.min);
  expect(layout.xRange.max).toBeGreaterThanOrEqual(xDomain.max);
  expect(layout.yRange.min).toBeLessThanOrEqual(yDomain.min);
  expect(layout.yRange.max).toBeGreaterThanOrEqual(yDomain.max);
}

const NODE = { width: 120, height: 46 };

function makeDiagramInput(
  direction: 'right' | 'down',
  nodeIds: string[],
  edgePairs: [string, string, string?][],
): DiagramLayoutInput {
  return {
    direction,
    nodes: nodeIds.map((id) => ({ id, ...NODE })),
    edges: edgePairs.map(([from, to, label], index) => ({
      id: `edge-${index}`,
      from,
      to,
      label,
      labelWidth: label ? 84 : undefined,
      labelHeight: label ? 36 : undefined,
    })),
  };
}

function expectInside(result: DiagramLayoutResult): void {
  const epsilon = 0.01;
  for (const node of result.nodes.values()) {
    expect(node.x - node.width / 2).toBeGreaterThanOrEqual(-epsilon);
    expect(node.y - node.height / 2).toBeGreaterThanOrEqual(-epsilon);
    expect(node.x + node.width / 2).toBeLessThanOrEqual(result.width + epsilon);
    expect(node.y + node.height / 2).toBeLessThanOrEqual(result.height + epsilon);
  }
  for (const edge of result.edges.values()) {
    expect(edge.sections.length).toBeGreaterThan(0);
    for (const section of edge.sections) {
      for (const point of [section.startPoint, ...section.bendPoints, section.endPoint]) {
        expect(point.x).toBeGreaterThanOrEqual(-epsilon);
        expect(point.y).toBeGreaterThanOrEqual(-epsilon);
        expect(point.x).toBeLessThanOrEqual(result.width + epsilon);
        expect(point.y).toBeLessThanOrEqual(result.height + epsilon);
      }
    }
    if (edge.label) {
      expect(edge.label.x).toBeGreaterThanOrEqual(-epsilon);
      expect(edge.label.y).toBeGreaterThanOrEqual(-epsilon);
      expect(edge.label.x + edge.label.width).toBeLessThanOrEqual(result.width + epsilon);
      expect(edge.label.y + edge.label.height).toBeLessThanOrEqual(result.height + epsilon);
    }
  }
}

function expectLabelsClear(result: DiagramLayoutResult): void {
  const labels = [...result.edges.values()].flatMap((edge) => (edge.label ? [edge.label] : []));
  const nodes = [...result.nodes.values()].map((node) => ({
    x: node.x - node.width / 2,
    y: node.y - node.height / 2,
    width: node.width,
    height: node.height,
  }));
  const overlaps = (a: (typeof labels)[number], b: (typeof labels)[number]) =>
    Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
    Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
  labels.forEach((label, index) => {
    expect(nodes.some((node) => overlaps(label, node))).toBe(false);
    expect(labels.slice(index + 1).some((other) => overlaps(label, other))).toBe(false);
  });
}

function orderedGraph(
  direction: 'right' | 'down',
  widths: number[],
  cycle = false,
): DiagramLayoutInput {
  const nodes = Array.from({ length: widths.length + (cycle ? 0 : 1) }, (_, i) => ({
    id: 'card-' + i,
    ...INTERACTIVE_CARD,
  }));
  const edges = widths.map((w, i) => ({
    id: 'link-' + i,
    from: nodes[i].id,
    to: nodes[(i + 1) % nodes.length].id,
    ...(w ? { label: 'edge ' + i, labelWidth: w, labelHeight: i % 2 ? 36 : 21 } : {}),
  }));
  return { direction, nodes, edges };
}

// Spline subdivision can change a float in its last place. Compare every
// coordinate (including label rectangles and Bézier handles), not just size.
function roundedGeometry({ width, height, nodes, edges }: DiagramGeometry) {
  return JSON.parse(
    JSON.stringify({ width, height, nodes: [...nodes], edges: [...edges] }, (_, value) =>
      typeof value === 'number' ? Math.round(value * 1e7) / 1e7 : value,
    ),
  );
}

async function expectMatchesLayered(input: DiagramLayoutInput) {
  const direct = tryOrderedDiagramLayout(input);
  expect(direct).not.toBeNull();
  const layered = await layoutDiagram(input);
  expect(layered.source).toBe('elk');
  expect(roundedGeometry(direct!)).toEqual(roundedGeometry(layered));
}

describe('plotGridLayout', () => {
  it('fits a curve whose y magnitude dwarfs x without collapsing it', () => {
    const width = 760;
    const height = 360;
    const xDomain = { min: 0, max: 20 };
    const yDomain = { min: 35000, max: 315000 };
    const layout = plotGridLayout({ xDomain, yDomain, width, height });

    expectContains(layout, xDomain, yDomain);
    // The x axis must stay near the data span; it must never inherit the
    // y magnitude the way a shared span/padding does.
    expect(layout.xRange.max - layout.xRange.min).toBeLessThan((xDomain.max - xDomain.min) * 1.6);
    // Several readable grid lines on both axes, not thousands.
    const xGridLines = (layout.xRange.max - layout.xRange.min) / layout.xLines;
    const yGridLines = (layout.yRange.max - layout.yRange.min) / layout.yLines;
    expect(xGridLines).toBeGreaterThanOrEqual(4);
    expect(xGridLines).toBeLessThanOrEqual(20);
    expect(yGridLines).toBeGreaterThanOrEqual(3);
    expect(yGridLines).toBeLessThanOrEqual(12);

    const cells = cellSizes(layout, width, height);
    expect(cells.x).toBeCloseTo(cells.y, 6);
    expect(cells.x).toBeGreaterThan(20);
    expect(cells.x).toBeLessThan(140);
  });

  it('keeps grid cells square across viewport sizes', () => {
    const widths = [240, 360, 520, 760, 960];
    const heights = [260, 320, 360, 480];
    const xDomain = { min: -2.5, max: 7.5 };
    const yDomain = { min: -1200, max: 3400 };
    for (const width of widths) {
      for (const height of heights) {
        const layout = plotGridLayout({ xDomain, yDomain, width, height });
        expectContains(layout, xDomain, yDomain);
        const cells = cellSizes(layout, width, height);
        expect(cells.x).toBeCloseTo(cells.y, 6);
        expect(layout.xLines).toBeGreaterThan(0);
        expect(layout.yLines).toBeGreaterThan(0);
        // Padding stays proportionate: no axis is inflated by the other span.
        expect(layout.xRange.max - layout.xRange.min).toBeLessThan((xDomain.max - xDomain.min) * 1.7);
        expect(layout.yRange.max - layout.yRange.min).toBeLessThan((yDomain.max - yDomain.min) * 1.7);
      }
    }
  });

  it('handles negative, constant and tiny ranges', () => {
    const cases = [
      { xDomain: { min: -10, max: -2 }, yDomain: { min: -4000, max: -1000 } },
      { xDomain: { min: 5, max: 5 }, yDomain: { min: 1000, max: 1000 } },
      { xDomain: { min: 1e-9, max: 3e-9 }, yDomain: { min: 0, max: 2e-9 } },
      { xDomain: { min: Number.NaN, max: 1 }, yDomain: { min: 0, max: Number.POSITIVE_INFINITY } },
    ];
    for (const { xDomain, yDomain } of cases) {
      const layout = plotGridLayout({ xDomain, yDomain, width: 520, height: 360 });
      for (const value of [
        layout.xLines,
        layout.yLines,
        layout.xRange.min,
        layout.xRange.max,
        layout.yRange.min,
        layout.yRange.max,
      ]) {
        expect(Number.isFinite(value)).toBe(true);
      }
      expect(layout.xLines).toBeGreaterThan(0);
      expect(layout.yLines).toBeGreaterThan(0);
      expect(layout.xRange.max).toBeGreaterThan(layout.xRange.min);
      expect(layout.yRange.max).toBeGreaterThan(layout.yRange.min);
      const cells = cellSizes(layout, 520, 360);
      expect(cells.x).toBeCloseTo(cells.y, 6);
    }

    const constant = plotGridLayout({
      xDomain: { min: 5, max: 5 },
      yDomain: { min: 1000, max: 1000 },
      width: 520,
      height: 360,
    });
    expect(constant.xRange.min).toBeLessThan(5);
    expect(constant.xRange.max).toBeGreaterThan(5);
    expect(constant.yRange.min).toBeLessThan(1000);
    expect(constant.yRange.max).toBeGreaterThan(1000);

    const tiny = plotGridLayout({
      xDomain: { min: 1e-9, max: 3e-9 },
      yDomain: { min: 0, max: 2e-9 },
      width: 520,
      height: 360,
    });
    expect(tiny.xLines).toBeLessThan(1);
    expect(tiny.yLines).toBeLessThan(1);
  });

  it('normalizes reversed and broken ranges', () => {
    expect(normalizeGridRange({ min: 4, max: -4 })).toEqual({ min: -4, max: 4 });
    const broken = normalizeGridRange({ min: Number.NaN, max: Number.NaN });
    expect(Number.isFinite(broken.min)).toBe(true);
    expect(broken.max).toBeGreaterThan(broken.min);
    const degenerate = normalizeGridRange({ min: 12, max: 12 });
    expect(degenerate.min).toBeLessThan(12);
    expect(degenerate.max).toBeGreaterThan(12);
  });
});

describe('diagram layout (ELK layered)', () => {
  it('shares one layout across simultaneous diagrams with identical geometry and different IDs', async () => {
    const { default: elkEntry } = await import('elkjs/lib/elk.bundled.js');
    const imported = elkEntry as typeof elkEntry & { default?: typeof elkEntry };
    const layout = vi.spyOn((imported.default ?? imported).prototype, 'layout');
    try {
      const first = makeDiagramInput('right', ['one', 'two'], [['one', 'two']]);
      const second = makeDiagramInput('right', ['source', 'target'], [['source', 'target']]);
      second.edges[0].id = 'next';
      const [a, b] = await Promise.all([layoutDiagram(first), layoutDiagram(second)]);
      expect(layout).toHaveBeenCalledTimes(1);
      expect(a.nodes.get('one')).toStrictEqual(b.nodes.get('source'));
      expect(a.nodes.get('one')).not.toBe(b.nodes.get('source'));
      expect(a.edges.get('edge-0')).toStrictEqual(b.edges.get('next'));
      expect(b.nodes.has('one')).toBe(false);
    } finally {
      layout.mockRestore();
    }
  });

  it('uses continuous independent curves for parallel, reverse and return edges', async () => {
    for (const direction of ['right', 'down'] as const) {
      const result = await layoutDiagram(
        makeDiagramInput(
          direction,
          ['input', 'check', 'confirm', 'outside'],
          [
            ['input', 'check', 'submit'],
            ['input', 'check', 'unknown'],
            ['check', 'input', 'back'],
            ['check', 'confirm', 'pass'],
            ['confirm', 'input', 'modify'],
            ['outside', 'check', 'pass'],
          ],
        ),
      );
      expect(result.source).toBe('elk');
      const paths = [...result.edges.values()].map((edge) => diagramEdgePath(edge.sections));
      expect(new Set(paths).size).toBe(6);
      for (const path of paths) {
        expect(path).toContain(' C ');
        expect(path).not.toMatch(/NaN|Infinity| Q | L /);
      }
      expectInside(result);
      expectLabelsClear(result);
    }
  });

  it('lays a three-node right cycle along consecutive layers and keeps its back edge inside', async () => {
    const input = makeDiagramInput(
      'right',
      ['a', 'b', 'c'],
      [
        ['a', 'b', 'next'],
        ['b', 'c', 'next'],
        ['c', 'a', 'back'],
      ],
    );

    const result = await layoutDiagram(input);
    expect(result.source).toBe('elk');

    const a = result.nodes.get('a')!;
    const b = result.nodes.get('b')!;
    const c = result.nodes.get('c')!;
    expect(a.x).toBeLessThan(b.x);
    expect(b.x).toBeLessThan(c.x);

    const back = result.edges.get('edge-2')!;
    expect(back.sections.length).toBeGreaterThan(0);
    expect(back.label).toBeDefined();
    expectInside(result);
    expectLabelsClear(result);
  });

  it('fans four down branches side by side and merges them on a later layer', async () => {
    const input = makeDiagramInput(
      'down',
      ['root', 'b1', 'b2', 'b3', 'b4', 'end'],
      [
        ['root', 'b1', 'one'],
        ['root', 'b2', 'two'],
        ['root', 'b3', 'three'],
        ['root', 'b4', 'four'],
        ['b1', 'end'],
        ['b2', 'end'],
        ['b3', 'end'],
        ['b4', 'end'],
      ],
    );

    const result = await layoutDiagram(input);
    expect(result.source).toBe('elk');

    const root = result.nodes.get('root')!;
    const end = result.nodes.get('end')!;
    const branches = ['b1', 'b2', 'b3', 'b4'].map((id) => result.nodes.get(id)!);
    for (const branch of branches) {
      expect(branch.y).toBeGreaterThan(root.y);
      expect(branch.y).toBeLessThan(end.y);
    }
    const xs = branches.map((branch) => branch.x).sort((left, right) => left - right);
    for (let index = 1; index < xs.length; index += 1) {
      expect(xs[index] - xs[index - 1]).toBeGreaterThanOrEqual(NODE.width);
    }
    expect(result.width).toBeGreaterThanOrEqual(NODE.width * 4);
    expectInside(result);
    expectLabelsClear(result);
  });
});

describe('diagram layout fallback', () => {
  it('places a right cycle on consecutive layers for synchronous rendering', () => {
    const result = createDiagramLayoutFallback(
      makeDiagramInput('right', ['a', 'b', 'c'], [
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'a'],
      ]),
    );
    const a = result.nodes.get('a')!;
    const b = result.nodes.get('b')!;
    const c = result.nodes.get('c')!;
    expect(a.x).toBeLessThan(b.x);
    expect(b.x).toBeLessThan(c.x);
    expectInside(result);
  });

  it('contains self-loops and long labels in SSR fallback and ELK in both directions', async () => {
    for (const direction of ['right', 'down'] as const) {
      const input = makeDiagramInput(
        direction,
        ['a', 'b', 'c'],
        [
          ['a', 'b', 'long label'],
          ['c', 'a', 'back'],
          ['b', 'b', 'self'],
        ],
      );
      input.edges = input.edges.map((edge) =>
        edge.labelWidth ? { ...edge, labelWidth: 120, labelHeight: 36 } : edge,
      );

      const result = createDiagramLayoutFallback(input);
      expect(result.source).toBe('fallback');
      expect(result.edges.size).toBe(3);
      expectInside(result);

      const self = result.edges.get('edge-2')!;
      expect(self.sections.length).toBeGreaterThan(0);
      expect(self.label).toBeDefined();

      const back = result.edges.get('edge-1')!;
      expect(back.sections.length).toBeGreaterThan(0);
      expect(back.label).toBeDefined();
      expectLabelsClear(result);
      const resolved = await layoutDiagram(input);
      expect(resolved.source).toBe('elk');
      expectInside(resolved);
      expectLabelsClear(resolved);
    }
  });
});

describe('interactive diagram ordered layout', () => {
  it.each(['right', 'down'] as const)('matches ELK on %s paths with and without labels', async (direction) => {
    for (const widths of [[], [0], [17.25], [0, 46.5, 110, 0, 22.75], [84, 0, 90.25, 108.75]]) {
      await expectMatchesLayered(orderedGraph(direction, widths));
    }
  });

  it('matches ELK for odd and even cycles, with and without an outside label', async () => {
    for (const widths of [
      [60, 60, 60],
      [17.25, 109.5, 0],
      [52.25, 31.75, 36, 110],
      [110, 96.25, 19.5, 0],
      [87.5, 33, 75, 52.25, 110],
      [68.75, 99, 52.25, 31.75, 36, 36, 19.5, 84],
      [110, 90, 75.75, 90, 63, 27.25, 110, 44, 0],
    ]) {
      await expectMatchesLayered(orderedGraph('right', widths, true));
    }
  });

  it('keeps an in-flight layered solve attached to its original geometry key', async () => {
    const input = orderedGraph('right', [37.5, 71.25, 19.25], true);
    const original = structuredClone(input);
    const pending = layoutDiagram(input);
    input.nodes[0].width++;
    input.edges.length = 0;
    const result = await pending;
    expect(result.source).toBe('elk');
    expect(roundedGeometry(result)).toEqual(roundedGeometry(tryOrderedDiagramLayout(original)!));
    expect(await layoutDiagram(original)).toBe(result);
  });

  it('preserves self-loop direction in the initial geometry', () => {
    for (const direction of ['right', 'down'] as const) {
      const input = orderedGraph(direction, [0], true);
      const section = createDiagramLayoutFallback(input).edges.get('link-0')!.sections[0];
      if (direction === 'right') {
        expect(section.startPoint.x - section.endPoint.x).toBe(36);
        expect(section.bendPoints[0].y).toBeLessThan(section.startPoint.y);
      } else {
        expect(section.endPoint.y - section.startPoint.y).toBe(36);
        expect(section.bendPoints[0].x).toBeGreaterThan(section.startPoint.x);
      }
    }
  });

  it('defers unsupported topologies and dimensions to the normal solver', () => {
    const branch = orderedGraph('right', [0, 0]);
    branch.edges[1].from = branch.nodes[0].id;
    const parallel = orderedGraph('right', [34, 80]);
    parallel.edges[1] = { ...parallel.edges[0], id: 'other' };
    const self = orderedGraph('right', [26]);
    self.edges[0].to = self.edges[0].from;
    const reordered = orderedGraph('right', [42, 56, 19], true);
    reordered.edges.reverse();
    const resized = orderedGraph('down', [30]);
    resized.nodes[1].height++;
    const invalidLabel = orderedGraph('right', [37]);
    invalidLabel.edges[0].labelWidth = Number.NaN;
    const duplicate = orderedGraph('right', [10, 20]);
    duplicate.edges[1].id = duplicate.edges[0].id;
    for (const input of [
      branch,
      parallel,
      self,
      reordered,
      resized,
      invalidLabel,
      duplicate,
      orderedGraph('right', [35, 0, 60], true),
      orderedGraph('down', [45, 55, 65], true),
      orderedGraph('right', [30, 19], true),
      { ...branch, edges: [] },
    ]) {
      expect(tryOrderedDiagramLayout(input)).toBeNull();
    }
  });
});
