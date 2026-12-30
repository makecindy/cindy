import { z } from 'zod';
import {
  moveRegion, nudgeRegion, rectFromDrag, resizeRegion,
  type CrossDisplayFrame, type RegionArrowKey, type RegionHandle, type RegionPoint, type RegionRect, type RegionSize,
} from '../../../shared/regionScreenshot';
import { composeCrossDisplayFrame, imageDataToBitmap } from './bridge';
import { ANNOTATION_COLORS, ANNOTATION_TOOLS, drawAnnotations, moveAnnotation, type Annotation } from './annotations';

export type SelectionDrag =
  | { kind: 'select'; anchor: RegionPoint; moved: boolean }
  | { kind: 'move'; start: RegionRect; origin: RegionPoint }
  | { kind: 'resize'; start: RegionRect; handle: RegionHandle };

export function outsideDisplay(rect: RegionRect, viewport: RegionSize): boolean {
  return rect.x < 0 || rect.y < 0 || rect.x + rect.width > viewport.width || rect.y + rect.height > viewport.height;
}

function relative<T extends RegionPoint>(point: T, origin: RegionPoint): T {
  return { ...point, x: point.x - origin.x, y: point.y - origin.y };
}

export function dragOnDesktop(drag: SelectionDrag, point: RegionPoint, bounds: RegionRect, square: boolean): RegionRect {
  const cursor = relative(point, bounds);
  const rect = drag.kind === 'select'
    ? rectFromDrag(relative(drag.anchor, bounds), cursor, bounds, square)
    : drag.kind === 'resize'
      ? resizeRegion(relative(drag.start, bounds), drag.handle, cursor, bounds, square)
      : moveRegion(relative(drag.start, bounds), point.x - drag.origin.x, point.y - drag.origin.y, bounds);
  return { ...rect, x: rect.x + bounds.x, y: rect.y + bounds.y };
}

export function nudgeOnDesktop(rect: RegionRect, key: RegionArrowKey, step: number, bounds: RegionRect, resize: boolean) {
  const next = nudgeRegion(relative(rect, bounds), key, step, bounds, resize);
  return { ...next, x: next.x + bounds.x, y: next.y + bounds.y };
}

export async function renderCrossSelection(tiles: CrossDisplayFrame, rect: RegionRect, annotations: Annotation[]) {
  const ctx = await composeCrossDisplayFrame(tiles);
  if (annotations.length) {
    const ratioX = tiles.width / rect.width, ratioY = tiles.height / rect.height;
    let frame = ctx.canvas;
    if (annotations.some(a => a.kind === 'mosaic' || a.kind === 'blur')) {
      frame = document.createElement('canvas');
      frame.width = tiles.width;
      frame.height = tiles.height;
      const source = frame.getContext('2d');
      if (!source) throw new Error('Screenshot mask source unavailable');
      source.drawImage(ctx.canvas, 0, 0);
    }
    ctx.setTransform(ratioX, 0, 0, ratioY, -rect.x * ratioX, -rect.y * ratioY);
    drawAnnotations(ctx, annotations, { frame, ratioX, ratioY, offsetX: rect.x, offsetY: rect.y });
  }
  return imageDataToBitmap(ctx.getImageData(0, 0, tiles.width, tiles.height));
}

const point = z.object({ x: z.number(), y: z.number() });
const style = z.object({ color: z.enum(ANNOTATION_COLORS), size: z.union([z.literal(0), z.literal(1), z.literal(2)]) });
const base = style.extend({ id: z.string() });
const annotation: z.ZodType<Annotation> = z.discriminatedUnion('kind', [
  base.extend({ kind: z.enum(['rect', 'ellipse', 'line', 'arrow', 'mosaic', 'blur']), from: point, to: point }),
  base.extend({ kind: z.enum(['pen', 'marker']), points: z.array(point).min(1) }),
  base.extend({ kind: z.literal('step'), at: point, number: z.number() }),
  base.extend({ kind: z.literal('text'), at: point, text: z.string() }),
]);
const historyChange = z.object({ keep: z.number().int().nonnegative(), append: z.array(z.array(annotation)) });
const edits = z.object({
  annotations: z.array(annotation).optional(),
  undoStack: historyChange.optional(),
  redoStack: historyChange.optional(),
  draft: annotation.nullable().optional(),
  selectedId: z.string().nullable().optional(),
  tool: z.enum(ANNOTATION_TOOLS).nullable().optional(),
  styles: z.record(z.enum(ANNOTATION_TOOLS), style).optional(),
});
const snapshot = edits.required();

export type SharedEdits = Omit<Required<z.infer<typeof edits>>, 'undoStack' | 'redoStack'> & {
  undoStack: Annotation[][];
  redoStack: Annotation[][];
};

export function selectionEdits({ annotations, draft, undoStack, redoStack, selectedId, styles, tool }: SharedEdits): SharedEdits {
  return { annotations, draft, undoStack, redoStack, selectedId, styles, tool };
}

export function readEdits(data: string, offset: RegionPoint, previous: SharedEdits | null) {
  let raw: unknown;
  try { raw = JSON.parse(data); } catch { return null; }
  const parsed = (previous ? edits : snapshot).safeParse(raw);
  if (!parsed.success) return null;
  const { undoStack, redoStack, ...rest } = parsed.data;
  const value: Partial<SharedEdits> = rest;
  const translate = (a: Annotation) => moveAnnotation(a, offset.x, offset.y);
  const list = (items: Annotation[]) => items.map(translate);
  if (value.annotations) value.annotations = list(value.annotations);
  if (value.draft) value.draft = translate(value.draft);
  for (const [key, change] of [['undoStack', undoStack], ['redoStack', redoStack]] as const) {
    if (!change) continue;
    const stack = previous?.[key] ?? [];
    if (change.keep > stack.length) return null;
    value[key] = stack.slice(0, change.keep).concat(change.append.map(list));
  }
  return value;
}

export function changedEdits(previous: SharedEdits | null, next: SharedEdits): string | null {
  const changed = Object.entries(next).filter(([key, value]) => previous?.[key as keyof SharedEdits] !== value);
  if (!changed.length) return null;
  const patch: Record<string, unknown> = Object.fromEntries(changed);
  for (const key of ['undoStack', 'redoStack'] as const) {
    if (!(key in patch)) continue;
    const stack = next[key];
    let keep = 0;
    while (keep < stack.length && previous?.[key][keep] === stack[keep]) keep++;
    patch[key] = { keep, append: stack.slice(keep) };
  }
  return JSON.stringify(patch);
}
