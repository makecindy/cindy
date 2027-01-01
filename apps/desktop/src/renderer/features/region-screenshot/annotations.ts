import type { RegionPoint, RegionRect } from '../../../shared/regionScreenshot';
import { SCREENSHOT_INK, type ScreenshotInk } from './screenshotColors';

export type AnnotationTool =
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'pen'
  | 'marker'
  | 'text'
  | 'mosaic'
  | 'blur'
  | 'step';

export const ANNOTATION_TOOLS: readonly AnnotationTool[] = [
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
  'marker',
  'text',
  'mosaic',
  'blur',
  'step',
];

export type AnnotationSize = 0 | 1 | 2;

export const ANNOTATION_COLORS: readonly ScreenshotInk[] = [
  'red',
  'yellow',
  'green',
  'blue',
  'black',
  'white',
];
export const DEFAULT_ANNOTATION_COLOR: ScreenshotInk = 'red';
export const DEFAULT_MARKER_COLOR: ScreenshotInk = 'yellow';

const STROKE_WIDTH = [2, 4, 6];
const MARKER_WIDTH = [12, 18, 26];
export const TEXT_SIZE = [16, 22, 30];
const STEP_RADIUS = [11, 14, 18];
const MOSAIC_BLOCK = [6, 10, 16];
const BLUR_RADIUS = [4, 8, 14];

interface Base {
  id: string;
  color: ScreenshotInk;
  size: AnnotationSize;
}

export type ShapeAnnotation = Base & {
  kind: 'rect' | 'ellipse' | 'line' | 'arrow' | 'mosaic' | 'blur';
  from: RegionPoint;
  to: RegionPoint;
};
export type StrokeAnnotation = Base & { kind: 'pen' | 'marker'; points: RegionPoint[] };
export type TextAnnotation = Base & { kind: 'text'; at: RegionPoint; text: string };
export type StepAnnotation = Base & { kind: 'step'; at: RegionPoint; number: number };
export type Annotation = ShapeAnnotation | StrokeAnnotation | TextAnnotation | StepAnnotation;

export interface AnnotationSource {
  frame: HTMLCanvasElement | HTMLImageElement;
  profiledPreview?: boolean;
  ratioX: number;
  ratioY: number;
  offsetX?: number;
  offsetY?: number;
}

export function textFont(size: AnnotationSize): string {
  return `500 ${TEXT_SIZE[size]}px Inter, "HarmonyOS Sans SC", system-ui, sans-serif`;
}

export const TEXT_LINE_HEIGHT = 1.25;

export function shapeRect(from: RegionPoint, to: RegionPoint): RegionRect {
  return {
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    width: Math.abs(to.x - from.x),
    height: Math.abs(to.y - from.y),
  };
}

function stepTextColor(color: ScreenshotInk): string {
  return color === 'white' || color === 'yellow' ? SCREENSHOT_INK.black : SCREENSHOT_INK.white;
}

let scratch: HTMLCanvasElement | null = null;
let previewScratch: HTMLCanvasElement | null = null;
export const previewCanvasOptions: CanvasRenderingContext2DSettings & { colorType: 'float16' } = {
  colorSpace: 'display-p3', colorType: 'float16',
};
function scratchCanvas(width: number, height: number, profiled?: boolean): CanvasRenderingContext2D | null {
  const canvas = profiled ? (previewScratch ??= document.createElement('canvas')) : (scratch ??= document.createElement('canvas'));
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  return canvas.getContext('2d', { ...(profiled ? previewCanvasOptions : {}), alpha: false });
}

function maskBounds(ctx: CanvasRenderingContext2D, rect: RegionRect, source: AnnotationSource): RegionRect | null {
  const { a, d, e, f } = ctx.getTransform();
  const { frame, offsetX = 0, offsetY = 0, ratioX, ratioY } = source;
  const width = 'naturalWidth' in frame ? frame.naturalWidth : frame.width;
  const height = 'naturalHeight' in frame ? frame.naturalHeight : frame.height;
  const left = Math.max(rect.x, offsetX);
  const top = Math.max(rect.y, offsetY);
  const right = Math.min(rect.x + rect.width, offsetX + width / ratioX);
  const bottom = Math.min(rect.y + rect.height, offsetY + height / ratioY);
  if (right <= left || bottom <= top) return null;
  const x = (Math.floor(left * a + e) - e) / a;
  const y = (Math.floor(top * d + f) - f) / d;
  return { x, y, width: (Math.ceil(right * a + e) - e) / a - x, height: (Math.ceil(bottom * d + f) - f) / d - y };
}

