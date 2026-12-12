export const UNPIN_MIN_SCROLLABLE_PX = 1;

export const REPIN_AT_BOTTOM_PX = 8;

export interface WheelUnpinArgs {
  deltaX: number;
  deltaY: number;
  scrollHeight: number;
  clientHeight: number;
}

export function isUpwardWheelIntent({
  deltaX,
  deltaY,
}: Pick<WheelUnpinArgs, 'deltaX' | 'deltaY'>): boolean {
  return deltaY < 0 && Math.abs(deltaY) >= Math.abs(deltaX);
}

export function shouldUnpinOnWheel({
  deltaX,
  deltaY,
  scrollHeight,
  clientHeight,
}: WheelUnpinArgs): boolean {
  if (!isUpwardWheelIntent({ deltaX, deltaY })) return false;
  return scrollHeight - clientHeight > UNPIN_MIN_SCROLLABLE_PX;
}

export interface UpIntentUnpinArgs {
  scrollHeight: number;
  clientHeight: number;
}

export function shouldUnpinOnUpIntent({ scrollHeight, clientHeight }: UpIntentUnpinArgs): boolean {
  return scrollHeight - clientHeight > UNPIN_MIN_SCROLLABLE_PX;
}

export interface ScrollbarDragUnpinArgs {
  pointerDown: boolean;
  scrollDelta: number;
  directionDeadZonePx: number;
}

export function shouldUnpinOnScrollbarDrag({
  pointerDown,
  scrollDelta,
  directionDeadZonePx,
}: ScrollbarDragUnpinArgs): boolean {
  return pointerDown && scrollDelta < -directionDeadZonePx;
}

export interface VerticalScrollbarPressArgs {
  targetIsRoot: boolean;
  offsetX: number;
  clientWidth: number;
}

export function isVerticalScrollbarPress({
  targetIsRoot,
  offsetX,
  clientWidth,
}: VerticalScrollbarPressArgs): boolean {
  return targetIsRoot && offsetX >= clientWidth;
}

export interface WheelRepinArgs {
  deltaX: number;
  deltaY: number;
  distanceFromBottom: number;
}

export function shouldRepinOnWheel({
  deltaX,
  deltaY,
  distanceFromBottom,
}: WheelRepinArgs): boolean {
  if (deltaY <= 0) return false;
  if (Math.abs(deltaY) < Math.abs(deltaX)) return false;
  return distanceFromBottom <= REPIN_AT_BOTTOM_PX;
}

export interface DownIntentRepinArgs {
  distanceFromBottom: number;
}

export function shouldRepinOnDownIntent({ distanceFromBottom }: DownIntentRepinArgs): boolean {
  return distanceFromBottom <= REPIN_AT_BOTTOM_PX;
}

export interface SelectTailUserMessageArgs<T extends { type: string }> {
  windowCoversEnd: boolean;
  visibleItems: readonly T[];
  allItems: readonly T[];
  userMessageId: (item: T | undefined) => string | null;
}

export function findLastMatching<T, U>(items: readonly T[], pick: (item: T) => U | null): U | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const value = pick(items[i]);
    if (value) return value;
  }
  return null;
}

export function findLastMatchingId<T>(
  items: readonly T[],
  pickId: (item: T) => string | null,
): string | null {
  return findLastMatching(items, pickId);
}

export function selectTailUserMessageId<T extends { type: string }>({
  windowCoversEnd,
  visibleItems,
  allItems,
  userMessageId,
}: SelectTailUserMessageArgs<T>): string | null {
  return findLastMatchingId(windowCoversEnd ? visibleItems : allItems, userMessageId);
}

export interface ResolveRenderPinArgs {
  restoring: boolean;
  newUserSend: boolean;
  sentFromThisRenderer: boolean;
  nearBottom: boolean;
}

export interface ResolveRenderPinDecision {
  clearRestoring: boolean;
  pinToBottom: boolean;
}

export interface ResolveLastUserMessageObservationArgs {
  restoring: boolean;
  tailUserMessageId: string | null;
  previousTailUserMessageId: string | null;
  knownUserMessageIds?: ReadonlySet<string>;
}

export interface ResolveLastUserMessageObservation {
  baselineUserMessageId: string | null;
  isNewUserSend: boolean;
}

export function collectKnownUserMessageIds<T>(
  items: readonly T[],
  userMessageId: (item: T) => string | null,
): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    const id = userMessageId(item);
    if (id) ids.add(id);
  }
  return ids;
}

export function resolveLastUserMessageObservation({
  restoring,
  tailUserMessageId,
  previousTailUserMessageId,
  knownUserMessageIds,
}: ResolveLastUserMessageObservationArgs): ResolveLastUserMessageObservation {
  if (
    tailUserMessageId !== null &&
    tailUserMessageId !== previousTailUserMessageId &&
    knownUserMessageIds?.has(tailUserMessageId)
  ) {
    return { baselineUserMessageId: tailUserMessageId, isNewUserSend: false };
  }
  const baselineUserMessageId =
    restoring && previousTailUserMessageId === null && tailUserMessageId !== null
      ? tailUserMessageId
      : previousTailUserMessageId;
  return {
    baselineUserMessageId,
    isNewUserSend: tailUserMessageId !== null && tailUserMessageId !== baselineUserMessageId,
  };
}

export function resolveRenderPinDecision({
  restoring,
  newUserSend,
  nearBottom,
  sentFromThisRenderer,
}: ResolveRenderPinArgs): ResolveRenderPinDecision {
  if (newUserSend && sentFromThisRenderer) {
    return { clearRestoring: restoring, pinToBottom: true };
  }
  if (restoring) return { clearRestoring: false, pinToBottom: false };
  return { clearRestoring: false, pinToBottom: nearBottom };
}

