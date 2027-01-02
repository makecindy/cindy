export interface WireRect {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface WireBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface WirePoint {
  readonly x: number;
  readonly y: number;
}

export interface RoutedWirePath {
  readonly path: string;
  readonly points: readonly WirePoint[];
  readonly hitPoints: readonly WirePoint[];
  readonly badgePoint: WirePoint;
  readonly endX: number;
  readonly endY: number;
}

export const WIRE_PICK_RADIUS_PX = 8;
export const WIRE_AMBIGUOUS_PX = 2;

export type WirePickResult<T> =
  | { readonly kind: 'hit'; readonly wire: T; readonly distance: number }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly T[]; readonly distance: number }
  | { readonly kind: 'none' };

interface BandSpan {
  min: number;
  max: number;
  center: number;
}

interface GridGutterModel {
  readonly cols: readonly BandSpan[];
  readonly rows: readonly BandSpan[];
  readonly colById: ReadonlyMap<string, number>;
  readonly rowById: ReadonlyMap<string, number>;
  readonly vGutters: readonly number[];
  readonly hGutters: readonly number[];
}

const DEFAULT_CORNER_RADIUS = 10;
const OUTER_GUTTER_MARGIN = 16;
const LANE_SPACING = 9;
const EPS = 0.5;

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

function simplifyPolyline(points: readonly WirePoint[]): WirePoint[] {
  const deduped: WirePoint[] = [];
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > EPS) {
      deduped.push({ x: roundCoord(pt.x), y: roundCoord(pt.y) });
    }
  }
  if (deduped.length <= 2) return deduped;
  const cleaned: WirePoint[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const a = cleaned[cleaned.length - 1]!;
    const b = deduped[i]!;
    const c = deduped[i + 1]!;
    const sameX = Math.abs(a.x - b.x) <= EPS && Math.abs(b.x - c.x) <= EPS;
    const sameY = Math.abs(a.y - b.y) <= EPS && Math.abs(b.y - c.y) <= EPS;
    if (!sameX && !sameY) {
      cleaned.push(b);
    }
  }
  cleaned.push(deduped[deduped.length - 1]!);
  return cleaned;
}

export function buildRoundedOrthogonalSvgPath(
  rawPoints: readonly WirePoint[],
  cornerRadius = DEFAULT_CORNER_RADIUS,
): string {
  const points = simplifyPolyline(rawPoints);
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
  if (points.length === 2) {
    return `M ${points[0]!.x} ${points[0]!.y} L ${points[1]!.x} ${points[1]!.y}`;
  }

  const segments: string[] = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 <= EPS || len2 <= EPS) continue;
    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    const p1x = roundCoord(curr.x + (v1x / len1) * r);
    const p1y = roundCoord(curr.y + (v1y / len1) * r);
    const p2x = roundCoord(curr.x + (v2x / len2) * r);
    const p2y = roundCoord(curr.y + (v2y / len2) * r);
    segments.push(`L ${p1x} ${p1y}`);
    segments.push(`Q ${curr.x} ${curr.y} ${p2x} ${p2y}`);
  }
  const last = points[points.length - 1]!;
  segments.push(`L ${last.x} ${last.y}`);
  return segments.join(' ');
}

export function sampleRoundedOrthogonalPoints(
  rawPoints: readonly WirePoint[],
  cornerRadius = DEFAULT_CORNER_RADIUS,
): WirePoint[] {
  const points = simplifyPolyline(rawPoints);
  if (points.length <= 2) return points;
  const sampled: WirePoint[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 <= EPS || len2 <= EPS) continue;
    const r = Math.min(cornerRadius, len1 / 2, len2 / 2);
    const p1x = curr.x + (v1x / len1) * r;
    const p1y = curr.y + (v1y / len1) * r;
    const p2x = curr.x + (v2x / len2) * r;
    const p2y = curr.y + (v2y / len2) * r;
    for (let step = 0; step <= 4; step += 1) {
      const t = step / 4;
      const mt = 1 - t;
      sampled.push({
        x: roundCoord(mt * mt * p1x + 2 * mt * t * curr.x + t * t * p2x),
        y: roundCoord(mt * mt * p1y + 2 * mt * t * curr.y + t * t * p2y),
      });
    }
  }
  sampled.push(points[points.length - 1]!);
  return sampled;
}

