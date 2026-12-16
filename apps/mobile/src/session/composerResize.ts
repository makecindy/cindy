export interface ComposerResizeBounds {
  minContentHeight: number;
  maxContentHeight: number;
}

export type ComposerResizeMode = 'auto' | 'manual';

export interface ComposerInputHeightModel {
  mode: ComposerResizeMode;
  visibleContentHeight: number;
  scrollEnabled: boolean;
}

export const COMPOSER_RESIZE_AUTO_SNAP_THRESHOLD = 24;

export const COMPOSER_RESIZE_TOP_RESERVED_HEIGHT = 220;

function normalizeBounds(bounds: ComposerResizeBounds): ComposerResizeBounds {
  'worklet';
  const minContentHeight = Math.max(1, Math.round(bounds.minContentHeight));
  return {
    minContentHeight,
    maxContentHeight: Math.max(minContentHeight, Math.round(bounds.maxContentHeight)),
  };
}

function clamp(value: number, min: number, max: number): number {
  'worklet';
  return Math.min(Math.max(value, min), max);
}

export interface ResolveComposerInputHeightInput {
  contentHeight: number;
  userContentHeight: number | null;
  autoMaxContentHeight: number;
  collapsed?: boolean;
  bounds: ComposerResizeBounds;
}

export function resolveComposerInputHeight(
  input: ResolveComposerInputHeightInput,
): ComposerInputHeightModel {
  const bounds = normalizeBounds(input.bounds);
  const mode: ComposerResizeMode = input.userContentHeight === null ? 'auto' : 'manual';
  if (input.collapsed === true) {
    return {
      mode,
      visibleContentHeight: bounds.minContentHeight,
      scrollEnabled: input.contentHeight > bounds.minContentHeight,
    };
  }
  if (input.userContentHeight === null) {
    const autoMax = Math.max(bounds.minContentHeight, input.autoMaxContentHeight);
    return {
      mode,
      visibleContentHeight: clamp(input.contentHeight, bounds.minContentHeight, autoMax),
      scrollEnabled: true,
    };
  }
  const visibleContentHeight = clamp(
    input.userContentHeight,
    bounds.minContentHeight,
    bounds.maxContentHeight,
  );
  return {
    mode,
    visibleContentHeight,
    scrollEnabled: true,
  };
}

export interface ApplyComposerResizeDragInput {
  startContentHeight: number;
  translationY: number;
  bounds: ComposerResizeBounds;
}

export function applyComposerResizeDrag(input: ApplyComposerResizeDragInput): number {
  'worklet';
  const bounds = normalizeBounds(input.bounds);
  return clamp(
    Math.round(input.startContentHeight - input.translationY),
    bounds.minContentHeight,
    bounds.maxContentHeight,
  );
}

export interface SettleComposerResizeDragInput {
  draggedContentHeight: number;
  contentHeight: number;
  bounds: ComposerResizeBounds;
}

export function settleComposerResizeDrag(input: SettleComposerResizeDragInput): number | null {
  const bounds = normalizeBounds(input.bounds);
  const settled = clamp(
    Math.round(input.draggedContentHeight),
    bounds.minContentHeight,
    bounds.maxContentHeight,
  );
  if (settled > bounds.minContentHeight + COMPOSER_RESIZE_AUTO_SNAP_THRESHOLD) return settled;
  if (input.contentHeight <= bounds.minContentHeight + COMPOSER_RESIZE_AUTO_SNAP_THRESHOLD) return null;
  return bounds.minContentHeight;
}

export const COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD = 24;

export const COMPOSER_RESIZE_DRAG_DISMISS_EXTRA_PULL = 40;

export function composerCollapseProgress(input: ApplyComposerResizeDragInput): number {
  'worklet';
  const remainingPull = input.translationY - Math.max(0, input.startContentHeight - input.bounds.minContentHeight);
  return clamp(remainingPull / COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD, 0, 1);
}

export function shouldDismissComposerDuringDrag(input: ApplyComposerResizeDragInput): boolean {
  'worklet';
  const remainingPull = input.translationY - Math.max(0, input.startContentHeight - input.bounds.minContentHeight);
  return remainingPull >= COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD + COMPOSER_RESIZE_DRAG_DISMISS_EXTRA_PULL;
}

export interface ShouldDismissComposerOnReleaseInput {
  draggedContentHeight: number;
  translationY: number;
  bounds: ComposerResizeBounds;
}

export function shouldDismissComposerOnRelease(
  input: ShouldDismissComposerOnReleaseInput,
): boolean {
  const bounds = normalizeBounds(input.bounds);
  return input.translationY >= COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD
    && input.draggedContentHeight <= bounds.minContentHeight + COMPOSER_RESIZE_AUTO_SNAP_THRESHOLD;
}

export const COMPOSER_RESIZE_DRAG_ACTIVATION_THRESHOLD = 3;

export interface ComposerResizeGestureTranslation {
  dx: number;
  dy: number;
}

export function shouldClaimComposerResizeDrag(
  gesture: ComposerResizeGestureTranslation,
): boolean {
  return Math.abs(gesture.dy) > COMPOSER_RESIZE_DRAG_ACTIVATION_THRESHOLD
    && Math.abs(gesture.dy) > Math.abs(gesture.dx);
}

export interface ComposerResizeGestureCallbacks {
  onGrant: () => void;
  onMove: (translationY: number) => void;
  onEnd: (translationY: number) => void;
}