export interface ResolveSendWindowHandoffArgs {
  isNewUserSend: boolean;
  sentFromThisRenderer: boolean;
  hasWindowAnchor: boolean;
  windowCoversEnd: boolean;
}

export interface ResolveSendWindowHandoff {
  clearWindowAnchor: boolean;
  deferPinToNextRender: boolean;
}

export function resolveSendWindowHandoff({
  isNewUserSend,
  sentFromThisRenderer,
  hasWindowAnchor,
  windowCoversEnd,
}: ResolveSendWindowHandoffArgs): ResolveSendWindowHandoff {
  const clearWindowAnchor = isNewUserSend && sentFromThisRenderer && hasWindowAnchor;
  return {
    clearWindowAnchor,
    deferPinToNextRender: clearWindowAnchor && !windowCoversEnd,
  };
}

export type WindowCoverageLossAction = 'none' | 'handoff-to-tail' | 'preserve-anchor';

export interface ResolveWindowCoverageLossArgs {
  hasWindowAnchor: boolean;
  wasCoveringEnd: boolean;
  windowCoversEnd: boolean;
  wasFollowingTail: boolean;
}

export function resolveWindowCoverageLossAction({
  hasWindowAnchor,
  wasCoveringEnd,
  windowCoversEnd,
  wasFollowingTail,
}: ResolveWindowCoverageLossArgs): WindowCoverageLossAction {
  if (!hasWindowAnchor || !wasCoveringEnd || windowCoversEnd) return 'none';
  return wasFollowingTail ? 'handoff-to-tail' : 'preserve-anchor';
}

export interface ResolveNearBottomArgs {
  wasNearBottom: boolean;
  distanceFromBottom: number;
  scrollDelta: number;
  thresholdPx: number;
  directionDeadZonePx: number;
  atBottomPx?: number;
}

export function resolveNearBottomOnScroll({
  wasNearBottom,
  distanceFromBottom,
  scrollDelta,
  thresholdPx,
  directionDeadZonePx,
  atBottomPx = REPIN_AT_BOTTOM_PX,
}: ResolveNearBottomArgs): boolean {
  if (distanceFromBottom >= thresholdPx) {
    if (!wasNearBottom) return false;
    return scrollDelta >= -directionDeadZonePx;
  }
  if (wasNearBottom) return true;
  if (distanceFromBottom <= atBottomPx && scrollDelta >= 0) return true;
  return scrollDelta > directionDeadZonePx;
}

export interface ResolveEffectiveNearBottomArgs {
  windowCoversEnd: boolean;
  nowNearBottom: boolean;
  wasNearBottom: boolean;
}

export function resolveEffectiveNearBottom({
  windowCoversEnd,
  nowNearBottom,
  wasNearBottom,
}: ResolveEffectiveNearBottomArgs): boolean {
  if (windowCoversEnd) return nowNearBottom;
  return wasNearBottom ? nowNearBottom : false;
}

export function shouldApplyFollowLatestRequest(
  sourceSessionId: string | null | undefined,
  currentSessionId: string | null | undefined,
): boolean {
  return Boolean(sourceSessionId && sourceSessionId === currentSessionId);
}

const sendFollowCancelGenerations = new Map<string, number>();

export function readSendFollowCancelGeneration(sessionId: string | null | undefined): number {
  if (!sessionId) return 0;
  return sendFollowCancelGenerations.get(sessionId) ?? 0;
}

export function bumpSendFollowCancelGeneration(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  sendFollowCancelGenerations.set(sessionId, (sendFollowCancelGenerations.get(sessionId) ?? 0) + 1);
}

export function shouldBumpSendFollowCancelOnScroll({
  wasNearBottom,
  effectiveNearBottom,
}: {
  wasNearBottom: boolean;
  effectiveNearBottom: boolean;
  scrollDelta: number;
  directionDeadZonePx: number;
}): boolean {
  return wasNearBottom && !effectiveNearBottom;
}

export function shouldCommitFollowLatestRequest({
  sourceSessionId,
  currentSessionId,
  startGeneration,
  currentGeneration,
}: {
  sourceSessionId: string | null | undefined;
  currentSessionId: string | null | undefined;
  startGeneration: number;
  currentGeneration: number;
}): boolean {
  if (!shouldApplyFollowLatestRequest(sourceSessionId, currentSessionId)) return false;
  return startGeneration === currentGeneration;
}

const followLatestListeners = new Set<() => void>();
const followLatestRequests = new Map<string, number>();

export function subscribeFollowLatestRequests(onStoreChange: () => void): () => void {
  followLatestListeners.add(onStoreChange);
  return () => {
    followLatestListeners.delete(onStoreChange);
  };
}

export function readFollowLatestRequestKey(sessionId: string | null | undefined): number {
  if (!sessionId) return 0;
  return followLatestRequests.get(sessionId) ?? 0;
}

export function requestFollowLatest(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  followLatestRequests.set(sessionId, (followLatestRequests.get(sessionId) ?? 0) + 1);
  for (const listener of followLatestListeners) listener();
}

export function tryRequestFollowLatest({
  sourceSessionId,
  currentSessionId,
  startGeneration,
}: {
  sourceSessionId: string | null | undefined;
  currentSessionId: string | null | undefined;
  startGeneration: number;
}): boolean {
  if (
    !shouldCommitFollowLatestRequest({
      sourceSessionId,
      currentSessionId,
      startGeneration,
      currentGeneration: readSendFollowCancelGeneration(sourceSessionId),
    })
  ) {
    return false;
  }
  if (!sourceSessionId) return false;
  requestFollowLatest(sourceSessionId);
  return true;
}