export function distanceToScreenPolyline(
  clientX: number,
  clientY: number,
  points: readonly WirePoint[],
  originLeft: number,
  originTop: number,
  scaleX: number,
  scaleY: number,
): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const ax = originLeft + a.x * scaleX;
    const ay = originTop + a.y * scaleY;
    const bx = originLeft + b.x * scaleX;
    const by = originTop + b.y * scaleY;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const k = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((clientX - ax) * dx + (clientY - ay) * dy) / len2));
    best = Math.min(best, Math.hypot(clientX - ax - k * dx, clientY - ay - k * dy));
  }
  return best;
}

export function pickClosestWireAtScreenPoint<T extends { readonly hitPoints: readonly WirePoint[] }>(params: {
  wires: readonly T[];
  clientX: number;
  clientY: number;
  svgRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  scaleX: number;
  scaleY: number;
  pickRadiusPx?: number;
  ambiguousDeltaPx?: number;
}): WirePickResult<T> {
  if (params.wires.length === 0 || params.scaleX <= 0 || params.scaleY <= 0) {
    return { kind: 'none' };
  }
  const pickRadius = params.pickRadiusPx ?? WIRE_PICK_RADIUS_PX;
  const ambiguousDelta = params.ambiguousDeltaPx ?? WIRE_AMBIGUOUS_PX;
  const ranked = params.wires
    .map((wire) => ({
      wire,
      distance: distanceToScreenPolyline(
        params.clientX,
        params.clientY,
        wire.hitPoints,
        params.svgRect.left,
        params.svgRect.top,
        params.scaleX,
        params.scaleY,
      ),
    }))
    .sort((a, b) => a.distance - b.distance);
  const first = ranked[0];
  if (!first || first.distance > pickRadius) {
    return { kind: 'none' };
  }
  const closeCandidates = ranked.filter(
    (entry) => entry.distance <= pickRadius && entry.distance - first.distance < ambiguousDelta,
  );
  if (closeCandidates.length > 1) {
    return {
      kind: 'ambiguous',
      candidates: closeCandidates.map((entry) => entry.wire),
      distance: first.distance,
    };
  }
  return {
    kind: 'hit',
    wire: first.wire,
    distance: first.distance,
  };
}

function clusterAxisBands(
  items: readonly { id: string; min: number; max: number }[],
): { bands: BandSpan[]; indexById: Map<string, number> } {
  if (items.length === 0) return { bands: [], indexById: new Map() };
  const sorted = [...items].sort((a, b) => (a.min + a.max) / 2 - (b.min + b.max) / 2);
  const clusters: { span: BandSpan; ids: string[] }[] = [];
  for (const item of sorted) {
    const center = (item.min + item.max) / 2;
    const current = clusters[clusters.length - 1];
    if (current && item.min < current.span.max - 2 && item.max > current.span.min + 2) {
      current.span.min = Math.min(current.span.min, item.min);
      current.span.max = Math.max(current.span.max, item.max);
      current.span.center = (current.span.min + current.span.max) / 2;
      current.ids.push(item.id);
    } else {
      clusters.push({
        span: { min: item.min, max: item.max, center },
        ids: [item.id],
      });
    }
  }
  const indexById = new Map<string, number>();
  clusters.forEach((cluster, index) => {
    for (const id of cluster.ids) indexById.set(id, index);
  });
  return {
    bands: clusters.map((c) => c.span),
    indexById,
  };
}

