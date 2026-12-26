import { SCREENSHOT_INK } from '@/features/region-screenshot/screenshotColors';

export const WIDTH = 1600;
export const HEIGHT = 1000;
export const FONT = 'system-ui, sans-serif';

export type Point = { x: number; y: number };
export type Stroke = { kind: 'stroke'; points: Point[]; color: string; size: number };
export type TextMark = { kind: 'text'; at: Point; text: string; color: string; size: number; width: number; scaleX: number };
export type ShapeMark = {
  kind: 'shape';
  shape: 'rect' | 'circle' | 'diamond';
  from: Point;
  to: Point;
  size: number;
  color: string;
};
export type Mark = Stroke | TextMark | ShapeMark;
export const MIN_FONT_SIZE = 20;
export const MAX_FONT_SIZE = 100;

export const TEXT_LINE_HEIGHT = 1.3;
const INSET = 40;
const MIN_WIDTH = 64;
type TextStyle = Omit<TextMark, 'width' | 'scaleX'> & { scaleX?: number };

function naturalWidth(ctx: CanvasRenderingContext2D, text: string, size: number) {
  ctx.font = `${size}px ${FONT}`;
  return Math.max(size * 2.5, ctx.measureText(text).width + size * 0.2);
}

export function layoutText(ctx: CanvasRenderingContext2D, label: TextStyle): TextMark {
  const size = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(label.size)));
  const natural = naturalWidth(ctx, label.text, size);
  const width = Math.max(MIN_WIDTH, Math.min(WIDTH - 2 * INSET, natural * (label.scaleX ?? 1)));
  const margin = size * TEXT_LINE_HEIGHT / 2 + INSET;
  const at = {
    x: Math.max(INSET, Math.min(WIDTH - INSET - width, label.at.x)),
    y: Math.max(margin, Math.min(HEIGHT - margin, label.at.y)),
  };
  return { ...label, at, size, width, scaleX: width / natural };
}

export const textHandles = {
  nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0],
  se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0],
} as const;
export type TextHandle = keyof typeof textHandles;

export function resizeText(ctx: CanvasRenderingContext2D, initial: TextMark, handle: TextHandle, delta: Point): TextMark {
  const [x, y] = textHandles[handle];
  const { width, size, at } = initial;
  const height = size * TEXT_LINE_HEIGHT;
  const maxWidth = x < 0 ? at.x + width - INSET : WIDTH - INSET - at.x;
  const maxHeight = (y < 0 ? at.y : HEIGHT - at.y) + height / 2 - INSET;
  let nextWidth = width;
  let nextSize = size;
  if (x && y) {
    const factor = 1 + (x * delta.x * width + y * delta.y * height) / (width ** 2 + height ** 2);
    const min = Math.max(MIN_FONT_SIZE, Math.ceil(size * MIN_WIDTH / width));
    const max = Math.min(MAX_FONT_SIZE, Math.floor(size * maxWidth / width), Math.floor(maxHeight / TEXT_LINE_HEIGHT));
    nextSize = Math.max(min, Math.min(max, Math.round(size * factor)));
    nextWidth = width * nextSize / size;
  } else if (x) {
    nextWidth = Math.max(MIN_WIDTH, Math.min(maxWidth, width + x * delta.x));
  } else {
    nextSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.floor(maxHeight / TEXT_LINE_HEIGHT),
      Math.round(size + y * delta.y / TEXT_LINE_HEIGHT)));
  }
  return {
    ...initial, size: nextSize, width: nextWidth,
    scaleX: nextWidth / naturalWidth(ctx, initial.text, nextSize),
    at: {
      x: x < 0 ? at.x + width - nextWidth : at.x,
      y: at.y + y * (nextSize - size) * TEXT_LINE_HEIGHT / 2,
    },
  };
}

