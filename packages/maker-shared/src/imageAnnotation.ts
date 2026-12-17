export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface AnnotationStroke {
  points: AnnotationPoint[];
}

export const ANNOTATION_STROKE_COLOR = '#FF3B30';
export const ANNOTATION_OUTLINE_COLOR = 'rgba(255,255,255,0.9)';

export const ANNOTATION_OUTLINE_WIDTH_RATIO = 1.8;
export const MIN_POINT_DISTANCE_RATIO = 0.002;

const MODEL_IMAGE_LONG_EDGE = 1568;
const MODEL_VISIBLE_MIN_LINE_PX = 3;
const LONG_EDGE_TERM_MAX_SHORT_RATIO = 0.02;

const COORDINATE_DECIMALS = 4;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

export function normalizeAnnotationPoint(
  pointX: number,
  pointY: number,
  rect: { left: number; top: number; width: number; height: number },
): AnnotationPoint | null {
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  return {
    x: quantizeAnnotationCoordinate(clamp01((pointX - rect.left) / rect.width)),
    y: quantizeAnnotationCoordinate(clamp01((pointY - rect.top) / rect.height)),
  };
}

export function quantizeAnnotationCoordinate(v: number): number {
  const factor = 10 ** COORDINATE_DECIMALS;
  return Math.round(v * factor) / factor;
}

export function shouldAppendAnnotationPoint(
  stroke: AnnotationStroke,
  point: AnnotationPoint,
  minDistance = MIN_POINT_DISTANCE_RATIO,
): boolean {
  const last = stroke.points[stroke.points.length - 1];
  if (!last) return true;
  return Math.hypot(point.x - last.x, point.y - last.y) >= minDistance;
}

export function annotationStrokeWidth(naturalWidth: number, naturalHeight: number): number {
  const shortEdge = Math.min(naturalWidth, naturalHeight);
  const longEdge = Math.max(naturalWidth, naturalHeight);
  const primary = Math.min(24, Math.max(4, shortEdge * 0.005));
  const longEdgeFloor = Math.min(
    (longEdge / MODEL_IMAGE_LONG_EDGE) * MODEL_VISIBLE_MIN_LINE_PX,
    shortEdge * LONG_EDGE_TERM_MAX_SHORT_RATIO,
  );
  const floor = longEdgeFloor > shortEdge * 0.005 ? longEdgeFloor : 0;
  return Math.round(Math.max(primary, floor));
}

export const INTERRUPTED_STROKE_DISCARD_SCREEN_PX = 12;

export function annotationStrokeScreenLength(
  points: readonly AnnotationPoint[],
  width: number,
  height: number,
): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot((points[i].x - points[i - 1].x) * width, (points[i].y - points[i - 1].y) * height);
  }
  return length;
}

export function annotationOutlineWidth(strokeWidth: number): number {
  return Math.round(strokeWidth * ANNOTATION_OUTLINE_WIDTH_RATIO);
}

export function annotationStrokeToSvgPath(
  stroke: AnnotationStroke,
  width: number,
  height: number,
): string {
  const pts = stroke.points;
  if (pts.length === 0) return '';
  const fmt = (p: AnnotationPoint) => `${(p.x * width).toFixed(1)} ${(p.y * height).toFixed(1)}`;
  if (pts.length === 1) {
    const x = pts[0].x * width;
    const y = pts[0].y * height;
    return `M ${x.toFixed(1)} ${y.toFixed(1)} L ${(x + 0.1).toFixed(1)} ${y.toFixed(1)}`;
  }
  return `M ${fmt(pts[0])} ${pts.slice(1).map((p) => `L ${fmt(p)}`).join(' ')}`;
}

export interface AnnotationCanvasContext {
  lineCap: string;
  lineJoin: string;
  strokeStyle: unknown;
  lineWidth: number;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
}

export function drawAnnotationStrokes(
  ctx: AnnotationCanvasContext,
  strokes: readonly AnnotationStroke[],
  width: number,
  height: number,
): void {
  const strokeWidth = annotationStrokeWidth(width, height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const drawPass = (color: string, lineWidth: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    for (const stroke of strokes) {
      const pts = stroke.points;
      if (!pts || pts.length === 0) continue;
      ctx.beginPath();
      ctx.moveTo(pts[0].x * width, pts[0].y * height);
      if (pts.length === 1) {
        ctx.lineTo(pts[0].x * width + 0.1, pts[0].y * height);
      } else {
        for (let i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * width, pts[i].y * height);
        }
      }
      ctx.stroke();
    }
  };
  drawPass(ANNOTATION_OUTLINE_COLOR, annotationOutlineWidth(strokeWidth));
  drawPass(ANNOTATION_STROKE_COLOR, strokeWidth);
}