function buildGridGutterModel(cards: readonly WireRect[], boardBounds: WireBounds): GridGutterModel {
  const colRes = clusterAxisBands(cards.map((c) => ({ id: c.id, min: c.x, max: c.x + c.w })));
  const rowRes = clusterAxisBands(cards.map((c) => ({ id: c.id, min: c.y, max: c.y + c.h })));

  const cols = colRes.bands;
  const rows = rowRes.bands;
  const vGutters: number[] = [];
  if (cols.length > 0) {
    const leftEdge = Math.max(boardBounds.x + 6, cols[0]!.min - OUTER_GUTTER_MARGIN);
    vGutters.push(leftEdge);
    for (let c = 0; c < cols.length - 1; c += 1) {
      vGutters.push((cols[c]!.max + cols[c + 1]!.min) / 2);
    }
    const rightEdge = Math.min(boardBounds.x + boardBounds.w - 6, cols[cols.length - 1]!.max + OUTER_GUTTER_MARGIN);
    vGutters.push(Math.max(cols[cols.length - 1]!.max + 8, rightEdge));
  }

  const hGutters: number[] = [];
  if (rows.length > 0) {
    const topEdge = Math.max(boardBounds.y + 6, rows[0]!.min - 11);
    hGutters.push(Math.min(rows[0]!.min - 8, topEdge));
    for (let r = 0; r < rows.length - 1; r += 1) {
      hGutters.push((rows[r]!.max + rows[r + 1]!.min) / 2);
    }
    const bottomEdge = Math.min(boardBounds.y + boardBounds.h - 6, rows[rows.length - 1]!.max + 11);
    hGutters.push(Math.max(rows[rows.length - 1]!.max + 8, bottomEdge));
  }

  return {
    cols,
    rows,
    colById: colRes.indexById,
    rowById: rowRes.indexById,
    vGutters,
    hGutters,
  };
}

function computeWireBadgePoint(points: readonly WirePoint[]): WirePoint {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0]!;
  if (points.length === 2) {
    const a = points[0]!;
    const b = points[1]!;
    return {
      x: roundCoord(a.x + (b.x - a.x) * 0.62),
      y: roundCoord(a.y + (b.y - a.y) * 0.62),
    };
  }
  let bestIndex = 1;
  let bestLen = -1;
  for (let i = 1; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestIndex = i;
    }
  }
  const a = points[bestIndex]!;
  const b = points[bestIndex + 1]!;
  return {
    x: roundCoord((a.x + b.x) / 2),
    y: roundCoord((a.y + b.y) / 2),
  };
}

function chooseHorizontalLaneIndex(fromRow: number, toRow: number, rowCount: number): number {
  if (toRow > fromRow) return toRow;
  if (toRow < fromRow) return toRow + 1;
  if (fromRow === 0) return 0;
  if (fromRow >= rowCount - 1) return rowCount;
  return fromRow;
}

function computeCenteredLaneOffset(index: number, total: number, maxHalfSpread: number): number {
  if (total <= 1) return 0;
  const raw = (index - (total - 1) / 2) * LANE_SPACING;
  return Math.max(-maxHalfSpread, Math.min(maxHalfSpread, raw));
}

function clampedVGutterHalfSpread(model: GridGutterModel, gutterIndex: number): number {
  if (gutterIndex <= 0 || gutterIndex >= model.cols.length) return 5;
  const gap = model.cols[gutterIndex]!.min - model.cols[gutterIndex - 1]!.max;
  return Math.max(0, Math.min(18, gap / 2 - 11));
}

function clampedHGutterHalfSpread(model: GridGutterModel, gutterIndex: number): number {
  if (gutterIndex <= 0 || gutterIndex >= model.rows.length) return 3;
  const gap = model.rows[gutterIndex]!.min - model.rows[gutterIndex - 1]!.max;
  return Math.max(0, Math.min(9, gap / 2 - 5));
}

