import {
  INTERRUPTED_STROKE_DISCARD_SCREEN_PX,
  annotationStrokeScreenLength,
  shouldAppendAnnotationPoint,
} from '@cindy/maker-shared/image-annotation';
import {
  MAX_ANNOTATION_TEXT_LENGTH,
  annotationCropMark,
  annotationInkMarks,
  annotationMarkKind,
  annotationMarksEqual,
  type AnnotationMark,
  type AnnotationMarkInk,
  type AnnotationMarkKind,
  type AnnotationMarkSize,
} from '@cindy/maker-shared/image-annotation-marks';
import {
  constrainEnd,
  dragMarkHandle,
  fittedCropPoints,
  fromPixel,
  hitMark,
  markBounds,
  markFontSize,
  markHandles,
  moveMark,
  nextStep,
  placeText,
  refitCrop,
  toPixel,
  ANNOTATION_TEXT_LINE_HEIGHT,
  type ImageSize,
  type PixelPoint,
} from './annotationMarks';

export type AnnotationTool = 'select' | Exclude<AnnotationMarkKind, 'crop'>;

export const ANNOTATION_TOOLS: readonly AnnotationTool[] = [
  'select',
  'pen',
  'rect',
  'ellipse',
  'polygon',
  'line',
  'arrow',
  'step',
  'text',
];

const FILLABLE: ReadonlySet<AnnotationMarkKind | 'select'> = new Set([
  'rect',
  'ellipse',
  'polygon',
]);
const COALESCE_MS = 800;
const MIN_POLYGON_POINTS = 3;
const MIN_CROP_PX = 64;

export interface AnnotationStyle {
  ink: AnnotationMarkInk;
  size: AnnotationMarkSize;
  filled: boolean;
}

export interface AnnotationToolPreference extends AnnotationStyle {
  tool: AnnotationTool;
}

export const DEFAULT_ANNOTATION_PREFERENCE: AnnotationToolPreference = {
  tool: 'pen',
  ink: 'red',
  size: 1,
  filled: false,
};

export interface AnnotationTextEdit {
  index: number | null;
  mark: AnnotationMark;
}

export interface AnnotationEditorState {
  marks: readonly AnnotationMark[];
  live: readonly AnnotationMark[] | null;
  selected: number | null;
  tool: AnnotationTool;
  style: AnnotationStyle;
  draft: AnnotationMark | null;
  polygon: { vertices: number; closable: boolean; start: PixelPoint } | null;
  textEdit: AnnotationTextEdit | null;
  hidden: boolean;
  dragging: boolean;
  cursor: string;
  canUndo: boolean;
  canRedo: boolean;
}

export interface PointerReach {
  tolerance: number;
  handle: number;
  slop: number;
  minMiddleHandleEdge: number;
}

type Gesture =
  | { type: 'pen'; deselectOnTap: boolean }
  | { type: 'shape'; origin: PixelPoint }
  | { type: 'step' }
  | { type: 'vertex' }
  | { type: 'text'; origin: PixelPoint }
  | { type: 'pending'; index: number; origin: PixelPoint }
  | { type: 'move'; index: number; origin: PixelPoint; mark: AnnotationMark }
  | { type: 'handle'; index: number; handle: string; mark: AnnotationMark; offset: PixelPoint };

export type PressResult = 'capture' | 'pan' | 'ignored';

function styledMark(
  kind: Exclude<AnnotationMarkKind, 'crop'>,
  style: AnnotationStyle,
  mark: AnnotationMark,
): AnnotationMark {
  return {
    ...mark,
    ...(kind === 'pen' ? {} : { kind }),
    ...(style.ink === 'red' ? {} : { ink: style.ink }),
    ...(style.size === 1 ? {} : { size: style.size }),
    ...(style.filled && FILLABLE.has(kind) ? { filled: true } : {}),
  };
}

function restyle(mark: AnnotationMark, change: Partial<AnnotationStyle>): AnnotationMark {
  const next: AnnotationMark = { ...mark };
  if (change.ink !== undefined) {
    if (change.ink === 'red') delete next.ink;
    else next.ink = change.ink;
  }
  if (change.size !== undefined) {
    if (change.size === 1) delete next.size;
    else next.size = change.size;
  }
  if (change.filled !== undefined && FILLABLE.has(annotationMarkKind(mark))) {
    if (change.filled) next.filled = true;
    else delete next.filled;
  }
  return next;
}

