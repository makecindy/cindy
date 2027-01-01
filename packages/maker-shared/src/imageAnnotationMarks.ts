import {
  sanitizeAnnotationRegions,
  type AnnotationPoint,
  type AnnotationRegion,
  type AnnotationStroke,
} from './imageAnnotation.js';

export const ANNOTATION_MARK_KINDS = [
  'pen',
  'rect',
  'ellipse',
  'polygon',
  'line',
  'arrow',
  'step',
  'text',
  'crop',
] as const;
export type AnnotationMarkKind = (typeof ANNOTATION_MARK_KINDS)[number];

export const ANNOTATION_MARK_INKS = ['red', 'yellow', 'green', 'blue', 'black', 'white'] as const;
export type AnnotationMarkInk = (typeof ANNOTATION_MARK_INKS)[number];

export type AnnotationMarkSize = 0 | 1 | 2;

export interface AnnotationMark extends AnnotationStroke {
  kind?: AnnotationMarkKind;
  ink?: AnnotationMarkInk;
  size?: AnnotationMarkSize;
  filled?: boolean;
  text?: string;
  step?: number;
  fitted?: boolean;
}

export const MAX_ANNOTATION_TEXT_LENGTH = 500;
export const MAX_ANNOTATION_STEP = 999;

const MIN_POINTS: Record<AnnotationMarkKind, number> = {
  pen: 1,
  rect: 2,
  ellipse: 2,
  polygon: 3,
  line: 2,
  arrow: 2,
  step: 1,
  text: 1,
  crop: 2,
};

export function annotationMarkKind(mark: AnnotationMark): AnnotationMarkKind {
  return mark.kind ?? 'pen';
}

export function isPlainAnnotationMark(mark: AnnotationMark): boolean {
  return (
    annotationMarkKind(mark) === 'pen' && (mark.ink ?? 'red') === 'red' && (mark.size ?? 1) === 1
  );
}

export function annotationInkMarks(marks: readonly AnnotationMark[] | undefined): AnnotationMark[] {
  return (marks ?? []).filter((mark) => mark.kind !== 'crop');
}

export function annotationCropMark(
  marks: readonly AnnotationMark[] | undefined,
): AnnotationMark | undefined {
  return marks?.find((mark) => mark.kind === 'crop');
}

export function cloneAnnotationMark(mark: AnnotationMark): AnnotationMark {
  return { ...mark, points: mark.points.map((point) => ({ x: point.x, y: point.y })) };
}

export function annotationMarksEqual(
  left: readonly AnnotationMark[] | undefined,
  right: readonly AnnotationMark[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return (
    a.length === b.length &&
    a.every((mark, index) => {
      const other = b[index]!;
      return (
        annotationMarkKind(mark) === annotationMarkKind(other) &&
        (mark.ink ?? 'red') === (other.ink ?? 'red') &&
        (mark.size ?? 1) === (other.size ?? 1) &&
        Boolean(mark.filled) === Boolean(other.filled) &&
        Boolean(mark.fitted) === Boolean(other.fitted) &&
        mark.text === other.text &&
        mark.step === other.step &&
        mark.points.length === other.points.length &&
        mark.points.every(
          (point, i) => point.x === other.points[i]!.x && point.y === other.points[i]!.y,
        )
      );
    })
  );
}

function coercePoints(raw: unknown): AnnotationPoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const points: AnnotationPoint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { x, y } = item as { x?: unknown; y?: unknown };
    if (typeof x !== 'number' || typeof y !== 'number') return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    points.push({ x, y });
  }
  return points;
}