export function routeStaticPeerWires(params: {
  originId: string;
  peerIds: readonly string[];
  cards: readonly WireRect[];
  boardBounds: WireBounds;
}): ReadonlyMap<string, RoutedWirePath> {
  const result = new Map<string, RoutedWirePath>();
  const cardById = new Map(params.cards.map((c) => [c.id, c]));
  const from = cardById.get(params.originId);
  if (!from || params.peerIds.length === 0) return result;

  const model = buildGridGutterModel(params.cards, params.boardBounds);
  const fromCol = model.colById.get(from.id) ?? 0;
  const fromRow = model.rowById.get(from.id) ?? 0;
  const fromCenterY = from.y + from.h / 2;

  const validPeers = params.peerIds
    .map((id) => cardById.get(id))
    .filter((card): card is WireRect => Boolean(card))
    .sort((a, b) => {
      const aCol = model.colById.get(a.id) ?? 0;
      const bCol = model.colById.get(b.id) ?? 0;
      if (aCol !== bCol) return aCol - bCol;
      return a.y - b.y;
    });

  const vBucketPeers = new Map<number, string[]>();
  const hBucketPeers = new Map<number, string[]>();
  for (const to of validPeers) {
    const toCol = model.colById.get(to.id) ?? 0;
    const toRow = model.rowById.get(to.id) ?? 0;
    if (toCol === fromCol) {
      const gIdx = fromCol + 1;
      const list = vBucketPeers.get(gIdx) ?? [];
      list.push(to.id);
      vBucketPeers.set(gIdx, list);
    } else if (Math.abs(toCol - fromCol) === 1) {
      const gIdx = Math.max(fromCol, toCol);
      const list = vBucketPeers.get(gIdx) ?? [];
      list.push(to.id);
      vBucketPeers.set(gIdx, list);
    } else {
      const hIdx = chooseHorizontalLaneIndex(fromRow, toRow, model.rows.length);
      const hList = hBucketPeers.get(hIdx) ?? [];
      hList.push(to.id);
      hBucketPeers.set(hIdx, hList);
      const exitGIdx = toCol > fromCol ? fromCol + 1 : fromCol;
      const exitVList = vBucketPeers.get(exitGIdx) ?? [];
      exitVList.push(to.id);
      vBucketPeers.set(exitGIdx, exitVList);
      const enterGIdx = toCol > fromCol ? toCol : toCol + 1;
      const vList = vBucketPeers.get(enterGIdx) ?? [];
      vList.push(to.id);
      vBucketPeers.set(enterGIdx, vList);
    }
  }

  for (const to of validPeers) {
    const toCol = model.colById.get(to.id) ?? 0;
    const toRow = model.rowById.get(to.id) ?? 0;
    const toCenterY = to.y + to.h / 2;
    let rawPoints: WirePoint[];

    if (toCol === fromCol) {
      const gIdx = fromCol + 1;
      const bucket = vBucketPeers.get(gIdx) ?? [to.id];
      const offset = computeCenteredLaneOffset(
        bucket.indexOf(to.id),
        bucket.length,
        clampedVGutterHalfSpread(model, gIdx),
      );
      const gutterX = (model.vGutters[gIdx] ?? from.x + from.w + OUTER_GUTTER_MARGIN) + offset;
      rawPoints = [
        { x: from.x + from.w, y: fromCenterY },
        { x: gutterX, y: fromCenterY },
        { x: gutterX, y: toCenterY },
        { x: to.x + to.w, y: toCenterY },
      ];
    } else if (Math.abs(toCol - fromCol) === 1) {
      const goingRight = toCol > fromCol;
      const gIdx = Math.max(fromCol, toCol);
      const bucket = vBucketPeers.get(gIdx) ?? [to.id];
      const offset = computeCenteredLaneOffset(
        bucket.indexOf(to.id),
        bucket.length,
        clampedVGutterHalfSpread(model, gIdx),
      );
      const startX = goingRight ? from.x + from.w : from.x;
      const endX = goingRight ? to.x : to.x + to.w;
      const gutterX = (model.vGutters[gIdx] ?? (startX + endX) / 2) + offset;
      if (Math.abs(fromCenterY - toCenterY) <= 1) {
        rawPoints = [
          { x: startX, y: fromCenterY },
          { x: endX, y: toCenterY },
        ];
      } else {
        rawPoints = [
          { x: startX, y: fromCenterY },
          { x: gutterX, y: fromCenterY },
          { x: gutterX, y: toCenterY },
          { x: endX, y: toCenterY },
        ];
      }
    } else {
      const goingRight = toCol > fromCol;
      const exitGIdx = goingRight ? fromCol + 1 : fromCol;
      const enterGIdx = goingRight ? toCol : toCol + 1;
      const hIdx = chooseHorizontalLaneIndex(fromRow, toRow, model.rows.length);
      const hBucket = hBucketPeers.get(hIdx) ?? [to.id];
      const hOffset = computeCenteredLaneOffset(
        hBucket.indexOf(to.id),
        hBucket.length,
        clampedHGutterHalfSpread(model, hIdx),
      );
      const exitVBucket = vBucketPeers.get(exitGIdx) ?? [to.id];
      const exitVOffset = computeCenteredLaneOffset(
        exitVBucket.indexOf(to.id),
        exitVBucket.length,
        clampedVGutterHalfSpread(model, exitGIdx),
      );
      const vBucket = vBucketPeers.get(enterGIdx) ?? [to.id];
      const vOffset = computeCenteredLaneOffset(
        vBucket.indexOf(to.id),
        vBucket.length,
        clampedVGutterHalfSpread(model, enterGIdx),
      );
      const startX = goingRight ? from.x + from.w : from.x;
      const endX = goingRight ? to.x : to.x + to.w;
      const exitX = (model.vGutters[exitGIdx] ?? (goingRight ? from.x + from.w + 18 : from.x - 18)) + exitVOffset;
      const enterX = (model.vGutters[enterGIdx] ?? (goingRight ? to.x - 18 : to.x + to.w + 18)) + vOffset;
      const laneY = (model.hGutters[hIdx] ?? (fromCenterY + toCenterY) / 2) + hOffset;
      rawPoints = [
        { x: startX, y: fromCenterY },
        { x: exitX, y: fromCenterY },
        { x: exitX, y: laneY },
        { x: enterX, y: laneY },
        { x: enterX, y: toCenterY },
        { x: endX, y: toCenterY },
      ];
    }

    const points = simplifyPolyline(rawPoints);
    const last = points[points.length - 1]!;
    result.set(to.id, {
      path: buildRoundedOrthogonalSvgPath(points),
      points,
      hitPoints: sampleRoundedOrthogonalPoints(points),
      badgePoint: computeWireBadgePoint(points),
      endX: last.x,
      endY: last.y,
    });
  }

  return result;
}

