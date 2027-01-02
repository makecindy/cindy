import type { LegendListRef } from '@legendapp/list/react-native';
import {
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  historyPrefetchThreshold,
  isNearMessageListBottom,
  type MessageScrollMetrics,
} from '@cindy/maker-shared/message-window';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  MIN_VISIBLE_REPLY_OPENING_PX,
  evaluateMobileTurnTopAnchor,
  findLatestTurnReplyKey,
  shouldAnchorTurnToQuestion,
  shouldResetTurnTopOverride,
  type MobileTurnTopAnchorDecision,
  type MobileTurnTopAnchorInput,
  type TurnReplyCandidate,
  type TurnReplyItemKind,
} from '@cindy/maker-shared/turn-top-anchor';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import type { SessionComposerSlot } from '@cindy/maker-shared/session-operation';
import { spacing } from '@/theme/tokens';
import {
  countRunningAgentTasks,
  type MobileMessageRenderItem,
  type MobileWorkChildItem,
} from '@/session/messageRenderModel';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';

export {
  DEFAULT_TURN_TOP_PADDING_PX,
  MIN_VISIBLE_REPLY_OPENING_PX,
  evaluateMobileTurnTopAnchor,
  findLatestTurnReplyKey,
  shouldAnchorTurnToQuestion,
  shouldResetTurnTopOverride,
  type MobileTurnTopAnchorDecision,
  type MobileTurnTopAnchorInput,
};

export {
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  DEFAULT_LOAD_EARLIER_THRESHOLD,
  buildMessageLoadEarlierAction,
  buildSearchLoadEarlierAction,
  evaluateMessageWindowUpdate,
  isNearMessageListBottom,
  isNearMessageListTop,
  shouldAutoFollowMessages,
  shouldShowNewMessageIndicator,
  type MessageLoadEarlierActionPresentation,
  type MessageScrollMetrics,
  type MessageWindowChangeKind,
  type MessageWindowUpdateDecision,
} from '@cindy/maker-shared/message-window';

export const MOBILE_MESSAGE_LIST_BOTTOM_PADDING = 132;
export const MOBILE_NEAR_BOTTOM_THRESHOLD =
  DEFAULT_NEAR_BOTTOM_THRESHOLD + MOBILE_MESSAGE_LIST_BOTTOM_PADDING;

export function mobileMessageListBottomPadding(bottomOverlayHeight?: number, contentBottomInset?: number): number {
  if (typeof contentBottomInset === 'number' && Number.isFinite(contentBottomInset)) {
    return Math.max(0, Math.ceil(contentBottomInset));
  }
  if (typeof bottomOverlayHeight !== 'number' || !Number.isFinite(bottomOverlayHeight)) {
    return MOBILE_MESSAGE_LIST_BOTTOM_PADDING;
  }
  return Math.max(MOBILE_MESSAGE_LIST_BOTTOM_PADDING, Math.ceil(bottomOverlayHeight));
}

export interface SessionContentBottomInsetInput {
  bottomOverlayHeight?: number;
  companionInlineInteraction: boolean;
  inlineFeedbackInteraction: boolean;
  shareSelectionActive: boolean;
  composerSlot: SessionComposerSlot;
  nativeComposerFrameAvailable: boolean;
  inlineGap: number;
}

export function resolveSessionContentBottomInset(
  input: SessionContentBottomInsetInput,
): number | undefined {
  const measuredOverlayHeight = typeof input.bottomOverlayHeight === 'number'
    && Number.isFinite(input.bottomOverlayHeight)
    && input.bottomOverlayHeight > 0
    ? input.bottomOverlayHeight
    : 0;
  if (input.companionInlineInteraction && !input.inlineFeedbackInteraction && !input.shareSelectionActive) {
    if (input.composerSlot === 'pending-interaction') {
      return input.inlineGap;
    }
    return (measuredOverlayHeight || MOBILE_MESSAGE_LIST_BOTTOM_PADDING) + input.inlineGap;
  }
  if (input.nativeComposerFrameAvailable && input.composerSlot === 'editable' && !input.shareSelectionActive) {
    return measuredOverlayHeight > 0 ? measuredOverlayHeight : MOBILE_MESSAGE_LIST_BOTTOM_PADDING;
  }
  return undefined;
}

export function mobileMessageListNearBottomThreshold(bottomOverlayHeight?: number): number {
  return DEFAULT_NEAR_BOTTOM_THRESHOLD + mobileMessageListBottomPadding(bottomOverlayHeight);
}

export function isNearMobileMessageListBottom(
  metrics: MessageScrollMetrics,
  bottomOverlayHeight?: number,
): boolean {
  return isNearMessageListBottom(metrics, mobileMessageListNearBottomThreshold(bottomOverlayHeight));
}

export function mobileMessageListEndOffset(metrics: MessageScrollMetrics): number {
  return Math.max(0, metrics.contentHeight - metrics.viewportHeight);
}

export function mobileMessageListEffectiveContentHeight(
  nativeHeight: number,
  legendLength: number | undefined,
  trailingGap: number,
): number {
  if (legendLength === undefined || !Number.isFinite(legendLength)) return nativeHeight;
  const nativeLength = legendLength - trailingGap;
  return nativeLength > nativeHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE ? nativeLength : nativeHeight;
}

export const MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE = 8;

export const MOBILE_FOLLOW_REPIN_DIRECTION_DEAD_ZONE = 1;

export const MOBILE_FOLLOW_REPIN_END_TOLERANCE = 24;

const MOBILE_FOLLOW_MIN_SCROLLABLE_PX = 1;

export interface MobileFollowUnpinInput {
  dragging: boolean;
  dragStartOffsetY: number | null;
  metrics: MessageScrollMetrics;
}

export function shouldUnpinMobileFollowOnDrag(input: MobileFollowUnpinInput): boolean {
  if (!input.dragging || input.dragStartOffsetY === null) return false;
  const endOffset = mobileMessageListEndOffset(input.metrics);
  if (endOffset <= MOBILE_FOLLOW_MIN_SCROLLABLE_PX) return false;
  const effectiveStartOffsetY = Math.min(input.dragStartOffsetY, endOffset);
  return input.metrics.offsetY < effectiveStartOffsetY - MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE;
}