function drawMosaic(
  ctx: CanvasRenderingContext2D,
  rect: RegionRect,
  size: AnnotationSize,
  source: AnnotationSource,
): void {
  const block = MOSAIC_BLOCK[size];
  const cols = Math.max(1, Math.round(rect.width / block));
  const rows = Math.max(1, Math.round(rect.height / block));
  const tiny = scratchCanvas(cols, rows, source.profiledPreview);
  if (!tiny) return;
  tiny.imageSmoothingEnabled = true;
  tiny.imageSmoothingQuality = 'high';
  tiny.drawImage(
    source.frame,
    (rect.x - (source.offsetX ?? 0)) * source.ratioX,
    (rect.y - (source.offsetY ?? 0)) * source.ratioY,
    rect.width * source.ratioX,
    rect.height * source.ratioY,
    0,
    0,
    cols,
    rows,
  );
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tiny.canvas, 0, 0, cols, rows, rect.x, rect.y, rect.width, rect.height);
  ctx.restore();
}

function paddedAxis(start: number, end: number, limit: number) {
  const left = Math.max(0, start);
  const right = Math.min(limit, end);
  return [
    [0, 1, 0, left - start],
    [left, right - left, left - start, right - left],
    [limit - 1, 1, right - start, end - right],
  ].filter((segment) => segment[3] > 0);
}