function coerceAnnotationMark(raw: unknown): AnnotationMark | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const points = coercePoints(source.points);
  if (!points) return null;
  const kind = source.kind ?? 'pen';
  if (!ANNOTATION_MARK_KINDS.includes(kind as AnnotationMarkKind)) return null;
  const known = kind as AnnotationMarkKind;
  if (points.length < MIN_POINTS[known]) return null;
  const mark: AnnotationMark = { points };
  if (known !== 'pen') mark.kind = known;
  if (source.ink !== undefined && source.ink !== 'red') {
    if (!ANNOTATION_MARK_INKS.includes(source.ink as AnnotationMarkInk)) return null;
    mark.ink = source.ink as AnnotationMarkInk;
  }
  if (source.size === 0 || source.size === 2) mark.size = source.size;
  if (source.filled === true) mark.filled = true;
  if (source.fitted === true) mark.fitted = true;
  if (known === 'text') {
    if (typeof source.text !== 'string' || !source.text.trim()) return null;
    mark.text = source.text.slice(0, MAX_ANNOTATION_TEXT_LENGTH);
  }
  if (known === 'step') {
    const step = source.step;
    if (typeof step !== 'number' || !Number.isInteger(step)) return null;
    if (step < 1 || step > MAX_ANNOTATION_STEP) return null;
    mark.step = step;
  }
  return mark;
}

export function coerceAnnotationMarks(raw: unknown): AnnotationMark[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const marks: AnnotationMark[] = [];
  for (const item of raw) {
    const mark = coerceAnnotationMark(item);
    if (!mark) return null;
    marks.push(mark);
  }
  return marks;
}

export interface PersistedAnnotationMarks {
  annotationStrokes?: AnnotationStroke[];
  annotationMarks?: AnnotationMark[];
}

export function persistAnnotationMarks(
  marks: readonly AnnotationMark[] | undefined,
): PersistedAnnotationMarks {
  if (!marks?.length) return {};
  return marks.every(isPlainAnnotationMark)
    ? { annotationStrokes: [...marks] }
    : { annotationMarks: [...marks] };
}

export function readPersistedAnnotationMarks(record: {
  annotationStrokes?: unknown;
  annotationMarks?: unknown;
}): AnnotationMark[] | null {
  return (
    coerceAnnotationMarks(record.annotationMarks) ?? coerceAnnotationMarks(record.annotationStrokes)
  );
}

export function sanitizeAnnotationCrop(value: unknown): AnnotationRegion | undefined {
  const crop = sanitizeAnnotationRegions([value])?.[0];
  if (!crop || crop.x1 <= crop.x0 || crop.y1 <= crop.y0) return undefined;
  return { x0: crop.x0, y0: crop.y0, x1: crop.x1, y1: crop.y1 };
}

export interface AnnotationBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const CROP_PADDING_RATIO = 0.06;
const CROP_MIN_PADDING_PX = 48;
export const CROP_MIN_EDGE_PX = 320;

function fitCropAxis(from: number, to: number, padding: number, limit: number): [number, number] {
  const wanted = Math.min(limit, Math.max(CROP_MIN_EDGE_PX, to - from + padding * 2));
  const start = Math.min(Math.max(0, (from + to - wanted) / 2), limit - wanted);
  return [Math.floor(start), Math.ceil(start + wanted)];
}

export function fitAnnotationCrop(
  boxes: readonly AnnotationBox[],
  width: number,
  height: number,
): AnnotationBox | null {
  if (boxes.length === 0 || !(width > 0) || !(height > 0)) return null;
  const clampX = (value: number) => Math.min(width, Math.max(0, value));
  const clampY = (value: number) => Math.min(height, Math.max(0, value));
  const left = clampX(Math.min(...boxes.map((box) => box.x)));
  const top = clampY(Math.min(...boxes.map((box) => box.y)));
  const right = clampX(Math.max(...boxes.map((box) => box.x + box.width)));
  const bottom = clampY(Math.max(...boxes.map((box) => box.y + box.height)));
  const padding = Math.max(CROP_MIN_PADDING_PX, Math.max(width, height) * CROP_PADDING_RATIO);
  const [x0, x1] = fitCropAxis(left, right, padding, width);
  const [y0, y1] = fitCropAxis(top, bottom, padding, height);
  return { x: x0, y: y0, width: Math.min(width, x1) - x0, height: Math.min(height, y1) - y0 };
}