export interface MobileViewportExpandRepinInput {
  previousViewportHeight: number;
  nextViewportHeight: number;
  contentHeight: number;
  offsetY: number;
}

export function shouldRepinMobileFollowOnViewportExpand(
  input: MobileViewportExpandRepinInput,
): boolean {
  if (
    input.previousViewportHeight <= 0
    || input.nextViewportHeight <= input.previousViewportHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE
    || input.contentHeight <= 0
  ) return false;
  const nextEndOffset = Math.max(0, input.contentHeight - input.nextViewportHeight);
  return input.offsetY >= nextEndOffset - MOBILE_ANCHOR_VERIFY_TOLERANCE;
}

export interface MobileNearBottomResolveInput {
  wasNearBottom: boolean;
  metrics: MessageScrollMetrics;
  scrollDelta: number;
  bottomOverlayHeight?: number;
  programmaticScrollInFlight?: boolean;
}

export function resolveMobileNearBottomOnScroll(input: MobileNearBottomResolveInput): boolean {
  if (input.programmaticScrollInFlight) return input.wasNearBottom;
  const { contentHeight, offsetY, viewportHeight } = input.metrics;
  if (contentHeight <= viewportHeight) return true;
  if (!input.wasNearBottom) {
    return input.scrollDelta > MOBILE_FOLLOW_REPIN_DIRECTION_DEAD_ZONE
      && mobileMessageListEndOffset(input.metrics) - offsetY <= MOBILE_FOLLOW_REPIN_END_TOLERANCE;
  }
  if (isNearMobileMessageListBottom(input.metrics, input.bottomOverlayHeight)) return true;
  return input.scrollDelta >= -MOBILE_FOLLOW_REPIN_DIRECTION_DEAD_ZONE;
}

export interface MobileHistoryBrowseIntentInput {
  historyBrowseIntent: boolean;
  userControllingScroll: boolean;
}

export function shouldPreserveMobileHistoryBrowseIntent(
  input: MobileHistoryBrowseIntentInput,
): boolean {
  return input.historyBrowseIntent && !input.userControllingScroll;
}

export const MOBILE_FOLLOW_END_PIN_HEIGHT_DEAD_ZONE = 2;
export const MOBILE_FOLLOW_END_PIN_WINDOW_MS = 1000;
export const MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW = 6;
export const MOBILE_FOLLOW_END_PIN_SUPPRESS_MS = 2000;

export interface MobileFollowEndPinState {
  lastPinnedHeight: number;
  lastObservedHeight: number;
  lastDirection: 1 | -1 | 0;
  reversalTimestamps: number[];
  suppressedUntil: number;
  hasTripped: boolean;
}

export function createMobileFollowEndPinState(): MobileFollowEndPinState {
  return {
    lastPinnedHeight: 0,
    lastObservedHeight: 0,
    lastDirection: 0,
    reversalTimestamps: [],
    suppressedUntil: 0,
    hasTripped: false,
  };
}

export interface MobileFollowEndPinDecision {
  shouldScroll: boolean;
  suppressionStarted: boolean;
  trippedNow: boolean;
}

export function evaluateMobileFollowEndContentSizePin(
  state: MobileFollowEndPinState,
  input: { now: number; contentHeight: number },
): MobileFollowEndPinDecision {
  const { now, contentHeight } = input;
  let suppressionStarted = false;
  let trippedNow = false;
  const observedDelta = contentHeight - state.lastObservedHeight;
  if (Math.abs(observedDelta) > MOBILE_FOLLOW_END_PIN_HEIGHT_DEAD_ZONE) {
    const direction: 1 | -1 = observedDelta > 0 ? 1 : -1;
    if (state.lastDirection !== 0 && direction !== state.lastDirection) {
      const windowStart = now - MOBILE_FOLLOW_END_PIN_WINDOW_MS;
      state.reversalTimestamps = state.reversalTimestamps.filter((at) => at > windowStart);
      state.reversalTimestamps.push(now);
      if (
        state.reversalTimestamps.length >= MOBILE_FOLLOW_END_PIN_MAX_REVERSALS_PER_WINDOW
        && state.suppressedUntil <= now
      ) {
        state.suppressedUntil = now + MOBILE_FOLLOW_END_PIN_SUPPRESS_MS;
        suppressionStarted = true;
        trippedNow = !state.hasTripped;
        state.hasTripped = true;
      }
    }
    state.lastDirection = direction;
    state.lastObservedHeight = contentHeight;
  }
  if (state.suppressedUntil > now) {
    return { shouldScroll: false, suppressionStarted, trippedNow };
  }
  if (Math.abs(contentHeight - state.lastPinnedHeight) <= MOBILE_FOLLOW_END_PIN_HEIGHT_DEAD_ZONE) {
    return { shouldScroll: false, suppressionStarted: false, trippedNow: false };
  }
  state.lastPinnedHeight = contentHeight;
  return { shouldScroll: true, suppressionStarted: false, trippedNow: false };
}

export const MOBILE_ANCHOR_VERIFY_TOLERANCE = 2;
export const MOBILE_NATIVE_MISS_SETTLED_FRAMES = 3;
export const MOBILE_TURN_TOP_ANCHOR_MAX_MS = 3000;

export const MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS = 6;

export const MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS = 75;

export const MOBILE_MVCP_SETTLE_QUIET_MS = 120;

export function mobileMvcpSettleDeadline(previousDeadline: number, now: number): number {
  return Math.max(previousDeadline, now + MOBILE_MVCP_SETTLE_QUIET_MS);
}

export function isMobileMvcpSettling(now: number, settleAt: number): boolean {
  return now < settleAt;
}

export function mobileMessageListKeysSignature(keys: readonly string[]): string {
  return keys.join('\0');
}

export interface MobileAnchorVerifyInput {
  attempts: number;
  listVisible: boolean;
  metrics: MessageScrollMetrics;
  preserveVisibleContentPosition: boolean;
  stickToLatest: boolean;
  userControllingScroll: boolean;
  waitRounds: number;
}

