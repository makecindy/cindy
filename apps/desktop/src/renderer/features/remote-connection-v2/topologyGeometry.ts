import { OFFLINE_FOLD_ID, type TopologyGroup } from './topologyModel';

export interface Point {
  x: number;
  y: number;
}

const CAPTION_H = 18;
export const LINK_LABEL_TILE_GAP = 14;

export interface TopologyMetrics {
  R: number;
  ring: number;
  half: number;
  relayR: number;
  bend: number;
  relay: number;
  tile: number;
  rowH: number;
  gap: number;
  top: number;
}

export interface TopologyLayout {
  w: number;
  h: number;
  cx: number;
  m: TopologyMetrics;
  hub: Point;
  rows: Map<string, Point>;
  groups: Array<{ id: string; side: 1 | -1; caption: Point; relay: Point | null; mid: number }>;
  trunkLabel: boolean;
}

const TRUNK_LABEL_LINE = 8;
const TRUNK_LABEL_FAN_GIVE = 15;
const TRUNK_LABEL_NAME_MIN = 100;

export function metricsFor(w: number, dense: boolean): TopologyMetrics {
  const k = Math.max(0.6, Math.min(1, w / 920));
  return {
    R: 28,
    ring: 36,
    half: 18,
    relayR: 15,
    bend: Math.round(104 * k),
    relay: Math.round(104 * k),
    tile: Math.round(280 * k),
    rowH: dense ? 46 : 54,
    gap: 16,
    top: 12,
  };
}

export function layoutTopology(
  groups: readonly TopologyGroup[],
  w: number,
  dense: boolean,
  opts: { trunkLabelW?: number; fanGive?: number } = {},
): TopologyLayout {
  const m = metricsFor(w, dense);
  let trunkLabel = false;
  if (opts.trunkLabelW && opts.trunkLabelW > 0 && groups.some((g) => (g.viaRelay ?? g.key === 'relay'))) {
    const need = m.ring + TRUNK_LABEL_LINE * 2 + opts.trunkLabelW + m.relayR + 3;
    const relayPush = Math.max(0, Math.ceil(need - m.relay));
    const fanGive = Math.max(0, Math.min(TRUNK_LABEL_FAN_GIVE, Math.floor(opts.fanGive ?? TRUNK_LABEL_FAN_GIVE)));
    const tilePush = Math.max(0, relayPush - fanGive);
    if (w / 2 - (m.tile + tilePush + m.half + 12) - 8 >= TRUNK_LABEL_NAME_MIN) {
      m.relay += relayPush;
      m.tile += tilePush;
      trunkLabel = true;
    }
  }
  const cx = w / 2;
  const sideHeight = (side: 1 | -1): number => {
    const list = groups.filter((g) => g.side === side);
    const rows = list.reduce((s, g) => s + g.rows.length, 0);
    return rows * m.rowH + Math.max(0, list.length - 1) * m.gap + list.length * CAPTION_H;
  };
  const hR = sideHeight(1);
  const hL = sideHeight(-1);
  const h = m.top * 2 + Math.max(hR, hL, 150);
  const rows = new Map<string, Point>();
  const out: TopologyLayout['groups'] = [];
  for (const side of [1, -1] as const) {
    let y = m.top + (h - m.top * 2 - (side === 1 ? hR : hL)) / 2;
    for (const g of groups) {
      if (g.side !== side) continue;
      y += CAPTION_H;
      const caption = { x: cx + side * (m.tile + m.half + 12), y: y - 4 };
      const first = y + m.rowH / 2;
      for (const id of g.rows) {
        rows.set(id, { x: cx + side * m.tile, y: y + m.rowH / 2 });
        y += m.rowH;
      }
      const last = y - m.rowH / 2;
      const mid = (first + last) / 2;
      out.push({ id: g.id, side, caption, relay: (g.viaRelay ?? g.key === 'relay') ? { x: cx + side * m.relay, y: mid } : null, mid });
      y += m.gap;
    }
  }
  return { w, h, cx, m, hub: { x: cx, y: h / 2 }, rows, groups: out, trunkLabel };
}

export interface LineShape {
  a: Point;
  c1: Point;
  c2: Point;
  k: Point;
  b: Point | null;
}

