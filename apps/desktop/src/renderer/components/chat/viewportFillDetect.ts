export const MAX_AUTO_LOAD_ATTEMPTS = 5;

export const NO_SCROLL_TOLERANCE_PX = 1;

export const TOP_HISTORY_TRIGGER_PX = 50;

export function runWhenViewportHasHeight(viewport: HTMLElement, fill: () => void) {
  if (viewport.clientHeight > 0) {
    fill();
    return;
  }
  if (typeof ResizeObserver === 'undefined') return;

  const observer = new ResizeObserver(() => {
    if (viewport.clientHeight === 0) return;
    observer.disconnect();
    fill();
  });
  observer.observe(viewport);
  return () => observer.disconnect();
}

export interface ViewportFillCheckArgs {
  scrollHeight: number;
  clientHeight: number;
  hasMoreMessages: boolean;
  isLoadingMore: boolean;
  attemptCount: number;
  maxAttempts?: number;
}

export function shouldAutoLoadMoreHistory({
  scrollHeight,
  clientHeight,
  hasMoreMessages,
  isLoadingMore,
  attemptCount,
  maxAttempts = MAX_AUTO_LOAD_ATTEMPTS,
}: ViewportFillCheckArgs): boolean {
  if (Math.abs(scrollHeight - clientHeight) > NO_SCROLL_TOLERANCE_PX) return false;
  if (!hasMoreMessages) return false;
  if (isLoadingMore) return false;
  if (attemptCount >= maxAttempts) return false;
  return true;
}

export interface ExpandWindowCheckArgs {
  scrollHeight: number;
  clientHeight: number;
  windowAtTop: boolean;
}

export function shouldAutoExpandRenderWindow({
  scrollHeight,
  clientHeight,
  windowAtTop,
}: ExpandWindowCheckArgs): boolean {
  if (Math.abs(scrollHeight - clientHeight) > NO_SCROLL_TOLERANCE_PX) return false;
  if (windowAtTop) return false;
  return true;
}

export type AutoFillAction = 'none' | 'expand-window' | 'load-from-db';

export interface AutoFillDecisionArgs {
  scrollHeight: number;
  clientHeight: number;
  windowAtTop: boolean;
  hasMoreMessages: boolean;
  isLoadingMore: boolean;
  attemptCount: number;
  maxAttempts?: number;
  visibleItemCount?: number;
}

export type UserIntentFillDecisionArgs = Omit<
  AutoFillDecisionArgs,
  'attemptCount' | 'maxAttempts'
> & {
  scrollTop: number;
  triggerDistancePx?: number;
};

export function decideAutoFillAction({
  scrollHeight,
  clientHeight,
  windowAtTop,
  hasMoreMessages,
  isLoadingMore,
  attemptCount,
  maxAttempts,
  visibleItemCount,
}: AutoFillDecisionArgs): AutoFillAction {
  if (visibleItemCount === 0) {
    return hasMoreMessages && !isLoadingMore && attemptCount < (maxAttempts ?? MAX_AUTO_LOAD_ATTEMPTS)
      ? 'load-from-db'
      : 'none';
  }
  if (shouldAutoExpandRenderWindow({ scrollHeight, clientHeight, windowAtTop })) {
    return 'expand-window';
  }
  if (
    shouldAutoLoadMoreHistory({
      scrollHeight,
      clientHeight,
      hasMoreMessages,
      isLoadingMore,
      attemptCount,
      maxAttempts,
    })
  ) {
    return 'load-from-db';
  }
  return 'none';
}

export function decideUserIntentFillAction({
  scrollTop,
  scrollHeight,
  clientHeight,
  windowAtTop,
  hasMoreMessages,
  isLoadingMore,
  triggerDistancePx = TOP_HISTORY_TRIGGER_PX,
  visibleItemCount,
}: UserIntentFillDecisionArgs): AutoFillAction {
  if (visibleItemCount === 0) {
    if (!windowAtTop) return 'expand-window';
    return hasMoreMessages && !isLoadingMore ? 'load-from-db' : 'none';
  }
  const unscrollable = Math.abs(scrollHeight - clientHeight) <= NO_SCROLL_TOLERANCE_PX;
  const parkedNearTop = scrollTop < triggerDistancePx;
  if (!unscrollable && !parkedNearTop) return 'none';
  if (!windowAtTop) return 'expand-window';
  if (hasMoreMessages && !isLoadingMore) return 'load-from-db';
  return 'none';
}