export type MobileAnchorVerifyAction =
  | 'settled'
  | 'retry'
  | 'wait'
  | 'give-up';

export function evaluateMobileAnchorVerify(input: MobileAnchorVerifyInput): MobileAnchorVerifyAction {
  if (!input.stickToLatest || !input.listVisible) return 'settled';
  const { contentHeight, offsetY, viewportHeight } = input.metrics;
  if (input.userControllingScroll || input.preserveVisibleContentPosition || contentHeight <= 0 || viewportHeight <= 0) {
    return input.waitRounds >= MOBILE_ANCHOR_VERIFY_MAX_WAIT_ROUNDS ? 'give-up' : 'wait';
  }
  const endOffset = mobileMessageListEndOffset(input.metrics);
  if (Math.abs(offsetY - endOffset) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) return 'settled';
  if (input.attempts >= MOBILE_ANCHOR_VERIFY_MAX_ATTEMPTS) return 'give-up';
  return 'retry';
}

const MOBILE_MESSAGE_LIST_TOP_GAP = 8;
const MOBILE_FOCUS_TOP_MAX_LEAD_PX = 48;
const MOBILE_FOCUS_ANIMATED_MAX_DISTANCE_RATIO = 1.5;

export function mobileMessageListTopPadding(topOverlayHeight?: number): number {
  if (typeof topOverlayHeight !== 'number' || !Number.isFinite(topOverlayHeight) || topOverlayHeight <= 0) {
    return 0;
  }
  return Math.ceil(topOverlayHeight) + MOBILE_MESSAGE_LIST_TOP_GAP;
}

export function computeMobileFocusViewportOffset(input: {
  topOverlayHeight: number;
  bottomOverlayHeight: number;
  viewportHeight: number;
}): number {
  const topInset = Math.max(0, Number.isFinite(input.topOverlayHeight) ? input.topOverlayHeight : 0);
  const bottomInset = Math.max(0, Number.isFinite(input.bottomOverlayHeight) ? input.bottomOverlayHeight : 0);
  const viewportHeight = Math.max(0, Number.isFinite(input.viewportHeight) ? input.viewportHeight : 0);
  const readableHeight = Math.max(0, viewportHeight - topInset - bottomInset);
  if (readableHeight <= 0) return topInset + DEFAULT_TURN_TOP_PADDING_PX;
  const lead = Math.min(
    MOBILE_FOCUS_TOP_MAX_LEAD_PX,
    Math.max(DEFAULT_TURN_TOP_PADDING_PX, Math.round(readableHeight * 0.08)),
  );
  return topInset + lead;
}

export function shouldAnimateMobileFocusScroll(input: {
  listRevealed: boolean;
  initialRevealAnimating: boolean;
  targetMeasured: boolean;
  currentOffset: number;
  estimatedTargetOffset: number | null;
  viewportHeight: number;
}): boolean {
  if (!input.listRevealed || input.initialRevealAnimating) return false;
  if (!input.targetMeasured || input.estimatedTargetOffset === null) return false;
  if (!Number.isFinite(input.viewportHeight) || input.viewportHeight <= 0) return false;
  return Math.abs(input.currentOffset - input.estimatedTargetOffset)
    <= input.viewportHeight * MOBILE_FOCUS_ANIMATED_MAX_DISTANCE_RATIO;
}

export interface MobileTopPaddingCompensationInput {
  previousTopPadding: number;
  nextTopPadding: number;
  offsetY: number;
  stickToLatest: boolean;
  preserveVisibleContentPosition: boolean;
  listVisible: boolean;
}

export function mobileTopPaddingCompensationOffset(input: MobileTopPaddingCompensationInput): number | null {
  const delta = input.nextTopPadding - input.previousTopPadding;
  if (delta === 0) return null;
  if (input.stickToLatest || input.preserveVisibleContentPosition || !input.listVisible) return null;
  if (input.offsetY <= 0) return null;
  return Math.max(0, input.offsetY + delta);
}

export function mobileLoadEarlierPrefetchThreshold(viewportHeight: number): number {
  return historyPrefetchThreshold(viewportHeight);
}

export interface MobileAutoLoadEarlierDecisionInput {
  actionDisabled: boolean;
  actionVisible: boolean;
  atEnd: boolean;
  atStart: boolean;
  progressKey: string | null;
  initialAutoFillAllowed: boolean;
  lastAttemptedProgressKey: string | null;
  nearStart: boolean;
  userScrolledForOlder: boolean;
}

export function shouldAutoLoadEarlier(input: MobileAutoLoadEarlierDecisionInput): boolean {
  if (
    !input.userScrolledForOlder
    && (!input.initialAutoFillAllowed || !input.atStart || !input.atEnd)
  ) return false;
  if (!input.actionVisible || input.actionDisabled) return false;
  if (!input.nearStart) return false;
  if (input.atEnd && input.userScrolledForOlder && !input.atStart) return false;
  if (!input.progressKey) return false;
  return input.lastAttemptedProgressKey !== input.progressKey;
}

export function findMobileRenderItemKeyByClientId(
  items: readonly MobileMessageRenderItem[],
  clientId: string | null | undefined,
): string | null {
  if (!clientId) return null;
  let foldedFallbackKey: string | null = null;
  for (const item of items) {
    const key = findClientIdInRenderItem(item, clientId, item.key);
    if (!key) continue;
    if (item.type === 'work_group' || item.type === 'subagent_group') {
      if (!foldedFallbackKey) foldedFallbackKey = key;
      continue;
    }
    return key;
  }
  return foldedFallbackKey;
}

