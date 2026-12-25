import {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_OUTLINE_WIDTH_RATIO,
  annotationRegionLabel,
  annotationStrokeToSvgPath,
  annotationStrokeWidth,
  drawAnnotationStrokes,
  mergeAnnotationRegions,
  quantizeAnnotationCoordinate,
  summarizeAnnotationRegions,
  type AnnotationRegion,
} from '@cindy/maker-shared/image-annotation';
import {
  annotationCropMark,
  annotationInkMarks,
  annotationMarkKind,
  fitAnnotationCrop,
  isPlainAnnotationMark,
  type AnnotationBox,
  type AnnotationMark,
  type AnnotationMarkInk,
  type AnnotationMarkKind,
  type AnnotationMarkSize,
} from '@cindy/maker-shared/image-annotation-marks';
import { SCREENSHOT_INK, SCREENSHOT_OVERLAY } from '@/features/region-screenshot/screenshotColors';

export interface ImageSize {
  width: number;
  height: number;
}

export interface PixelPoint {
  x: number;
  y: number;
}

export type AnnotationPrimitive =
  | {
      type: 'path';
      d: string;
      fill?: string;
      fillOpacity?: number;
      stroke?: string;
      strokeWidth?: number;
    }
  | {
      type: 'text';
      lines: ReadonlyArray<{ text: string; x: number; y: number }>;
      fontSize: number;
      fontWeight: number;
      anchor: 'start' | 'middle';
      fill: string;
      stroke?: string;
      strokeWidth?: number;
    };

export interface AnnotationPaint {
  outline: AnnotationPrimitive[];
  ink: AnnotationPrimitive[];
}

export const ANNOTATION_FONT_FAMILY = 'Inter, "HarmonyOS Sans SC", system-ui, sans-serif';
export const ANNOTATION_TEXT_WEIGHT = 500;
export const ANNOTATION_TEXT_LINE_HEIGHT = 1.25;
export const ANNOTATION_CROP_SHADE = SCREENSHOT_OVERLAY.shade;

const STROKE_SCALE = [0.5, 1, 1.5] as const;
const TEXT_SIZE = [16, 22, 30] as const;
const STEP_RADIUS = [11, 14, 18] as const;
const STEP_FONT_WEIGHT = 600;
const FILL_OPACITY = 0.22;
const GLYPH_LONG_EDGE_DIVISOR = 1100;
const GLYPH_SHORT_EDGE_DIVISOR = 440;
const TEXT_HALO_RATIO = 0.24;
const DARK_HALO_INKS: ReadonlySet<AnnotationMarkInk> = new Set(['white', 'yellow']);

export function toPixel(point: PixelPoint, size: ImageSize): PixelPoint {
  return { x: point.x * size.width, y: point.y * size.height };
}

export function fromPixel(point: PixelPoint, size: ImageSize): PixelPoint {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return {
    x: quantizeAnnotationCoordinate(clamp(point.x / size.width)),
    y: quantizeAnnotationCoordinate(clamp(point.y / size.height)),
  };
}

function inkOf(mark: AnnotationMark): AnnotationMarkInk {
  return mark.ink ?? 'red';
}

function haloOf(ink: AnnotationMarkInk): string {
  return DARK_HALO_INKS.has(ink) ? SCREENSHOT_OVERLAY.edgeOuter : ANNOTATION_OUTLINE_COLOR;
}

export function markStrokeWidth(
  sizeLevel: AnnotationMarkSize | undefined,
  size: ImageSize,
): number {
  return annotationStrokeWidth(size.width, size.height) * STROKE_SCALE[sizeLevel ?? 1];
}

function glyphUnit(size: ImageSize): number {
  const longEdge = Math.max(size.width, size.height);
  const shortEdge = Math.min(size.width, size.height);
  return Math.max(
    annotationStrokeWidth(size.width, size.height) / 4,
    Math.min(longEdge / GLYPH_LONG_EDGE_DIVISOR, shortEdge / GLYPH_SHORT_EDGE_DIVISOR),
  );
}

export function markFontSize(sizeLevel: AnnotationMarkSize | undefined, size: ImageSize): number {
  return TEXT_SIZE[sizeLevel ?? 1] * glyphUnit(size);
}

function stepRadius(sizeLevel: AnnotationMarkSize | undefined, size: ImageSize): number {
  return STEP_RADIUS[sizeLevel ?? 1] * glyphUnit(size);
}

