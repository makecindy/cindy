export type AskSheetSnap = 'half' | 'full';
export type AskSheetSettle = AskSheetSnap | 'collapse';

export const ASK_SHEET_COLLAPSE_RATIO = 0.72;
export const ASK_SHEET_FLING_VELOCITY = 520;
export const ASK_SHEET_FAST_COLLAPSE_VELOCITY = 1200;
export const ASK_SHEET_MIN_DRAG_HEIGHT = 56;
export const ASK_SHEET_OVERSCROLL_PULL_THRESHOLD = -44;
export const ASK_PEEK_EXPAND_DISTANCE = 28;
export const ASK_PEEK_EXPAND_VELOCITY = -420;
export const ASK_PEEK_FULL_VELOCITY = -1100;
export const ASK_SHEET_GRABBER_HEIGHT = 16;
export const ASK_SHEET_GRABBER_TOUCH_HEIGHT = 44;
export const ASK_SHEET_DRAG_ACTIVATE_OFFSET_Y = 4;
export const ASK_SHEET_DRAG_FAIL_OFFSET_X = 14;

export function askSheetGrabberTouchPadding(): { top: number; bottom: number } {
  const padding = (ASK_SHEET_GRABBER_TOUCH_HEIGHT - ASK_SHEET_GRABBER_HEIGHT) / 2;
  return { top: padding, bottom: padding };
}

export function shouldTakeAskSheetPanResponder(dx: number, dy: number): boolean {
  return Math.abs(dy) >= ASK_SHEET_DRAG_ACTIVATE_OFFSET_Y && Math.abs(dx) < ASK_SHEET_DRAG_FAIL_OFFSET_X;
}

function clamp(value: number, min: number, max: number): number {
  'worklet';
  return Math.min(Math.max(value, min), max);
}

export interface AskSheetSnapBounds {
  half: number;
  full: number;
}

export function normalizeAskSheetBounds(bounds: AskSheetSnapBounds): AskSheetSnapBounds {
  'worklet';
  const half = Math.max(ASK_SHEET_MIN_DRAG_HEIGHT, Math.round(bounds.half));
  const full = Math.max(half, Math.round(bounds.full));
  return { half, full };
}

export interface ApplyAskSheetDragInput {
  startHeight: number;
  translationY: number;
  maxHeight: number;
  minHeight?: number;
}

export function applyAskSheetDrag(input: ApplyAskSheetDragInput): number {
  'worklet';
  const minHeight = Math.max(0, Math.round(input.minHeight ?? ASK_SHEET_MIN_DRAG_HEIGHT));
  const maxHeight = Math.max(minHeight, Math.round(input.maxHeight));
  return clamp(Math.round(input.startHeight - input.translationY), minHeight, maxHeight);
}

export interface SettleAskSheetDragInput {
  startSnap: AskSheetSnap;
  startHeight: number;
  draggedHeight: number;
  velocityY: number;
  bounds: AskSheetSnapBounds;
}

export function settleAskSheetDrag(input: SettleAskSheetDragInput): AskSheetSettle {
  'worklet';
  const { half, full } = normalizeAskSheetBounds(input.bounds);
  const effectiveHalf = Math.min(half, Math.max(ASK_SHEET_MIN_DRAG_HEIGHT, Math.round(input.startHeight)));
  const collapseThreshold = Math.round(effectiveHalf * ASK_SHEET_COLLAPSE_RATIO);

  if (input.velocityY >= ASK_SHEET_FLING_VELOCITY) {
    if (
      input.startSnap === 'half'
      || input.velocityY >= ASK_SHEET_FAST_COLLAPSE_VELOCITY
      || input.draggedHeight <= half * 0.9
    ) {
      return 'collapse';
    }
    return 'half';
  }

  if (input.velocityY <= -ASK_SHEET_FLING_VELOCITY) {
    return 'full';
  }

  if (input.draggedHeight < collapseThreshold) {
    return 'collapse';
  }

  if (full > half + 36 && input.draggedHeight >= (half + full) / 2) {
    return 'full';
  }

  return 'half';
}

export interface SettleCollapsedAskBarDragInput {
  translationY: number;
  velocityY: number;
  bounds: AskSheetSnapBounds;
}

export function settleCollapsedAskBarDrag(input: SettleCollapsedAskBarDragInput): AskSheetSettle {
  'worklet';
  const { half, full } = normalizeAskSheetBounds(input.bounds);
  const pulledUp = -input.translationY;
  if (pulledUp < ASK_PEEK_EXPAND_DISTANCE && input.velocityY > ASK_PEEK_EXPAND_VELOCITY) {
    return 'collapse';
  }
  const fullDistance = Math.max(120, Math.round((half + full) * 0.24));
  if (pulledUp >= fullDistance || input.velocityY <= ASK_PEEK_FULL_VELOCITY) {
    return 'full';
  }
  return 'half';
}

export function applyCollapsedAskBarDrag(translationY: number): number {
  'worklet';
  return clamp(Math.round(translationY), -56, 0);
}

export function shouldCollapseFromScrollOverscroll(input: {
  contentOffsetY: number;
  startSnap: AskSheetSnap;
}): AskSheetSettle | null {
  if (input.contentOffsetY > ASK_SHEET_OVERSCROLL_PULL_THRESHOLD) {
    return null;
  }
  return input.startSnap === 'full' ? 'half' : 'collapse';
}
