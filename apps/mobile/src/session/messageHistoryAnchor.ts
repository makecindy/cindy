export interface MobileHistoryAnchor {
  key: string;
  identityKey?: string;
  viewportOffset: number;
  fallbacks?: readonly MobileHistoryAnchorCandidate[];
}

export interface MobileHistoryAnchorCandidate {
  key: string;
  identityKey?: string;
  viewportOffset: number;
}

export interface MobileHistoryAnchorCaptureState<ItemT> {
  data: readonly ItemT[];
  positionAtIndex(index: number): number | undefined;
  scroll: number;
  start: number;
  topOffsetAdjustment?: number;
}

export interface MobileHistoryAnchorResolveState {
  positionByKey(key: string): number | undefined;
  keyByIdentity?(identityKey: string): string | undefined;
  data?: readonly { key: string }[];
  positionAtIndex?(index: number): number | undefined;
  topOffsetAdjustment?: number;
}

export interface MobileHistoryAnchorPendingCorrection {
  requestedAfterNativeScrollSequence: number;
  targetOffset: number;
}

export type MobileHistoryAnchorCorrectionStatus = 'acknowledged' | 'missed' | 'waiting';

export interface AndroidHistoryPrependStage {
  generation: number;
  phase: 'disabling-mvcp' | 'committing';
  forcedAfterCap?: boolean;
}

export interface AndroidHistoryPrependStageInput {
  usesAppOwnedAnchor: boolean;
  hasActiveTransaction: boolean;
  transactionGeneration: number;
  pageCommitted: boolean;
  startProgressKey: string | null;
  incomingProgressKey: string | null;
  stage: AndroidHistoryPrependStage | null;
  hasCommittedSnapshot: boolean;
  snapshotMatchesViewport: boolean;
  committedItemCount: number;
  incomingItemCount: number;
  initialAnchorDone: boolean;
  hasFocusedItem: boolean;
  userInitiated: boolean;
  nearBottom: boolean;
  hasUnfollowedFreshLocalSend: boolean;
}

export interface AndroidHistoryPrependMvcpDisableInput {
  usesAppOwnedAnchor: boolean;
  hasActiveTransaction: boolean;
  transactionGeneration: number;
  stage: AndroidHistoryPrependStage | null;
  holdingPrepend: boolean;
  incomingItemCount: number;
  initialAnchorDone: boolean;
  hasFocusedItem: boolean;
  userInitiated: boolean;
  nearBottom: boolean;
  hasUnfollowedFreshLocalSend: boolean;
}

export interface MobileHistoryTopOffsetState {
  contentLength: number;
  data: readonly unknown[];
  positionAtIndex(index: number): number | undefined;
  scrollLength: number;
  sizeAtIndex(index: number): number | undefined;
}

const MAX_MOBILE_HISTORY_ANCHOR_CANDIDATES = 8;
const MAX_MOBILE_HISTORY_ANCHOR_POSITION_PROBES = 24;
const MOBILE_HISTORY_SHORT_LIST_TOLERANCE = 2;

export function mobileHistoryPrependUsesAppOwnedAnchor(platformOS: string): boolean {
  return platformOS === 'android';
}

export function shouldStageAndroidHistoryPrepend(
  input: AndroidHistoryPrependStageInput,
): boolean {
  if (
    !input.usesAppOwnedAnchor
    || !input.hasActiveTransaction
    || input.pageCommitted
    || input.incomingProgressKey === input.startProgressKey
    || !input.hasCommittedSnapshot
    || !input.snapshotMatchesViewport
    || input.committedItemCount <= 0
    || input.incomingItemCount <= 0
    || !input.initialAnchorDone
    || input.hasFocusedItem
    || (input.userInitiated && input.nearBottom)
    || input.hasUnfollowedFreshLocalSend
  ) {
    return false;
  }
  return input.stage === null
    || (input.stage.generation === input.transactionGeneration
      && input.stage.phase === 'disabling-mvcp');
}

export function shouldDisableAndroidHistoryPrependNativeMvcp(
  input: AndroidHistoryPrependMvcpDisableInput,
): boolean {
  if (
    !input.usesAppOwnedAnchor
    || !input.hasActiveTransaction
    || !input.stage
    || input.stage.generation !== input.transactionGeneration
  ) {
    return false;
  }
  if (input.stage.phase === 'disabling-mvcp') {
    return input.holdingPrepend;
  }
  return input.incomingItemCount > 0
    && input.initialAnchorDone
    && !input.hasFocusedItem
    && !(input.userInitiated && input.nearBottom)
    && !input.hasUnfollowedFreshLocalSend;
}