function findClientIdInRenderItem(
  item: MobileMessageRenderItem | MobileWorkChildItem,
  clientId: string,
  scrollTargetKey: string,
): string | null {
  if (item.type === 'message'
    && (mobileMessageClientId(item.message) === clientId || item.collapsedClientIds?.includes(clientId))) {
    return scrollTargetKey;
  }
  if (item.type === 'thinking' && mobileMessageClientId(item.message) === clientId) {
    return scrollTargetKey;
  }
  if (item.type === 'tool_group' || item.type === 'tool_media') {
    return item.tools.some((tool) => (tool.source.clientId || tool.source.id || tool.key) === clientId)
      ? scrollTargetKey
      : null;
  }
  if (item.type === 'agent_task') {
    const tool = item.toolCall;
    return tool && (tool.source.clientId || tool.source.id || tool.key) === clientId ? scrollTargetKey : null;
  }
  if (item.type === 'work_group') {
    for (const child of item.children) {
      const key = findClientIdInRenderItem(child, clientId, scrollTargetKey);
      if (key) return key;
    }
  }
  if (item.type === 'subagent_group') {
    for (const child of item.childItems) {
      const key = findClientIdInRenderItem(child, clientId, scrollTargetKey);
      if (key) return key;
    }
  }
  if (item.type === 'silent_turns') {
    return findMobileRenderItemKeyByClientId(item.turns.flatMap(turn => turn.items), clientId);
  }
  return null;
}

function mobileMessageClientId(message: NormalizedRemoteMessage): string {
  return message.source.clientId || message.source.id || message.key;
}

export type MobileTurnReplyLike = MobileMessageRenderItem;

function extractMessageBody(item: MobileMessageRenderItem): string {
  if (item.type !== 'message' || !item.message) return '';
  if (typeof item.message.body === 'string') return item.message.body;
  const content = (item.message as unknown as { content?: unknown })?.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  return '';
}

function isMessageSyntheticTrigger(message: NormalizedRemoteMessage | undefined): boolean {
  if (!message) return false;
  if (message.isSyntheticTrigger === true) return true;
  const role = message.role ?? message.kind;
  if (role === 'user') {
    if ((message as any).isSynthetic === true || (message.source as any)?.synthetic === true) return true;
    if ((message.source as any)?.agentMeta?.synthetic === true || (message as any).agentMeta?.synthetic === true) return true;
  }
  const text = typeof message.body === 'string' ? message.body : typeof (message as any).content === 'string' ? (message as any).content : '';
  if (typeof text === 'string' && (text.startsWith('[UI_ACTION_TRIGGER]') || text.startsWith('remote-exec-bg:'))) return true;
  return false;
}

function isNewTurnAssistant(message: NormalizedRemoteMessage | undefined, previousCompleted: boolean): boolean {
  if (!message) return false;
  if (previousCompleted) return true;
  if ((message as any).isSynthetic === true || (message.source as any)?.synthetic === true) return true;
  if ((message.source as any)?.agentMeta?.synthetic === true || (message as any).agentMeta?.synthetic === true) return true;
  return false;
}

function findMobileTurnReplyEndIndex(
  items: readonly MobileMessageRenderItem[],
  startIndex: number,
): number {
  let endIndex = startIndex;
  for (let j = startIndex + 1; j < items.length; j += 1) {
    const cur = items[j];
    if (cur.type !== 'message' || !cur.message) break;
    const role = cur.message.role ?? cur.message.kind;
    if (role !== 'assistant' || cur.message.systemCardType) break;
    const curPhase = (cur.message as any)?.assistantPhase
      ?? (cur.message as any)?.source?.agentMeta?.assistantPhase
      ?? (cur.message as any)?.agentMeta?.assistantPhase;
    if (curPhase === 'commentary') break;
    const prev = items[j - 1];
    if (
      prev.type === 'message'
      && prev.message
      && (prev.message.turnCompleted === true || prev.message.isTurnFinalAssistant === true)
    ) {
      break;
    }
    if (
      (cur.message as any).isSynthetic === true
      || (cur.message.source as any)?.synthetic === true
      || (cur.message.source as any)?.agentMeta?.synthetic === true
    ) {
      break;
    }
    endIndex = j;
  }
  return endIndex;
}

export function mobileSplitReplyOpening(items: readonly MobileMessageRenderItem[], tailIndex: number) {
  const tail = items[tailIndex];
  if (tailIndex < 1 || tail?.type !== 'message' || tail.message.kind !== 'assistant') return;
  const previous = items[tailIndex - 1];
  if (previous.type !== 'message' || previous.message.kind !== 'assistant') return;
  const reply = findMobileLatestTurnReply(items);
  if (reply && reply.index < tailIndex && findMobileTurnReplyEndIndex(items, reply.index) === tailIndex) {
    return { key: reply.key, index: reply.index };
  }
}

export interface MobileTurnMeasuredGeometryState {
  sizes?: ReadonlyMap<string, number>;
  positionAtIndex?: (index: number) => number | undefined;
}

export function measureMobileTurnReplySpanHeightPx(
  items: readonly MobileMessageRenderItem[],
  replyStartIndex: number,
  state?: MobileTurnMeasuredGeometryState | null,
): number | null {
  if (replyStartIndex < 0 || replyStartIndex >= items.length) return null;
  const sizes = state?.sizes;
  if (!(sizes instanceof Map)) return null;
  const endIndex = findMobileTurnReplyEndIndex(items, replyStartIndex);
  let sumHeight = 0;
  let endSize = 0;
  for (let k = replyStartIndex; k <= endIndex; k += 1) {
    const key = typeof items[k].key === 'string' && items[k].key.length > 0 ? items[k].key : String(k);
    const size = sizes.get(key);
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
      return null;
    }
    sumHeight += size;
    if (k === endIndex) endSize = size;
  }
  if (endIndex > replyStartIndex && typeof state?.positionAtIndex === 'function') {
    const startPos = state.positionAtIndex(replyStartIndex);
    const endPos = state.positionAtIndex(endIndex);
    if (
      typeof startPos === 'number'
      && typeof endPos === 'number'
      && Number.isFinite(startPos)
      && Number.isFinite(endPos)
      && endPos >= startPos
    ) {
      return Math.max(sumHeight, endPos - startPos + endSize);
    }
  }
  return sumHeight > 0 ? sumHeight : null;
}

