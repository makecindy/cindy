export type ContextSheetSnap = 'half' | 'full';

export interface ContextSheetSnapHeights {
  half: number;
  full: number;
}

const HALF_HEIGHT_RATIO = 0.56;
const HALF_MIN_HEIGHT = 320;
const FULL_TOP_RESERVED_HEIGHT = 64;

export const CONTEXT_SHEET_DISMISS_RATIO = 0.62;

function normalizeHeights(heights: ContextSheetSnapHeights): ContextSheetSnapHeights {
  'worklet';
  const half = Math.max(1, Math.round(heights.half));
  return { half, full: Math.max(half, Math.round(heights.full)) };
}

function clamp(value: number, min: number, max: number): number {
  'worklet';
  return Math.min(Math.max(value, min), max);
}

export interface ComputeContextSheetSnapHeightsInput {
  screenHeight: number;
  safeAreaTopInset?: number;
}

export function computeContextSheetSnapHeights(
  input: ComputeContextSheetSnapHeightsInput,
): ContextSheetSnapHeights {
  const screenHeight = normalizePositiveDimension(input.screenHeight, 812);
  const topReserved = Math.max(
    FULL_TOP_RESERVED_HEIGHT,
    normalizeNonNegativeDimension(input.safeAreaTopInset, 0) + 12,
  );
  const full = Math.max(HALF_MIN_HEIGHT, Math.round(screenHeight - topReserved));
  const half = clamp(Math.round(screenHeight * HALF_HEIGHT_RATIO), HALF_MIN_HEIGHT, full);
  return { half, full };
}

export interface ApplyContextSheetDragInput {
  startHeight: number;
  translationY: number;
  heights: ContextSheetSnapHeights;
}

export function applyContextSheetDrag(input: ApplyContextSheetDragInput): number {
  'worklet';
  const heights = normalizeHeights(input.heights);
  return clamp(Math.round(input.startHeight - input.translationY), 0, heights.full);
}

export type ContextSheetSettle = ContextSheetSnap | 'dismiss';

export interface SettleContextSheetDragInput {
  draggedHeight: number;
  heights: ContextSheetSnapHeights;
}

export function settleContextSheetDrag(input: SettleContextSheetDragInput): ContextSheetSettle {
  'worklet';
  const heights = normalizeHeights(input.heights);
  if (input.draggedHeight < heights.half * CONTEXT_SHEET_DISMISS_RATIO) return 'dismiss';
  if (heights.full <= heights.half) return 'full';
  if (input.draggedHeight >= (heights.half + heights.full) / 2) return 'full';
  return 'half';
}

const THUMB_SELECT_HIT_MIN_SIZE = 44;

export function selectHitClearsThumbCentre(thumbSize: number, hitSize: number, margin = 4): boolean {
  return thumbSize - Math.max(hitSize, THUMB_SELECT_HIT_MIN_SIZE) >= thumbSize / 2 + margin;
}

function normalizePositiveDimension(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeNonNegativeDimension(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}