export function mobileHistoryAnchorCorrectionStatus(
  correction: MobileHistoryAnchorPendingCorrection,
  state: {
    nativeOffset: number;
    nativeScrollSequence: number;
  },
  tolerance: number,
): MobileHistoryAnchorCorrectionStatus {
  if (state.nativeScrollSequence <= correction.requestedAfterNativeScrollSequence) {
    return 'waiting';
  }
  return Number.isFinite(state.nativeOffset)
    && Number.isFinite(correction.targetOffset)
    && Math.abs(state.nativeOffset - correction.targetOffset) <= Math.max(0, tolerance)
    ? 'acknowledged'
    : 'missed';
}

export function mobileHistoryTopOffsetAdjustment(
  state: MobileHistoryTopOffsetState,
  input: {
    baseTopOffset: number;
    bottomPadding: number;
    footerSize: number;
  },
): number {
  const baseTopOffset = Number.isFinite(input.baseTopOffset)
    ? Math.max(0, input.baseTopOffset)
    : 0;
  if (
    state.data.length === 0
    || !Number.isFinite(state.contentLength)
    || !Number.isFinite(state.scrollLength)
    || state.contentLength > state.scrollLength + MOBILE_HISTORY_SHORT_LIST_TOLERANCE
  ) {
    return baseTopOffset;
  }

  const lastIndex = state.data.length - 1;
  const lastPosition = state.positionAtIndex(lastIndex);
  const lastSize = state.sizeAtIndex(lastIndex);
  if (!Number.isFinite(lastPosition) || !Number.isFinite(lastSize)) return baseTopOffset;

  const footerSize = Number.isFinite(input.footerSize) ? Math.max(0, input.footerSize) : 0;
  const bottomPadding = Number.isFinite(input.bottomPadding)
    ? Math.max(0, input.bottomPadding)
    : 0;
  const measuredLeadingSpace = state.contentLength
    - footerSize
    - bottomPadding
    - (lastPosition as number)
    - (lastSize as number);
  return Number.isFinite(measuredLeadingSpace)
    ? Math.max(baseTopOffset, measuredLeadingSpace)
    : baseTopOffset;
}

function findClosestMobileHistoryAnchorIndex<ItemT>(
  state: MobileHistoryAnchorCaptureState<ItemT>,
): number | null {
  if (Number.isInteger(state.start) && state.start >= 0 && state.start < state.data.length) {
    return state.start;
  }

  let lower = 0;
  let upper = state.data.length - 1;
  let containingIndex: number | null = null;
  let firstFollowingIndex: number | null = null;
  const dataScroll = state.scroll - (state.topOffsetAdjustment ?? 0);
  while (lower <= upper) {
    const index = Math.floor((lower + upper) / 2);
    const position = state.positionAtIndex(index);
    if (!Number.isFinite(position)) break;
    if ((position as number) <= dataScroll) {
      containingIndex = index;
      lower = index + 1;
    } else {
      firstFollowingIndex = index;
      upper = index - 1;
    }
  }
  return containingIndex ?? firstFollowingIndex;
}