function distance(a: PixelPoint, b: PixelPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export class AnnotationEditor {
  private state: AnnotationEditorState;
  private readonly listeners = new Set<() => void>();
  private baseline: readonly AnnotationMark[] = [];
  private past: Array<readonly AnnotationMark[]> = [];
  private future: Array<readonly AnnotationMark[]> = [];
  private coalesce: { key: string; at: number } | null = null;
  private size: ImageSize | null = null;
  private gesture: Gesture | null = null;
  private vertices: PixelPoint[] = [];
  private last: { point: PixelPoint; reach: PointerReach } | null = null;
  private peekStartedAt: number | null = null;

  constructor(
    baseline: readonly AnnotationMark[] = [],
    preference: AnnotationToolPreference = DEFAULT_ANNOTATION_PREFERENCE,
    private readonly onPreferenceChange?: (preference: AnnotationToolPreference) => void,
  ) {
    this.state = {
      marks: baseline,
      live: null,
      selected: null,
      tool: preference.tool,
      style: { ink: preference.ink, size: preference.size, filled: preference.filled },
      draft: null,
      polygon: null,
      textEdit: null,
      hidden: false,
      dragging: false,
      cursor: 'crosshair',
      canUndo: false,
      canRedo: false,
    };
    this.reset(baseline);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): AnnotationEditorState => this.state;

  get marks(): readonly AnnotationMark[] {
    return this.state.marks;
  }

  private update(patch: Partial<AnnotationEditorState>): void {
    this.state = {
      ...this.state,
      ...patch,
      canUndo: this.past.length > 0 || this.vertices.length > 0,
      canRedo: this.future.length > 0,
    };
    this.listeners.forEach((listener) => listener());
  }

  setImageSize(size: ImageSize | null): void {
    this.size = size && size.width > 0 && size.height > 0 ? size : null;
  }

  reset(initial: readonly AnnotationMark[]): void {
    const crop = annotationCropMark(initial);
    const baseline =
      crop && initial[initial.length - 1] !== crop
        ? [...annotationInkMarks(initial), crop]
        : initial;
    this.baseline = baseline;
    this.past = baseline.map((_, index) => baseline.slice(0, index));
    this.future = [];
    this.coalesce = null;
    this.gesture = null;
    this.vertices = [];
    this.last = null;
    this.peekStartedAt = null;
    this.update({
      marks: baseline,
      live: null,
      selected: null,
      draft: null,
      polygon: null,
      textEdit: null,
      hidden: false,
      dragging: false,
      cursor: this.idleCursor(),
    });
  }

  discard(): void {
    this.reset(this.baseline);
  }

  hasChanges(): boolean {
    const { draft, textEdit, marks } = this.state;
    if (this.vertices.length > 0 || (draft && this.gesture)) return true;
    if (textEdit) {
      const before = textEdit.index === null ? '' : (marks[textEdit.index]?.text ?? '');
      if ((textEdit.mark.text ?? '').trim() !== before.trim()) return true;
    }
    return !annotationMarksEqual(marks, this.baseline);
  }

  private commit(
    next: readonly AnnotationMark[],
    selected: number | null,
    coalesceKey?: string,
  ): void {
    const fitted = this.size ? refitCrop(next, this.size) : next;
    const now = performance.now();
    const merges =
      coalesceKey !== undefined &&
      this.coalesce?.key === coalesceKey &&
      now - this.coalesce.at < COALESCE_MS;
    if (!merges) this.past.push(this.state.marks);
    this.coalesce = coalesceKey === undefined ? null : { key: coalesceKey, at: now };
    this.future = [];
    this.update({
      marks: fitted,
      live: null,
      draft: null,
      selected: selected !== null && selected < fitted.length ? selected : null,
      dragging: false,
    });
  }

  private step(from: Array<readonly AnnotationMark[]>, to: Array<readonly AnnotationMark[]>): void {
    if (this.gesture) return;
    const target = from.pop();
    if (!target) return;
    const { marks, selected } = this.state;
    to.push(marks);
    this.coalesce = null;
    const keepsSelection =
      selected !== null &&
      target.length === marks.length &&
      annotationMarkKind(target[selected]!) === annotationMarkKind(marks[selected]!);
    this.update({
      marks: target,
      live: null,
      selected: keepsSelection ? selected : null,
      hidden: false,
    });
  }

  undo(): void {
    if (this.vertices.length > 0) {
      this.vertices.pop();
      this.showPolygonDraft(this.last?.point ?? null);
      return;
    }
    if (this.state.textEdit) {
      this.update({ textEdit: null, cursor: this.idleCursor() });
      return;
    }
    this.step(this.past, this.future);
  }

  redo(): void {
    if (this.vertices.length > 0 || this.state.textEdit) return;
    this.step(this.future, this.past);
  }

  private idleCursor(): string {
    const { tool } = this.state;
    if (tool === 'select') return 'default';
    return tool === 'text' ? 'text' : 'crosshair';
  }

  setTool(tool: AnnotationTool): void {
    this.finishPending();
    this.update({ tool, selected: null, hidden: false });
    this.update({ cursor: this.idleCursor() });
    this.savePreference();
  }

  private savePreference(): void {
    const { tool, style } = this.state;
    this.onPreferenceChange?.({ tool, ...style });
  }

  setStyle(change: Partial<AnnotationStyle>): void {
    const { textEdit, selected, marks, style, draft } = this.state;
    this.update({ style: { ...style, ...change } });
    this.savePreference();
    if (textEdit) {
      const mark = restyle(textEdit.mark, change);
      this.update({
        textEdit: { ...textEdit, mark: this.size ? placeText(mark, this.size) : mark },
      });
      return;
    }
    if (draft && this.vertices.length > 0) {
      this.showPolygonDraft(this.last?.point ?? null);
      return;
    }
    const mark = selected === null ? undefined : marks[selected];
    if (!mark) return;
    const restyled = restyle(mark, change);
    if (annotationMarksEqual([restyled], [mark])) return;
    const placed =
      this.size && annotationMarkKind(mark) === 'text' ? placeText(restyled, this.size) : restyled;
    this.commit(this.replaced(selected!, placed), selected);
  }

  private replaced(index: number, mark: AnnotationMark): AnnotationMark[] {
    return this.state.marks.map((item, i) => (i === index ? mark : item));
  }

  private inserted(mark: AnnotationMark): AnnotationMark[] {
    const crop = annotationCropMark(this.state.marks);
    return [...annotationInkMarks(this.state.marks), mark, ...(crop ? [crop] : [])];
  }

  private add(mark: AnnotationMark, select: boolean): void {
    const next = this.inserted(mark);
    this.commit(next, select ? next.indexOf(mark) : null);
  }

  deleteSelected(): boolean {
    const { selected, marks } = this.state;
    if (selected === null) return false;
    this.commit(
      marks.filter((_, index) => index !== selected),
      null,
    );
    this.update({ cursor: this.idleCursor() });
    return true;
  }

  clear(): void {
    this.dropPending();
    if (this.state.marks.length > 0) this.commit([], null);
    this.update({ cursor: this.idleCursor(), hidden: false });
  }

  nudge(dx: number, dy: number): boolean {
    const { selected, marks } = this.state;
    const mark = selected === null ? undefined : marks[selected];
    if (!mark || !this.size) return false;
    const quantum = { x: this.size.width / 10_000, y: this.size.height / 10_000 };
    const atLeast = (value: number, floor: number) =>
      value === 0 ? 0 : Math.sign(value) * Math.max(Math.abs(value), floor);
    const moved = moveMark(mark, this.size, atLeast(dx, quantum.x), atLeast(dy, quantum.y));
    if (moved !== mark) this.commit(this.replaced(selected!, moved), selected, `nudge:${selected}`);
    return true;
  }

  toggleHidden(): void {
    this.finishPending();
    this.update({ hidden: !this.state.hidden, selected: null });
  }

  startPeek(): void {
    if (this.peekStartedAt !== null) return;
    this.peekStartedAt = performance.now();
    this.toggleHidden();
  }

  endPeek(holdMs: number): void {
    if (this.peekStartedAt === null) return;
    const held = performance.now() - this.peekStartedAt >= holdMs;
    this.peekStartedAt = null;
    if (held) this.update({ hidden: !this.state.hidden });
  }

  toggleCrop(): void {
    this.finishPending();
    const { marks, selected } = this.state;
    const ink = annotationInkMarks(marks);
    if (annotationCropMark(marks)) {
      this.commit(ink, selected);
      return;
    }
    const points = this.size ? fittedCropPoints(ink, this.size) : null;
    if (points) this.commit([...ink, { kind: 'crop', points, fitted: true }], selected);
  }

  private handleAt(point: PixelPoint, reach: PointerReach) {
    if (!this.size) return null;
    const { selected, marks } = this.state;
    const crop = annotationCropMark(marks);
    const candidates = [
      ...(selected === null ? [] : [selected]),
      ...(crop ? [marks.indexOf(crop)] : []),
    ];
    for (const index of candidates) {
      const mark = marks[index];
      if (!mark) continue;
      const nearest = markHandles(mark, this.size, reach.minMiddleHandleEdge)
        .map((handle) => ({ handle, gap: distance(handle.point, point) }))
        .filter(({ gap }) => gap <= reach.handle)
        .sort((a, b) => a.gap - b.gap)[0];
      if (nearest) return { index, mark, handle: nearest.handle };
    }
    return null;
  }

  private markAt(point: PixelPoint, reach: PointerReach): number | null {
    if (!this.size) return null;
    const { tool, marks, selected } = this.state;
    const reachable = (mark: AnnotationMark) =>
      tool === 'text' || tool === 'step' ? annotationMarkKind(mark) === tool : true;
    if (
      selected !== null &&
      marks[selected] &&
      reachable(marks[selected]) &&
      hitMark(marks[selected], this.size, point, reach.tolerance, tool === 'select')
    ) {
      return selected;
    }
    for (let index = marks.length - 1; index >= 0; index--) {
      const mark = marks[index]!;
      if (reachable(mark) && hitMark(mark, this.size, point, reach.tolerance, tool === 'select')) {
        return index;
      }
    }
    return null;
  }

  press(
    point: PixelPoint,
    reach: PointerReach,
    options: { shift: boolean; canPan: boolean },
  ): PressResult {
    if (!this.size || this.gesture) return 'ignored';
    this.last = { point, reach };
    const { tool, textEdit, selected } = this.state;
    if (textEdit) {
      this.commitText();
      return 'ignored';
    }
    if (this.state.hidden) this.update({ hidden: false });
    if (this.vertices.length > 0) return this.pressPolygon(point, reach, options.shift);

    const grabbed = this.handleAt(point, reach);
    if (grabbed) {
      this.gesture = {
        type: 'handle',
        index: grabbed.index,
        handle: grabbed.handle.id,
        mark: grabbed.mark,
        offset: { x: grabbed.handle.point.x - point.x, y: grabbed.handle.point.y - point.y },
      };
      return 'capture';
    }

    const hit = this.markAt(point, reach);
    if (hit !== null) {
      const movesNow = tool === 'select' || tool === 'step' || tool === 'text' || hit === selected;
      if (tool === 'select') this.update({ selected: hit });
      this.gesture = movesNow
        ? { type: 'move', index: hit, origin: point, mark: this.state.marks[hit]! }
        : { type: 'pending', index: hit, origin: point };
      return 'capture';
    }

    if (tool === 'select') {
      if (selected !== null) this.update({ selected: null });
      return options.canPan ? 'pan' : 'ignored';
    }
    this.startDrawing(tool, point, selected !== null);
    return 'capture';
  }

  private startDrawing(
    tool: Exclude<AnnotationTool, 'select'>,
    point: PixelPoint,
    hadSelection: boolean,
  ): void {
    const { style } = this.state;
    const at = fromPixel(point, this.size!);
    if (tool === 'pen') {
      this.gesture = { type: 'pen', deselectOnTap: hadSelection };
      this.update({
        selected: null,
        draft: styledMark('pen', style, { points: [at] }),
      });
      return;
    }
    if (tool === 'step') {
      this.gesture = { type: 'step' };
      const step = nextStep(this.state.marks);
      const mark = styledMark('step', style, { points: [at], step });
      this.update({ selected: null, draft: moveMark(mark, this.size!, 0, 0) });
      this.drag(point, false);
      return;
    }
    if (tool === 'polygon') {
      this.gesture = { type: 'vertex' };
      this.vertices = [point];
      this.update({ selected: null });
      this.showPolygonDraft(point);
      return;
    }
    if (tool === 'text') {
      this.gesture = { type: 'text', origin: point };
      this.update({ selected: null });
      return;
    }
    this.gesture = { type: 'shape', origin: point };
    this.update({ selected: null });
  }

  private pressPolygon(point: PixelPoint, reach: PointerReach, shift: boolean): PressResult {
    const first = this.vertices[0]!;
    const last = this.vertices[this.vertices.length - 1]!;
    const closable = this.vertices.length >= MIN_POLYGON_POINTS;
    if (distance(last, point) <= reach.slop * 2) {
      if (closable) this.finishPolygon();
      return 'ignored';
    }
    if (closable && distance(first, point) <= reach.handle) {
      this.finishPolygon();
      return 'ignored';
    }
    this.vertices.push(shift ? constrainEnd('line', last, point, this.size!) : point);
    this.gesture = { type: 'vertex' };
    this.showPolygonDraft(null);
    return 'capture';
  }

  private showPolygonDraft(cursor: PixelPoint | null, snapped = false): void {
    if (this.vertices.length === 0 || !this.size) {
      this.update({ draft: null, polygon: null });
      return;
    }
    const points = cursor ? [...this.vertices, cursor] : this.vertices;
    const { ink, size } = this.state.style;
    this.update({
      draft: styledMark(
        'pen',
        { ink, size, filled: false },
        {
          points: points.map((point) => fromPixel(point, this.size!)),
        },
      ),
      polygon: {
        vertices: this.vertices.length,
        closable: this.vertices.length >= MIN_POLYGON_POINTS,
        start: this.vertices[0]!,
      },
      ...(snapped ? { cursor: 'pointer' } : { cursor: 'crosshair' }),
    });
  }

  finishPolygon(): boolean {
    const vertices = this.vertices;
    if (vertices.length === 0) return false;
    this.vertices = [];
    this.gesture = null;
    this.update({ draft: null, polygon: null });
    if (vertices.length < MIN_POLYGON_POINTS || !this.size) return true;
    this.add(
      styledMark('polygon', this.state.style, {
        points: vertices.map((point) => fromPixel(point, this.size!)),
      }),
      true,
    );
    return true;
  }

  drag(point: PixelPoint, shift: boolean): void {
    const gesture = this.gesture;
    if (!gesture || !this.size || !this.last) return;
    const { reach } = this.last;
    this.last = { point, reach };
    const { state } = this;
    switch (gesture.type) {
      case 'pen': {
        const draft = state.draft;
        const next = fromPixel(point, this.size);
        if (!draft || !shouldAppendAnnotationPoint(draft, next)) return;
        this.update({ draft: { ...draft, points: [...draft.points, next] } });
        return;
      }
      case 'shape': {
        if (!state.draft && distance(gesture.origin, point) < reach.slop) return;
        const tool = state.tool as 'rect' | 'ellipse' | 'line' | 'arrow';
        const end = shift ? constrainEnd(tool, gesture.origin, point, this.size) : point;
        this.update({
          draft: styledMark(tool, state.style, {
            points: [fromPixel(gesture.origin, this.size), fromPixel(end, this.size)],
          }),
        });
        return;
      }
      case 'step': {
        const draft = state.draft;
        if (!draft) return;
        const at = toPixel(draft.points[0]!, this.size);
        const moved = moveMark(draft, this.size, point.x - at.x, point.y - at.y);
        if (moved !== draft) this.update({ draft: moved });
        return;
      }
      case 'vertex': {
        const previous = this.vertices[this.vertices.length - 2];
        this.vertices[this.vertices.length - 1] =
          shift && previous ? constrainEnd('line', previous, point, this.size) : point;
        this.showPolygonDraft(null);
        return;
      }
      case 'text':
        gesture.origin = point;
        return;
      case 'pending': {
        if (distance(gesture.origin, point) < reach.slop) return;
        this.gesture = null;
        this.startDrawing(state.tool as Exclude<AnnotationTool, 'select'>, gesture.origin, false);
        this.drag(point, shift);
        return;
      }
      case 'move': {
        if (!state.dragging && distance(gesture.origin, point) < reach.slop) return;
        let dx = point.x - gesture.origin.x;
        let dy = point.y - gesture.origin.y;
        if (shift) {
          if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        this.showLive(gesture.index, moveMark(gesture.mark, this.size, dx, dy));
        return;
      }
      case 'handle': {
        const to = { x: point.x + gesture.offset.x, y: point.y + gesture.offset.y };
        const dragged = dragMarkHandle(gesture.mark, this.size, gesture.handle, to, shift);
        if (gesture.mark.kind === 'crop') {
          delete dragged.fitted;
          const box = markBounds(dragged, this.size);
          if (
            box.width < Math.min(MIN_CROP_PX, this.size.width) ||
            box.height < Math.min(MIN_CROP_PX, this.size.height)
          ) {
            return;
          }
        }
        this.showLive(gesture.index, dragged);
      }
    }
  }

  private showLive(index: number, mark: AnnotationMark): void {
    const live = refitCrop(this.replaced(index, mark), this.size!);
    this.update({
      live,
      dragging: true,
      selected: mark.kind === 'crop' ? this.state.selected : index,
      cursor: this.gesture?.type === 'move' ? 'grabbing' : this.state.cursor,
    });
  }

  refreshConstraint(shift: boolean): void {
    if (!this.last) return;
    if (this.gesture) this.drag(this.last.point, shift);
    else if (this.vertices.length > 0) this.hover(this.last.point, this.last.reach, shift);
  }

  release(): void {
    const gesture = this.gesture;
    if (!gesture) return;
    this.gesture = null;
    const { draft, live, tool, selected, marks } = this.state;
    switch (gesture.type) {
      case 'pen':
        if (!draft || (gesture.deselectOnTap && draft.points.length === 1)) {
          this.update({ draft: null });
        } else {
          this.add(draft, false);
        }
        return;
      case 'shape':
      case 'step':
        if (draft) this.add(draft, true);
        else this.update({ draft: null });
        return;
      case 'vertex':
        this.showPolygonDraft(null);
        return;
      case 'text':
        this.startText(gesture.origin);
        return;
      case 'pending':
        this.update({ selected: gesture.index });
        return;
      case 'move':
        if (live) {
          this.commit(live, gesture.index);
          this.update({ cursor: 'move' });
        } else if (tool === 'text') {
          this.editText(gesture.index);
        } else {
          this.update({ selected: gesture.index, live: null, dragging: false });
        }
        return;
      case 'handle':
        if (live && !annotationMarksEqual(live, marks)) this.commit(live, selected);
        else this.update({ live: null, dragging: false });
    }
  }

  cancel(displayScale: number): void {
    const gesture = this.gesture;
    if (!gesture) return;
    const { draft } = this.state;
    const size = this.size;
    if ((gesture.type === 'pen' || gesture.type === 'shape') && draft && size) {
      const drawn = annotationStrokeScreenLength(
        draft.points,
        size.width * displayScale,
        size.height * displayScale,
      );
      if (drawn >= INTERRUPTED_STROKE_DISCARD_SCREEN_PX) {
        this.release();
        return;
      }
    }
    this.gesture = null;
    if (this.vertices.length > 0) {
      this.showPolygonDraft(null);
      return;
    }
    this.update({ draft: null, live: null, dragging: false, cursor: this.idleCursor() });
  }

  hover(point: PixelPoint, reach: PointerReach, shift: boolean): void {
    if (this.gesture || !this.size) return;
    this.last = { point, reach };
    if (this.vertices.length > 0) {
      const last = this.vertices[this.vertices.length - 1]!;
      const snapped =
        this.vertices.length >= MIN_POLYGON_POINTS &&
        distance(this.vertices[0]!, point) <= reach.handle;
      const cursor = snapped
        ? this.vertices[0]!
        : shift
          ? constrainEnd('line', last, point, this.size)
          : point;
      this.showPolygonDraft(cursor, snapped);
      return;
    }
    const cursor = this.cursorAt(point, reach);
    if (cursor !== this.state.cursor) this.update({ cursor });
  }

  private cursorAt(point: PixelPoint, reach: PointerReach): string {
    if (this.state.textEdit) return 'default';
    if (this.state.hidden) return this.idleCursor();
    const grabbed = this.handleAt(point, reach);
    if (grabbed) return grabbed.handle.cursor;
    const hit = this.markAt(point, reach);
    if (hit === null) return this.idleCursor();
    const { tool, selected } = this.state;
    if (tool === 'text') return 'text';
    return tool === 'select' || tool === 'step' || hit === selected ? 'move' : 'pointer';
  }

  doublePress(point: PixelPoint, reach: PointerReach): void {
    if (this.vertices.length > 0 || this.state.textEdit) return;
    const hit = this.markAt(point, reach);
    if (hit !== null && this.state.marks[hit]?.kind === 'text') this.editText(hit);
  }

  private startText(point: PixelPoint): void {
    if (!this.size) return;
    const { style } = this.state;
    const lineHeight = markFontSize(style.size, this.size) * ANNOTATION_TEXT_LINE_HEIGHT;
    const mark = styledMark('text', style, {
      points: [fromPixel({ x: point.x, y: point.y - lineHeight / 2 }, this.size)],
      text: '',
    });
    this.update({ textEdit: { index: null, mark: placeText(mark, this.size) }, selected: null });
  }

  editText(index: number): boolean {
    const mark = this.state.marks[index];
    if (mark?.kind !== 'text') return false;
    this.update({ textEdit: { index, mark }, selected: null, live: null, dragging: false });
    return true;
  }

  editSelectedText(): boolean {
    const { selected } = this.state;
    return selected !== null && this.editText(selected);
  }

  changeText(text: string): void {
    const { textEdit } = this.state;
    if (!textEdit || !this.size) return;
    const mark = { ...textEdit.mark, text: text.slice(0, MAX_ANNOTATION_TEXT_LENGTH) };
    this.update({ textEdit: { ...textEdit, mark: placeText(mark, this.size) } });
  }

  commitText(): boolean {
    const { textEdit, marks } = this.state;
    if (!textEdit) return false;
    const text = (textEdit.mark.text ?? '').replace(/\s+$/, '');
    this.update({ textEdit: null, cursor: this.idleCursor() });
    const { index } = textEdit;
    if (!text.trim()) {
      if (index !== null) {
        this.commit(
          marks.filter((_, i) => i !== index),
          null,
        );
      }
      return true;
    }
    const mark = { ...textEdit.mark, text };
    if (index === null) this.add(mark, true);
    else if (annotationMarksEqual([mark], [marks[index]!])) this.update({ selected: index });
    else this.commit(this.replaced(index, mark), index);
    return true;
  }

  private dropPending(): void {
    this.gesture = null;
    this.vertices = [];
    this.update({ draft: null, polygon: null, textEdit: null, live: null, dragging: false });
  }

  finishPending(): void {
    if (this.state.textEdit) this.commitText();
    if (this.vertices.length > 0) this.finishPolygon();
    if (this.gesture) this.release();
  }

  escape(): boolean {
    if (this.commitText()) return true;
    if (this.gesture || this.vertices.length > 0) {
      this.dropPending();
      this.update({ cursor: this.idleCursor() });
      return true;
    }
    if (this.state.selected !== null) {
      this.update({ selected: null, cursor: this.idleCursor() });
      return true;
    }
    return false;
  }
}

export function annotationTargetKind(state: AnnotationEditorState): AnnotationMarkKind | 'select' {
  if (state.textEdit) return 'text';
  const mark = state.selected === null ? undefined : state.marks[state.selected];
  return mark ? annotationMarkKind(mark) : state.tool;
}

export function annotationTargetStyle(state: AnnotationEditorState): AnnotationStyle {
  const mark =
    state.textEdit?.mark ?? (state.selected === null ? undefined : state.marks[state.selected]);
  if (!mark) return state.style;
  return { ink: mark.ink ?? 'red', size: mark.size ?? 1, filled: Boolean(mark.filled) };
}

export function canFillAnnotation(kind: AnnotationMarkKind | 'select'): boolean {
  return FILLABLE.has(kind);
}
