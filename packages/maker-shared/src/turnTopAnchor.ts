export const DEFAULT_TURN_TOP_PADDING_PX = 16;

export type TurnReplyItemKind = 'user' | 'assistant' | 'work' | 'other';

export interface TurnReplyCandidate {
  key: string;
  kind: TurnReplyItemKind;
  hasContent?: boolean;
}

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

export function shouldResetTurnTopOverride(
  previousReplyKey: string | null,
  nextReplyKey: string | null,
): boolean {
  return nextReplyKey !== null && nextReplyKey !== previousReplyKey;
}