export function findMobileLatestTurnReply(
  items: readonly MobileMessageRenderItem[],
): { key: string; index: number; textLength: number; lineCount: number; imageCount?: number } | null {
  const candidates: TurnReplyCandidate[] = [];
  let hasSeenAssistantInTurn = false;
  let previousAssistantWasCompleted = false;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const key = typeof item.key === 'string' && item.key.length > 0 ? item.key : String(i);
    let kind: TurnReplyItemKind = 'other';
    let hasContent = false;
    if (item.type === 'pending_send' || item.type === 'silent_turns') {
      kind = 'user';
      hasSeenAssistantInTurn = false;
      previousAssistantWasCompleted = false;
    } else if (
      item.type === 'work_group'
      || item.type === 'tool_group'
      || item.type === 'subagent_group'
      || item.type === 'agent_task'
      || item.type === 'thinking'
      || (item as any).type === 'todo'
      || (item as any).type === 'todo_card'
      || (item as any).type === 'agent_plan'
      || (item as any).type === 'plan'
      || (item as any).type === 'interaction'
      || (item as any).type === 'ask_user'
      || (item as any).type === 'plan_review'
    ) {
      kind = 'work';
      hasSeenAssistantInTurn = false;
      previousAssistantWasCompleted = false;
    } else if (item.type === 'tool_media') {
      if (item.key?.startsWith('turn-end-media-')) {
        kind = 'other';
      } else {
        kind = 'work';
        hasSeenAssistantInTurn = false;
        previousAssistantWasCompleted = false;
      }
    } else if (item.type === 'message') {
      const role = item.message?.role;
      const messageKind = item.message?.kind;
      const isSynthetic = isMessageSyntheticTrigger(item.message);
      const assistantPhase = (item.message as any)?.assistantPhase
        ?? (item.message as any)?.source?.agentMeta?.assistantPhase
        ?? (item.message as any)?.agentMeta?.assistantPhase;
      const isCommentary = assistantPhase === 'commentary';
      if (role === 'user' || messageKind === 'user' || isSynthetic) {
        kind = 'user';
        hasSeenAssistantInTurn = false;
        previousAssistantWasCompleted = false;
      } else if (
        role === 'tool_use'
        || role === 'tool_result'
        || role === 'thinking'
        || role === 'ask_user'
        || role === 'plan_review'
        || messageKind === 'tool'
        || messageKind === 'thinking'
        || messageKind === 'ask_user'
        || messageKind === 'plan_review'
        || isCommentary
      ) {
        kind = 'work';
        hasSeenAssistantInTurn = false;
        previousAssistantWasCompleted = false;
      } else if (
        (role === 'assistant' || messageKind === 'assistant')
        && !item.message?.systemCardType
      ) {
        const body = extractMessageBody(item);
        if (body.trim().length > 0) {
          if (isNewTurnAssistant(item.message, previousAssistantWasCompleted)) {
            candidates.push({ key: `synthetic-turn-boundary-${key}`, kind: 'user', hasContent: false });
          }
          kind = 'assistant';
          hasContent = true;
          hasSeenAssistantInTurn = true;
          previousAssistantWasCompleted = Boolean(
            item.message?.turnCompleted === true || item.message?.isTurnFinalAssistant === true,
          );
        }
      }
    }
    candidates.push({ key, kind, hasContent });
  }

  const replyKey = findLatestTurnReplyKey(candidates);
  if (!replyKey) return null;

  const index = items.findIndex((it, i) => (typeof it.key === 'string' && it.key.length > 0 ? it.key : String(i)) === replyKey);
  if (index < 0) return null;

  const endIndex = findMobileTurnReplyEndIndex(items, index);
  let textLength = 0;
  let lineCount = 0;
  let imageCount = 0;
  for (let j = index; j <= endIndex; j += 1) {
    const cur = items[j];
    const body = extractMessageBody(cur);
    const visibleText = visibleMarkdownTextForHeightEstimate(body);
    textLength += visibleText.length;
    lineCount += visibleText ? visibleText.split('\n').length : 0;
    const bodyWithoutCode = body.replace(/(?:```[\s\S]*?```|`[^`\n]+`)/g, '');
    const imgMatches = bodyWithoutCode.match(/!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g);
    if (imgMatches) {
      imageCount += imgMatches.length;
    }
  }

  const result: { key: string; index: number; textLength: number; lineCount: number; imageCount?: number } = {
    key: replyKey,
    index,
    textLength,
    lineCount,
  };
  if (imageCount > 0) {
    result.imageCount = imageCount;
  }
  return result;
}

export function visibleMarkdownTextForHeightEstimate(markdown: string): string {
  if (!markdown) return '';
  const withoutCindyUi = markdown.replace(/```cindy-ui\n([\s\S]*?)(?:\n```|$)/g, (_, body) => {
    const lines: string[] = [];
    for (const rawLine of body.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const op = JSON.parse(trimmed);
        const text = op.props?.text ?? op.props?.markdown ?? op.text;
        if (typeof text === 'string') lines.push(text);
      } catch { }
    }
    return lines.length > 0 ? lines.join('\n') : '\n[cindy-ui]\n';
  });
  const codeBlocks: string[] = [];
  const withoutCode = withoutCindyUi.replace(/(?:```[\s\S]*?```|`[^`\n]+`)/g, (match) => {
    codeBlocks.push(match);
    return `__CODE_BLOCK_${codeBlocks.length - 1}__`;
  });
  const strippedProse = withoutCode
    .replace(/^\s*\[[^\]\n]+\]:\s*\S+.*$/gm, '')
    .replace(/!\[([^\]\n]*)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '$1')
    .replace(/\[([^\]\n]+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, '$1')
    .replace(/<((?:https?|mailto):[^\s>]+)>/g, '$1')
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
        return trimmed.slice(0, 40);
      }
      return line;
    })
    .join('\n');
  return strippedProse.replace(/__CODE_BLOCK_(\d+)__/g, (_, idx) => codeBlocks[Number(idx)] ?? '');
}

export interface MobileTurnQuestionLead {
  questionKey: string;
  questionIndex: number;
  leadHeightPx: number;
}

const UNMEASURED_ROW_HEIGHT = 100;