const MEASURE_FONT_PX = 100;
const FALLBACK_ASCENT = 0.97;
const FALLBACK_DESCENT = 0.24;
const WIDE_GLYPH =
  /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

let measureContext: CanvasRenderingContext2D | null | undefined;
const textWidths = new Map<string, number>();

function measuringContext(): CanvasRenderingContext2D | null {
  if (measureContext === undefined) {
    measureContext = document.createElement('canvas').getContext('2d');
  }
  if (typeof measureContext?.measureText !== 'function') return null;
  measureContext.font = `${ANNOTATION_TEXT_WEIGHT} ${MEASURE_FONT_PX}px ${ANNOTATION_FONT_FAMILY}`;
  measureContext.textRendering = 'geometricPrecision';
  return measureContext;
}

function relativeTextWidth(text: string): number {
  if (!text) return 0;
  const cached = textWidths.get(text);
  if (cached !== undefined) return cached;
  const context = measuringContext();
  const width = context
    ? context.measureText(text).width / MEASURE_FONT_PX
    : Array.from(text).reduce((sum, char) => sum + (WIDE_GLYPH.test(char) ? 1 : 0.56), 0);
  if (textWidths.size > 4000) textWidths.clear();
  textWidths.set(text, width);
  return width;
}

function relativeBaseline(): number {
  const metrics = measuringContext()?.measureText('M');
  const ascent = metrics?.fontBoundingBoxAscent;
  const descent = metrics?.fontBoundingBoxDescent;
  const known = typeof ascent === 'number' && typeof descent === 'number' && ascent > 0;
  const up = known ? ascent / MEASURE_FONT_PX : FALLBACK_ASCENT;
  const down = known ? descent / MEASURE_FONT_PX : FALLBACK_DESCENT;
  return (ANNOTATION_TEXT_LINE_HEIGHT - (up + down)) / 2 + up;
}