export function routePreviewPeerWire(params: {
  originId: string;
  originPortPoint: WirePoint;
  pointerPoint: WirePoint;
  hoveredTargetId: string | null;
  cards: readonly WireRect[];
  boardBounds: WireBounds;
}): RoutedWirePath {
  const cardById = new Map(params.cards.map((c) => [c.id, c]));
  const from = cardById.get(params.originId);
  if (!from) {
    const fallbackPoints = simplifyPolyline([params.originPortPoint, params.pointerPoint]);
    const last = fallbackPoints[fallbackPoints.length - 1]!;
    return {
      path: buildRoundedOrthogonalSvgPath(fallbackPoints),
      points: fallbackPoints,
      hitPoints: sampleRoundedOrthogonalPoints(fallbackPoints),
      badgePoint: computeWireBadgePoint(fallbackPoints),
      endX: last.x,
      endY: last.y,
    };
  }

  const model = buildGridGutterModel(params.cards, params.boardBounds);
  const fromCol = model.colById.get(from.id) ?? 0;
  const fromRow = model.rowById.get(from.id) ?? 0;
  const start = params.originPortPoint;
  const rightGIdx = fromCol + 1;
  const exitRightX = Math.max(start.x + 8, model.vGutters[rightGIdx] ?? from.x + from.w + OUTER_GUTTER_MARGIN);

  if (params.hoveredTargetId && params.hoveredTargetId !== params.originId) {
    const to = cardById.get(params.hoveredTargetId);
    if (to) {
      const toCol = model.colById.get(to.id) ?? 0;
      const toRow = model.rowById.get(to.id) ?? 0;
      const toCenterY = to.y + to.h / 2;
      let rawPoints: WirePoint[];

      if (toCol === fromCol) {
        rawPoints = [
          start,
          { x: exitRightX, y: start.y },
          { x: exitRightX, y: toCenterY },
          { x: to.x + to.w, y: toCenterY },
        ];
      } else if (toCol === fromCol + 1) {
        rawPoints = Math.abs(start.y - toCenterY) <= 1
          ? [start, { x: to.x, y: toCenterY }]
          : [
              start,
              { x: exitRightX, y: start.y },
              { x: exitRightX, y: toCenterY },
              { x: to.x, y: toCenterY },
            ];
      } else {
        const hIdx = chooseHorizontalLaneIndex(fromRow, toRow, model.rows.length);
        const laneY = model.hGutters[hIdx] ?? (start.y + toCenterY) / 2;
        const enterGIdx = toCol > fromCol ? toCol : toCol + 1;
        const enterX = model.vGutters[enterGIdx] ?? (toCol > fromCol ? to.x - 18 : to.x + to.w + 18);
        const endX = toCol > fromCol ? to.x : to.x + to.w;
        rawPoints = [
          start,
          { x: exitRightX, y: start.y },
          { x: exitRightX, y: laneY },
          { x: enterX, y: laneY },
          { x: enterX, y: toCenterY },
          { x: endX, y: toCenterY },
        ];
      }

      const points = simplifyPolyline(rawPoints);
      const last = points[points.length - 1]!;
      return {
        path: buildRoundedOrthogonalSvgPath(points),
        points,
        hitPoints: sampleRoundedOrthogonalPoints(points),
        badgePoint: computeWireBadgePoint(points),
        endX: last.x,
        endY: last.y,
      };
    }
  }

  const pointer = params.pointerPoint;
  const dist = Math.hypot(pointer.x - start.x, pointer.y - start.y);
  if (dist < 16) {
    const pts = simplifyPolyline([start, pointer]);
    const last = pts[pts.length - 1]!;
    return {
      path: buildRoundedOrthogonalSvgPath(pts, 6),
      points: pts,
      hitPoints: sampleRoundedOrthogonalPoints(pts, 6),
      badgePoint: computeWireBadgePoint(pts),
      endX: last.x,
      endY: last.y,
    };
  }

  let rawPoints: WirePoint[];
  if (pointer.x >= start.x - 4) {
    const nearestGutterX =
      pointer.x >= exitRightX
        ? exitRightX
        : (start.x + pointer.x) / 2;
    const hIdx = pointer.y >= start.y
      ? Math.min(model.hGutters.length - 1, fromRow + 1)
      : Math.max(0, fromRow);
    const laneY = model.hGutters[hIdx];
    const crossesColumn = model.cols.some((col, idx) => idx > fromCol && pointer.x > col.max);
    if (crossesColumn && laneY !== undefined) {
      rawPoints = [
        start,
        { x: exitRightX, y: start.y },
        { x: exitRightX, y: laneY },
        { x: pointer.x, y: laneY },
        pointer,
      ];
    } else {
      rawPoints = [
        start,
        { x: nearestGutterX, y: start.y },
        { x: nearestGutterX, y: pointer.y },
        pointer,
      ];
    }
  } else {
    const hIdx = pointer.y >= start.y
      ? Math.min(model.hGutters.length - 1, fromRow + 1)
      : Math.max(0, fromRow);
    const laneY = model.hGutters[hIdx] ?? (pointer.y >= start.y ? from.y + from.h + 10 : from.y - 10);
    rawPoints = [
      start,
      { x: exitRightX, y: start.y },
      { x: exitRightX, y: laneY },
      { x: pointer.x, y: laneY },
      pointer,
    ];
  }

  const points = simplifyPolyline(rawPoints);
  const last = points[points.length - 1]!;
  return {
    path: buildRoundedOrthogonalSvgPath(points),
    points,
    hitPoints: sampleRoundedOrthogonalPoints(points),
    badgePoint: computeWireBadgePoint(points),
    endX: last.x,
    endY: last.y,
  };
}

