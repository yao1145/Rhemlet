import { LAYER_GAP, NODE_GAP, rememberLayout } from './layout-options';

/* Layered diagram geometry shared by synchronous fallback, ordered fast path and ELK. */

export type DiagramDirection = 'right' | 'down';
export interface DiagramLayoutNodeInput { id: string; width: number; height: number; }
export interface DiagramLayoutEdgeInput {
  id: string;
  from: string;
  to: string;
  label?: string;
  labelWidth?: number;
  labelHeight?: number;
}
export interface DiagramLayoutInput {
  direction: DiagramDirection;
  nodes: DiagramLayoutNodeInput[];
  edges: DiagramLayoutEdgeInput[];
}
export interface DiagramPoint { x: number; y: number; }
export interface DiagramEdgeSection {
  startPoint: DiagramPoint;
  endPoint: DiagramPoint;
  bendPoints: DiagramPoint[];
  /** ELK spline points are cubic controls, not polyline vertices. */
  cubic?: boolean;
}
export interface DiagramLabelRect { x: number; y: number; width: number; height: number; }
export interface DiagramEdgeLayout { sections: DiagramEdgeSection[]; label?: DiagramLabelRect; }
export interface DiagramNodeLayout {
  /** Node centre, matching the SVG translate used for node cards. */
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface DiagramLayoutResult {
  width: number;
  height: number;
  nodes: Map<string, DiagramNodeLayout>;
  edges: Map<string, DiagramEdgeLayout>;
  source: 'elk' | 'fallback';
}
/** Internal geometry has no solver status. Only the public async API reports ELK vs fallback. */
export type DiagramGeometry = Omit<DiagramLayoutResult, 'source'>;

const LAYOUT_MARGIN = 22;
const LOOP_OFFSET = 28;
const BACK_ROUTE_OFFSET = 26;

/** Round routed corners without moving ports or leaving the routing corridor. */
export function diagramEdgePath(sections: DiagramEdgeSection[], radius = 8): string {
  return sections.map((section) => {
    if (section.cubic) {
      const controls = [...section.bendPoints, section.endPoint];
      if (section.bendPoints.length > 0 && controls.length % 3 === 0) {
        return `M ${section.startPoint.x} ${section.startPoint.y} C ${controls.map(p => `${p.x} ${p.y}`).join(' ')}`;
      }
    }
    const points = [section.startPoint, ...section.bendPoints, section.endPoint]
      .filter((p, i, all) => i === 0 || p.x !== all[i - 1].x || p.y !== all[i - 1].y);
    if (points.length < 2) return '';
    const commands = [`M ${points[0].x} ${points[0].y}`];
    for (let i = 1; i < points.length - 1; i += 1) {
      const prev = points[i - 1];
      const corner = points[i];
      const next = points[i + 1];
      const incoming = Math.hypot(corner.x - prev.x, corner.y - prev.y);
      const outgoing = Math.hypot(next.x - corner.x, next.y - corner.y);
      const trim = Math.min(Math.max(0, radius), incoming / 2, outgoing / 2);
      const cross = (corner.x - prev.x) * (next.y - corner.y) - (corner.y - prev.y) * (next.x - corner.x);
      if (trim === 0 || cross === 0) {
        commands.push(`L ${corner.x} ${corner.y}`);
        continue;
      }
      commands.push(
        `L ${corner.x + (prev.x - corner.x) * trim / incoming} ${corner.y + (prev.y - corner.y) * trim / incoming}`
        + ` Q ${corner.x} ${corner.y} ${corner.x + (next.x - corner.x) * trim / outgoing} ${corner.y + (next.y - corner.y) * trim / outgoing}`,
      );
    }
    const end = points[points.length - 1];
    commands.push(`L ${end.x} ${end.y}`);
    return commands.join(' ');
  }).join(' ');
}

/** Every value that can change geometry; selection, tone and body do not. */
export function diagramLayoutKey(input: DiagramLayoutInput): string {
  return JSON.stringify([
    input.direction,
    input.nodes.map(n => [n.id, n.width, n.height]),
    input.edges.map(e => [e.id, e.from, e.to, e.labelWidth ?? 0, e.labelHeight ?? 0]),
  ]);
}

const layoutCache = new Map<string, Promise<DiagramLayoutResult>>();

/** Resolves the layered layout, falling back synchronously on any failure. */
export function layoutDiagram(input: DiagramLayoutInput): Promise<DiagramLayoutResult> {
  const key = diagramLayoutKey(input);
  const cached = layoutCache.get(key);
  if (cached) return cached;
  const snapshot = {
    direction: input.direction,
    nodes: input.nodes.map(node => ({ ...node })),
    edges: input.edges.map(edge => ({ ...edge })),
  };
  const pending = import('./elk-layout')
    .then(({ runElk }) => runElk(snapshot))
    .then(layout => ({ ...finalizeLayout(snapshot, layout), source: 'elk' as const }))
    .catch(() => createDiagramLayoutFallback(snapshot));
  return rememberLayout(layoutCache, key, pending);
}

/** Deterministic layered layout used before ELK resolves. */
export function createDiagramLayoutFallback(input: DiagramLayoutInput): DiagramLayoutResult {
  const right = input.direction === 'right';
  const alongSize = (s: { width: number; height: number }) => (right ? s.width : s.height);
  const crossSize = (s: { width: number; height: number }) => (right ? s.height : s.width);

  const outgoing = new Map<string, DiagramLayoutEdgeInput[]>(input.nodes.map(n => [n.id, []]));
  for (const edge of input.edges) {
    if (edge.from !== edge.to) outgoing.get(edge.from)?.push(edge);
  }

  const state = new Map<string, 'visiting' | 'done'>();
  const backPairs = new Set<string>();
  const forwardPairs: { from: string; to: string }[] = [];
  const seenForward = new Set<string>();
  const visit = (id: string) => {
    state.set(id, 'visiting');
    for (const edge of outgoing.get(id) ?? []) {
      const pair = `${edge.from}\u0000${edge.to}`;
      if (state.get(edge.to) === 'visiting') { backPairs.add(pair); continue; }
      if (!seenForward.has(pair)) { seenForward.add(pair); forwardPairs.push({ from: edge.from, to: edge.to }); }
      if (!state.has(edge.to)) visit(edge.to);
    }
    state.set(id, 'done');
  };
  for (const node of input.nodes) if (!state.has(node.id)) visit(node.id);

  const next = new Map<string, string[]>(input.nodes.map(n => [n.id, []]));
  const indegree = new Map<string, number>(input.nodes.map(n => [n.id, 0]));
  for (const pair of forwardPairs) {
    if (backPairs.has(`${pair.from}\u0000${pair.to}`)) continue;
    next.get(pair.from)?.push(pair.to);
    indegree.set(pair.to, (indegree.get(pair.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>(input.nodes.map(n => [n.id, 0]));
  const queue = input.nodes.filter(n => indegree.get(n.id) === 0).map(n => n.id);
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    for (const target of next.get(id) ?? []) {
      layer.set(target, Math.max(layer.get(target) ?? 0, (layer.get(id) ?? 0) + 1));
      const remaining = (indegree.get(target) ?? 1) - 1;
      indegree.set(target, remaining);
      if (remaining === 0) queue.push(target);
    }
  }

  const groups: string[][] = Array.from({ length: Math.max(0, ...layer.values()) + 1 }, () => []);
  for (const node of input.nodes) groups[layer.get(node.id) ?? 0].push(node.id);
  const populated = groups.filter(group => group.length > 0);
  const sizes = new Map(input.nodes.map(n => [n.id, n]));
  const primaryGap = Math.max(LAYER_GAP, input.edges.reduce(
    (widest, e) => Math.max(widest, (right ? e.labelWidth : e.labelHeight) ?? 0), 0) + 28);

  const nodes = new Map<string, DiagramNodeLayout>();
  let cursor = 0;
  for (const group of populated) {
    const layerWidth = Math.max(...group.map(id => alongSize(sizes.get(id)!)));
    const slotSize = group.reduce((sum, id) => sum + crossSize(sizes.get(id)!), 0) + Math.max(0, group.length - 1) * NODE_GAP;
    let cross = -slotSize / 2;
    for (const id of group) {
      const size = sizes.get(id)!;
      const span = crossSize(size);
      const primary = cursor + layerWidth / 2;
      const centre = cross + span / 2;
      nodes.set(id, right
        ? { x: primary, y: centre, width: size.width, height: size.height }
        : { x: centre, y: primary, width: size.width, height: size.height });
      cross += span + NODE_GAP;
    }
    cursor += layerWidth + primaryGap;
  }

  return { ...finalizeLayout(input, { width: 0, height: 0, nodes, edges: new Map() }), source: 'fallback' };
}

function forEachEdgePoint(edges: Map<string, DiagramEdgeLayout>, fn: (point: DiagramPoint) => void): void {
  for (const edge of edges.values()) {
    for (const section of edge.sections) {
      for (const point of [section.startPoint, ...section.bendPoints, section.endPoint]) fn(point);
    }
  }
}

/** Takes ownership of fresh maps and points; never pass cached ELK objects. */
export function finalizeLayout(input: DiagramLayoutInput, layout: DiagramGeometry): DiagramGeometry {
  const { nodes, edges } = layout;
  let outer: number | undefined;
  const right = input.direction === 'right';

  for (const edge of input.edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) continue;
    const current = edges.get(edge.id);
    if (current?.sections.length) continue;
    if (outer === undefined) {
      outer = 0;
      for (const node of nodes.values()) {
        outer = Math.max(outer, right ? node.y + node.height / 2 : node.x + node.width / 2);
      }
    }
    const { sections, labelAnchor } = routeEdge(input.direction, from, to, edge.from === edge.to, outer, edge.labelWidth ?? 0, edge.labelHeight ?? 0);
    const label = current?.label ?? (edge.labelWidth && edge.labelHeight ? {
      x: labelAnchor.x - edge.labelWidth / 2,
      y: labelAnchor.y - edge.labelHeight / 2,
      width: edge.labelWidth,
      height: edge.labelHeight,
    } : undefined);
    edges.set(edge.id, { sections, label });
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const node of nodes.values()) {
    include(node.x - node.width / 2, node.y - node.height / 2);
    include(node.x + node.width / 2, node.y + node.height / 2);
  }
  forEachEdgePoint(edges, p => include(p.x, p.y));
  for (const edge of edges.values()) {
    if (edge.label) {
      include(edge.label.x, edge.label.y);
      include(edge.label.x + edge.label.width, edge.label.y + edge.label.height);
    }
  }
  if (!Number.isFinite(minX)) {
    return { ...layout, width: Math.max(1, layout.width), height: Math.max(1, layout.height) };
  }

  const shiftX = LAYOUT_MARGIN - minX;
  const shiftY = LAYOUT_MARGIN - minY;
  for (const node of nodes.values()) { node.x += shiftX; node.y += shiftY; }
  forEachEdgePoint(edges, p => { p.x += shiftX; p.y += shiftY; });
  for (const edge of edges.values()) {
    if (edge.label) { edge.label.x += shiftX; edge.label.y += shiftY; }
  }
  return { width: maxX - minX + LAYOUT_MARGIN * 2, height: maxY - minY + LAYOUT_MARGIN * 2, nodes, edges };
}

function routeEdge(
  direction: DiagramDirection,
  from: DiagramNodeLayout,
  to: DiagramNodeLayout,
  self: boolean,
  outer: number,
  labelWidth: number,
  labelHeight: number,
): { sections: DiagramEdgeSection[]; labelAnchor: DiagramPoint } {
  const right = direction === 'right';
  const pt = (along: number, cross: number): DiagramPoint => (right ? { x: along, y: cross } : { x: cross, y: along });
  const start = right ? from.x : from.y;
  const end = right ? to.x : to.y;
  const a = right ? from.y : from.x;
  const b = right ? to.y : to.x;
  if (!self && end > start + 1) {
    const near = start + (right ? from.width : from.height) / 2;
    const far = end - (right ? to.width : to.height) / 2;
    const mid = (near + far) / 2;
    const straight = Math.abs(b - a) < 0.5;
    return {
      sections: [{ startPoint: pt(near, a), bendPoints: straight ? [] : [pt(mid, a), pt(mid, b)], endPoint: pt(far, b) }],
      labelAnchor: pt(mid, straight ? a : (a + b) / 2),
    };
  }
  const sign = self && right ? -1 : 1;
  const startSide = a + sign * (right ? from.height : from.width) / 2;
  const endSide = b + sign * (right ? to.height : to.width) / 2;
  const offset = Math.max(self ? LOOP_OFFSET : BACK_ROUTE_OFFSET, (right ? labelHeight : labelWidth) / 2 + 12);
  const lane = (self ? startSide : outer) + sign * offset;
  const near = self ? start - sign * 18 : start;
  const far = self ? end + sign * 18 : end;
  return {
    sections: [{ startPoint: pt(near, startSide), bendPoints: [pt(near, lane), pt(far, lane)], endPoint: pt(far, endSide) }],
    labelAnchor: pt((start + end) / 2, lane),
  };
}
