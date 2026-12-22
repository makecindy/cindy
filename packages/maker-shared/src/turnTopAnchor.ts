export const DEFAULT_TURN_TOP_PADDING_PX = 16;
export const MIN_VISIBLE_REPLY_OPENING_PX = 120;

export type TurnReplyItemKind = 'user' | 'assistant' | 'work' | 'other';

export interface TurnReplyCandidate {
  key: string;
  kind: TurnReplyItemKind;
  hasContent?: boolean;
}

export interface LatestTurnAnchor {
  replyKey: string;
  questionKey: string | null;
}

export function findLatestTurnAnchor(
  items: readonly TurnReplyCandidate[],
): LatestTurnAnchor | null {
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
      const questionItem = lastUserIndex >= 0 ? items[lastUserIndex] : null;
      const questionKey =
        questionItem && questionItem.hasContent !== false ? questionItem.key : null;
      return {
        replyKey: item.key,
        questionKey,
      };
    }
  }

  return null;
}

export function findLatestTurnReplyKey(items: readonly TurnReplyCandidate[]): string | null {
  return findLatestTurnAnchor(items)?.replyKey ?? null;
}

export interface QuestionAnchorFitInput {
  leadHeightPx: number;
  readableViewportHeightPx: number;
  topPaddingPx?: number;
  minVisibleReplyOpeningPx?: number;
}

export function shouldAnchorTurnToQuestion(input: QuestionAnchorFitInput): boolean {
  if (!Number.isFinite(input.leadHeightPx) || input.leadHeightPx < 0) return false;
  if (!Number.isFinite(input.readableViewportHeightPx) || input.readableViewportHeightPx <= 0) {
    return false;
  }
  const rawPadding = input.topPaddingPx ?? DEFAULT_TURN_TOP_PADDING_PX;
  const padding = Number.isFinite(rawPadding) ? Math.max(0, rawPadding) : DEFAULT_TURN_TOP_PADDING_PX;
  const rawMinReply = input.minVisibleReplyOpeningPx ?? MIN_VISIBLE_REPLY_OPENING_PX;
  const minReply = Number.isFinite(rawMinReply) ? Math.max(0, rawMinReply) : MIN_VISIBLE_REPLY_OPENING_PX;
  const maxLeadHeight = input.readableViewportHeightPx - padding - minReply;
  return maxLeadHeight > 0 && input.leadHeightPx <= maxLeadHeight;
}

export interface PinnedScrollTopInput {
  scrollHeight: number;
  clientHeight: number;
  anchorTopInContent: number | null;
  topPaddingPx?: number;
  replyHeightPx?: number | null;
  bottomOverlayPx?: number | null;
  allowTopAnchor?: boolean;
}

export interface PinnedScrollTopResult {
  scrollTop: number;
  anchoredAtTop: boolean;
}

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
  const bottomOverlay =
    typeof input.bottomOverlayPx === 'number' && Number.isFinite(input.bottomOverlayPx)
      ? Math.max(0, input.bottomOverlayPx)
      : 0;
  const readableViewportHeight = Math.max(0, safeClientHeight - bottomOverlay);

  if (
    typeof input.replyHeightPx === 'number' &&
    Number.isFinite(input.replyHeightPx) &&
    input.replyHeightPx > 0
  ) {
    if (input.replyHeightPx <= readableViewportHeight - padding) {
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
  anchorIndex?: number | null;
  anchoredTargetIndex?: number | null;
  contentHeight: number;
  viewportHeight: number;
  replyHeight?: number | null;
  anchoredReplyKey: string | null;
  explicitBottomOverrideKey: string | null;
  isOverflowingViewport: boolean;
}

export interface MobileTurnTopAnchorDecision {
  action: 'anchor-reply-top' | 'hold-reply-top' | 'follow-bottom';
  targetIndex: number | null;
  nextAnchoredReplyKey: string | null;
}

export function evaluateMobileTurnTopAnchor(
  input: MobileTurnTopAnchorInput,
): MobileTurnTopAnchorDecision {
  if (!input.replyKey || input.replyIndex < 0) {
    return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
  }

  if (input.explicitBottomOverrideKey === input.replyKey) {
    return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
  }

  const resolvedTargetIndex =
    typeof input.anchorIndex === 'number' && Number.isInteger(input.anchorIndex) && input.anchorIndex >= 0
      ? input.anchorIndex
      : input.replyIndex;

  const overflows =
    input.isOverflowingViewport ||
    (typeof input.replyHeight === 'number' &&
      Number.isFinite(input.replyHeight) &&
      input.viewportHeight > 0 &&
      input.replyHeight > input.viewportHeight - DEFAULT_TURN_TOP_PADDING_PX);

  if (input.anchoredReplyKey === input.replyKey) {
    const previousTargetIndex =
      typeof input.anchoredTargetIndex === 'number'
      && Number.isInteger(input.anchoredTargetIndex)
      && input.anchoredTargetIndex >= 0
        ? input.anchoredTargetIndex
        : null;
    if (previousTargetIndex !== null && previousTargetIndex !== resolvedTargetIndex) {
      if (overflows && input.contentHeight > input.viewportHeight) {
        return {
          action: 'anchor-reply-top',
          targetIndex: resolvedTargetIndex,
          nextAnchoredReplyKey: input.replyKey,
        };
      }
      return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
    }
    return {
      action: 'hold-reply-top',
      targetIndex: resolvedTargetIndex,
      nextAnchoredReplyKey: input.replyKey,
    };
  }

  if (overflows && input.contentHeight > input.viewportHeight) {
    return {
      action: 'anchor-reply-top',
      targetIndex: resolvedTargetIndex,
      nextAnchoredReplyKey: input.replyKey,
    };
  }

  return { action: 'follow-bottom', targetIndex: null, nextAnchoredReplyKey: null };
}

export function shouldResetTurnTopOverride(
  previousReplyKey: string | null,
  nextReplyKey: string | null,
): boolean {
  return nextReplyKey !== null && nextReplyKey !== previousReplyKey;
}