export function polylineIntersectsRectInterior(
  points: readonly WirePoint[],
  rect: Pick<WireRect, 'x' | 'y' | 'w' | 'h'>,
  inset = 1,
): boolean {
  const minX = rect.x + inset;
  const maxX = rect.x + rect.w - inset;
  const minY = rect.y + inset;
  const maxY = rect.y + rect.h - inset;
  if (minX >= maxX || minY >= maxY) return false;

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (Math.abs(a.x - b.x) <= EPS) {
      const x = (a.x + b.x) / 2;
      if (x > minX && x < maxX) {
        const segMinY = Math.min(a.y, b.y);
        const segMaxY = Math.max(a.y, b.y);
        if (segMaxY > minY && segMinY < maxY) return true;
      }
    } else if (Math.abs(a.y - b.y) <= EPS) {
      const y = (a.y + b.y) / 2;
      if (y > minY && y < maxY) {
        const segMinX = Math.min(a.x, b.x);
        const segMaxX = Math.max(a.x, b.x);
        if (segMaxX > minX && segMinX < maxX) return true;
      }
    } else {
      const steps = 16;
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        const px = a.x + (b.x - a.x) * t;
        const py = a.y + (b.y - a.y) * t;
        if (px > minX && px < maxX && py > minY && py < maxY) return true;
      }
    }
  }
  return false;
}