export interface MobileTurnQuestionLeadOptions {
  measuredLeadHeightPx?: number | null;
  getMeasuredPositionAtIndex?: (index: number) => number | undefined;
  knownSizes?: ReadonlyMap<string, number>;
  isBlockExpanded?: (blockId: string) => boolean;
}

function estimateWrappedLinesFromText(text: string): number {
  if (!text) return 0;
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line) {
      lines += 1;
      continue;
    }
    let w = 0;
    for (let i = 0; i < line.length; i += 1) {
      w += line.charCodeAt(i) > 127 ? 2 : 1;
    }
    lines += Math.max(1, Math.ceil(w / 24));
  }
  return lines;
}

function extractPendingSendText(item: Extract<MobileMessageRenderItem, { type: 'pending_send' }>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text;
  if (Array.isArray(item.sentInlineTokens) && item.sentInlineTokens.length > 0) {
    return item.sentInlineTokens
      .map((token) => {
        const t = token as any;
        if (typeof t?.text === 'string') return t.text;
        if (typeof t?.label === 'string') return t.label;
        return '';
      })
      .filter((part) => part.length > 0)
      .join(' ');
  }
  return '';
}

function estimateMobileItemLead(
  item: MobileMessageRenderItem,
  isQuestion: boolean,
  isBlockExpanded?: (blockId: string) => boolean,
): { heightPx: number; reliable: boolean } {
  const checkExpanded = (id: string): boolean => (isBlockExpanded ? isBlockExpanded(id) : false);

  if (item.type === 'pending_send') {
    const body = extractPendingSendText(item);
    const visibleText = visibleMarkdownTextForHeightEstimate(body);
    const lines = estimateWrappedLinesFromText(visibleText);
    const bodyWithoutCode = body.replace(/(?:```[\s\S]*?```|`[^`\n]+`)/g, '');
    const mdImgMatches = bodyWithoutCode.match(/!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g);
    const mdImageCount = mdImgMatches ? mdImgMatches.length : 0;
    const thumbCount = Array.isArray(item.thumbs) ? item.thumbs.length : 0;
    const fileCount = typeof item.fileCount === 'number' && Number.isFinite(item.fileCount)
      ? Math.max(0, item.fileCount)
      : 0;
    const fileNamesCount = Array.isArray(item.fileNames) ? item.fileNames.length : 0;
    const fileBadgeCount = Math.max(fileCount, fileNamesCount);
    const reportedAttachmentCount =
      typeof item.attachmentCount === 'number' && Number.isFinite(item.attachmentCount)
        ? Math.max(0, item.attachmentCount)
        : 0;
    const extraAttachments = Math.max(0, reportedAttachmentCount - thumbCount - fileBadgeCount);
    const attachmentPhotoCount = thumbCount + extraAttachments;
    const attachmentRowHeight = attachmentPhotoCount > 0 ? userImageTileHeight(attachmentPhotoCount) : 0;
    const hasAttachments = mdImageCount > 0 || attachmentPhotoCount > 0 || fileBadgeCount > 0;
    const effectiveLines = lines > 0 ? lines : (hasAttachments ? 0 : 1);
    return {
      heightPx: effectiveLines * 26 + mdImageCount * 113 + attachmentRowHeight + fileBadgeCount * 40 + (isQuestion ? 32 : 24),
      reliable: true,
    };
  }

  if (item.type === 'message') {
    const body = extractMessageBody(item);
    const visibleText = visibleMarkdownTextForHeightEstimate(body);
    const lines = estimateWrappedLinesFromText(visibleText);
    const bodyWithoutCode = body.replace(/(?:```[\s\S]*?```|`[^`\n]+`)/g, '');
    const imgMatches = bodyWithoutCode.match(/!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g);
    const mdImageCount = imgMatches ? imgMatches.length : 0;
    const anyItem = item as any;
    const attachmentPhotoCount =
      (Array.isArray(anyItem.message?.attachments) ? anyItem.message.attachments.length : 0)
      + (Array.isArray(anyItem.message?.images) ? anyItem.message.images.length : 0)
      + (Array.isArray(anyItem.attachments) ? anyItem.attachments.length : 0);
    const attachmentRowHeight = attachmentPhotoCount > 0 ? userImageTileHeight(attachmentPhotoCount) : 0;
    const effectiveLines = lines > 0 ? lines : (mdImageCount + attachmentPhotoCount > 0 ? 0 : 1);
    return {
      heightPx: effectiveLines * 26 + mdImageCount * 113 + attachmentRowHeight + (isQuestion ? 32 : 24),
      reliable: true,
    };
  }

  if (item.type === 'work_group') {
    const anyItem = item as any;
    const childCount = Array.isArray(anyItem.children) ? anyItem.children.length : 0;
    const expanded =
      item.deferred?.expanded === true
      || checkExpanded(item.key)
      || checkExpanded(`work-${item.key}`);
    if (!expanded) {
      const openTail = typeof item.openTail === 'number' && Number.isFinite(item.openTail)
        ? Math.max(0, item.openTail)
        : 0;
      const previewRows = Math.min(3, Math.max(openTail, item.isStreaming === true ? Math.min(3, childCount) : 0));
      const runningTasks = item.teammateJournal ? countRunningAgentTasks(item.children) : 0;
      return { heightPx: 48 + previewRows * 28 + runningTasks * 48, reliable: runningTasks === 0 };
    }
    return { heightPx: 48 + Math.max(1, childCount) * 44, reliable: false };
  }

  if (item.type === 'thinking') {
    const expanded =
      item.message?.isStreaming === true
      || checkExpanded(item.key)
      || checkExpanded(`work-${item.key}`);
    if (!expanded) {
      return { heightPx: 48, reliable: true };
    }
    const lines = estimateWrappedLinesFromText(
      typeof item.message?.body === 'string' ? item.message.body : '',
    );
    return { heightPx: 48 + Math.max(1, lines) * 26, reliable: false };
  }

  if (item.type === 'tool_group') {
    const expanded = checkExpanded(item.key);
    if (!expanded) {
      return { heightPx: 48, reliable: true };
    }
    const toolCount = Array.isArray((item as any).tools) ? (item as any).tools.length : 0;
    return { heightPx: 48 + Math.max(1, toolCount) * 44, reliable: false };
  }

  if (item.type === 'subagent_group') {
    const expanded = item.deferred?.expanded === true || checkExpanded(item.key);
    if (!expanded) {
      return { heightPx: 48, reliable: true };
    }
    const childCount = Array.isArray(item.childItems) ? item.childItems.length : 0;
    return { heightPx: 48 + Math.max(1, childCount) * 48, reliable: false };
  }

  if (item.type === 'fork_origin' || item.type === 'history_gap') {
    return { heightPx: 32, reliable: true };
  }

  return { heightPx: 48, reliable: false };
}