export function captureMobileHistoryAnchor<ItemT>(
  state: MobileHistoryAnchorCaptureState<ItemT>,
  keyOf: (item: ItemT) => string,
  identityOf?: (item: ItemT) => string | undefined,
): MobileHistoryAnchor | null {
  if (!Number.isFinite(state.scroll)) return null;
  const topOffsetAdjustment = Number.isFinite(state.topOffsetAdjustment)
    ? state.topOffsetAdjustment as number
    : 0;

  const closestIndex = findClosestMobileHistoryAnchorIndex(state);
  if (closestIndex === null) return null;
  const candidates: MobileHistoryAnchorCandidate[] = [];
  const seenKeys = new Set<string>();
  let positionProbes = 0;
  for (
    let distance = 0;
    candidates.length < MAX_MOBILE_HISTORY_ANCHOR_CANDIDATES
      && positionProbes < MAX_MOBILE_HISTORY_ANCHOR_POSITION_PROBES;
    distance++
  ) {
    const indices = distance === 0
      ? [closestIndex]
      : [closestIndex + distance, closestIndex - distance];
    let hasIndexInRange = false;
    for (const index of indices) {
      if (index < 0 || index >= state.data.length) continue;
      hasIndexInRange = true;
      if (positionProbes >= MAX_MOBILE_HISTORY_ANCHOR_POSITION_PROBES) break;
      positionProbes += 1;
      const key = keyOf(state.data[index]);
      const position = state.positionAtIndex(index);
      if (!key || seenKeys.has(key) || !Number.isFinite(position)) continue;
      seenKeys.add(key);
      const identityKey = identityOf?.(state.data[index]);
      candidates.push({
        key,
        ...(identityKey && identityKey !== key ? { identityKey } : {}),
        viewportOffset: (position as number) + topOffsetAdjustment - state.scroll,
      });
      if (
        candidates.length >= MAX_MOBILE_HISTORY_ANCHOR_CANDIDATES
        || positionProbes >= MAX_MOBILE_HISTORY_ANCHOR_POSITION_PROBES
      ) break;
    }
    if (!hasIndexInRange) break;
  }
  if (candidates.length === 0) return null;

  const startKey = keyOf(state.data[closestIndex]);
  candidates.sort((left, right) => {
    if (left.key === startKey) return -1;
    if (right.key === startKey) return 1;
    return Math.abs(left.viewportOffset) - Math.abs(right.viewportOffset);
  });

  const [primary, ...fallbacks] = candidates.slice(0, MAX_MOBILE_HISTORY_ANCHOR_CANDIDATES);
  return {
    ...primary,
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

export function resolveMobileHistoryAnchorOffset(
  anchor: MobileHistoryAnchor,
  state: MobileHistoryAnchorResolveState,
): number | null {
  const candidates: readonly MobileHistoryAnchorCandidate[] = [anchor, ...(anchor.fallbacks ?? [])];
  for (const candidate of candidates) {
    let currentKey = candidate.key;
    let position = state.positionByKey(currentKey);
    if (
      !Number.isFinite(position)
      && state.data
      && state.positionAtIndex
    ) {
      const index = state.data.findIndex((item) => item.key === currentKey);
      if (index >= 0) position = state.positionAtIndex(index);
    }
    if (!Number.isFinite(position) && candidate.identityKey && state.keyByIdentity) {
      const replacementKey = state.keyByIdentity(candidate.identityKey);
      if (replacementKey) {
        currentKey = replacementKey;
        position = state.positionByKey(currentKey);
        if (
          !Number.isFinite(position)
          && state.data
          && state.positionAtIndex
        ) {
          const index = state.data.findIndex((item) => item.key === currentKey);
          if (index >= 0) position = state.positionAtIndex(index);
        }
      }
    }
    if (Number.isFinite(position)) {
      const topOffsetAdjustment = Number.isFinite(state.topOffsetAdjustment)
        ? state.topOffsetAdjustment as number
        : 0;
      return Math.max(
        0,
        (position as number) + topOffsetAdjustment - candidate.viewportOffset,
      );
    }
  }
  return null;
}

export function isMobileHistoryAnchorSettled(
  currentOffset: number,
  targetOffset: number,
  previousTargetOffset: number | null,
  tolerance: number,
): boolean {
  return Number.isFinite(currentOffset)
    && Number.isFinite(targetOffset)
    && previousTargetOffset !== null
    && Math.abs(currentOffset - targetOffset) <= tolerance
    && Math.abs(previousTargetOffset - targetOffset) <= tolerance;
}

export interface MobileReadingRows {
  detached: boolean;
  firstKey: string | null;
  viewportKey: string;
  focusKey: number | string | null | undefined;
  followKey: number | string | null | undefined;
}

export function shouldHoldMobileReadingRow(
  previous: MobileReadingRows,
  next: MobileReadingRows,
  usesAppOwnedAnchor: boolean,
): boolean {
  const retargeted = next.focusKey != null && previous.focusKey !== next.focusKey;
  if (!previous.detached || previous.viewportKey !== next.viewportKey
    || retargeted || previous.followKey !== next.followKey) return false;
  return !next.detached || (!usesAppOwnedAnchor && previous.firstKey !== next.firstKey);
}

export const MOBILE_FOCUS_SETTLE_MAX_MS = 10_000;
const MOBILE_FOCUS_SETTLE_STABLE_FRAMES = 30;
const MOBILE_FOCUS_SETTLE_FALLBACK_FRAMES = 60;
const MOBILE_FOCUS_SETTLE_RETRY_FRAMES = 8;

export interface MobileFocusSettleSample {
  target: number;
  offset: number;
  stableFrames: number;
}

export function stepMobileFocusSettle(
  previous: MobileFocusSettleSample | undefined,
  input: {
    anchorOffset: number;
    nativeOffset: number;
    contentHeight: number;
    viewportHeight: number;
    targetMeasured: boolean;
    tolerance: number;
  },
): { sample: MobileFocusSettleSample; scroll: boolean; settled: boolean } {
  const target = input.contentHeight > 0 && input.viewportHeight > 0
    ? Math.min(input.anchorOffset, Math.max(0, input.contentHeight - input.viewportHeight))
    : input.anchorOffset;
  const stable = previous !== undefined
    && Math.abs(previous.target - target) <= input.tolerance
    && Math.abs(previous.offset - input.nativeOffset) <= input.tolerance;
  const stableFrames = stable ? previous.stableFrames + 1 : 0;
  const aligned = Math.abs(input.nativeOffset - target) <= input.tolerance;
  return {
    sample: { target, offset: input.nativeOffset, stableFrames },
    scroll: !aligned && stableFrames % MOBILE_FOCUS_SETTLE_RETRY_FRAMES === 0,
    settled: stableFrames >= (aligned && input.targetMeasured
      ? MOBILE_FOCUS_SETTLE_STABLE_FRAMES
      : MOBILE_FOCUS_SETTLE_FALLBACK_FRAMES),
  };
}