const NO_LINE_START = /[、。，．：；！？）」』】〉》”’…,.:;!?)\]}%]/;
const NO_LINE_END = /[（「『【〈《“‘([{]/;

function canBreakBetween(previous: string, next: string): boolean {
  if (/\s/.test(next)) return false;
  if (/\s/.test(previous)) return true;
  if (NO_LINE_START.test(next) || NO_LINE_END.test(previous)) return false;
  return WIDE_GLYPH.test(previous) || WIDE_GLYPH.test(next);
}

function wrapLine(line: string, limit: number): string[] {
  if (relativeTextWidth(line) <= limit) return [line];
  const chars = Array.from(line);
  const wrapped: string[] = [];
  let start = 0;
  let breakAt = -1;
  for (let i = 1; i <= chars.length; i++) {
    const candidate = chars.slice(start, i).join('').trimEnd();
    if (relativeTextWidth(candidate) > limit && i - start > 1) {
      const end = breakAt > start ? breakAt : i - 1;
      wrapped.push(chars.slice(start, end).join('').trimEnd());
      start = end;
      breakAt = -1;
      i = start;
      continue;
    }
    if (i < chars.length && canBreakBetween(chars[i - 1]!, chars[i]!)) breakAt = i;
  }
  wrapped.push(chars.slice(start).join(''));
  return wrapped;
}

export interface TextLayout {
  lines: string[];
  box: AnnotationBox;
  fontSize: number;
  maxWidth: number;
}

function textEdgePadding(fontSize: number): number {
  return fontSize * 0.2;
}

export function layoutText(mark: AnnotationMark, size: ImageSize): TextLayout {
  const fontSize = markFontSize(mark.size, size);
  const at = toPixel(mark.points[0]!, size);
  const tolerance = size.width * 0.0002;
  const maxWidth = Math.max(
    fontSize * 2,
    size.width - at.x - textEdgePadding(fontSize) + tolerance,
  );
  const lines = (mark.text ?? '')
    .split('\n')
    .flatMap((line) => wrapLine(line, maxWidth / fontSize));
  const width = Math.max(0, ...lines.map(relativeTextWidth)) * fontSize;
  const height = lines.length * fontSize * ANNOTATION_TEXT_LINE_HEIGHT;
  return { lines, fontSize, maxWidth, box: { x: at.x, y: at.y, width, height } };
}

export function placeText(mark: AnnotationMark, size: ImageSize): AnnotationMark {
  const fontSize = markFontSize(mark.size, size);
  const padding = textEdgePadding(fontSize);
  const at = toPixel(mark.points[0]!, size);
  const wanted = Math.max(0, ...(mark.text ?? '').split('\n').map(relativeTextWidth)) * fontSize;
  const x = Math.max(
    Math.min(padding, size.width / 2),
    Math.min(at.x, size.width - padding - Math.min(wanted, size.width)),
  );
  const moved: AnnotationMark = { ...mark, points: [fromPixel({ x, y: at.y }, size)] };
  const { height } = layoutText(moved, size).box;
  const y = Math.max(0, Math.min(at.y, size.height - height));
  return { ...mark, points: [fromPixel({ x, y }, size)] };
}

function pointsBox(points: readonly PixelPoint[]): AnnotationBox {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function markBounds(mark: AnnotationMark, size: ImageSize): AnnotationBox {
  const kind = annotationMarkKind(mark);
  if (kind === 'text') return layoutText(mark, size).box;
  if (kind === 'step') {
    const radius = stepRadius(mark.size, size);
    const at = toPixel(mark.points[0]!, size);
    return { x: at.x - radius, y: at.y - radius, width: radius * 2, height: radius * 2 };
  }
  return pointsBox(mark.points.map((point) => toPixel(point, size)));
}

const px = (value: number) => value.toFixed(1);

function polylinePath(points: readonly PixelPoint[], closed: boolean): string {
  const [first, ...rest] = points;
  if (!first) return '';
  return `M ${px(first.x)} ${px(first.y)} ${rest
    .map((point) => `L ${px(point.x)} ${px(point.y)}`)
    .join(' ')}${closed ? ' Z' : ''}`;
}

function boxPath(box: AnnotationBox): string {
  return `M ${px(box.x)} ${px(box.y)} H ${px(box.x + box.width)} V ${px(box.y + box.height)} H ${px(box.x)} Z`;
}

function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  const arc = `A ${px(rx)} ${px(ry)} 0 1 0`;
  return `M ${px(cx - rx)} ${px(cy)} ${arc} ${px(cx + rx)} ${px(cy)} ${arc} ${px(cx - rx)} ${px(cy)} Z`;
}

function arrowParts(from: PixelPoint, to: PixelPoint, width: number, unit: number) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const head = Math.min(length, width * 3 + unit * 10);
  const spread = Math.PI / 7;
  const along = (distance: number, turn = 0) => ({
    x: to.x - Math.cos(angle + turn) * distance,
    y: to.y - Math.sin(angle + turn) * distance,
  });
  return {
    shaft: polylinePath([from, along(head * 0.8)], false),
    head: polylinePath([to, along(head, -spread), along(head, spread)], true),
  };
}

function buildPaint(mark: AnnotationMark, size: ImageSize): AnnotationPaint {
  const kind = annotationMarkKind(mark);
  const ink = inkOf(mark);
  const color = SCREENSHOT_INK[ink];
  const halo = haloOf(ink);
  const width = markStrokeWidth(mark.size, size);
  const haloWidth = Math.round(width * ANNOTATION_OUTLINE_WIDTH_RATIO);
  const points = mark.points.map((point) => toPixel(point, size));
  const line = (d: string, fill?: boolean): AnnotationPaint => ({
    outline: [{ type: 'path', d, stroke: halo, strokeWidth: haloWidth }],
    ink: [
      ...(fill ? [{ type: 'path' as const, d, fill: color, fillOpacity: FILL_OPACITY }] : []),
      { type: 'path', d, stroke: color, strokeWidth: width },
    ],
  });
  switch (kind) {
    case 'crop':
      return { outline: [], ink: [] };
    case 'rect':
      return line(boxPath(pointsBox(points)), mark.filled);
    case 'ellipse': {
      const box = pointsBox(points);
      const rx = box.width / 2;
      const ry = box.height / 2;
      return line(ellipsePath(box.x + rx, box.y + ry, rx, ry), mark.filled);
    }
    case 'polygon':
      return line(polylinePath(points, true), mark.filled);
    case 'arrow': {
      const { shaft, head } = arrowParts(
        points[0]!,
        points[1]!,
        width,
        annotationStrokeWidth(size.width, size.height) / 4,
      );
      return {
        outline: [
          { type: 'path', d: shaft, stroke: halo, strokeWidth: haloWidth },
          { type: 'path', d: head, fill: halo, stroke: halo, strokeWidth: haloWidth - width },
        ],
        ink: [
          { type: 'path', d: shaft, stroke: color, strokeWidth: width },
          { type: 'path', d: head, fill: color },
        ],
      };
    }
    case 'step': {
      const radius = stepRadius(mark.size, size);
      const { x, y } = points[0]!;
      const digits = String(mark.step ?? 1);
      const fontSize = radius * (digits.length > 2 ? 0.8 : digits.length > 1 ? 1.02 : 1.2);
      return {
        outline: [{ type: 'path', d: ellipsePath(x, y, radius * 1.13, radius * 1.13), fill: halo }],
        ink: [
          { type: 'path', d: ellipsePath(x, y, radius, radius), fill: color },
          {
            type: 'text',
            lines: [{ text: digits, x, y: y + fontSize * 0.36 }],
            fontSize,
            fontWeight: STEP_FONT_WEIGHT,
            anchor: 'middle',
            fill: DARK_HALO_INKS.has(ink) ? SCREENSHOT_INK.black : SCREENSHOT_INK.white,
          },
        ],
      };
    }
    case 'text': {
      const { lines, fontSize, box } = layoutText(mark, size);
      const baseline = relativeBaseline() * fontSize;
      const textHalo = DARK_HALO_INKS.has(ink)
        ? SCREENSHOT_OVERLAY.backdrop
        : ANNOTATION_OUTLINE_COLOR;
      const text = {
        type: 'text' as const,
        lines: lines.map((value, index) => ({
          text: value,
          x: box.x,
          y: box.y + baseline + index * fontSize * ANNOTATION_TEXT_LINE_HEIGHT,
        })),
        fontSize,
        fontWeight: ANNOTATION_TEXT_WEIGHT,
        anchor: 'start' as const,
      };
      return {
        outline: [
          { ...text, fill: textHalo, stroke: textHalo, strokeWidth: fontSize * TEXT_HALO_RATIO },
        ],
        ink: [{ ...text, fill: color }],
      };
    }
    default:
      return line(annotationStrokeToSvgPath(mark, size.width, size.height));
  }
}

const paintCache = new WeakMap<
  AnnotationMark,
  { width: number; height: number; paint: AnnotationPaint }
>();

export function annotationPaint(mark: AnnotationMark, size: ImageSize): AnnotationPaint {
  const cached = paintCache.get(mark);
  if (cached && cached.width === size.width && cached.height === size.height) return cached.paint;
  const paint = buildPaint(mark, size);
  paintCache.set(mark, { ...size, paint });
  return paint;
}

function drawPrimitive(context: CanvasRenderingContext2D, primitive: AnnotationPrimitive): void {
  if (primitive.type === 'path') {
    const path = new Path2D(primitive.d);
    if (primitive.fill) {
      context.globalAlpha = primitive.fillOpacity ?? 1;
      context.fillStyle = primitive.fill;
      context.fill(path);
      context.globalAlpha = 1;
    }
    if (primitive.stroke) {
      context.strokeStyle = primitive.stroke;
      context.lineWidth = primitive.strokeWidth ?? 1;
      context.stroke(path);
    }
    return;
  }
  context.font = `${primitive.fontWeight} ${primitive.fontSize}px ${ANNOTATION_FONT_FAMILY}`;
  context.textAlign = primitive.anchor === 'middle' ? 'center' : 'left';
  context.textBaseline = 'alphabetic';
  context.textRendering = 'geometricPrecision';
  for (const line of primitive.lines) {
    if (primitive.stroke) {
      context.strokeStyle = primitive.stroke;
      context.lineWidth = primitive.strokeWidth ?? 1;
      context.strokeText(line.text, line.x, line.y);
    }
    context.fillStyle = primitive.fill;
    context.fillText(line.text, line.x, line.y);
  }
}

export function drawAnnotationMarks(
  context: CanvasRenderingContext2D,
  marks: readonly AnnotationMark[],
  size: ImageSize,
): void {
  const inkMarks = annotationInkMarks(marks);
  if (inkMarks.every(isPlainAnnotationMark)) {
    drawAnnotationStrokes(context, inkMarks, size.width, size.height);
    return;
  }
  const paints = inkMarks.map((mark) => annotationPaint(mark, size));
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const paint of paints)
    for (const primitive of paint.outline) drawPrimitive(context, primitive);
  for (const paint of paints) for (const primitive of paint.ink) drawPrimitive(context, primitive);
}

export function cropBox(
  marks: readonly AnnotationMark[] | undefined,
  size: ImageSize,
): AnnotationBox | null {
  const crop = annotationCropMark(marks);
  if (!crop || crop.points.length < 2 || annotationInkMarks(marks).length === 0) return null;
  if (size.width < 1 || size.height < 1) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of crop.points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    minX = Math.min(minX, point.x * size.width);
    minY = Math.min(minY, point.y * size.height);
    maxX = Math.max(maxX, point.x * size.width);
    maxY = Math.max(maxY, point.y * size.height);
  }
  if (
    Math.min(size.width, maxX) <= Math.max(0, minX) ||
    Math.min(size.height, maxY) <= Math.max(0, minY)
  ) {
    return null;
  }
  const x = Math.max(0, Math.floor(minX));
  const y = Math.max(0, Math.floor(minY));
  const width = Math.min(size.width, Math.ceil(maxX)) - x;
  const height = Math.min(size.height, Math.ceil(maxY)) - y;
  if (width < 1 || height < 1 || (width >= size.width && height >= size.height)) return null;
  return { x, y, width, height };
}