export const ANNOTATION_CANVAS_SCRIPT = `
function cindyAnnotationStrokeWidth(width, height) {
  var shortEdge = Math.min(width, height);
  var longEdge = Math.max(width, height);
  var primary = Math.min(24, Math.max(4, shortEdge * 0.005));
  var longEdgeFloor = Math.min(
    (longEdge / ${MODEL_IMAGE_LONG_EDGE}) * ${MODEL_VISIBLE_MIN_LINE_PX},
    shortEdge * ${LONG_EDGE_TERM_MAX_SHORT_RATIO}
  );
  var floor = longEdgeFloor > shortEdge * 0.005 ? longEdgeFloor : 0;
  return Math.round(Math.max(primary, floor));
}
function cindyDrawAnnotationStrokes(ctx, strokes, width, height) {
  var strokeWidth = cindyAnnotationStrokeWidth(width, height);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  function drawPass(color, lineWidth) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    for (var s = 0; s < strokes.length; s++) {
      var pts = strokes[s].points;
      if (!pts || pts.length === 0) continue;
      ctx.beginPath();
      ctx.moveTo(pts[0].x * width, pts[0].y * height);
      if (pts.length === 1) {
        ctx.lineTo(pts[0].x * width + 0.1, pts[0].y * height);
      } else {
        for (var i = 1; i < pts.length; i++) {
          ctx.lineTo(pts[i].x * width, pts[i].y * height);
        }
      }
      ctx.stroke();
    }
  }
  drawPass(${JSON.stringify(ANNOTATION_OUTLINE_COLOR)}, Math.round(strokeWidth * ${ANNOTATION_OUTLINE_WIDTH_RATIO}));
  drawPass(${JSON.stringify(ANNOTATION_STROKE_COLOR)}, strokeWidth);
}
`;

export interface AnnotationRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const REGION_MERGE_GAP = 0.02;
export const MAX_ANNOTATION_REGIONS = 6;

function regionsTouch(a: AnnotationRegion, b: AnnotationRegion, gap: number): boolean {
  return a.x0 - gap <= b.x1 && b.x0 - gap <= a.x1 && a.y0 - gap <= b.y1 && b.y0 - gap <= a.y1;
}

function roundRegionCoordinate(v: number): number {
  return Math.round(clamp01(v) * 100) / 100;
}

export function summarizeAnnotationRegions(
  strokes: readonly AnnotationStroke[] | undefined,
): AnnotationRegion[] {
  if (!strokes) return [];
  let regions: AnnotationRegion[] = [];
  for (const stroke of strokes) {
    const pts = stroke?.points;
    if (!Array.isArray(pts) || pts.length === 0) continue;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of pts) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) continue;
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    if (!Number.isFinite(x0)) continue;
    regions.push({ x0: clamp01(x0), y0: clamp01(y0), x1: clamp01(x1), y1: clamp01(y1) });
  }
  let merged = true;
  while (merged) {
    merged = false;
    const next: AnnotationRegion[] = [];
    for (const region of regions) {
      const target = next.find((candidate) => regionsTouch(candidate, region, REGION_MERGE_GAP));
      if (target) {
        target.x0 = Math.min(target.x0, region.x0);
        target.y0 = Math.min(target.y0, region.y0);
        target.x1 = Math.max(target.x1, region.x1);
        target.y1 = Math.max(target.y1, region.y1);
        merged = true;
      } else {
        next.push({ ...region });
      }
    }
    regions = next;
  }
  if (regions.length > MAX_ANNOTATION_REGIONS) {
    const area = (r: AnnotationRegion) => (r.x1 - r.x0) * (r.y1 - r.y0);
    regions = [...regions].sort((a, b) => area(b) - area(a)).slice(0, MAX_ANNOTATION_REGIONS);
  }
  return regions
    .map((r) => ({
      x0: roundRegionCoordinate(r.x0),
      y0: roundRegionCoordinate(r.y0),
      x1: roundRegionCoordinate(r.x1),
      y1: roundRegionCoordinate(r.y1),
    }))
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

export function sanitizeAnnotationRegions(value: unknown): AnnotationRegion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AnnotationRegion[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const coords = [r.x0, r.y0, r.x1, r.y1];
    if (!coords.every((c) => typeof c === 'number' && Number.isFinite(c))) continue;
    const [x0, y0, x1, y1] = (coords as number[]).map(roundRegionCoordinate);
    if (x1 < x0 || y1 < y0) continue;
    out.push({ x0, y0, x1, y1 });
    if (out.length >= MAX_ANNOTATION_REGIONS) break;
  }
  return out.length > 0 ? out : undefined;
}

export function formatAnnotationRegion(region: AnnotationRegion): string {
  const f = (v: number) => v.toFixed(2);
  return `x ${f(region.x0)}–${f(region.x1)}, y ${f(region.y0)}–${f(region.y1)}`;
}