export function findMobileTurnQuestionLead(
  items: readonly MobileMessageRenderItem[],
  replyIndex: number,
  options?: MobileTurnQuestionLeadOptions,
): MobileTurnQuestionLead | null {
  if (replyIndex <= 0 || replyIndex >= items.length) return null;
  const replyItem = items[replyIndex];
  if (replyItem.type === 'message' && isNewTurnAssistant(replyItem.message, false)) {
    return null;
  }

  let questionIndex = -1;
  let questionKey: string | null = null;
  for (let i = replyIndex - 1; i >= 0; i -= 1) {
    const item = items[i];
    const key = typeof item.key === 'string' && item.key.length > 0 ? item.key : String(i);
    if (item.type === 'silent_turns') return null;
    if (item.type === 'pending_send') {
      questionIndex = i;
      questionKey = key;
      break;
    }
    if (item.type === 'message') {
      const role = item.message?.role;
      const messageKind = item.message?.kind;
      const isSynthetic = isMessageSyntheticTrigger(item.message);
      if (role === 'user' || messageKind === 'user' || isSynthetic) {
        if (isSynthetic) return null;
        questionIndex = i;
        questionKey = key;
        break;
      }
      if (
        (role === 'assistant' || messageKind === 'assistant')
        && !item.message?.systemCardType
        && (item.message?.turnCompleted === true || item.message?.isTurnFinalAssistant === true)
      ) {
        return null;
      }
    }
  }

  if (questionIndex < 0 || !questionKey) return null;

  let estimatedLeadHeightPx = 0;
  let allReliable = true;
  for (let k = questionIndex; k < replyIndex; k += 1) {
    const estimate = estimateMobileItemLead(items[k], k === questionIndex, options?.isBlockExpanded);
    estimatedLeadHeightPx += estimate.heightPx;
    if (!estimate.reliable) {
      allReliable = false;
    }
  }

  let measuredLeadHeightPx: number | null =
    typeof options?.measuredLeadHeightPx === 'number'
    && Number.isFinite(options.measuredLeadHeightPx)
    && options.measuredLeadHeightPx > 0
      ? options.measuredLeadHeightPx
      : null;

  if (measuredLeadHeightPx === null && typeof options?.getMeasuredPositionAtIndex === 'function') {
    const qPos = options.getMeasuredPositionAtIndex(questionIndex);
    const rPos = options.getMeasuredPositionAtIndex(replyIndex);
    if (
      typeof qPos === 'number'
      && typeof rPos === 'number'
      && Number.isFinite(qPos)
      && Number.isFinite(rPos)
      && rPos > qPos
    ) {
      const knownSizes = options.knownSizes;
      const rowSizes = knownSizes instanceof Map
        ? items.slice(questionIndex, replyIndex).map((item, offset) => knownSizes.get(
          typeof item.key === 'string' && item.key.length > 0 ? item.key : String(questionIndex + offset),
        ))
        : [];
      const isMeasured = (size: number | undefined) => size !== undefined && Number.isFinite(size) && size > 0;
      measuredLeadHeightPx = rowSizes.every(isMeasured)
        ? rPos - qPos
        : rowSizes.reduce<number>((sum, size) => sum + (isMeasured(size) ? size! : UNMEASURED_ROW_HEIGHT + spacing.lg), 0);
    }
  }

  if (measuredLeadHeightPx === null && options?.knownSizes instanceof Map) {
    let sumKnown = 0;
    let allKnown = true;
    for (let k = questionIndex; k < replyIndex; k += 1) {
      const itemKey = typeof items[k].key === 'string' && items[k].key.length > 0 ? items[k].key : String(k);
      const size = options.knownSizes.get(itemKey);
      if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
        allKnown = false;
        break;
      }
      sumKnown += size;
    }
    if (allKnown && sumKnown > 0) {
      measuredLeadHeightPx = sumKnown;
    }
  }

  if (!allReliable && measuredLeadHeightPx === null) {
    return null;
  }

  const leadHeightPx = measuredLeadHeightPx !== null
    ? (allReliable ? measuredLeadHeightPx : Math.max(measuredLeadHeightPx, estimatedLeadHeightPx))
    : estimatedLeadHeightPx;

  return {
    questionKey,
    questionIndex,
    leadHeightPx,
  };
}