export interface LineSpec {
  shape: LineShape;
  d: string;
  at: Point;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

export function shapeD(s: LineShape): string {
  const curve = `M ${r1(s.a.x)} ${r1(s.a.y)} C ${r1(s.c1.x)} ${r1(s.c1.y)}, ${r1(s.c2.x)} ${r1(s.c2.y)}, ${r1(s.k.x)} ${r1(s.k.y)}`;
  return s.b ? `${curve} L ${r1(s.b.x)} ${r1(s.b.y)}` : curve;
}

export function lanePath(a: Point, b: Point, k: number, s: 1 | -1): LineSpec {
  const bendW = Math.abs(k - a.x) * 0.55;
  const shape: LineShape = {
    a,
    c1: { x: a.x + s * bendW, y: a.y },
    c2: { x: k - s * bendW, y: b.y },
    k: { x: k, y: b.y },
    b,
  };
  return { shape, d: shapeD(shape), at: { x: (k + b.x) / 2, y: b.y } };
}

export function scurvePath(a: Point, b: Point): LineSpec {
  const mx = (a.x + b.x) / 2;
  const shape: LineShape = { a, c1: { x: mx, y: a.y }, c2: { x: mx, y: b.y }, k: b, b: null };
  return { shape, d: shapeD(shape), at: { x: mx, y: (a.y + b.y) / 2 } };
}

export interface RowLine extends LineSpec {
  id: string;
}

export function groupLines(
  layout: TopologyLayout,
  group: TopologyGroup,
  halfOf: (id: string) => number = () => layout.m.half,
): { toRelay: LineSpec | null; rows: RowLine[] } {
  const { m, hub } = layout;
  const s = group.side;
  const g = layout.groups.find((x) => x.id === group.id);
  const hubEdge = { x: hub.x + s * m.ring, y: hub.y };
  let toRelay: LineSpec | null = null;
  let from = hubEdge;
  if (g?.relay) {
    toRelay = scurvePath(hubEdge, { x: g.relay.x - s * (m.relayR + 3), y: g.relay.y });
    from = { x: g.relay.x + s * (m.relayR + 3), y: g.relay.y };
  }
  const rows: RowLine[] = [];
  for (const id of group.rows) {
    const p = layout.rows.get(id);
    if (!p) continue;
    const end = { x: p.x - s * (halfOf(id) + 4), y: p.y };
    const at = { x: p.x - s * (m.half + LINK_LABEL_TILE_GAP), y: p.y };
    if (g?.relay) {
      const k = from.x + s * (20 + Math.min(44, Math.abs(end.y - from.y) * 0.22));
      const line = group.rows.length > 1 ? lanePath(from, end, k, s) : scurvePath(from, end);
      rows.push({ id, ...line, at });
    } else {
      const k = layout.cx + s * (m.bend + Math.min(56, Math.abs(end.y - hubEdge.y) * 0.3));
      rows.push({ id, ...lanePath(hubEdge, end, k, s), at });
    }
  }
  return { toRelay, rows };
}

export interface PathSample {
  x: number;
  y: number;
  angle: number;
}

export function cubicAt(s: LineShape, t: number): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * s.a.x + b * s.c1.x + c * s.c2.x + d * s.k.x,
    y: a * s.a.y + b * s.c1.y + c * s.c2.y + d * s.k.y,
  };
}

export function samplePath(s: LineShape, step = 8): { points: PathSample[]; length: number } {
  const dense: Point[] = [];
  const N = 48;
  for (let i = 0; i <= N; i++) dense.push(cubicAt(s, i / N));
  if (s.b) dense.push(s.b);
  const cum = [0];
  for (let i = 1; i < dense.length; i++) {
    cum.push(cum[i - 1]! + Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y));
  }
  const length = cum[cum.length - 1]!;
  const count = Math.max(8, Math.round(length / step));
  const at = (dist: number): Point => {
    let i = 1;
    while (i < cum.length - 1 && cum[i]! < dist) i++;
    const span = cum[i]! - cum[i - 1]! || 1;
    const t = Math.min(1, Math.max(0, (dist - cum[i - 1]!) / span));
    return {
      x: dense[i - 1]!.x + (dense[i]!.x - dense[i - 1]!.x) * t,
      y: dense[i - 1]!.y + (dense[i]!.y - dense[i - 1]!.y) * t,
    };
  };
  const pts: Point[] = [];
  for (let i = 0; i <= count; i++) pts.push(at((length * i) / count));
  let prevAngle: number | null = null;
  const points = pts.map((p, i) => {
    const prev = pts[Math.max(0, i - 1)]!;
    const next = pts[Math.min(pts.length - 1, i + 1)]!;
    let angle = (Math.atan2(next.y - prev.y, next.x - prev.x) * 180) / Math.PI;
    if (prevAngle !== null) {
      while (angle - prevAngle > 180) angle -= 360;
      while (angle - prevAngle < -180) angle += 360;
    }
    prevAngle = angle;
    return { x: p.x, y: p.y, angle };
  });
  return { points, length };
}

export const SPECK_W = 5;
export const SPECK_H = 3;
const SPECK_FADE_PX = 6;

export function speckKeyframes(points: readonly PathSample[], length: number, reverse: boolean, peak = 1): Keyframe[] {
  const list = reverse ? [...points].reverse() : points;
  const last = list.length - 1;
  const fade = Math.min(SPECK_FADE_PX, length / 4);
  return list.map((p, i) => {
    const s = last === 0 ? 1 : i / last;
    const d = length * s;
    const angle = reverse ? p.angle + 180 : p.angle;
    const opacity = fade > 0 ? Math.max(0, Math.min(1, d / fade, (length - d) / fade)) : 1;
    return {
      offset: s,
      opacity: Math.round(opacity * peak * 100) / 100,
      transform: `translate(${r1(p.x)}px, ${r1(p.y)}px) rotate(${r1(angle)}deg) translate(${-SPECK_W / 2}px, ${-SPECK_H / 2}px)`,
    };
  });
}

export { OFFLINE_FOLD_ID };