export function buildComposerResizeGestureConfig(callbacks: ComposerResizeGestureCallbacks) {
  return {
    onMoveShouldSetPanResponder: (_event: unknown, gesture: ComposerResizeGestureTranslation) =>
      shouldClaimComposerResizeDrag(gesture),
    onMoveShouldSetPanResponderCapture: (_event: unknown, gesture: ComposerResizeGestureTranslation) =>
      shouldClaimComposerResizeDrag(gesture),
    onPanResponderGrant: () => callbacks.onGrant(),
    onPanResponderMove: (_event: unknown, gesture: ComposerResizeGestureTranslation) =>
      callbacks.onMove(gesture.dy),
    onPanResponderRelease: (_event: unknown, gesture: ComposerResizeGestureTranslation) =>
      callbacks.onEnd(gesture.dy),
    onPanResponderTerminationRequest: () => false,
    onPanResponderTerminate: (_event: unknown, gesture: ComposerResizeGestureTranslation) =>
      callbacks.onEnd(gesture.dy),
    onStartShouldSetPanResponder: () => true,
  };
}

export function buildComposerResizeTouchHandlers(onActiveChange: (active: boolean) => void) {
  return {
    onTouchCancel: () => onActiveChange(false),
    onTouchEnd: () => onActiveChange(false),
    onTouchStart: () => onActiveChange(true),
  };
}

export function resolveComposerHeightBudget({
  composerMaxHeight,
  baseChromeHeight,
  decorationHeight,
  singleLineContentHeight,
  autoContentLimit,
}: {
  composerMaxHeight: number;
  baseChromeHeight: number;
  decorationHeight: number;
  singleLineContentHeight: number;
  autoContentLimit: number;
}) {
  const showDecoration = decorationHeight > 0
    && composerMaxHeight >= baseChromeHeight + decorationHeight + singleLineContentHeight;
  const composerChromeHeight = baseChromeHeight + (showDecoration ? decorationHeight : 0);
  return {
    showDecoration,
    composerChromeHeight,
    autoMaxContentHeight: Math.min(
      autoContentLimit,
      Math.max(singleLineContentHeight, composerMaxHeight - composerChromeHeight),
    ),
  };
}

export interface ComputeComposerResizeBoundsInput {
  windowHeight: number;
  keyboardHeight: number;
  singleLineContentHeight: number;
  autoMaxContentHeight: number;
  composerChromeHeight: number;
}

export function computeComposerResizeBounds(
  input: ComputeComposerResizeBoundsInput,
): ComposerResizeBounds {
  const windowHeight = normalizePositiveDimension(input.windowHeight, 812);
  const keyboardHeight = normalizeNonNegativeDimension(input.keyboardHeight, 0);
  const singleLine = Math.max(1, Math.round(input.singleLineContentHeight));
  const available = windowHeight
    - keyboardHeight
    - COMPOSER_RESIZE_TOP_RESERVED_HEIGHT
    - Math.max(0, input.composerChromeHeight);
  const maxContentHeight = Math.max(
    singleLine,
    Math.round(input.autoMaxContentHeight),
    Math.round(available),
  );
  return {
    minContentHeight: singleLine,
    maxContentHeight,
  };
}

function normalizePositiveDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeNonNegativeDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export interface ComposerTextScrollEdge {
  atTop: boolean;
  atBottom: boolean;
}

export function textScrollEdgeFromEvent(metrics: {
  contentOffset?: { y?: number };
  contentSize?: { height?: number };
  layoutMeasurement?: { height?: number };
}): ComposerTextScrollEdge | null {
  const offset = metrics.contentOffset?.y;
  const content = metrics.contentSize?.height;
  const viewport = metrics.layoutMeasurement?.height;
  if (offset == null || content == null || viewport == null) return null;
  return { atTop: offset <= 1, atBottom: offset + viewport >= content - 1 };
}

export const COMPOSER_BODY_DRAG_SLOP = 8;
export const COMPOSER_BODY_DRAG_LONG_PRESS_MS = 350;

export type ComposerBodyDragDecision = 'pending' | 'claim' | 'reject';

export interface ResolveComposerBodyDragInput {
  collapsed?: boolean;
  inText: boolean;
  edge: ComposerTextScrollEdge | null;
  measuredOverflow: boolean;
  dx: number;
  dy: number;
  elapsedMs: number;
}

export function resolveComposerBodyDrag(input: ResolveComposerBodyDragInput): ComposerBodyDragDecision {
  'worklet';
  const ax = Math.abs(input.dx);
  const ay = Math.abs(input.dy);
  if (input.elapsedMs >= COMPOSER_BODY_DRAG_LONG_PRESS_MS) return 'reject';
  if (ax < COMPOSER_BODY_DRAG_SLOP && ay < COMPOSER_BODY_DRAG_SLOP) return 'pending';
  if (ax >= ay) return 'reject';
  if (input.collapsed === true) return input.dy < 0 ? 'claim' : 'reject';
  if (!input.inText) return 'claim';
  const edge = input.edge;
  if (edge === null) return input.measuredOverflow ? 'reject' : 'claim';
  return (input.dy > 0 ? edge.atTop : edge.atBottom) ? 'claim' : 'reject';
}

export function composerOpenDragTranslation(translationY: number): number {
  'worklet';
  return translationY + COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD;
}

export function composerOpenCollapseProgress(translationY: number): number {
  'worklet';
  return clamp(1 + translationY / COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD, 0, 1);
}

export function shouldCommitComposerOpenDrag(translationY: number): boolean {
  'worklet';
  return translationY <= -COMPOSER_RESIZE_DISMISS_PULL_THRESHOLD;
}