export function cropShadePath(box: AnnotationBox, size: ImageSize): string {
  return `M 0 0 H ${size.width} V ${size.height} H 0 Z ${boxPath(box)}`;
}

export function fittedCropPoints(
  marks: readonly AnnotationMark[],
  size: ImageSize,
): [PixelPoint, PixelPoint] | null {
  const box = fitAnnotationCrop(
    annotationInkMarks(marks).map((mark) => markBounds(mark, size)),
    size.width,
    size.height,
  );
  if (!box) return null;
  return [
    fromPixel({ x: box.x, y: box.y }, size),
    fromPixel({ x: box.x + box.width, y: box.y + box.height }, size),
  ];
}

export function refitCrop(marks: readonly AnnotationMark[], size: ImageSize): AnnotationMark[] {
  const ink = annotationInkMarks(marks);
  const crop = annotationCropMark(marks);
  if (ink.length === 0) return [];
  if (!crop) return ink;
  if (!crop.fitted) return [...ink, crop];
  const points = fittedCropPoints(ink, size);
  return points ? [...ink, { ...crop, points }] : ink;
}

function regionLabels(mark: AnnotationMark): string[] | undefined {
  const label =
    mark.kind === 'step'
      ? String(mark.step)
      : mark.kind === 'text'
        ? annotationRegionLabel(mark.text ?? '')
        : '';
  return label ? [label] : undefined;
}

