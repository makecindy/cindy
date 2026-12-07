/**
 * Zero-dependency pure state machine and scroll anchor computations
 * for pinning the reading view to the top of the latest assistant turn reply.
 */

export const DEFAULT_TURN_TOP_PADDING_PX = 16;

export type TurnReplyItemKind = 'user' | 'assistant' | 'work' | 'other';

export interface TurnReplyCandidate {
  key: string;
  kind: TurnReplyItemKind;
  hasContent?: boolean;
}

/**
 * Finds the latest turn reply key to anchor to:
 * - Walks from the end to find the latest `kind === 'user'` item index.
 * - Finds the latest `kind === 'work'` item after the latest user item.
 * - Searches forward from after the latest work item (or user item if no work item)
 *   for the first item with `kind === 'assistant' && item.hasContent !== false`.
 * - Trailing 'other' metadata items after the assistant do not displace it.
 * - Returns its key, or `null` if none exists.
 */
export function findLatestTurnReplyKey(items: readonly TurnReplyCandidate[]): string | null {
  let lastUserIndex = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].kind === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  const afterUserStart = lastUserIndex >= 0 ? lastUserIndex + 1 : 0;
  let lastWorkIndex = -1;
  for (let i = items.length - 1; i >= afterUserStart; i -= 1) {
    if (items[i].kind === 'work') {
      lastWorkIndex = i;
      break;
    }
  }

  const startIndex = Math.max(lastUserIndex, lastWorkIndex) + 1;
  for (let i = startIndex; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'assistant' && item.hasContent !== false) {
      return item.key;
    }
  }

  return null;
}

export interface PinnedScrollTopInput {
  scrollHeight: number;
  clientHeight: number;
  /** Top offset of the latest assistant reply element in scroll-content coordinates (px). Null if not measurable / not found. */
  anchorTopInContent: number | null;
  /** Visual breathing room above the reply top (default DEFAULT_TURN_TOP_PADDING_PX = 16). */
  topPaddingPx?: number;
  /** Measured or estimated height of the reply item itself (px). */
  replyHeightPx?: number | null;
  /** True when clamping at reply top is allowed (false when user explicitly overrode to follow bottom for this reply). */
  allowTopAnchor?: boolean;
}

export interface PinnedScrollTopResult {
  scrollTop: number;
  anchoredAtTop: boolean;
}

/**
 * Computes the desired scrollTop for turn-top anchoring.
 *
 * When clamping at the reply top is enabled and the reply top is above the maximum scroll boundary
 * (i.e. the reply extends past the viewport bottom), scroll is pinned near the reply top.
 * Otherwise, scroll defaults to the standard maxScrollTop (bottom).
 */
export function computePinnedScrollTop(input: PinnedScrollTopInput): PinnedScrollTopResult {
  const safeScrollHeight = Number.isFinite(input.scrollHeight) ? input.scrollHeight : 0;
  const safeClientHeight = Number.isFinite(input.clientHeight) ? input.clientHeight : 0;
  const maxScrollTop = Math.max(0, Math.round(safeScrollHeight - safeClientHeight));

  if (
    !input.allowTopAnchor ||
    input.anchorTopInContent === null ||
    !Number.isFinite(input.anchorTopInContent)
  ) {
    return { scrollTop: maxScrollTop, anchoredAtTop: false };
  }

  const rawPadding = input.topPaddingPx ?? DEFAULT_TURN_TOP_PADDING_PX;
  const padding = Number.isFinite(rawPadding) ? rawPadding : DEFAULT_TURN_TOP_PADDING_PX;

  if (
    typeof input.replyHeightPx === 'number' &&
    Number.isFinite(input.replyHeightPx) &&
    input.replyHeightPx > 0
  ) {
    if (input.replyHeightPx <= safeClientHeight - padding) {
      return { scrollTop: maxScrollTop, anchoredAtTop: false };
    }
  }

  const anchorScrollTop = Math.max(0, Math.round(input.anchorTopInContent - padding));

  if (maxScrollTop > anchorScrollTop) {
    return { scrollTop: anchorScrollTop, anchoredAtTop: true };
  }

  return { scrollTop: maxScrollTop, anchoredAtTop: false };
}

export interface MobileTurnTopAnchorInput {
  replyKey: string | null;
  replyIndex: number;
  contentHeight: number;
  viewportHeight: number;
  /** Estimated or measured height of the reply item itself, if known. */
  replyHeight?: number | null;
  /** Key of the reply already anchored at top (prevents repeated scrollToIndex jumps). */
  anchoredReplyKey: string | null;
  /** Key of the reply the user explicitly chose to follow at bottom (e.g. tapped JumpToBottom). */
  explicitBottomOverrideKey: string | null;
  /** True if the reply is actively streaming/growing or has just overflowed the viewport. */
  isOverflowingViewport: boolean;
}

export interface MobileTurnTopAnchorDecision {
  action: 'anchor-reply-top' | 'hold-reply-top' | 'follow-bottom';
  targetIndex: number | null;
  nextAnchoredReplyKey: string | null;
}

/**
 * Evaluates anchor state for virtualized / indexed lists (e.g. FlashList / FlatList on mobile).
 */
export function evaluateMobileTurnTopAnchor(
  input: MobileTurnTopAnchorInput,
): MobileTurnTopAnchorDecision {
  if (!input.replyKey || input.replyIndex < 0) {
    return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
  }

  if (input.explicitBottomOverrideKey === input.replyKey) {
    return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
  }

  if (input.anchoredReplyKey === input.replyKey) {
    return {
      action: 'hold-reply-top',
      targetIndex: input.replyIndex,
      nextAnchoredReplyKey: input.replyKey,
    };
  }

  const overflows =
    input.isOverflowingViewport ||
    (typeof input.replyHeight === 'number' &&
      Number.isFinite(input.replyHeight) &&
      input.viewportHeight > 0 &&
      input.replyHeight > input.viewportHeight - DEFAULT_TURN_TOP_PADDING_PX);

  if (overflows && input.contentHeight > input.viewportHeight) {
    return {
      action: 'anchor-reply-top',
      targetIndex: input.replyIndex,
      nextAnchoredReplyKey: input.replyKey,
    };
  }

  return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
}

/**
 * Decides whether user bottom follow override should be cleared when transitioning turns.
 */
export function shouldResetTurnTopOverride(
  previousReplyKey: string | null,
  nextReplyKey: string | null,
): boolean {
  return nextReplyKey !== null && nextReplyKey !== previousReplyKey;
}
