// Loaded only by layoutDiagram so ELK stays in the asynchronous chunk.
import * as elkEntry from 'elkjs/lib/elk.bundled.js';
import type { ELK as ElkApi, ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk.bundled.js';
import { EDGE_LABEL_GAP, EDGE_NODE_GAP, LAYER_GAP, NODE_GAP, rememberLayout } from './layout-options';
import type {
  DiagramEdgeLayout,
  DiagramEdgeSection,
  DiagramGeometry,
  DiagramLayoutEdgeInput,
  DiagramLayoutInput,
  DiagramNodeLayout,
  DiagramPoint,
} from './layout';

type ElkConstructor = new () => ElkApi;
let elkInstance: ElkApi | undefined;
const geometryCache = new Map<string, Promise<ElkNode>>();

function getElk(): ElkApi {
  const imported = elkEntry as unknown as ElkConstructor & { default?: ElkConstructor & { default?: ElkConstructor } };
  const Constructor = imported.default?.default ?? imported.default ?? imported;
  return elkInstance ??= new Constructor();
}

function layeredGeometry(graph: ElkNode): Promise<ElkNode> {
  const key = JSON.stringify(graph);
  const cached = geometryCache.get(key);
  if (cached) return cached;
  const pending = getElk().layout(graph).catch((error) => {
    if (geometryCache.get(key) === pending) geometryCache.delete(key);
    throw error;
  });
  return rememberLayout(geometryCache, key, pending);
}

export async function runElk(input: DiagramLayoutInput): Promise<DiagramGeometry> {
  const elkNodeIds = new Map(input.nodes.map((node, i) => [node.id, `n${i}`]));
  const nodeIds = new Map(input.nodes.map((node, i) => [`n${i}`, node.id]));
  const edgeIds = new Map<string, DiagramLayoutEdgeInput>();
  const edges: ElkExtendedEdge[] = [];

  input.edges.forEach((edge, i) => {
    const source = elkNodeIds.get(edge.from);
    const target = elkNodeIds.get(edge.to);
    if (!source || !target) return;
    const id = `e${i}`;
    edgeIds.set(id, edge);
    const elkEdge: ElkExtendedEdge = { id, sources: [source], targets: [target] };
    if (edge.labelWidth && edge.labelHeight) {
      elkEdge.labels = [{ text: edge.label || 'label', width: edge.labelWidth, height: edge.labelHeight }];
    }
    edges.push(elkEdge);
  });

  const result = await layeredGeometry({
    id: 'diagram',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': input.direction === 'down' ? 'DOWN' : 'RIGHT',
      'elk.edgeRouting': 'SPLINES',
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
      'elk.spacing.nodeNode': String(NODE_GAP),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_GAP),
      'elk.spacing.edgeNode': String(EDGE_NODE_GAP),
      'elk.spacing.edgeEdge': '14',
      'elk.spacing.edgeLabel': String(EDGE_LABEL_GAP),
      'elk.layered.cycleBreaking.strategy': 'MODEL_ORDER',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    },
    children: input.nodes.map(n => ({ id: elkNodeIds.get(n.id)!, width: Math.max(1, n.width), height: Math.max(1, n.height) })),
    edges,
  });

  const inputSizes = new Map(input.nodes.map(n => [n.id, n]));
  const nodes = new Map<string, DiagramNodeLayout>();
  for (const child of result.children ?? []) {
    const id = nodeIds.get(child.id);
    if (!id) continue;
    const expected = inputSizes.get(id);
    const width = child.width ?? expected?.width ?? 0;
    const height = child.height ?? expected?.height ?? 0;
    nodes.set(id, { x: (child.x ?? 0) + width / 2, y: (child.y ?? 0) + height / 2, width, height });
  }
  if (nodes.size !== input.nodes.length) throw new Error('Incomplete ELK diagram geometry.');

  const edgeLayouts = new Map<string, DiagramEdgeLayout>();
  for (const edge of result.edges ?? []) {
    const original = edgeIds.get(edge.id ?? '');
    if (!original?.id) continue;
    const sections: DiagramEdgeSection[] = (edge.sections ?? []).map(s => ({
      startPoint: { ...s.startPoint },
      endPoint: { ...s.endPoint },
      bendPoints: (s.bendPoints ?? []).map(p => ({ ...p })),
      cubic: true,
    }));
    const lbl = edge.labels?.[0];
    let label = lbl && [lbl.x, lbl.y, lbl.width, lbl.height].every(v => typeof v === 'number')
      ? { x: lbl.x!, y: lbl.y!, width: lbl.width!, height: lbl.height! }
      : undefined;
    if (!label && original.labelWidth && original.labelHeight && sections.length) {
      const centre = routeMidpoint(sections);
      if (centre) {
        label = {
          x: centre.x - original.labelWidth / 2,
          y: centre.y - original.labelHeight / 2,
          width: original.labelWidth,
          height: original.labelHeight,
        };
      }
    }
    edgeLayouts.set(original.id, { sections, label });
  }

  return { width: result.width ?? 0, height: result.height ?? 0, nodes, edges: edgeLayouts };
}

function routeMidpoint(sections: DiagramEdgeSection[]): DiagramPoint | null {
  const segments: { start: DiagramPoint; end: DiagramPoint; length: number }[] = [];
  let total = 0;
  for (const section of sections) {
    const points = [section.startPoint, ...section.bendPoints, section.endPoint];
    for (let i = 1; i < points.length; i += 1) {
      const length = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
      if (length > 0) { segments.push({ start: points[i - 1], end: points[i], length }); total += length; }
    }
  }
  if (segments.length === 0) return null;
  let remaining = total / 2;
  for (const s of segments) {
    if (remaining <= s.length) {
      const ratio = s.length === 0 ? 0 : remaining / s.length;
      return { x: s.start.x + (s.end.x - s.start.x) * ratio, y: s.start.y + (s.end.y - s.start.y) * ratio };
    }
    remaining -= s.length;
  }
  return segments[segments.length - 1].end;
}