export function annotationRegionsFor(
  marks: readonly AnnotationMark[],
  size: ImageSize,
  crop: AnnotationBox | null,
): AnnotationRegion[] {
  const ink = annotationInkMarks(marks);
  if (!crop && ink.every(isPlainAnnotationMark)) return summarizeAnnotationRegions(ink);
  const frame = crop ?? { x: 0, y: 0, width: size.width, height: size.height };
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return mergeAnnotationRegions(
    ink.flatMap((mark) => {
      const box = markBounds(mark, size);
      if (
        box.x > frame.x + frame.width ||
        box.y > frame.y + frame.height ||
        box.x + box.width < frame.x ||
        box.y + box.height < frame.y
      ) {
        return [];
      }
      const labels = regionLabels(mark);
      return [
        {
          x0: clamp((box.x - frame.x) / frame.width),
          y0: clamp((box.y - frame.y) / frame.height),
          x1: clamp((box.x + box.width - frame.x) / frame.width),
          y1: clamp((box.y + box.height - frame.y) / frame.height),
          ...(labels ? { labels } : {}),
        },
      ];
    }),
  );
}

export function cropRegion(crop: AnnotationBox, size: ImageSize): AnnotationRegion {
  const from = fromPixel(crop, size);
  const to = fromPixel({ x: crop.x + crop.width, y: crop.y + crop.height }, size);
  return { x0: from.x, y0: from.y, x1: to.x, y1: to.y };
}