export function findText(marks: Mark[], point: Point) {
  return marks.findLastIndex(mark => mark.kind === 'text'
    && point.x >= mark.at.x - 8 && point.x <= mark.at.x + mark.width
    && Math.abs(point.y - mark.at.y) <= mark.size * TEXT_LINE_HEIGHT / 2 + 8);
}

export type TextEdit = { index: number; label: TextMark };

export function applyText(marks: Mark[], edit: TextEdit | null) {
  if (!edit) return marks;
  const { index, label } = edit;
  const before = marks[index];
  if (!label.text.trim()) return before ? marks.filter((_, i) => i !== index) : marks;
  if (!before) return [...marks, label];
  if (before.kind === 'text' && before.at.x === label.at.x && before.at.y === label.at.y
    && before.size === label.size && before.width === label.width && before.text === label.text && before.color === label.color) return marks;
  return marks.map((mark, i) => i === index ? label : mark);
}

export function sketchPoint(canvas: HTMLCanvasElement, event: { clientX: number; clientY: number }): Point {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * WIDTH / rect.width,
    y: (event.clientY - rect.top) * HEIGHT / rect.height,
  };
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, start = 0) {
  const { points, size, color } = stroke;
  ctx.lineWidth = size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(points[start].x, points[start].y);
  for (let i = start; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
  ctx.stroke();
}

export function shapeBounds({ shape, from, to, size }: ShapeMark) {
  const inset = size / 2;
  const bound = (n: number, limit: number) => Math.max(inset, Math.min(limit - inset, n));
  const x = bound(from.x, WIDTH);
  const y = bound(from.y, HEIGHT);
  let dx = bound(to.x, WIDTH) - x;
  let dy = bound(to.y, HEIGHT) - y;
  if (shape === 'circle') {
    const sx = Math.sign(dx) || (x < WIDTH / 2 ? 1 : -1);
    const sy = Math.sign(dy) || (y < HEIGHT / 2 ? 1 : -1);
    const diameter = Math.min(
      Math.max(Math.abs(dx), Math.abs(dy)),
      sx > 0 ? WIDTH - inset - x : x - inset,
      sy > 0 ? HEIGHT - inset - y : y - inset,
    );
    dx = sx * diameter;
    dy = sy * diameter;
  }
  if (Math.abs(dx) < 2 || Math.abs(dy) < 2) return null;
  return { x: Math.min(x, x + dx), y: Math.min(y, y + dy), width: Math.abs(dx), height: Math.abs(dy) };
}

function drawShape(ctx: CanvasRenderingContext2D, mark: ShapeMark) {
  const bounds = shapeBounds(mark);
  if (!bounds) return;
  const { x, y, width, height } = bounds;
  const cx = x + width / 2;
  const cy = y + height / 2;
  ctx.strokeStyle = mark.color;
  ctx.lineWidth = mark.size;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  if (mark.shape === 'rect') {
    ctx.rect(x, y, width, height);
  } else if (mark.shape === 'circle') {
    ctx.arc(cx, cy, width / 2, 0, 2 * Math.PI);
  } else {
    ctx.moveTo(cx, y);
    ctx.lineTo(x + width, cy);
    ctx.lineTo(cx, y + height);
    ctx.lineTo(x, cy);
    ctx.closePath();
  }
  ctx.stroke();
}

export function renderSketch(ctx: CanvasRenderingContext2D, marks: Mark[]) {
  ctx.fillStyle = SCREENSHOT_INK.white;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  for (const mark of marks) {
    if (mark.kind === 'shape') {
      drawShape(ctx, mark);
      continue;
    }
    if (mark.kind === 'stroke') {
      drawStroke(ctx, mark);
      continue;
    }
    ctx.fillStyle = mark.color;
    ctx.font = `${mark.size}px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.save();
    ctx.translate(mark.at.x, mark.at.y);
    ctx.scale(mark.scaleX, 1);
    ctx.fillText(mark.text, 0, 0);
    ctx.restore();
  }
}