function drawBlur(
  ctx: CanvasRenderingContext2D,
  rect: RegionRect,
  size: AnnotationSize,
  source: AnnotationSource,
): void {
  const { frame, ratioX, ratioY, offsetX = 0, offsetY = 0 } = source;
  const radius = BLUR_RADIUS[size] * ratioX;
  const margin = Math.ceil(radius * 3);
  const x = (rect.x - offsetX) * ratioX;
  const y = (rect.y - offsetY) * ratioY;
  const left = Math.floor(x) - margin;
  const top = Math.floor(y) - margin;
  const right = Math.ceil(x + rect.width * ratioX) + margin;
  const bottom = Math.ceil(y + rect.height * ratioY) + margin;
  const blurred = scratchCanvas(right - left, bottom - top, source.profiledPreview);
  if (!blurred) return;
  const columns = paddedAxis(left, right, 'naturalWidth' in frame ? frame.naturalWidth : frame.width);
  const rows = paddedAxis(top, bottom, 'naturalHeight' in frame ? frame.naturalHeight : frame.height);
  blurred.imageSmoothingEnabled = false;
  for (const [sx, sw, dx, dw] of columns) {
    for (const [sy, sh, dy, dh] of rows) {
      blurred.drawImage(frame, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }
  blurred.globalCompositeOperation = 'copy';
  blurred.filter = `blur(${radius}px)`;
  blurred.drawImage(blurred.canvas, 0, 0);
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();
  ctx.drawImage(blurred.canvas, x - left, y - top, rect.width * ratioX, rect.height * ratioY,
    rect.x, rect.y, rect.width, rect.height);
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  from: RegionPoint,
  to: RegionPoint,
  width: number,
): void {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const head = Math.min(length, width * 3 + 10);
  const spread = Math.PI / 7;
  const base = { x: to.x - Math.cos(angle) * head * 0.8, y: to.y - Math.sin(angle) * head * 0.8 };
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(base.x, base.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - Math.cos(angle - spread) * head, to.y - Math.sin(angle - spread) * head);
  ctx.lineTo(to.x - Math.cos(angle + spread) * head, to.y - Math.sin(angle + spread) * head);
  ctx.closePath();
  ctx.fill();
}

const strokePaths = new WeakMap<readonly RegionPoint[], Path2D>();

function drawStroke(ctx: CanvasRenderingContext2D, points: readonly RegionPoint[]): void {
  if (points.length === 0) return;
  let path = strokePaths.get(points);
  if (!path) {
    path = new Path2D();
    path.moveTo(points[0].x, points[0].y);
    if (points.length === 1) path.lineTo(points[0].x + 0.01, points[0].y);
    for (let i = 1; i < points.length - 1; i++) {
      const mid = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 };
      path.quadraticCurveTo(points[i].x, points[i].y, mid.x, mid.y);
    }
    if (points.length > 1) {
      const last = points[points.length - 1];
      path.lineTo(last.x, last.y);
    }
    strokePaths.set(points, path);
  }
  ctx.stroke(path);
}

export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  annotation: Annotation,
  source: AnnotationSource,
): void {
  ctx.save();
  ctx.strokeStyle = SCREENSHOT_INK[annotation.color];
  ctx.fillStyle = SCREENSHOT_INK[annotation.color];
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const width = STROKE_WIDTH[annotation.size];
  ctx.lineWidth = width;
  switch (annotation.kind) {
    case 'rect': {
      const r = shapeRect(annotation.from, annotation.to);
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      break;
    }
    case 'ellipse': {
      const r = shapeRect(annotation.from, annotation.to);
      ctx.beginPath();
      ctx.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'line':
      ctx.beginPath();
      ctx.moveTo(annotation.from.x, annotation.from.y);
      ctx.lineTo(annotation.to.x, annotation.to.y);
      ctx.stroke();
      break;
    case 'arrow':
      drawArrow(ctx, annotation.from, annotation.to, width);
      break;
    case 'pen':
      drawStroke(ctx, annotation.points);
      break;
    case 'marker':
      ctx.globalAlpha = 0.4;
      ctx.lineCap = 'square';
      ctx.lineWidth = MARKER_WIDTH[annotation.size];
      drawStroke(ctx, annotation.points);
      break;
    case 'mosaic':
    case 'blur': {
      const bounds = maskBounds(ctx, shapeRect(annotation.from, annotation.to), source);
      if (!bounds) break;
      if (annotation.kind === 'blur') drawBlur(ctx, bounds, annotation.size, source);
      else drawMosaic(ctx, bounds, annotation.size, source);
      break;
    }
    case 'text': {
      ctx.font = textFont(annotation.size);
      ctx.textBaseline = 'top';
      const lineHeight = TEXT_SIZE[annotation.size] * TEXT_LINE_HEIGHT;
      annotation.text.split('\n').forEach((line, index) => {
        ctx.fillText(line, annotation.at.x, annotation.at.y + index * lineHeight);
      });
      break;
    }
    case 'step': {
      const radius = STEP_RADIUS[annotation.size];
      ctx.beginPath();
      ctx.arc(annotation.at.x, annotation.at.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = stepTextColor(annotation.color);
      ctx.font = `600 ${Math.round(radius * 1.15)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(annotation.number), annotation.at.x, annotation.at.y + radius * 0.05);
      break;
    }
  }
  ctx.restore();
}

export function drawAnnotations(
  ctx: CanvasRenderingContext2D,
  annotations: readonly Annotation[],
  source: AnnotationSource,
): void {
  for (const annotation of annotations) drawAnnotation(ctx, annotation, source);
}

let measureContext: CanvasRenderingContext2D | null = null;

export function textBounds(annotation: TextAnnotation): RegionRect {
  measureContext ??= document.createElement('canvas').getContext('2d');
  const lines = annotation.text.split('\n');
  const lineHeight = TEXT_SIZE[annotation.size] * TEXT_LINE_HEIGHT;
  let width = 0;
  if (measureContext) {
    measureContext.font = textFont(annotation.size);
    for (const line of lines) width = Math.max(width, measureContext.measureText(line).width);
  }
  return { x: annotation.at.x, y: annotation.at.y, width, height: lines.length * lineHeight };
}

export function annotationBounds(annotation: Annotation): RegionRect {
  switch (annotation.kind) {
    case 'text':
      return textBounds(annotation);
    case 'step': {
      const r = STEP_RADIUS[annotation.size];
      return { x: annotation.at.x - r, y: annotation.at.y - r, width: r * 2, height: r * 2 };
    }
    case 'pen':
    case 'marker': {
      const xs = annotation.points.map((p) => p.x);
      const ys = annotation.points.map((p) => p.y);
      const pad = (annotation.kind === 'marker' ? MARKER_WIDTH : STROKE_WIDTH)[annotation.size] / 2;
      const x = Math.min(...xs) - pad;
      const y = Math.min(...ys) - pad;
      return { x, y, width: Math.max(...xs) + pad - x, height: Math.max(...ys) + pad - y };
    }
    default:
      return shapeRect(annotation.from, annotation.to);
  }
}

function distanceToSegment(p: RegionPoint, a: RegionPoint, b: RegionPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const inside = (r: RegionRect, p: RegionPoint, pad = 0) =>
  p.x >= r.x - pad && p.x <= r.x + r.width + pad && p.y >= r.y - pad && p.y <= r.y + r.height + pad;

export function hitAnnotation(annotation: Annotation, point: RegionPoint): boolean {
  const tolerance = 6;
  switch (annotation.kind) {
    case 'rect': {
      const r = shapeRect(annotation.from, annotation.to);
      return inside(r, point, tolerance) && !inside(
        { x: r.x + tolerance, y: r.y + tolerance, width: r.width - tolerance * 2, height: r.height - tolerance * 2 },
        point,
      );
    }
    case 'ellipse': {
      const r = shapeRect(annotation.from, annotation.to);
      const rx = r.width / 2;
      const ry = r.height / 2;
      if (rx < 1 || ry < 1) return inside(r, point, tolerance);
      const nx = (point.x - (r.x + rx)) / rx;
      const ny = (point.y - (r.y + ry)) / ry;
      const distance = Math.abs(Math.hypot(nx, ny) - 1) * Math.min(rx, ry);
      return distance <= tolerance;
    }
    case 'line':
    case 'arrow':
      return distanceToSegment(point, annotation.from, annotation.to) <= tolerance + STROKE_WIDTH[annotation.size];
    case 'pen':
    case 'marker': {
      const width = (annotation.kind === 'marker' ? MARKER_WIDTH : STROKE_WIDTH)[annotation.size];
      const pts = annotation.points;
      if (pts.length === 1) return Math.hypot(point.x - pts[0].x, point.y - pts[0].y) <= tolerance + width;
      for (let i = 1; i < pts.length; i++) {
        if (distanceToSegment(point, pts[i - 1], pts[i]) <= tolerance + width / 2) return true;
      }
      return false;
    }
    default:
      return inside(annotationBounds(annotation), point, 2);
  }
}

export function annotationAt(
  annotations: readonly Annotation[],
  point: RegionPoint,
): Annotation | null {
  for (let i = annotations.length - 1; i >= 0; i--) {
    if (hitAnnotation(annotations[i], point)) return annotations[i];
  }
  return null;
}

const shift = (p: RegionPoint, dx: number, dy: number) => ({ x: p.x + dx, y: p.y + dy });

export function moveAnnotation(annotation: Annotation, dx: number, dy: number): Annotation {
  switch (annotation.kind) {
    case 'pen':
    case 'marker':
      return { ...annotation, points: annotation.points.map((p) => shift(p, dx, dy)) };
    case 'text':
    case 'step':
      return { ...annotation, at: shift(annotation.at, dx, dy) };
    default:
      return { ...annotation, from: shift(annotation.from, dx, dy), to: shift(annotation.to, dx, dy) };
  }
}

export function isMeaningfulAnnotation(annotation: Annotation): boolean {
  switch (annotation.kind) {
    case 'pen':
    case 'marker':
      return annotation.points.length > 0;
    case 'text':
      return annotation.text.trim().length > 0;
    case 'step':
      return true;
    default:
      return Math.hypot(annotation.to.x - annotation.from.x, annotation.to.y - annotation.from.y) >= 3;
  }
}

export function constrainShape(
  kind: ShapeAnnotation['kind'],
  from: RegionPoint,
  to: RegionPoint,
): RegionPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (kind === 'line' || kind === 'arrow') {
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const length = Math.hypot(dx, dy);
    return { x: from.x + Math.cos(angle) * length, y: from.y + Math.sin(angle) * length };
  }
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: from.x + Math.sign(dx || 1) * side, y: from.y + Math.sign(dy || 1) * side };
}

export function nextStepNumber(annotations: readonly Annotation[]): number {
  let max = 0;
  for (const annotation of annotations) {
    if (annotation.kind === 'step') max = Math.max(max, annotation.number);
  }
  return max + 1;
}