export async function loadAnnotationFonts(marks: readonly AnnotationMark[]): Promise<void> {
  if (!marks.some((mark) => mark.kind === 'text' || mark.kind === 'step')) return;
  if (typeof document.fonts?.load !== 'function') return;
  const sample = marks.map((mark) => mark.text ?? '').join('') || '0123456789';
  await Promise.all(
    [ANNOTATION_TEXT_WEIGHT, STEP_FONT_WEIGHT].map((weight) =>
      document.fonts.load(`${weight} ${MEASURE_FONT_PX}px ${ANNOTATION_FONT_FAMILY}`, sample),
    ),
  ).catch(() => undefined);
}

function distanceToSegment(point: PixelPoint, a: PixelPoint, b: PixelPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function insideBox(box: AnnotationBox, point: PixelPoint, padding = 0): boolean {
  return (
    point.x >= box.x - padding &&
    point.x <= box.x + box.width + padding &&
    point.y >= box.y - padding &&
    point.y <= box.y + box.height + padding
  );
}

function insidePolygon(points: readonly PixelPoint[], point: PixelPoint): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i]!;
    const b = points[j]!;
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside;
    }
  }
  return inside;
}

export function hitMark(
  mark: AnnotationMark,
  size: ImageSize,
  point: PixelPoint,
  tolerance: number,
  includeInterior: boolean,
): boolean {
  const kind = annotationMarkKind(mark);
  const reach = tolerance + markStrokeWidth(mark.size, size) / 2;
  const points = mark.points.map((item) => toPixel(item, size));
  switch (kind) {
    case 'crop':
      return false;
    case 'text':
      return insideBox(markBounds(mark, size), point, tolerance / 2);
    case 'step':
      return (
        Math.hypot(point.x - points[0]!.x, point.y - points[0]!.y) <=
        stepRadius(mark.size, size) + tolerance / 2
      );
    case 'rect': {
      const box = pointsBox(points);
      if (!insideBox(box, point, reach)) return false;
      if (includeInterior && mark.filled) return true;
      return !(
        point.x > box.x + reach &&
        point.x < box.x + box.width - reach &&
        point.y > box.y + reach &&
        point.y < box.y + box.height - reach
      );
    }
    case 'ellipse': {
      const box = pointsBox(points);
      const rx = box.width / 2;
      const ry = box.height / 2;
      if (rx < 1 || ry < 1) return insideBox(box, point, reach);
      const radial = Math.hypot((point.x - box.x - rx) / rx, (point.y - box.y - ry) / ry);
      if (includeInterior && mark.filled && radial <= 1) return true;
      return Math.abs(radial - 1) * Math.min(rx, ry) <= reach;
    }
    default: {
      if (points.length === 1) {
        return Math.hypot(point.x - points[0]!.x, point.y - points[0]!.y) <= reach;
      }
      const closed = kind === 'polygon';
      if (closed && includeInterior && mark.filled && insidePolygon(points, point)) return true;
      const path = closed ? [...points, points[0]!] : points;
      return path.some(
        (item, index) => index > 0 && distanceToSegment(point, path[index - 1]!, item) <= reach,
      );
    }
  }
}

export interface MarkHandle {
  id: string;
  point: PixelPoint;
  cursor: string;
}

const BOX_HANDLES: ReadonlyArray<{ id: string; fx: 0 | 0.5 | 1; fy: 0 | 0.5 | 1; cursor: string }> =
  [
    { id: 'nw', fx: 0, fy: 0, cursor: 'nwse-resize' },
    { id: 'ne', fx: 1, fy: 0, cursor: 'nesw-resize' },
    { id: 'se', fx: 1, fy: 1, cursor: 'nwse-resize' },
    { id: 'sw', fx: 0, fy: 1, cursor: 'nesw-resize' },
    { id: 'n', fx: 0.5, fy: 0, cursor: 'ns-resize' },
    { id: 'e', fx: 1, fy: 0.5, cursor: 'ew-resize' },
    { id: 's', fx: 0.5, fy: 1, cursor: 'ns-resize' },
    { id: 'w', fx: 0, fy: 0.5, cursor: 'ew-resize' },
  ];

const BOX_KINDS: ReadonlySet<AnnotationMarkKind> = new Set(['rect', 'ellipse', 'crop']);
const VERTEX_KINDS: ReadonlySet<AnnotationMarkKind> = new Set(['line', 'arrow', 'polygon']);