export function doesMobileReplyOverflowViewport(input: {
  textLength: number;
  lineCount: number;
  imageCount?: number;
  viewportHeight: number;
  contentHeight: number;
  replyGrowthDeltaPx?: number;
  topInsetPx?: number;
  bottomInsetPx?: number;
  measuredReplyHeightPx?: number | null;
  leadHeightPx?: number;
  text?: string;
}): boolean {
  const topInset = typeof input.topInsetPx === 'number' && Number.isFinite(input.topInsetPx) ? Math.max(0, input.topInsetPx) : 0;
  const bottomInset = typeof input.bottomInsetPx === 'number' && Number.isFinite(input.bottomInsetPx) ? Math.max(0, input.bottomInsetPx) : 0;
  const unobscuredHeight = Math.max(0, input.viewportHeight - topInset - bottomInset);

  if (input.viewportHeight <= 0 || input.contentHeight <= input.viewportHeight || unobscuredHeight <= 0) {
    return false;
  }
  const leadHeight = typeof input.leadHeightPx === 'number' && Number.isFinite(input.leadHeightPx) && input.leadHeightPx > 0
    ? input.leadHeightPx
    : 0;
  if (typeof input.measuredReplyHeightPx === 'number' && Number.isFinite(input.measuredReplyHeightPx) && input.measuredReplyHeightPx > 0) {
    return input.measuredReplyHeightPx + leadHeight > Math.max(120, unobscuredHeight - DEFAULT_TURN_TOP_PADDING_PX);
  }
  const threshold = Math.max(120, unobscuredHeight - DEFAULT_TURN_TOP_PADDING_PX);
  let wrappedLineCount = 0;
  if (typeof input.text === 'string' && input.text.length > 0) {
    for (const line of input.text.split('\n')) {
      if (!line) {
        wrappedLineCount += 1;
        continue;
      }
      let w = 0;
      for (let i = 0; i < line.length; i += 1) {
        w += line.charCodeAt(i) > 127 ? 2 : 1;
      }
      wrappedLineCount += Math.max(1, Math.ceil(w / 24));
    }
  }
  const effectiveLines = Math.max(input.lineCount, wrappedLineCount);
  const estimatedLines = Math.max(effectiveLines, Math.ceil(input.textLength / (input.textLength > 0 && input.lineCount > 0 ? Math.min(22, Math.max(12, Math.round(input.textLength / (input.lineCount * 1.8)))) : 22)));
  const imagesHeight = typeof input.imageCount === 'number' && Number.isFinite(input.imageCount) && input.imageCount > 0
    ? input.imageCount * 113
    : 0;
  const estimatedHeight = estimatedLines * 26 + imagesHeight + leadHeight;
  return estimatedHeight > threshold;
}

export interface ParsedMobileFollowLatestRequest {
  isSend: boolean;
  sendItemKey: string | null;
}

export function parseMobileFollowLatestRequest(requestKey: unknown): ParsedMobileFollowLatestRequest {
  if (typeof requestKey !== 'string' || !requestKey.startsWith('send:')) {
    return { isSend: false, sendItemKey: null };
  }
  const secondColon = requestKey.indexOf(':', 5);
  if (secondColon < 0) {
    return { isSend: true, sendItemKey: null };
  }
  const sendItemKey = requestKey.slice(secondColon + 1);
  return { isSend: true, sendItemKey: sendItemKey.length > 0 ? sendItemKey : null };
}

export function isMobileReplyForSendRequest(
  items: readonly MobileMessageRenderItem[],
  replyIndex: number,
  options: {
    sendItemKey?: string | null;
    isFreshLocalSendKey?: (key: string) => boolean;
  },
): boolean {
  if (replyIndex <= 0 || replyIndex >= items.length) return false;
  const { sendItemKey, isFreshLocalSendKey } = options;
  if (typeof sendItemKey === 'string' && sendItemKey.length > 0) {
    for (let i = replyIndex - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.key === sendItemKey) return true;
      if (item.type === 'pending_send' || item.type === 'silent_turns') return false;
      if (item.type === 'message' && (item.message?.role === 'user' || item.message?.kind === 'user')) {
        return false;
      }
    }
    return false;
  }
  if (typeof isFreshLocalSendKey !== 'function') return false;
  for (let i = replyIndex - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.type === 'silent_turns') return false;
    if (item.type === 'pending_send') {
      return isFreshLocalSendKey(item.key);
    }
    if (item.type === 'message' && (item.message?.role === 'user' || item.message?.kind === 'user')) {
      return isFreshLocalSendKey(item.key);
    }
  }
  return false;
}

const ENTRY_ROW_ESTIMATE_MAX = 200;
const ENTRY_SCREEN_HEIGHT = 800;
const ENTRY_FOLDED_ROW_HEIGHT = 48;
const ENTRY_FOLDED_REPORT_HEIGHT = 120;
const ENTRY_LINE_HEIGHT = 26;
const ENTRY_LINE_WIDTH = 42;

function roughTextHeight(text: string, limit: number): number {
  let height = ENTRY_LINE_HEIGHT;
  let width = 0;
  for (let i = 0; i < text.length && height < limit; i += 1) {
    const code = text.charCodeAt(i);
    const step = code > 127 ? 2 : 1;
    if (code === 10 || width + step > ENTRY_LINE_WIDTH) {
      height += ENTRY_LINE_HEIGHT;
      width = 0;
    }
    if (code !== 10) width += step;
  }
  return Math.min(height, limit);
}

function roughRowHeight(item: MobileMessageRenderItem, limit: number): number {
  if (item.type === 'pending_send') return roughTextHeight(extractPendingSendText(item), limit);
  if (item.type !== 'message') return ENTRY_FOLDED_ROW_HEIGHT;
  if (item.message?.orcaCard || item.message?.agentSender) return ENTRY_FOLDED_REPORT_HEIGHT;
  return roughTextHeight(extractMessageBody(item), limit);
}

export function estimateMobileEntryRowHeight(items: readonly MobileMessageRenderItem[]): number {
  let filled = 0;
  let rows = 0;
  while (rows < items.length && filled < ENTRY_SCREEN_HEIGHT) {
    filled += roughRowHeight(items[items.length - 1 - rows], ENTRY_SCREEN_HEIGHT);
    rows += 1;
  }
  return rows === 0 ? UNMEASURED_ROW_HEIGHT
    : Math.min(ENTRY_ROW_ESTIMATE_MAX, Math.max(UNMEASURED_ROW_HEIGHT, Math.round(filled / rows)));
}

export function seekMobileMessageListEnd(
  list: Pick<LegendListRef, 'getState' | 'scrollToEnd' | 'scrollToIndex'> | null,
  animated: boolean,
  trailing: { bottomPadding: number; footerSize: number },
): Promise<void> | undefined {
  const state = list?.getState();
  const index = (state?.data?.length ?? 0) - 1;
  const nothingMeasured = state?.sizes instanceof Map && state.sizes.size === 0;
  if (!list || animated || index < 0 || !nothingMeasured) return list?.scrollToEnd({ animated });
  return list.scrollToIndex({
    animated, index, viewPosition: 1, viewOffset: -trailing.bottomPadding - trailing.footerSize,
  });
}