export function markHandles(
  mark: AnnotationMark,
  size: ImageSize,
  minEdgeForMiddle: number,
): MarkHandle[] {
  const kind = annotationMarkKind(mark);
  if (VERTEX_KINDS.has(kind)) {
    return mark.points.map((point, index) => ({
      id: `p${index}`,
      point: toPixel(point, size),
      cursor: 'move',
    }));
  }
  if (!BOX_KINDS.has(kind)) return [];
  const box = markBounds(mark, size);
  return BOX_HANDLES.filter(
    (handle) =>
      (handle.fx !== 0.5 || box.width >= minEdgeForMiddle) &&
      (handle.fy !== 0.5 || box.height >= minEdgeForMiddle),
  ).map((handle) => ({
    id: handle.id,
    point: { x: box.x + box.width * handle.fx, y: box.y + box.height * handle.fy },
    cursor: handle.cursor,
  }));
}

export function constrainEnd(
  kind: AnnotationMarkKind,
  from: PixelPoint,
  to: PixelPoint,
  size: ImageSize,
): PixelPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let direction: PixelPoint;
  let distance: number;
  if (BOX_KINDS.has(kind)) {
    direction = { x: dx < 0 ? -1 : 1, y: dy < 0 ? -1 : 1 };
    distance = Math.max(Math.abs(dx), Math.abs(dy));
  } else {
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    direction = { x: Math.cos(angle), y: Math.sin(angle) };
    if (Math.abs(direction.x) < 1e-9) direction.x = 0;
    if (Math.abs(direction.y) < 1e-9) direction.y = 0;
    distance = Math.max(0, dx * direction.x + dy * direction.y);
  }
  const room = (start: number, step: number, limit: number) =>
    step === 0 ? Infinity : (step > 0 ? limit - start : start) / Math.abs(step);
  const reach = Math.min(
    distance,
    room(from.x, direction.x, size.width),
    room(from.y, direction.y, size.height),
  );
  return { x: from.x + direction.x * reach, y: from.y + direction.y * reach };
}

export function dragMarkHandle(
  mark: AnnotationMark,
  size: ImageSize,
  handleId: string,
  to: PixelPoint,
  constrained: boolean,
): AnnotationMark {
  const kind = annotationMarkKind(mark);
  if (handleId.startsWith('p')) {
    const index = Number(handleId.slice(1));
    const anchor = mark.points[index === 0 ? 1 : 0];
    const target =
      constrained && anchor && kind !== 'polygon'
        ? constrainEnd(kind, toPixel(anchor, size), to, size)
        : to;
    return {
      ...mark,
      points: mark.points.map((point, i) => (i === index ? fromPixel(target, size) : point)),
    };
  }
  const box = markBounds(mark, size);
  const left = handleId.includes('w');
  const right = handleId.includes('e');
  const top = handleId.includes('n');
  const bottom = handleId.includes('s');
  const anchor = { x: left ? box.x + box.width : box.x, y: top ? box.y + box.height : box.y };
  const corner = {
    x: left || right ? to.x : box.x + box.width,
    y: top || bottom ? to.y : box.y + box.height,
  };
  const end =
    constrained && (left || right) && (top || bottom)
      ? constrainEnd(kind, anchor, corner, size)
      : corner;
  const next = pointsBox([anchor, end]);
  return {
    ...mark,
    points: [
      fromPixel({ x: next.x, y: next.y }, size),
      fromPixel({ x: next.x + next.width, y: next.y + next.height }, size),
    ],
  };
}

export function moveMark(
  mark: AnnotationMark,
  size: ImageSize,
  dx: number,
  dy: number,
): AnnotationMark {
  const box = markBounds(mark, size);
  const clampShift = (shift: number, start: number, length: number, from: number, to: number) =>
    length >= to - from ? 0 : Math.min(to - start - length, Math.max(from - start, shift));
  const inset =
    annotationMarkKind(mark) === 'text' ? textEdgePadding(markFontSize(mark.size, size)) : 0;
  const x = clampShift(dx, box.x, box.width, inset, size.width - inset);
  const y = clampShift(dy, box.y, box.height, 0, size.height);
  if (x === 0 && y === 0) return mark;
  return {
    ...mark,
    points: mark.points.map((point) => {
      const pixel = toPixel(point, size);
      return fromPixel({ x: pixel.x + x, y: pixel.y + y }, size);
    }),
  };
}

export function nextStep(marks: readonly AnnotationMark[]): number {
  return Math.min(999, Math.max(0, ...marks.map((mark) => mark.step ?? 0)) + 1);
}
