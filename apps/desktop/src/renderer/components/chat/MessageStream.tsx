import { canReuseSyntax } from './remarkMessageSnapshot';
import { Button } from '@/components/ui/button';
import { toast } from '@/lib/toast';
import { isRealAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { hasSavedPiInterruptedReply } from '@/lib/errorTailMessage';
import { appendPendingQueueItems } from './pendingQueueItems';
import { AttachmentCollectionContext, type AttachmentCollectionItem } from './AttachmentCollection';
import { isSharedTaskPeer } from '@cindy/device-link';
import { attachmentPreviewKind, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { TeammateProcessStatus } from '@/features/bots/TeammateProcessStatus';
import { usePluginUiMessageCandidates, type PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { scrollRangeIntoView } from '@/lib/scrollRangeIntoView';
import { historyAfter } from './historyAfter';
import { isCloudScrollbackMessage, mergeCloudPrependMessages } from '@/features/bots/useCompanionCloudScrollback';
import { readGhostCardSupersededBy, readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { animateFocusScroll } from './animateFocusScroll';
import { botProcessItems, botTimeGroupRows, botTurnContinuations, botUnreadBoundaryItemKey, latestBotAvatarItemKey, latestSettledAssistant, latestSettledAssistantMs, tailReplyClientIds } from '@/features/bots/botConversationPresentation';
import { isVisibleVoiceCallMessage } from '@/features/bots/voice/voiceCallPresentation';
import { MessageViewport, type MessageViewportApi } from './MessageViewport';
import type { MessageViewportEntry } from './useMessageViewport';
import { PAGE_TEXT_NAVIGATION_EVENT } from '@/lib/pageTextAccess';
export { botProcessItems, simplifyBotRenderItems } from '@/features/bots/botConversationPresentation';
import { placeBotTaskCardsAfterIntroduction } from '@cindy/maker-shared/botCollaboration';
import { placeAnsweredAskUserMessages } from './askUserMessagePlacement';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { describeToolUse, sourcePathCandidatesFromDescriptor } from '@cindy/maker-shared/tool-use-descriptor';

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  HistoryViewHandoff,
  type HistoryViewController,
  type HistoryViewSnapshot,
  type HistoryViewItem,
  renderHistoryView,
  historyCacheReceiptFollows,
  projectHistoryWorkLines,
  historyPrefetchThreshold,
  historyViewLeaves,
  isHistoryViewUnavailable,
  resolveHistoryReadingTail,
  type HistoryReadingTail,
  historyWorkSummaries,
} from '@cindy/maker-shared/message-window';
import {
  getRemoteHistoryView,
  makerChatStore,
  type HistoryChatMessage,
  type HistoryReadSource,
} from '@/lib/makerChatStore';
import { isCindyMakeCompletionMessage, isCindyMakePreparationMessage } from '@/lib/cindyMakeComposer';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createPortal, flushSync } from 'react-dom';
import { GitFork } from 'lucide-react';
import { SelectionQuoteButton } from './SelectionQuoteButton';
import { copyChatSelection } from './chatSelectionClipboard';
import {
  groupWorkRuns,
  isAssistantAnswerCandidate,
  isCompletedAssistantMessage,
  messageTs,
  renderItemStartMs,
  type RenderItem,
  type WorkChildItem,
  type WorkGroupChildItem,
  type ToolSegmentRenderItem,
  type AgentTaskRenderItem,
  type ForkOriginRenderItem,
  type MessageRenderItem,
} from './messageWorkGroups';
export { groupWorkRuns } from './messageWorkGroups';
export type { RenderItem, WorkChildItem } from './messageWorkGroups';
import {
  DEFAULT_TURN_TOP_PADDING_PX,
  computePinnedScrollTop,
  shouldAnchorTurnToQuestion,
  shouldResetTurnTopOverride,
} from '@cindy/maker-shared/turn-top-anchor';
import { selectLatestTurnReplySpanFromRenderItems } from './turnTopAnchorDesktop';
import { useTranslation } from 'react-i18next';
import { richAnswerMediaSources } from '@cindy/maker-shared/rich-answer';
import {
  findMessageTodoInsertions,
  getLatestMessageTodoState,
  isAgentPlanToolName,
  isPlanUserBoundary,
  isSteerUserRow,
  isSubagentInternalMessage,
} from '@cindy/maker-shared/message-render';
import {
  extractCachedRenderedMarkdownImageTargets,
  extractRenderedMarkdownImageTargets,
  type MarkdownImageTargetCache,
} from './markdownImageTargets';
import { isAgentTaskToolCall, isToolResultOfAnotherTool } from '@cindy/maker-shared/message-normalize';
import {
  isClaudeSubagentToolName,
  lookupSubagentRunStatus,
  type SubagentRunStatusIndex,
} from '@cindy/maker-shared/agent-task';

import type {
  AgentTaskUpdate,
  ChatMessage,
  ContinuationInFlightProjectionCapability,
} from '@/hooks/useCCAgentChat';
import { findLastUserInputClientId, foldAutoResumedErrors, isAutoResumeRowInFlight } from '@/lib/autoResumePresentation';
import { InputHandoffRecordRow, readInputHandoffRecordData } from '@/features/input-handoff/InputHandoffRecordRow';
export { findLastUserInputClientId, isAutoResumeRowInFlight } from '@/lib/autoResumePresentation';
import { Spinner } from '@/components/ui/spinner';
import { useMessageNavRailPreference } from '@/hooks/useMessageNavRailPreference';
import { HISTORY_GAP_SPLIT_MS } from '@/lib/historyGap';
import { projectRemoteUsers } from '@/lib/remoteUserHandoff';
import { resolveToolFilePath, type KnownLocalFileRef } from '@/lib/localPathResolver';
import type { GeneratedFileRef } from '@/lib/generatedFiles';
import { collectCachedGeneratedFiles } from './generatedFilesProjection';
import {
  getSharedSingleIndexReplacement,
  getSingleIndexReplacementRoot,
  recordSingleIndexReplacement,
} from '@/lib/streamingArrayLineage';
import {
  createMessageMetadataProjection,
  createRenderItemMetadataProjection,
  createStreamingMessageProjection,
  createStreamingWorkGroupProjection,
} from './streamingMessageProjection';
import { useTurnChangeSets } from './useTurnChangeSets';
import {
  canCompensateMessageHeight,
  findRenderItemElement,
  isRestoredScrollTakeover,
  measureRestoredScrollGeometry,
  rememberedItemIntrinsicSize,
  viewportAnchorCorrection,
  type RestoredScrollGeometry,
} from './messageViewportCompensation';
import { editableTargetConsumesKey } from '@/lib/editableKeyboardTarget';
import { createLogger } from '@/lib/logger';
import { subscribeWorkLouderCodexAction } from '@/lib/workLouderCodexActions';
import { cancelPendingHistorySearch } from '@/features/cc-agent/hooks/useSessionMessageNavigation';
import { joystickScrollDelta } from '../../../shared/workLouderCodexScroll';
import { stopAllMedia } from '@/lib/mediaPlaybackBus';
import { basename, cn } from '@/lib/utils';
import {
  readSessionScroll,
  resetSessionScrollToLatest,
  saveSessionScroll,
  sessionScrollKey,
  subscribeSessionScrollInvalidation,
  shouldRestoreSessionScrollSnapshot,
  updateRenderWindowFloor,
  clearRenderWindowFloor,
  type SessionScrollSnapshot,
} from '@/lib/sessionScrollStore';
import {
  SHARE_EXCLUDE_ATTR,
  SHARE_MESSAGE_ATTR,
  SHARE_SESSION_ATTR,
} from '@/lib/shareConversationImage';
import { ShareMessageCheckbox } from './ShareMessageCheckbox';
import { CHAT_MESSAGE_LOCATE_TRANSITION_CLASS, CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS } from './chatChrome';
import {
  isShareableMessage,
  isShareableToolMedia,
  useShareSelectionActive,
} from './shareSelectionStore';
import {
  parsePluginInstanceId,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
  pluginStoragePart,
} from '../../../shared/pluginIdentity';
import { isValidGhostId } from '../../../shared/ghost';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';

const perfLog = createLogger('perf/session-switch');

const TOUCH_HISTORY_INTENT_THRESHOLD_PX = 8;
const HISTORY_NAVIGATION_KEYS: ReadonlySet<string> = new Set(['PageUp', 'ArrowUp', 'Home']);
const FOLLOWING_NAVIGATION_KEYS: ReadonlySet<string> = new Set(['PageDown', 'ArrowDown']);

type ProgrammaticScrollEndDecision =
  'stale' | 'finished' | 'replay-deferred-delete' | 'consume-deferred-delete';

type ChipJumpTarget = {
  generation: number;
  clientId: string;
  selector: 'message' | 'user-message';
  topOffset: number;
  alignAfterSettle?: boolean;
};

export function resolveProgrammaticScrollEndDecision({
  generation,
  activeGeneration,
  hasDeferredDelete,
  consumeDeferredDelete = false,
}: {
  generation: number;
  activeGeneration: number;
  hasDeferredDelete: boolean;
  consumeDeferredDelete?: boolean;
}): ProgrammaticScrollEndDecision {
  if (generation !== activeGeneration) return 'stale';
  if (!hasDeferredDelete) return 'finished';
  return consumeDeferredDelete ? 'consume-deferred-delete' : 'replay-deferred-delete';
}

export function consumePendingReanchorForAutoFollow({
  isNearBottom,
  clearPendingReanchor,
}: {
  isNearBottom: boolean;
  clearPendingReanchor: () => void;
}): boolean {
  if (!isNearBottom) return false;
  clearPendingReanchor();
  return true;
}

export function resolveChipJumpTargetScrollTop({
  scrollTop,
  containerTop,
  targetTop,
  topOffset,
}: {
  scrollTop: number;
  containerTop: number;
  targetTop: number;
  topOffset: number;
}): number {
  return Math.max(0, scrollTop + targetTop - containerTop - topOffset);
}

export function shouldUseFocusedElementAsViewportAnchor({
  focusClientId,
  elementClientId,
  containerTop,
  elementTop,
  elementBottom,
}: {
  focusClientId: string;
  elementClientId?: string;
  containerTop: number;
  elementTop: number;
  elementBottom: number;
}): boolean {
  return (
    elementClientId === focusClientId && elementTop <= containerTop && elementBottom > containerTop
  );
}
const CHIP_JUMP_SAFETY_MS = 3000;
const CARD_EXPAND_PIN_SUPPRESS_MS = 300;
const SILENT_TURN_RECHECK_MS = 200;
const SCROLL_ACTIVITY_IDLE_MS = 120;
export const RENDER_WINDOW_INITIAL_ITEMS = 80;
export const RENDER_WINDOW_FIRST_PAINT_ITEMS = 15;
const RENDER_WINDOW_GROWTH_ITEMS = 80;
const RENDER_WINDOW_BOUNDARY_LOOKBACK_ITEMS = 24;

function eventTargetElement(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function hasNestedScrollableAncestorThatCanScrollUp(
  root: HTMLElement,
  target: EventTarget | null,
): boolean {
  let el = eventTargetElement(target);
  while (el && el !== root) {
    if (!root.contains(el)) return false;
    const overflowY = window.getComputedStyle(el).overflowY;
    const canScroll =
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      el.scrollHeight - el.clientHeight > SCROLL_DIRECTION_DEAD_ZONE_PX &&
      el.scrollTop > SCROLL_DIRECTION_DEAD_ZONE_PX;
    if (canScroll) return true;
    el = el.parentElement;
  }
  return false;
}

function hasNestedScrollableAncestorThatCanScrollDown(
  root: HTMLElement,
  target: EventTarget | null,
): boolean {
  let el = eventTargetElement(target);
  while (el && el !== root) {
    if (!root.contains(el)) return false;
    const overflowY = window.getComputedStyle(el).overflowY;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const canScroll =
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      maxScroll > SCROLL_DIRECTION_DEAD_ZONE_PX &&
      el.scrollTop < maxScroll - SCROLL_DIRECTION_DEAD_ZONE_PX;
    if (canScroll) return true;
    el = el.parentElement;
  }
  return false;
}

import { UserMessage } from './UserMessage';
import { AssistantMessage, assistantDisplayContent } from './AssistantMessage';
import { MessageSourceLabels } from './MessageSourceLabels';
import { createSilentTurnGate, NO_SILENT_TURN_TOPICS, reuseSilentTurnTopics, SILENT_TURNS_KEY_PREFIX } from '@cindy/maker-shared/silent-turn-fold';
import { useBotDmThreads } from '@/features/bots/botDmThreadsContext';
import { projectSilentTurns, silentTurnIsOpened, silentTurnTimeGroups, unfoldSilentTurns } from '@/features/bots/silentTurnPresentation';
import { subscribeExpandedBlocks } from '@/hooks/useExpandedBlockMemory';
import { SilentTurnsBlock } from './SilentTurnsBlock';
import { attachBotStartedTasks, BotStartedTasks, collectBotStartedTasks, collectReplyAccessPrompts } from './BotStartedTasks';
import { BotMessageTimelineHeader } from './BotMessageTimelineHeader';
import { AskUserQuestionBubble, toAskQuestionContextMessages } from './AskUserQuestionBubble';
import {
  buildAskUserFollowUpIndex,
  findAskQuestionContextTarget,
  type AskQuestionContextTarget,
  type AskUserFollowUpEntry,
} from '@cindy/maker-shared/interaction';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { ErrorMessageCard } from './ErrorMessageCard';
import { APP_EXIT_INTERRUPTED_REASON } from '../../../shared/interruptedTurn';
import { PlanReviewBubble } from './PlanReviewBubble';
import { ToolCallCard, getToolSummary } from './ToolCallCard';
import { McpAppCard } from './McpAppCard';
import { InlinePlanCard } from './TodoListCard';
import { SystemCard } from './SystemCard';
import { NewMessageIndicator } from './NewMessageIndicator';
import { ThinkingCard } from './ThinkingCard';
import { AgentActionsBlock } from './AgentActionsBlock';
import { AgentTaskCard } from './AgentTaskCard';
import { SubagentBatchCard } from './SubagentBatchCard';
import { TurnChangesCard } from './TurnChangesCard';
import { useBotGeneratedFileDeliveries } from '@/features/bots/useBotGeneratedFileDeliveries';
import { GeneratedFilesCard, generatedFilesCheckKey } from './GeneratedFilesCard';
import { WorkFoldImagesMounted, WorkGroupBlock, type WorkGroupChild } from './WorkGroupBlock';
import {
  extractAnchorCardId,
  extractGhostCardId,
  extractToolResultMedia,
  GeneratedImagesShownOutsideContext,
  type ToolMediaItem,
} from './AgentActionRow';
import { generatedImageStepImages } from '@cindy/maker-shared/tool-process-media';
import { CARD_EXPAND_TOGGLE_EVENT, GhostToolCard } from './GhostToolCard';
import {
  ensureCard,
  ensureRemoteCard,
  retainRemoteCardSession,
  retainLocalCardSession,
  getGhostCardSnapshot,
  subscribeGhostCards,
  type GhostCardSnapshot,
} from '@/cindy-brain/ghostCardStore';
import {
  collectGhostCardGalleryImages,
  createGhostCardSpawnIndex,
  type GhostCardSpawnIndex,
} from '@/cindy-brain/ghostCardGallery';
import { ChatImageView, opensModelViewer } from './ChatImageView';
import {
  galleryImagePreviewItem,
  ImageGalleryContext,
  ImageGalleryScopeContext,
  repeatIndexes,
  structuredImageOccurrence,
  type GalleryImage,
} from './ImageGalleryContext';
import { replyGalleryImages, type ReplyGalleryOptions, type ReplyImageCache } from './replyGalleryImages';
import { GhostFulfillmentContext, type GhostCallSummary } from './GhostSummonCard';
import { PrLinkAddScope } from './PrLinkAddScope';
import { ChatSessionFileProvider, useChatSessionFileValue } from './ChatSessionFileContext';
import { FilePreviewLightboxProvider } from './FilePreviewLightboxHost';
import { MemoryEntryInspectorProvider } from '@/components/memory/MemoryEntryInspectorDialog';
import { originDeviceId, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { rewriteToRemoteMediaOrigin, type RemoteMediaOrigin } from '@/../shared/remoteMediaUrl';
import { isLoadableImageSource } from '@/../shared/imageSourcePolicy';
import { isGhostCallToolName, isGhostStartupToolCallName, isTurnEndGhostCardHtml } from '@/../shared/ghost';
import { ChatVideoView } from './ChatVideoView';
import { ChatAudioCard } from './ChatAudioCard';
import { ChatSoundEffectCard } from './ChatSoundEffectCard';
import { PrevMessageJumpChipHost } from './PrevMessageJumpChip';
import { useTopRightChipSlot } from './TopRightChipStack';
import { JumpToBottomChip } from './JumpToBottomChip';
import { SCROLL_DIRECTION_DEAD_ZONE_PX, useJumpToBottomVisibility } from './useJumpToBottomVisibility';
import { aroundMessagesByClientIdFor, navIndexPageFor } from '@/lib/makerTransport';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { MessageNavRail } from './MessageNavRail';
import {
  appendDroppedNavRailEntries,
  collectDroppedUnindexedNavRailEntries,
  collectPrevUserMessageTargets,
  mergeNavRailEntries,
  NAV_RAIL_BACKFILL_MAX_ROUNDS,
  NAV_RAIL_JUMP_TOP_OFFSET_PX,
  prependOlderNavIndexPage,
  shouldBackfillForNavRail,
  shouldFetchFullNavIndex,
  type NavRailEntry,
} from './messageNavRailModel';
import type { NavIndexCursor } from '../../../shared/messageNavIndex';
import { createMessageNavigationProjection } from './messageNavigationProjection';
import { detectScrollAnchoringApplied } from './scrollAnchoringDetect';
import { resolveMessageStreamIndicatorBottomOffset } from './messageStreamIndicatorPosition';
import {
  decideAutoFillAction,
  runWhenViewportHasHeight,
  decideUserIntentFillAction,
  MAX_AUTO_LOAD_ATTEMPTS,
  TOP_HISTORY_TRIGGER_PX,
  NO_SCROLL_TOLERANCE_PX,
} from './viewportFillDetect';
import {
  bumpSendFollowCancelGeneration,
  collectKnownUserMessageIds,
  findLastMatching,
  findLastMatchingId,
  resolveEffectiveNearBottom,
  resolveNearBottomOnScroll,
  resolveLastUserMessageObservation,
  resolveRenderPinDecision,
  resolveSendWindowHandoff,
  resolveWindowCoverageLossAction,
  selectTailUserMessageId,
  readFollowLatestRequestKey,
  requestFollowLatest,
  shouldBumpSendFollowCancelOnScroll,
  subscribeFollowLatestRequests,
  REPIN_AT_BOTTOM_PX,
  isVerticalScrollbarPress,
  shouldRepinOnDownIntent,
  shouldRepinOnWheel,
  shouldUnpinOnScrollbarDrag,
  shouldUnpinOnUpIntent,
  shouldUnpinOnWheel,
  isUpwardWheelIntent,
} from './autoFollowIntent';
import { collectUnreadKeys } from './unreadCount';

const NO_UNREAD_KEYS: ReadonlySet<string> = new Set();
import {
  collectBotMessageTimeGroups,
  findFirstUnreadBotReplyClientId,
} from '@/features/bots/botConversationTimeline';
import { NAVIGATION_KEYS, shouldHandleNavigationKey, useNavigationKeyListener } from './useNavigationKeyListener';
export function isScrollNavigationKey(key: string): boolean {
  return NAVIGATION_KEYS.has(key);
}
import { suppressScrollbarActivation } from '@/lib/scrollbarAutoHide';
import { useAutomaticHistoryLoadBudget } from './useAutomaticHistoryLoadBudget';
import {
  useFollowingMessages,
  type FollowingMessagesRequest,
  type FollowingMessagesResult,
} from './useFollowingMessages';
import { collectAssistantTurnUsageDetails } from '@/lib/userTurnUsage';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import { hasReviewableTurnChanges, type TurnChangeSetSummary } from '../../../shared/turnChangeSet';

type SettledSubagentTurn = { endedAt: number } | { interruptedSince: number };

type MessageStreamProps = {
  pendingMessages?: readonly ChatMessage[];
  renderPendingMessage?: (message: ChatMessage, pluginUi: PluginUiMessageCandidates) => ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  readingLocation?: { section: HistoryViewController<HistoryChatMessage>; tail: HistoryViewController<HistoryChatMessage> } | null;
  onResumeTimeline?: () => Promise<void>;
  onLoadFollowingMessages?: (request: FollowingMessagesRequest) => Promise<FollowingMessagesResult>;
  onExitReadingLocation?: () => void;
  onLocateNavTarget?: (clientId: string, isCurrent?: () => boolean) => Promise<boolean>;
  historyVisibleAfter?: number;
  onAskInSideChat?: (quote: string) => Promise<boolean>;
  sessionId?: string;
  quoteDraftKey?: string;
  sessionTitle?: string | null;
  agentKind?: 'cc' | 'codex' | 'pi';
  remoteHostId?: string | null;
  ownerDeviceId?: string | null;
  viewerAccountId?: string | null;
  catalogDeviceId?: string | null;
  errorProviderDirectory?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
  sessionSource?: string | null;
  canConfigureAutoReview?: boolean;
  canOpenPluginSettings?: boolean;
  readOnly?: boolean;
  onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
  workingDir: string;
  assistantAvatar?: ReactNode;
  liveAssistantAvatar?: ReactNode;
  simplifiedBotConversation?: boolean;
  foldsSilentTurns?: boolean;
  botUnreadBoundaryAt?: number | null;
  onBotReadThrough?: (at: number, savedAt: number, finishedAt: number, shown?: ChatMessage) => void;
  messages: ChatMessage[];
  activeErrorClientId?: string | null;
  retryErrorClientId?: string | null;
  onRetryError?: () => Promise<void>;
  onViewBalance?: () => void;
  onReselectFailedModel?: () => void;
  showSavedPiInterruptedReplies?: boolean;
  activeVoiceCallId?: string | null;
  cindyMakeSessionId?: string;
  cindyMakeCompletionInComposer?: boolean;
  historyLoaded: boolean;
  historyReadSource?: HistoryReadSource;
  historyCleared?: boolean;
  historyClearedAtMs?: number | null;
  includeCloudScrollback?: boolean;
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>;
  subagentRunStatuses?: SubagentRunStatusIndex;
  settledSubagentTurn?: SettledSubagentTurn;
  continuationTurnClientId?: string | null;
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  onLoadMore?: (automatic?: boolean) => Promise<boolean>;
  isLoadingMore?: boolean;
  hasMoreMessages?: boolean;
  hasMoreLocalMessages?: boolean;
  historyWindowHasIsland?: boolean;
  bottomPadding?: number;
  wallpaperViewport?: boolean;
  prioritizeViewport?: boolean;
  bottomCenterClearanceOffset?: number;
  contentWidth?: CSSProperties['maxWidth'];
  getContentWidth?: () => number;
  focusMessageClientId?: string | null;
  focusMessageRequestId?: number;
  onJumpToMessage?: (clientId: string) => void;
  reopenAskClientId?: string | null;
  pendingQueueClientIds?: readonly string[];
  pendingAskUserRequestIds?: ReadonlySet<string>;
  forkOrigin?: {
    parentSessionId: string;
    forkedAtMessageId: string;
    forkedSessionCreatedAt: string;
  } | null;
  onOpenForkOrigin?: () => void;
  isLocalUserSend?: (clientId: string) => boolean;
  ownsHardwareScrollActions?: boolean;
  onInlinePlanVisibilityChange?: (state: InlinePlanVisibility | null) => void;
} & (
  | { isSessionStreaming?: false; isPlanTurnWorking?: false }
  | { isSessionStreaming: boolean; isPlanTurnWorking: boolean }
);

export interface InlinePlanVisibility {
  key: string;
  visible: boolean;
}

function isRenderWindowBoundaryItem(item: RenderItem | undefined): boolean {
  return item?.type === 'fork_origin' || item?.type === 'silent_turns' || (item?.type === 'message' && item.message.role === 'user');
}

export function estimateRenderItemMountCost(item: RenderItem): number {
  if (item.type === 'message') return 200 + item.message.content.length;
  if (item.type === 'ghost_card') return 2000;
  return 300;
}

export const RENDER_WINDOW_FIRST_PAINT_BUDGET = 64_000;

export function clampTailWindowStartByBudget(
  items: readonly RenderItem[],
  countStartIdx: number,
  budget = RENDER_WINDOW_FIRST_PAINT_BUDGET,
): number {
  let cost = 0;
  for (let i = items.length - 1; i >= countStartIdx; i--) {
    cost += estimateRenderItemMountCost(items[i]);
    if (cost > budget && i < items.length - 1) return i + 1;
  }
  return countStartIdx;
}

export function resolveAnchoredWindowItemCount(
  startIdx: number,
  anchorIdx: number,
  desiredForwardItems: number,
): number {
  return desiredForwardItems + Math.max(0, anchorIdx - startIdx);
}

export function shouldBoostDefaultWindow({
  allItemCount,
  visibleItemCount,
  defaultWindowItems,
}: {
  allItemCount: number;
  visibleItemCount: number;
  defaultWindowItems: number;
}): boolean {
  if (defaultWindowItems >= RENDER_WINDOW_INITIAL_ITEMS) return false;
  return visibleItemCount < allItemCount;
}

type VisibilityRect = Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left' | 'width' | 'height'>;

export function isPlanCardVisibleInViewport(
  card: VisibilityRect,
  viewport: VisibilityRect,
  bottomInset = 0,
): boolean {
  if (card.width <= 0 || card.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return false;
  }
  const safeBottomInset = Math.min(Math.max(0, bottomInset), Math.max(0, viewport.height - 1));
  const visibleBottom = viewport.bottom - safeBottomInset;
  return (
    card.bottom > viewport.top &&
    card.top < visibleBottom &&
    card.right > viewport.left &&
    card.left < viewport.right
  );
}

export function planSessionBelongsToLatestUserTurn(
  messages: readonly ChatMessage[],
  sourceClientIds: readonly string[],
): boolean {
  const sourceIds = new Set(sourceClientIds);
  let latestNormalUserIndex = -1;
  let latestPlanRowIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (isPlanUserBoundary(message)) latestNormalUserIndex = index;
    if (sourceIds.has(message.clientId)) latestPlanRowIndex = index;
  }
  return latestPlanRowIndex >= 0 && latestNormalUserIndex <= latestPlanRowIndex;
}

export function resolveDefaultWindowStartIdx({
  allItemCount,
  defaultWindowItems,
  visibleStartIdx,
  visibleItemCount,
}: {
  allItemCount: number;
  defaultWindowItems: number;
  visibleStartIdx: number;
  visibleItemCount: number;
}): number {
  if (visibleItemCount < allItemCount) return visibleStartIdx;
  return Math.max(0, allItemCount - defaultWindowItems);
}

export function snapRenderWindowStartIdx(
  items: readonly RenderItem[],
  startIdx: number,
  maxLookback = RENDER_WINDOW_BOUNDARY_LOOKBACK_ITEMS,
): number {
  if (items.length === 0) return 0;
  const clamped = Math.min(Math.max(0, startIdx), items.length - 1);
  if (clamped === 0 || isRenderWindowBoundaryItem(items[clamped])) return clamped;

  const stop = Math.max(0, clamped - Math.max(0, maxLookback));
  for (let i = clamped - 1; i >= stop; i--) {
    if (isRenderWindowBoundaryItem(items[i])) return i;
  }
  return clamped;
}

function ForkOriginMarker({
  onClick,
  renderItemKey,
}: {
  onClick?: () => void;
  renderItemKey?: string;
}) {
  const { t } = useTranslation();
  return (
    <div data-render-item-key={renderItemKey} className="flex select-none items-center gap-3 py-3 text-12 leading-[1.667] text-[var(--text-tertiary)]">
      <div className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
      <button
        type="button"
        onClick={onClick}
        disabled={!onClick}
        className="group inline-flex shrink-0 items-center gap-1.5 bg-transparent p-0 text-12 font-medium leading-[1.667] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] hover:underline hover:underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default disabled:text-[var(--text-tertiary)] disabled:hover:no-underline"
      >
        <GitFork size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
        <span>{t('chat.forkOrigin.label')}</span>
      </button>
      <div className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
    </div>
  );
}

function HistoryClearedMarker() {
  const { t } = useTranslation();
  return (
    <div className="flex select-none items-center gap-3 py-3 text-12 leading-[1.667] text-[var(--text-tertiary)]" role="status">
      <div className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
      <span className="shrink-0">
        {t('settings.about.storage.dbSlimmingHistoryCleared')}
      </span>
      <div className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
    </div>
  );
}

function areLocalFileRefsEqual(
  a: readonly KnownLocalFileRef[],
  b: readonly KnownLocalFileRef[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].path !== b[i].path) return false;
  }
  return true;
}

export function collectStableLocalFileRefs(
  messages: readonly ChatMessage[],
  previousRefs: readonly KnownLocalFileRef[] = [],
): readonly KnownLocalFileRef[] {
  const refs: KnownLocalFileRef[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    for (const file of message.files ?? []) {
      refs.push({ name: file.name, path: file.path });
    }
  }
  return areLocalFileRefsEqual(previousRefs, refs) ? previousRefs : refs;
}

export function assistantHasFollowingUserBoundary(
  messages: readonly ChatMessage[],
  assistantClientId: string,
): boolean {
  const idx = messages.findIndex((m) => m.clientId === assistantClientId);
  if (idx < 0) return false;
  return messages.slice(idx + 1).some((m) => m.role === 'user' && m.delivery !== 'steer');
}

function collectAssistantsWithFollowingUserBoundary(messages: readonly ChatMessage[]): Set<string> {
  const out = new Set<string>();
  let hasFollowingUser = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user' && message.delivery !== 'steer') {
      hasFollowingUser = true;
    } else if (message.role === 'assistant' && hasFollowingUser) {
      out.add(message.clientId);
    }
  }
  return out;
}

export function collectGhostCallsByUserTurn(
  messages: readonly ChatMessage[],
  isStreaming = false,
  historyItems: readonly HistoryViewItem<HistoryChatMessage>[] = [],
): Map<string, GhostCallSummary> {
  const leaves = historyViewLeaves(historyItems);
  const historyMessages = leaves.flatMap(item => item.type === 'messages' ? selectVisibleMessages(item.messages) : []);
  const callsByUser = new Map<string, Map<string, { ghostId: string; pending: boolean }>>();
  const historicalCallKeys = new Set<string>();
  const results = new Set<string>();
  const userTurnOwners = new Map<string, string>();
  function indexOwners(rows: readonly ChatMessage[]) {
    let currentUser: string | null = null;
    for (const row of rows) {
      if (row.role === 'tool_result' && row.toolUseId) results.add(row.toolUseId);
      if (row.role !== 'user') continue;
      if (row.delivery !== 'steer') currentUser = row.isSyntheticTrigger ? null : row.clientId;
      if (currentUser) userTurnOwners.set(row.clientId, currentUser);
    }
  }
  indexOwners(historyMessages);
  indexOwners(messages);
  const record = (userId: string | null, clientId: string, toolUseId: string | undefined, toolName: string | undefined,
    input: Record<string, unknown>, returned: boolean, fromHistory = false) => {
    if (!userId || !isGhostCallToolName(toolName) || typeof input.ghost_id !== 'string') return;
    const ghostId = ghostSummonInstanceId(input.ghost_id, input.namespace);
    if (!ghostId) return;
    const calls = callsByUser.get(userId) ?? new Map<string, { ghostId: string; pending: boolean }>();
    const key = toolUseId ?? clientId;
    if (!fromHistory && historicalCallKeys.has(key)) return;
    if (fromHistory) historicalCallKeys.add(key);
    calls.set(key, { ghostId, pending: !returned && (calls.get(key)?.pending ?? true) });
    callsByUser.set(userId, calls);
  };
  const visit = (m: ChatMessage, userId: string | null, next?: ChatMessage, fromHistory = false): string | null => {
    if (m.role === 'user' && m.delivery !== 'steer') {
      return m.isSyntheticTrigger ? null : m.clientId;
    }
    const owner = m.replyToClientId ? userTurnOwners.get(m.replyToClientId) ?? null : userId;
    if ((m.role === 'tool_use' || m.role === 'assistant') && m.toolInput) {
      record(owner, m.clientId, m.toolUseId, m.mcpToolName ?? m.toolName, m.toolInput as Record<string, unknown>,
        m.toolUseId ? results.has(m.toolUseId) : next?.role === 'tool_result', fromHistory);
    }
    return (m.turnCompleted === true || m.role === 'error') && owner === userId ? null : userId;
  };
  let historyUser: string | null = null;
  let historyIndex = 0;
  for (const item of leaves) {
    if (item.type === 'messages') {
      for (const m of selectVisibleMessages(item.messages)) {
        historyUser = visit(m, historyUser, historyMessages[++historyIndex], true);
      }
    } else {
      for (const call of item.summary.pluginCalls ?? []) {
        const owner = call.replyToClientId ? userTurnOwners.get(call.replyToClientId) ?? null : historyUser;
        if (call.replyToClientId && !owner) historicalCallKeys.add(call.toolUseId ?? call.clientId);
        record(owner, call.clientId, call.toolUseId, call.toolName,
          { ghost_id: call.ghostId, namespace: call.namespace }, call.settled || !!(call.toolUseId && results.has(call.toolUseId)), true);
      }
    }
  }
  let activeUser: string | null = null;
  for (const [index, m] of messages.entries()) activeUser = visit(m, activeUser, messages[index + 1]);
  const out = new Map<string, GhostCallSummary>();
  for (const [userId, calls] of callsByUser) {
    const ghostIds = new Set([...calls.values()].map(call => call.ghostId));
    const pendingGhostIds = new Set([...calls.values()].filter(call => call.pending).map(call => call.ghostId));
    out.set(userId, { ghostIds, pendingGhostIds, running: isStreaming && userId === activeUser && pendingGhostIds.size > 0 });
  }
  return out;
}

export function ghostCallMapsEqual(
  a: ReadonlyMap<string, GhostCallSummary>,
  b: ReadonlyMap<string, GhostCallSummary>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, stateA] of a) {
    const stateB = b.get(key);
    if (!stateB || stateA.running !== stateB.running) return false;
    for (const field of ['ghostIds', 'pendingGhostIds'] as const) {
      if (stateA[field].size !== stateB[field].size) return false;
      for (const id of stateA[field]) if (!stateB[field].has(id)) return false;
    }
  }
  return true;
}

export function findFirstUserMessageClientId(
  messages: readonly ChatMessage[],
  hasMoreOlderMessages: boolean,
): string | null {
  if (hasMoreOlderMessages) return null;
  for (const m of messages) {
    if (m.role === 'user' && !m.isSyntheticTrigger && !isCloudScrollbackMessage(m)) return m.clientId;
  }
  return null;
}

export function findLastUserMessageClientId(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].isSyntheticTrigger) return messages[i].clientId;
  }
  return null;
}

export function shouldBlockAssistantFork(
  isSessionStreaming: boolean,
  message: ChatMessage,
  assistantsWithFollowingUserBoundary: ReadonlySet<string>,
): boolean {
  return (
    isSessionStreaming &&
    message.role === 'assistant' &&
    !assistantsWithFollowingUserBoundary.has(message.clientId)
  );
}

function isGeneratedFilesSubTurnTerminal(message: ChatMessage): boolean {
  return message.turnCompleted === false || isCompletedAssistantMessage(message);
}

export function isGeneratedFilesTurnSealed(
  slice: readonly ChatMessage[],
  hasFollowingUser: boolean,
): boolean {
  if (hasFollowingUser) return true;
  let lastTerminalIdx = -1;
  for (let i = 0; i < slice.length; i++) {
    if (isGeneratedFilesSubTurnTerminal(slice[i])) lastTerminalIdx = i;
  }
  if (lastTerminalIdx < 0) return false;
  for (let i = lastTerminalIdx + 1; i < slice.length; i++) {
    const message = slice[i];
    if (message.role === 'tool_use') return false;
    if (message.role === 'user' && message.isSyntheticTrigger === true) return false;
    if (message.role === 'assistant' && !message.systemCardType) return false;
  }
  return true;
}

export function collectTurnFinalAssistantClientIds(messages: readonly ChatMessage[]): Set<string> {
  const out = new Set<string>();
  let sealedAnswerFound = false;
  let pendingLegacyFallback: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user' && message.delivery !== 'steer') {
      if (!sealedAnswerFound && pendingLegacyFallback) out.add(pendingLegacyFallback);
      sealedAnswerFound = false;
      pendingLegacyFallback = null;
      continue;
    }
    if (
      message.role !== 'assistant' ||
      message.systemCardType ||
      message.content.trim().length === 0
    ) {
      continue;
    }
    if (isCompletedAssistantMessage(message)) {
      out.add(message.clientId);
      sealedAnswerFound = true;
      pendingLegacyFallback = null;
      continue;
    }
    pendingLegacyFallback ??= message.clientId;
  }
  if (!sealedAnswerFound && pendingLegacyFallback) out.add(pendingLegacyFallback);
  return out;
}

function collectProgressIds(items: readonly RenderItem[], running: boolean): Set<string> {
  const ids = new Set<string>();
  let activeTurn = running;
  let hasFollowingWork = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type === 'message' && item.message.role === 'user' && !isSteerUserRow(item.message)) {
      if (item.pending || isContinuationMessage(item.message)) continue;
      activeTurn = false;
      hasFollowingWork = false;
    } else if (activeTurn && (item.type === 'work_group' || item.type === 'tool_segment' || item.type === 'agent_task')) {
      hasFollowingWork = true;
    } else if (isAssistantAnswerCandidate(item)) {
      const msg = item.message;
      if (hasFollowingWork && !isCompletedAssistantMessage(msg) && !msg.explicitDelivery &&
        msg.assistantPhase !== 'final_answer' && !msg.images?.length && !msg.files?.length && !msg.botStarterOptions?.length) {
        ids.add(msg.clientId);
      }
      hasFollowingWork = true;
    }
  }
  return ids;
}

function deferredWorkContainsClientId(
  item: Extract<RenderItem, { type: 'work_group' }>,
  clientId: string,
): boolean {
  return (
    item.deferred?.key
      ?.split('|')
      .some((key) => key === `work-${clientId}` || key === `work-summary-${clientId}`) ?? false
  );
}

export function restoreClientIdFromKey(key: string): string | undefined {
  const prefix = [
    'work-summary-',
    'subagent-batch-',
    'subagent-media-',
    'genfiles-',
    'msg-',
    'seg-',
    'work-',
    'media-',
    'ghostcard-',
  ].find((prefix) => key.startsWith(prefix));
  return prefix ? key.slice(prefix.length) || undefined : undefined;
}

export function restoreClientIdForItem(item: RenderItem): string | undefined {
  if (item.type === 'fork_origin') return undefined;
  if (item.type === 'agent_plan') return item.sourceClientIds[0];
  if (item.type === 'turn_changes') return item.changeSet.anchorClientId ?? undefined;
  if (item.type === 'ghost_card') return item.toolCall.clientId;
  if (item.type === 'work_group' && !item.teammateJournal)
    return restoreClientIdFromKey(item.key) ?? collectDeleteAnchorClientIds([item])[0];
  return collectDeleteAnchorClientIds([item])[0] ?? restoreClientIdFromKey(item.key);
}

export function viewportRestoreNeedsMoreContent(
  desiredScrollTop: number,
  scrollHeight: number,
  viewportHeight: number,
  coversEnd: boolean,
): boolean {
  return !coversEnd && desiredScrollTop > Math.max(0, scrollHeight - viewportHeight) + 1;
}

function recoverLostAnchorIdx(items: RenderItem[], lostKey: string): number {
  const dashIdx = lostKey.indexOf('-');
  if (dashIdx < 0) return -1;
  const groupPrefix = ['work-summary-', 'work-journal-', 'subagent-batch-', SILENT_TURNS_KEY_PREFIX].find((prefix) =>
    lostKey.startsWith(prefix),
  );
  const lostCid = lostKey.slice(groupPrefix?.length ?? dashIdx + 1);
  if (!lostCid) return -1;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.type === 'message') {
      if (renderItemContainsClientId(it, lostCid)) return i;
    } else if (it.type === 'tool_segment') {
      if (it.toolCalls.some((tc) => tc.clientId === lostCid)) return i;
    } else if (it.type === 'agent_task') {
      if (it.toolCall?.clientId === lostCid) return i;
    } else if (it.type === 'subagent_batch') {
      if (
        it.key === lostKey ||
        it.key === `subagent-batch-${lostCid}` ||
        it.items.some((child) => child.key === lostKey || child.toolCall?.clientId === lostCid)
      ) {
        return i;
      }
    } else if (it.type === 'agent_plan') {
      if (
        it.key === lostKey ||
        it.key.endsWith(`-${lostCid}`) ||
        it.sourceClientIds.includes(lostCid)
      ) {
        return i;
      }
    } else if (it.type === 'work_group') {
      if (
        it.key === lostKey ||
        it.key === `work-${lostCid}` ||
        it.key === `work-summary-${lostCid}` ||
        deferredWorkContainsClientId(it, lostCid)
      )
        return i;
      if (recoverLostAnchorIdx(it.children, lostKey) >= 0) return i;
    } else if (it.type === 'silent_turns') {
      if (it.turns.some((turn) => recoverLostAnchorIdx(turn.items, lostKey) >= 0)) return i;
    } else if (it.type !== 'fork_origin') {
      if (it.key === lostKey || it.key.endsWith(`-${lostCid}`)) return i;
    }
  }
  return -1;
}

export function findRestorableViewportItemIdx(items: RenderItem[], viewportTopKey: string): number {
  const exactIdx = items.findIndex((it) => it.key === viewportTopKey);
  return exactIdx >= 0 ? exactIdx : recoverLostAnchorIdx(items, viewportTopKey);
}

export function pickDeleteCompensationAnchorKey(
  prevKeys: readonly string[],
  curKeys: readonly string[],
  deletedKey: string,
): string | null {
  const deletedIdx = prevKeys.indexOf(deletedKey);
  if (deletedIdx < 0) return null;
  const alive = new Set(curKeys);
  return (
    prevKeys.slice(deletedIdx + 1).find((k) => alive.has(k)) ??
    prevKeys.slice(0, deletedIdx).findLast((k) => alive.has(k)) ??
    curKeys.at(-1) ??
    null
  );
}

export function resolveDeleteCompensationLanding(input: {
  exactVisible: boolean;
  fallbackContainerVisible: boolean;
}): 'exact' | 'container' | 'item' {
  if (input.exactVisible) return 'exact';
  if (input.fallbackContainerVisible) return 'container';
  return 'item';
}

export function isVisibleDeleteCompensationElement(
  element: { getBoundingClientRect(): { height: number } } | null,
): boolean {
  return Boolean(element && element.getBoundingClientRect().height > 0);
}

export function collectDeleteAnchorClientIds(
  items: readonly RenderItem[],
  includeCollapsed = false,
  ids: string[] = [],
): string[] {
  for (const item of items) {
    if (item.type === 'message') {
      if (includeCollapsed && item.collapsedClientIds) {
        for (const id of item.collapsedClientIds) ids.push(id);
      }
      ids.push(item.message.clientId);
    } else if (item.type === 'tool_segment') {
      for (const toolCall of item.toolCalls) ids.push(toolCall.clientId);
    } else if (item.type === 'agent_task' && item.toolCall) {
      ids.push(item.toolCall.clientId);
    } else if (item.type === 'subagent_batch') {
      ids.push(...collectDeleteAnchorClientIds(item.items, includeCollapsed));
    } else if (item.type === 'work_group') {
      collectDeleteAnchorClientIds(item.children, includeCollapsed, ids);
    } else if (item.type === 'silent_turns') {
      for (const turn of item.turns) collectDeleteAnchorClientIds(turn.items, includeCollapsed, ids);
    }
  }
  return ids;
}

export function renderWindowFloorClientId(items: readonly RenderItem[]): string | undefined {
  for (let index = 0; index < items.length; index += 1) {
    const anchors = collectDeleteAnchorClientIds([items[index]], true);
    if (anchors.length > 0) return anchors[0];
  }
  return undefined;
}

function collapsedMessageRepresentative(item: RenderItem, clientId?: string): string | undefined {
  if (item.type === 'message' && item.collapsedClientIds?.length
    && (clientId === undefined || item.collapsedClientIds.includes(clientId))) {
    return item.message.clientId;
  }
  if (item.type === 'work_group' || item.type === 'silent_turns') {
    for (const child of item.type === 'work_group' ? item.children : item.turns.flatMap((turn) => turn.items)) {
      const representative = collapsedMessageRepresentative(child, clientId);
      if (representative !== undefined) return representative;
    }
  }
  return undefined;
}

export function resolveViewportRestoreMessage(
  item: RenderItem,
  snapshot: ViewportTopSnapshot,
  itemHeight: number,
) {
  const representative = snapshot.messageClientId
    ? collapsedMessageRepresentative(item, snapshot.messageClientId)
    : undefined;
  const oldOffsetOutOfBounds = itemHeight > 0 && snapshot.offset >= itemHeight;
  return {
    clientId: representative ?? snapshot.messageClientId,
    messageOffset: representative !== undefined ? 0 : (snapshot.messageOffset ?? 0),
    itemOffset: representative !== undefined || oldOffsetOutOfBounds ? 0 : snapshot.offset,
  };
}

function queryMessageElement(root: ParentNode, clientId: string): HTMLElement | null {
  return root.querySelector(
    `[data-message-client-id="${CSS.escape(clientId)}"]`,
  ) as HTMLElement | null;
}

function queryFocusElement(root: ParentNode, clientId: string): HTMLElement | null {
  const exact = queryMessageElement(root, clientId);
  if (exact) return exact;
  const matches = root.querySelectorAll<HTMLElement>(
    `[data-message-client-ids~="${CSS.escape(clientId)}"]`,
  );
  return matches[matches.length - 1] ?? null;
}

function queryVisibleAggregateContainer(root: ParentNode, clientId: string): HTMLElement | null {
  const matches = root.querySelectorAll<HTMLElement>(
    `[data-message-client-ids~="${CSS.escape(clientId)}"]`,
  );
  for (let i = matches.length - 1; i >= 0; i--) {
    const element = matches[i];
    if (element.getBoundingClientRect().height > 0) return element;
  }
  return null;
}

export function readAnchorClientId(element: {
  dataset: { messageClientId?: string; messageClientIds?: string };
}): string | undefined {
  const exact = element.dataset.messageClientId?.trim();
  if (exact) return exact;
  return element.dataset.messageClientIds?.trim().split(/\s+/).find(Boolean);
}

export function readViewportChildAnchorClientId(element: {
  dataset: { messageClientId?: string; messageClientIds?: string };
}): string | undefined {
  return element.dataset.messageClientId?.trim() || undefined;
}

type ChildAnchorRect = {
  clientId: string;
  top: number;
  bottom: number;
};

export function pickIntersectingChildAnchor(
  candidates: readonly ChildAnchorRect[],
  containerTop: number,
): { clientId: string; offset: number } | null {
  let picked: { clientId: string; offset: number } | null = null;
  for (const candidate of candidates) {
    if (candidate.bottom - containerTop <= 0 || candidate.top > containerTop) continue;
    picked = {
      clientId: candidate.clientId,
      offset: Math.max(0, containerTop - candidate.top),
    };
  }
  return picked;
}

type ViewportTopSnapshot = {
  viewportTopKey: string;
  offset: number;
  messageClientId?: string;
  messageOffset?: number;
};

export function toRenderItemViewportSnapshot(
  snapshot: ViewportTopSnapshot,
  offset = snapshot.offset,
): ViewportTopSnapshot {
  return { viewportTopKey: snapshot.viewportTopKey, offset };
}

export function shouldRefreshHiddenChildViewportAnchor(input: {
  snapshotMessageClientId: string | undefined;
  exactChildVisible: boolean;
  childStillInRenderItems: boolean;
}): boolean {
  return (
    input.snapshotMessageClientId !== undefined &&
    !input.exactChildVisible &&
    input.childStillInRenderItems
  );
}

export function shouldRefreshExpandedChildViewportAnchor(input: {
  snapshotMessageClientId: string | undefined;
  viewportTopItemHasVisibleExactChild: boolean;
}): boolean {
  return input.snapshotMessageClientId === undefined && input.viewportTopItemHasVisibleExactChild;
}

function hasVisibleExactChildAnchor(itemElement: HTMLElement): boolean {
  for (const element of itemElement.querySelectorAll<HTMLElement>('[data-message-client-id]')) {
    const rect = element.getBoundingClientRect();
    if (rect.bottom > rect.top) return true;
  }
  return false;
}

export function resolveSavedViewportKey(
  items: RenderItem[],
  snapshot: SessionScrollSnapshot,
): string | null {
  const index = findRestorableViewportItemIdx(items, snapshot.viewportTopKey);
  if (index >= 0) return items[index].key;
  const clientId =
    snapshot.restoreClientId ??
    snapshot.messageClientId ??
    restoreClientIdFromKey(snapshot.viewportTopKey);
  return clientId ? renderItemKeyForClientId(items, clientId) : null;
}

export function resolveRestoredRenderWindow(snapshot: SessionScrollSnapshot | undefined): {
  anchor: string | null;
  forwardItems: number;
} {
  if (!snapshot || snapshot.isNearBottom) {
    return { anchor: null, forwardItems: RENDER_WINDOW_FIRST_PAINT_ITEMS };
  }
  if (snapshot.viewportTopKey) {
    return { anchor: snapshot.viewportTopKey, forwardItems: RENDER_WINDOW_FIRST_PAINT_ITEMS };
  }
  return {
    anchor: snapshot.windowAnchorKey,
    forwardItems:
      snapshot.anchoredForwardCount && snapshot.anchoredForwardCount > 0
        ? snapshot.anchoredForwardCount
        : RENDER_WINDOW_FIRST_PAINT_ITEMS,
  };
}

export function collectSessionImageSrcs(
  items: RenderItem[],
  mediaOrigin?: RemoteMediaOrigin,
  ghostCards?: GhostCardSnapshot,
  isSessionStreaming = false,
  precomputedGhostCardSpawnIndex?: GhostCardSpawnIndex,
): GalleryImage[] {
  const push = (url: string, meta?: Omit<GalleryImage, 'src'>): void => {
    const src = rewriteToRemoteMediaOrigin(url, mediaOrigin);
    if (isLoadableImageSource(src)) out.push({ src, ...meta });
  };
  const out: GalleryImage[] = [];
  let ghostCardSpawnIndex = precomputedGhostCardSpawnIndex;
  const ensureGhostCardSpawnIndex = (): GhostCardSpawnIndex => {
    if (!ghostCardSpawnIndex) {
      ghostCardSpawnIndex = createGhostCardSpawnIndex(ghostCards!);
    }
    return ghostCardSpawnIndex;
  };
  for (const item of items) {
    if (item.type === 'fork_origin') {
      continue;
    } else if (item.type === 'tool_media') {
      for (const m of item.items) {
        if (m.kind === 'image' && m.url && !opensModelViewer(m.modelFile)) push(m.url);
      }
    } else if (item.type === 'ghost_card') {
      if (ghostCards) {
        for (const image of collectGhostCardGalleryImages(
          item.callId,
          ghostCards,
          !item.settled && isSessionStreaming,
          ensureGhostCardSpawnIndex(),
        )) {
          push(image.src, { galleryId: image.galleryId });
        }
      }
      for (const media of item.media ?? []) {
        if (media.kind === 'image' && media.url && !opensModelViewer(media.modelFile)) push(media.url);
      }
    } else if (item.type === 'message') {
      const msg = item.message;
      if (msg.role === 'user' && msg.images) {
        for (const img of msg.images) {
          if ('url' in img) {
            const meta =
              !mediaOrigin && img.annotationSourceUrl && img.annotationStrokes?.length
                ? {
                    annotationSourceUrl: img.annotationSourceUrl,
                    annotationStrokes: img.annotationStrokes,
                  }
                : undefined;
            push(img.url, img.originalName ? { ...meta, name: img.originalName } : meta);
          } else {
            push(
              `data:${img.mimeType};base64,${img.base64}`,
              img.originalName ? { name: img.originalName } : undefined,
            );
          }
        }
      } else if (msg.role === 'ask_user' && msg.askUserStatus === 'answered' && msg.askUserImages?.length) {
        for (const img of msg.askUserImages) {
          if ('url' in img) {
            const meta =
              !mediaOrigin && img.annotationSourceUrl && img.annotationStrokes?.length
                ? {
                    annotationSourceUrl: img.annotationSourceUrl,
                    annotationStrokes: img.annotationStrokes,
                  }
                : undefined;
            push(img.url, img.originalName ? { ...meta, name: img.originalName } : meta);
          } else {
            push(
              `data:${img.mimeType};base64,${img.base64}`,
              img.originalName ? { name: img.originalName } : undefined,
            );
          }
        }
      } else if (msg.role === 'assistant' && ghostCards) {
        for (const image of collectGhostCardGalleryImages(
          msg.clientId,
          ghostCards,
          false,
          ensureGhostCardSpawnIndex(),
        )) {
          push(image.src, { galleryId: image.galleryId });
        }
      }
    }
  }
  return out;
}

export function collectReplyGalleryImages(
  item: RenderItem | WorkGroupChildItem,
  scope: string,
  options: ReplyGalleryOptions,
  ghostCards?: GhostCardSnapshot,
): GalleryImage[] {
  if (item.type === 'work_group')
    return item.children.flatMap((child) => collectReplyGalleryImages(child, scope, options, ghostCards));
  if (item.type !== 'message') return [];
  const message = item.message;
  if (message.role !== 'assistant' || message.isStreaming || message.systemCardType) return [];
  if (ghostCards?.byCallId.get(message.clientId)?.status === 'ready') return [];
  const content = message.content;
  if (!content.includes('![') && !/<img/i.test(content) && !content.includes('cindy-ui')) return [];
  return replyGalleryImages(
    assistantDisplayContent(content, message.botStarterOptions),
    message.clientId,
    scope,
    options,
  );
}

export interface TaskImageGalleryCacheEntry {
  item: RenderItem;
  images: GalleryImage[];
  replyIds: readonly string[];
}

export interface TaskImageGalleryCache {
  context: unknown;
  entries: Map<string, TaskImageGalleryCacheEntry>;
}

export function collectTaskImageGallery(
  items: readonly RenderItem[],
  structuredImages: (item: RenderItem | WorkGroupChildItem) => readonly GalleryImage[],
  replyOptions: ReplyGalleryOptions,
  ghostCards?: GhostCardSnapshot,
  cache?: TaskImageGalleryCache,
  cacheContext?: unknown,
): GalleryImage[] {
  if (cache && cache.context !== cacheContext) {
    cache.context = cacheContext;
    cache.entries.clear();
  }
  const gallery: GalleryImage[] = [];
  const liveReplyIds = new Set<string>();
  const liveKeys = new Set<string>();
  for (const item of items) {
    liveKeys.add(item.key);
    const cached = cache?.entries.get(item.key);
    if (cached && sameMediaSourceItem(cached.item, item)) {
      for (const image of cached.images) gallery.push(image);
      for (const replyId of cached.replyIds) liveReplyIds.add(replyId);
      continue;
    }
    const row: GalleryImage[] = [];
    const replyIds: string[] = [];
    const visit = (node: RenderItem | WorkGroupChildItem) => {
      if (node.type === 'work_group') {
        for (const child of node.children) visit(child);
        return;
      }
      if (node.type === 'message' && node.message.role === 'assistant') {
        liveReplyIds.add(node.message.clientId);
        replyIds.push(node.message.clientId);
      }
      for (const image of structuredImages(node)) row.push(image);
      for (const image of collectReplyGalleryImages(node, item.key, replyOptions, ghostCards)) row.push(image);
    };
    visit(item);
    const structured = row.filter((image) => !image.galleryId && image.target === undefined);
    const repeats = repeatIndexes(structured.map((image) => image.src));
    const structuredIndexes = new Map<GalleryImage, number>();
    for (const [index, image] of structured.entries()) {
      if (!structuredIndexes.has(image)) structuredIndexes.set(image, index);
    }
    const scoped = row.map((image) => {
      const at = structuredIndexes.get(image);
      return {
        ...image,
        scope: item.key,
        ...(at !== undefined ? { occurrence: structuredImageOccurrence(repeats[at]!) } : {}),
      };
    });
    cache?.entries.set(item.key, { item, images: scoped, replyIds });
    for (const image of scoped) gallery.push(image);
  }
  if (cache) {
    for (const key of cache.entries.keys()) {
      if (!liveKeys.has(key)) cache.entries.delete(key);
    }
  }
  if (replyOptions.cache.size > 0) {
    for (const key of replyOptions.cache.keys()) {
      if (!liveReplyIds.has(key)) replyOptions.cache.delete(key);
    }
  }
  return gallery;
}

function isWorkflowToolName(toolName: string): boolean {
  return toolName === 'Workflow';
}

function findTaskUpdate(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  toolCall: ChatMessage,
): AgentTaskUpdate | undefined {
  if (!taskUpdates) return undefined;
  if (toolCall.toolUseId) {
    const byToolUseId = taskUpdates.get(toolCall.toolUseId);
    if (byToolUseId) return byToolUseId;
  }
  return taskUpdates.get(toolCall.clientId);
}

export function buildSubagentModelMap(messages: ChatMessage[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of messages) {
    if (m.parentToolUseId && m.model && !out.has(m.parentToolUseId)) {
      out.set(m.parentToolUseId, m.model);
    }
  }
  return out;
}

export { isSubagentInternalMessage };

const arraysWithoutSubagentInternal = new WeakSet<readonly ChatMessage[]>();

export function selectVisibleMessages(messages: ChatMessage[]): ChatMessage[] {
  if (messages.length === 0 || arraysWithoutSubagentInternal.has(messages)) return messages;
  const lineage = getSingleIndexReplacementRoot(messages);
  if (
    lineage &&
    arraysWithoutSubagentInternal.has(lineage.root) &&
    !isSubagentInternalMessage(messages[lineage.index])
  ) {
    arraysWithoutSubagentInternal.add(messages);
    return messages;
  }
  let filtered: ChatMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (isSubagentInternalMessage(message)) {
      if (!filtered) filtered = messages.slice(0, i);
      continue;
    }
    if (filtered) filtered.push(message);
  }
  if (!filtered) {
    arraysWithoutSubagentInternal.add(messages);
    if (lineage && !isSubagentInternalMessage(lineage.root[lineage.index])) {
      arraysWithoutSubagentInternal.add(lineage.root);
    }
    return messages;
  }
  return filtered;
}

function createVisibleMessagesProjection() {
  let previous: { input: ChatMessage[]; output: ChatMessage[] } | undefined;
  return (messages: ChatMessage[]): ChatMessage[] => {
    if (previous?.input === messages) return previous.output;
    if (previous) {
      const idx = getSharedSingleIndexReplacement(previous.input, messages);
      if (idx >= 0) {
        const beforeRow = previous.input[idx];
        const afterRow = messages[idx];
        const beforeHidden = isSubagentInternalMessage(beforeRow);
        const afterHidden = isSubagentInternalMessage(afterRow);
        if (beforeHidden && afterHidden) {
          previous = { input: messages, output: previous.output };
          return previous.output;
        }
        if (
          !beforeHidden &&
          !afterHidden &&
          idx === messages.length - 1 &&
          previous.output.length > 0 &&
          previous.output[previous.output.length - 1] === beforeRow
        ) {
          const nextOutput = previous.output.slice();
          nextOutput[nextOutput.length - 1] = afterRow;
          recordSingleIndexReplacement(previous.output, nextOutput, nextOutput.length - 1);
          previous = { input: messages, output: nextOutput };
          return nextOutput;
        }
      }
    }
    const output = selectVisibleMessages(messages);
    previous = { input: messages, output };
    return output;
  };
}

function isRenderTurnBoundary(message: ChatMessage): boolean {
  if (message.role === 'user') {
    return message.delivery !== 'steer' && !isContinuationMessage(message);
  }
  return (
    message.role === 'assistant' &&
    (message.systemCardType === 'cindy-make' ||
      message.systemCardType === 'cindy-make-doctor' ||
      message.systemCardType === 'review')
  );
}

function ghostCardInstanceId(ghostId: string, namespace: unknown): string | null {
  if (!isValidGhostId(ghostId)) {
    const identity = parsePluginInstanceId(ghostId);
    return identity && namespace === undefined ? pluginStoragePart(identity) : null;
  }
  if (namespace === null || namespace === undefined) return ghostId;
  return typeof namespace === 'string' && isValidPluginNamespace(namespace)
    ? pluginStoragePart({ namespace, ghostId })
    : null;
}

function ghostSummonInstanceId(ghostId: string, namespace: unknown): string | null {
  const id = ghostCardInstanceId(ghostId, namespace);
  if (!id) return null;
  const explicitRoot =
    namespace === null ||
    (namespace === undefined &&
      !isValidGhostId(ghostId) &&
      parsePluginInstanceId(ghostId)?.namespace === null);
  return explicitRoot
    ? pluginInstallStoragePart(pluginNewInstallRelId({ namespace: null, ghostId: id }))
    : id;
}

function artifactTimeLowerBound(times: readonly number[], value: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (times[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function isInterruptedForegroundCall(message: ChatMessage, turn: SettledSubagentTurn): boolean {
  if (!message.toolUseId || !isClaudeSubagentToolName(message.toolName) || message.isStreaming) return false;
  const input = message.toolInput;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    ('run_in_background' in input && input.run_in_background !== false) || 'team_name' in input) return false;
  const createdAt = Date.parse(message.createdAt ?? '');
  return 'endedAt' in turn ? createdAt <= turn.endedAt : createdAt >= turn.interruptedSince;
}

export function buildRenderItems(
  allMessages: ChatMessage[],
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>,
  ghostCards?: GhostCardSnapshot,
  opts?: {
    sessionId?: string;
    historyWindowIncomplete?: boolean;
    turnChangeSets?: readonly TurnChangeSetSummary[];
    workingDir?: string;
    historyArtifacts?: readonly import('@cindy/maker-shared/message-window').HistoryFileArtifact[];
    botSessionId?: string;
    suppressStartedTasks?: boolean;
    activeVoiceCallId?: string | null;
    markdownImageTargetCache?: MarkdownImageTargetCache;
    cindyMakeSessionId?: string;
    cindyMakeCompletionInComposer?: boolean;
    subagentRunStatuses?: SubagentRunStatusIndex;
    settledSubagentTurn?: SettledSubagentTurn;
    pendingAskUserRequestIds?: ReadonlySet<string>;
  },
): {
  items: RenderItem[];
  singleResultMap: Map<string, string>;
} {
  allMessages = allMessages.filter(
    (message) =>
      isVisibleVoiceCallMessage(message, opts?.activeVoiceCallId) &&
      message.systemCardData?.modalOnly !== true &&
      !(opts?.cindyMakeCompletionInComposer && isCindyMakeCompletionMessage(message)) &&
      !isCindyMakePreparationMessage(message, opts?.cindyMakeSessionId),
  );
  allMessages = foldAutoResumedErrors(allMessages);
  if (opts?.botSessionId) {
    allMessages = placeBotTaskCardsAfterIntroduction(allMessages, (message) => {
      if (message.role === 'user') {
        return message.delivery !== 'steer' || message.isSyntheticTrigger ? 'boundary' : 'other';
      }
      if (isSubagentInternalMessage(message)) return 'other';
      if (message.systemCardType === 'bot-session-task') return 'task';
      return message.role === 'assistant' && !message.systemCardType && message.content.trim()
        ? 'prose'
        : 'other';
    });
  }
  const reorderedAsyncQuestions = placeAnsweredAskUserMessages(allMessages);
  if (reorderedAsyncQuestions !== allMessages) {
    allMessages = [...reorderedAsyncQuestions];
  }
  const hasSubagentInternalMessages = allMessages.some(isSubagentInternalMessage);
  const originalIndexByVisible: number[] = [];
  const messages = hasSubagentInternalMessages
    ? allMessages.filter((m, idx) => {
        if (isSubagentInternalMessage(m)) return false;
        originalIndexByVisible.push(idx);
        return true;
      })
    : allMessages;

  const originalTurnSlice = (lo: number, hi: number): readonly ChatMessage[] => {
    if (!hasSubagentInternalMessages) return messages.slice(lo, hi);
    const start = originalIndexByVisible[lo];
    if (start === undefined) return messages.slice(lo, hi);
    const end =
      hi < originalIndexByVisible.length ? originalIndexByVisible[hi] : allMessages.length;
    return allMessages.slice(start, end);
  };

  const inlineMediaUrlsByTurnStart = new Map<number, ReadonlySet<string>>();
  const recordTurnInlineMedia = (lo: number, hi: number): void => {
    if (hi <= lo) return;
    const urls = new Set<string>();
    for (const message of messages.slice(lo, hi)) {
      if (message.role !== 'assistant' || message.systemCardType || message.isStreaming) continue;
      const imageTargets = opts?.markdownImageTargetCache
        ? extractCachedRenderedMarkdownImageTargets(
            message.content,
            opts.markdownImageTargetCache,
            message.clientId,
          )
        : extractRenderedMarkdownImageTargets(message.content);
      for (const url of imageTargets) urls.add(url);
      for (const url of richAnswerMediaSources(message.content)) urls.add(url);
    }
    inlineMediaUrlsByTurnStart.set(lo, urls);
  };
  let inlineTurnStart = 0;
  for (let index = 0; index <= messages.length; index += 1) {
    const message = messages[index];
    const isBoundary = message ? isRenderTurnBoundary(message) : false;
    if (isBoundary && index > inlineTurnStart) {
      recordTurnInlineMedia(inlineTurnStart, index);
      inlineTurnStart = index;
    }
    if (index === messages.length) recordTurnInlineMedia(inlineTurnStart, index);
  }

  const resultByToolUseId = new Map<string, string>();
  const resultIsErrorByToolUseId = new Map<string, boolean>();
  const resultTsByToolUseId = new Map<string, number>();
  const resultByToolCall = new Map<ChatMessage, ChatMessage | undefined>();
  const activeToolCalls = new Map<string, { calls: ChatMessage[]; boundary: number; result?: ChatMessage }>();
  const settledCardIds = new Set<string>();
  const toolNameByUseId = new Map<string, string>();
  const resultOfAnotherTool = (tool: ChatMessage, result: ChatMessage) => isToolResultOfAnotherTool(
    { toolUseId: tool.toolUseId ?? undefined, toolName: tool.toolName ?? '' }, result, toolNameByUseId,
  );
  let turnBoundary = 0;
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      turnBoundary += 1;
    }
    if (m.role === 'tool_use' && m.toolUseId) {
      toolNameByUseId.set(m.toolUseId, m.toolName ?? '');
      const previous = activeToolCalls.get(m.toolUseId);
      const isAcpTool = m.persistedAgentKind === 'acp' || Boolean(m.acp || m.mcpToolName);
      const updatable =
        (m.toolName === 'update_plan' || m.toolName === 'web_search' || m.toolName === 'sleep') &&
        !isAcpTool &&
        previous?.boundary === turnBoundary;
      if (previous?.result && !updatable && !previous.calls.some((call) => call.clientId === m.clientId)) {
        for (const call of previous.calls) resultByToolCall.set(call, previous.result);
        activeToolCalls.set(m.toolUseId, { calls: [m], boundary: turnBoundary });
        resultByToolCall.set(m, undefined);
      } else if (previous) {
        previous.calls.push(m);
        if (previous.calls.some((call) => resultByToolCall.has(call))) resultByToolCall.set(m, previous.result);
      } else {
        activeToolCalls.set(m.toolUseId, { calls: [m], boundary: turnBoundary });
      }
    }
    if (m.role === 'tool_result' && typeof m.toolUseId === 'string' && m.toolUseId.length > 0) {
      const active = activeToolCalls.get(m.toolUseId);
      if (active) {
        active.result = m;
        for (const call of active.calls) {
          if (resultByToolCall.has(call)) resultByToolCall.set(call, m);
        }
      }
      resultByToolUseId.set(m.toolUseId, m.content);
      if (typeof m.toolResultIsError === 'boolean') resultIsErrorByToolUseId.set(m.toolUseId, m.toolResultIsError);
      else resultIsErrorByToolUseId.delete(m.toolUseId);
      const resultMs = Date.parse(m.createdAt ?? '');
      if (Number.isFinite(resultMs)) resultTsByToolUseId.set(m.toolUseId, resultMs);
      const cardId = extractGhostCardId(m.content);
      if (cardId) settledCardIds.add(cardId);
    }
  }

  const planInsertAt = findMessageTodoInsertions(messages, {
    taskHistoryMayBeIncomplete: opts?.historyWindowIncomplete === true,
  });
  let needsTaskHistoryValidation = false;
  if (opts?.historyWindowIncomplete === true) {
    for (const insertion of planInsertAt.values()) {
      if (insertion.source === 'task') {
        needsTaskHistoryValidation = true;
        break;
      }
    }
  }
  if (needsTaskHistoryValidation) {
    const planToolUseCountAtInsertion = new Map<number, number>();
    const toolResultsByUseId = new Map<
      string,
      Array<{ index: number; message: ChatMessage }>
    >();
    const planToolUseIds: string[] = [];
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex];
      if (message.role === 'tool_result' && typeof message.toolUseId === 'string') {
        const results = toolResultsByUseId.get(message.toolUseId) ?? [];
        results.push({ index: messageIndex, message });
        toolResultsByUseId.set(message.toolUseId, results);
      }
      if (
        isAgentPlanToolName(message.toolName)
        && typeof message.toolUseId === 'string'
        && message.toolUseId.length > 0
      ) {
        planToolUseIds.push(message.toolUseId);
      }
      if (planInsertAt.has(messageIndex)) {
        planToolUseCountAtInsertion.set(messageIndex, planToolUseIds.length);
      }
    }

    for (const [index, insertion] of planInsertAt) {
      if (insertion.source !== 'task') continue;
      const prefix = messages.slice(0, index + 1);
      const prefixPlanToolUseIds = new Set<string>();
      const planToolUseCount = planToolUseCountAtInsertion.get(index) ?? 0;
      for (let planIndex = 0; planIndex < planToolUseCount; planIndex += 1) {
        prefixPlanToolUseIds.add(planToolUseIds[planIndex]);
      }
      const lateResults: Array<{ index: number; message: ChatMessage }> = [];
      for (const toolUseId of prefixPlanToolUseIds) {
        for (const result of toolResultsByUseId.get(toolUseId) ?? []) {
          if (result.index > index) lateResults.push(result);
        }
      }
      if (lateResults.length > 1) lateResults.sort((left, right) => left.index - right.index);
      const validationMessages = prefix;
      for (const result of lateResults) validationMessages.push(result.message);
      const stateAtInsertion = getLatestMessageTodoState(validationMessages, {
        taskHistoryMayBeIncomplete: true,
      });
      if (!stateAtInsertion.isResolved || stateAtInsertion.latestInsertionIndex !== index) {
        planInsertAt.delete(index);
      }
    }
  }

  const isOrcaCommunicationTool = (toolName: string): boolean => {
    const normalized = toolName.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
    return (
      normalized === 'mcp:orca_worker_bridge:send_to_lead' ||
      normalized === 'mcp:orca_worker_bridge:read_lead' ||
      normalized === 'mcp:orca_worker_bridge:lead_status' ||
      toolName === 'send_to_lead' ||
      toolName === 'read_lead' ||
      toolName === 'lead_status'
    );
  };

  const isEmptyOrcaCommunicationResult = (content: string): boolean => {
    const trimmed = content.trim();
    if (!trimmed) return true;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      const hasUserFacingContent = ['message', 'result', 'text', 'content', 'error', 'detail'].some(
        (key) => typeof record[key] === 'string' && record[key].trim().length > 0,
      );
      if (hasUserFacingContent) return false;
      return record.ok === true;
    } catch {
      return false;
    }
  };

  const shouldHideToolResult = (toolName: string, content: string): boolean =>
    isOrcaCommunicationTool(toolName) && isEmptyOrcaCommunicationResult(content);

  const items: RenderItem[] = [];
  const renderedTaskKeys = new Set<string>();
  const singleResultMap = new Map<string, string>();
  let pendingToolCalls: ChatMessage[] = [];
  let pendingResultMap = new Map<string, string>();
  let pendingResultIsErrorMap = new Map<string, boolean>();
  let pendingResultTsMap = new Map<string, number>();
  let pendingSegmentEndMs: number | null = null;
  const notePendingSegmentEnd = (ms: number | null | undefined): void => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return;
    pendingSegmentEndMs = pendingSegmentEndMs === null ? ms : Math.max(pendingSegmentEndMs, ms);
  };
  let pendingSettledIds = new Set<string>();
  let pendingSegmentMedia: ToolMediaItem[] = [];
  let pendingSegmentGhostCards: Extract<RenderItem, { type: 'ghost_card' }>[] = [];
  let pendingTurnEndGhostCards: Extract<RenderItem, { type: 'ghost_card' }>[] = [];
  const queueGhostCardItem = (
    item: Extract<RenderItem, { type: 'ghost_card' }>,
    html: string,
  ): void => {
    (isTurnEndGhostCardHtml(html) ? pendingTurnEndGhostCards : pendingSegmentGhostCards).push(item);
  };
  const claimedLiveCallIds = new Set<string>();
  const sessionLiveCards = opts?.sessionId
    ? (ghostCards?.liveCards.filter((lc) => lc.sessionId === opts.sessionId) ?? [])
    : [];
  const guessableLiveCards = sessionLiveCards.filter((lc) => {
    const entry = ghostCards?.byCallId.get(lc.callId);
    return !(entry?.status === 'ready' && (readMailCard(entry.html) || readGhostCardSupersededBy(entry.html)));
  });
  const latestTurnStart = messages.findLastIndex(isRenderTurnBoundary);
  const ghostCardItemByCallId = new Map<string, Extract<RenderItem, { type: 'ghost_card' }>>();

  const flushSegment = () => {
    if (pendingToolCalls.length === 0) {
      for (const gc of pendingSegmentGhostCards) items.push(gc);
      pendingSegmentGhostCards = [];
      return;
    }
    const segmentKey = `seg-${pendingToolCalls[0].clientId}`;
    items.push({
      type: 'tool_segment',
      key: segmentKey,
      toolCalls: pendingToolCalls,
      resultMap: pendingResultMap,
      resultIsErrorMap: pendingResultIsErrorMap,
      resultTsMap: pendingResultTsMap,
      settledIds: pendingSettledIds,
    });
    if (pendingSegmentMedia.length > 0) {
      const seen = new Set<string>();
      const dedup = pendingSegmentMedia.filter((m) => {
        if (seen.has(m.url)) return false;
        seen.add(m.url);
        return true;
      });
      items.push({
        type: 'tool_media',
        key: `media-${pendingToolCalls[0].clientId}`,
        items: dedup,
      });
    }
    for (const gc of pendingSegmentGhostCards) items.push(gc);
    pendingToolCalls = [];
    pendingResultMap = new Map<string, string>();
    pendingResultIsErrorMap = new Map<string, boolean>();
    pendingResultTsMap = new Map<string, number>();
    pendingSegmentEndMs = null;
    pendingSettledIds = new Set<string>();
    pendingSegmentMedia = [];
    pendingSegmentGhostCards = [];
  };

  const historyArtifacts = opts?.historyArtifacts ?? [];
  type TimedArtifact = { artifact: (typeof historyArtifacts)[number]; index: number; time: number };
  const datedArtifacts: TimedArtifact[] = [];
  const undatedArtifacts: TimedArtifact[] = [];
  historyArtifacts.forEach((artifact, index) => {
    const time = Date.parse(artifact.createdAt);
    const entry = { artifact, index, time };
    if (Number.isFinite(time)) datedArtifacts.push(entry);
    else undatedArtifacts.push(entry);
  });
  datedArtifacts.sort((a, b) => a.time - b.time);
  const artifactTimes = datedArtifacts.map((entry) => entry.time);

  let turnStartIdx = 0;
  const flushTurnEnd = (lo: number, hi: number): void => {
    flushTurnChanges(lo, hi);
    for (const gc of pendingTurnEndGhostCards) items.push(gc);
    pendingTurnEndGhostCards = [];
  };
  const flushTurnChanges = (lo: number, hi: number): void => {
    if (hi <= lo) return;
    const anchorClientId = messages[lo]?.clientId;
    if (!anchorClientId) return;
    const changeSets = (opts?.turnChangeSets ?? []).filter(
      (changeSet) => changeSet.anchorClientId === anchorClientId,
    );
    const exactPaths = new Set<string>();
    const pathKey = (value: string): string => {
      const normalized = value.replace(/\\/g, '/');
      const windowsShape = /^[a-zA-Z]:[\\/]/.test(value) || value.includes('\\');
      return windowsShape ? normalized.toLowerCase() : normalized;
    };
    for (const changeSet of changeSets) {
      for (const file of changeSet.files) {
        const resolved = resolveToolFilePath(file.path, changeSet.cwd);
        exactPaths.add(pathKey(resolved));
        if (file.oldPath) exactPaths.add(pathKey(resolveToolFilePath(file.oldPath, changeSet.cwd)));
      }
    }
    if (!opts?.botSessionId) {
      for (const changeSet of changeSets) {
        if (!hasReviewableTurnChanges(changeSet)) continue;
        items.push({
          type: 'turn_changes',
          key: `turnchanges-${changeSet.id}`,
          changeSet,
        });
      }
    }
    if (hasSubagentInternalMessages) {
      const hiddenMedia: ToolMediaItem[] = [];
      const seenMediaUrls = new Set<string>();
      for (const message of originalTurnSlice(lo, hi)) {
        if (message.role !== 'tool_result' || !isSubagentInternalMessage(message)) continue;
        for (const item of extractToolResultMedia(message.content)) {
          if (inlineMediaUrlsByTurnStart.get(lo)?.has(item.url)) {
            continue;
          }
          if (seenMediaUrls.has(item.url)) continue;
          seenMediaUrls.add(item.url);
          hiddenMedia.push(item);
        }
      }
      if (hiddenMedia.length > 0) {
        items.push({
          type: 'tool_media',
          key: `subagent-media-${anchorClientId}`,
          items: hiddenMedia,
        });
      }
    }

    const slice = originalTurnSlice(lo, hi);
    if (!opts?.suppressStartedTasks) {
      const startedTasks = collectBotStartedTasks(slice);
      const replyAccess = collectReplyAccessPrompts(slice);
      if (startedTasks.length > 0 || replyAccess.length) {
        items.push({ type: 'bot_started_tasks', key: `started-tasks-${messages[lo].clientId}`, tasks: startedTasks,
          ...(replyAccess.length ? { replyAccess } : {}) });
      }
    }
    const generatedByPath = new Map<string, GeneratedFileRef>();
    if (opts?.botSessionId) {
      for (const changeSet of changeSets) {
        for (const file of changeSet.files) {
          if (file.status !== 'added') continue;
          const resolved = resolveToolFilePath(file.path, changeSet.cwd);
          generatedByPath.set(pathKey(resolved), {
            path: resolved,
            name: basename(file.path),
            source: 'tool',
            ready: true,
          });
        }
      }
    }
    const workingDir = opts?.workingDir ?? '';
    const explicit = new Map<string, GeneratedFileRef>();
    if (workingDir) {
      const start = Date.parse(messages[lo]?.createdAt ?? '');
      const end = Date.parse(messages[hi]?.createdAt ?? '');
      const lower = Number.isFinite(start) ? artifactTimeLowerBound(artifactTimes, start) : 0;
      const upper = Number.isFinite(end) ? artifactTimeLowerBound(artifactTimes, end) : datedArtifacts.length;
      const artifacts = [...datedArtifacts.slice(lower, upper), ...undatedArtifacts]
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.artifact);
      const editedPaths = new Set(artifacts.filter((file) => file.exclude && file.ready)
        .map((file) => pathKey(resolveToolFilePath(file.path, workingDir))));
      for (const artifact of artifacts) {
        const path = resolveToolFilePath(artifact.path, workingDir);
        const normalized = pathKey(path);
        if (artifact.exclude) {
          if (artifact.exclude === 'all' && artifact.ready) generatedByPath.delete(normalized);
          continue;
        }
        if (artifact.source === 'command' && editedPaths.has(normalized)) continue;
        if (exactPaths.has(normalized) && changeSets.length > 0) continue;
        const previous = generatedByPath.get(normalized);
        if (previous?.source === 'tool' && artifact.source === 'command') continue;
        generatedByPath.set(normalized, { path, name: basename(path), source: artifact.source, ready: artifact.ready });
      }
      for (const file of collectCachedGeneratedFiles(slice, workingDir)) {
        const normalized = pathKey(file.path);
        if (file.delivered) {
          explicit.set(normalized, file);
          continue;
        }
        if (exactPaths.has(normalized) && changeSets.length > 0) continue;
        generatedByPath.set(normalized, file);
      }
      for (const message of slice) {
        if (message.role !== 'tool_use') continue;
        const descriptor = describeToolUse(message.toolName ?? '', message.toolInput, message);
        for (const path of sourcePathCandidatesFromDescriptor(descriptor)) {
          generatedByPath.delete(pathKey(resolveToolFilePath(path, workingDir)));
        }
      }
    }
    for (const key of explicit.keys()) generatedByPath.delete(key);
    const generatedFiles = [...explicit.values(), ...generatedByPath.values()];
    if (generatedFiles.length === 0) return;
    let turnStartMs: number | null = null;
    for (const message of slice) {
      const timestamp = Date.parse(message.createdAt ?? '');
      if (Number.isFinite(timestamp) && (turnStartMs === null || timestamp < turnStartMs)) {
        turnStartMs = timestamp;
      }
    }
    const boundaryTimestamp = Date.parse(messages[hi]?.createdAt ?? '');
    const hasFollowingUser = hi < messages.length;
    const turnSealed = isGeneratedFilesTurnSealed(slice, hasFollowingUser);
    items.push({
      type: 'generated_files',
      key: `genfiles-${messages[lo].clientId}`,
      files: generatedFiles,
      turnStartMs,
      turnEndMs: Number.isFinite(boundaryTimestamp) ? boundaryTimestamp : null,
      turnSealed,
    });
  };
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];

    if (isRenderTurnBoundary(msg)) {
      flushSegment();
      flushTurnEnd(turnStartIdx, i);
      turnStartIdx = i;
    }

    if (
      msg.role === 'ask_user' &&
      ((msg.askUserStatus !== 'answered' && msg.askUserStatus !== 'expired') ||
        (msg.askUserStatus === 'expired' &&
          !msg.askUserWithdrawalReason &&
          Boolean(msg.askUserRequestId) &&
          opts?.pendingAskUserRequestIds?.has(msg.askUserRequestId!)))
    ) {
      const asked = items.findLast((item): item is MessageRenderItem => item.type === 'message' && item.message.role === 'user');
      if (asked) asked.hasOpenQuestion = true;
      i++;
      continue;
    }

    if (msg.role === 'tool_use') {
      const toolName = msg.toolName ?? '';

      if (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode') {
        let j = i + 1;
        while (j < messages.length && messages[j].role === 'tool_result') j++;
        i = j;
        continue;
      }

      if (isAgentPlanToolName(toolName)) {
        const insertion = planInsertAt.get(i);
        if (insertion && insertion.todos.length >= 2) {
          flushSegment();
          items.push({
            type: 'agent_plan',
            key: insertion.key,
            todos: insertion.todos,
            sourceClientIds: insertion.sourceClientIds,
            createdAt: msg.createdAt,
            ...(insertion.sealed && { sealed: true }),
          });
        }
        let j = i + 1;
        while (j < messages.length && messages[j].role === 'tool_result') j++;
        i = j;
        continue;
      }

      const update = findTaskUpdate(taskUpdates, msg);
      if (isAgentTaskToolCall(toolName, msg, update) || isWorkflowToolName(toolName)) {
        flushSegment();
        let result =
          typeof msg.toolUseId === 'string' && msg.toolUseId.length > 0
            ? resultByToolUseId.get(msg.toolUseId)
            : undefined;
        let resultTsMs =
          typeof msg.toolUseId === 'string' && msg.toolUseId.length > 0
            ? resultTsByToolUseId.get(msg.toolUseId)
            : undefined;
        let j = i + 1;
        while (j < messages.length && messages[j].role === 'tool_result') {
          if (resultOfAnotherTool(msg, messages[j])) {
            j++;
            continue;
          }
          if (result === undefined && !shouldHideToolResult(toolName, messages[j].content)) {
            result = messages[j].content;
          }
          const adjacentTs = Date.parse(messages[j].createdAt ?? '');
          if (
            Number.isFinite(adjacentTs) &&
            (resultTsMs === undefined || adjacentTs > resultTsMs)
          ) {
            resultTsMs = adjacentTs;
          }
          j++;
        }
        const durableStatus = lookupSubagentRunStatus(
          opts?.subagentRunStatuses,
          msg.toolUseId,
          update,
        );
        const interrupted = opts?.settledSubagentTurn && opts.subagentRunStatuses &&
          !update && !msg.agentTaskStatus && !durableStatus && result === undefined && resultTsMs === undefined &&
          (!opts.historyWindowIncomplete || isRenderTurnBoundary(messages[turnStartIdx])) &&
          isInterruptedForegroundCall(msg, opts.settledSubagentTurn);
        if (msg.toolUseId) renderedTaskKeys.add(msg.toolUseId);
        if (update?.taskId) renderedTaskKeys.add(update.taskId);
        if (update?.parentToolUseId) renderedTaskKeys.add(update.parentToolUseId);
        items.push({
          type: 'agent_task',
          key: `task-${msg.clientId}`,
          toolCall: msg,
          update,
          ...(msg.agentTaskStatus ? { persistedStatus: msg.agentTaskStatus } : {}),
          ...(durableStatus ? { durableStatus } : {}),
          ...(interrupted ? { fallbackStatus: 'stopped' } : {}),
          ...(result !== undefined && !shouldHideToolResult(toolName, result) ? { result } : {}),
          ...(resultTsMs !== undefined ? { resultTsMs } : {}),
        });
        i = j;
        continue;
      }

      let suppressMediaForCard = false;
      let hideRowForCard = false;
      const pairedResult = resultByToolCall.get(msg);
      const hasOccurrenceResult = resultByToolCall.has(msg);
      const mainResultTs = hasOccurrenceResult
        ? Date.parse(pairedResult?.createdAt ?? '')
        : msg.toolUseId ? resultTsByToolUseId.get(msg.toolUseId) : undefined;
      const mainResultTsMs = mainResultTs !== undefined && Number.isFinite(mainResultTs) ? mainResultTs : undefined;
      const cardToolName = msg.mcpToolName ?? toolName;
      const maybeQueueGhostCard = (result: string | undefined): void => {
        const namedPluginTool = isGhostStartupToolCallName(cardToolName);
        if (!ghostCards || (!isGhostCallToolName(cardToolName) && !namedPluginTool)) return;
        const inp = (msg.toolInput ?? null) as Record<string, unknown> | null;
        const ghostIdFromInput = typeof inp?.ghost_id === 'string' ? inp.ghost_id : '';
        const candidateGhostId = ghostCardInstanceId(ghostIdFromInput, inp?.namespace);
        const toolFromInput = typeof inp?.tool === 'string' ? inp.tool : '';
        if (result !== undefined) {
          const cardId = extractGhostCardId(result);
          if (!cardId) return;
          const entry = ghostCards.byCallId.get(cardId);
          if (entry?.status === 'missing') return;
          suppressMediaForCard = true;
          hideRowForCard = true;
          if (entry?.status === 'ready') {
            if (readGhostCardSupersededBy(entry.html)) return;
            const isTurnEnd = isTurnEndGhostCardHtml(entry.html);
            const cardItem: Extract<RenderItem, { type: 'ghost_card' }> = {
              type: 'ghost_card',
              key: `ghostcard-${msg.clientId}`,
              callId: cardId,
              ghostId: entry.ghostId,
              tool: toolFromInput,
              toolCall: msg,
              settled: true,
              html: entry.html,
              placement: isTurnEnd ? 'turn-end' : 'inline',
              dataGhostPlacement: isTurnEnd ? 'turn-end' : undefined,
              ghostCardPlacement: isTurnEnd ? 'turn-end' : 'inline',
              resultTsMs: mainResultTsMs,
            };
            queueGhostCardItem(cardItem, entry.html);
            ghostCardItemByCallId.set(cardId, cardItem);
          }
          return;
        }
        const live =
          sessionLiveCards.find(
            (lc) =>
              !claimedLiveCallIds.has(lc.callId) &&
              !settledCardIds.has(lc.callId) &&
              lc.toolUseId !== null &&
              typeof msg.toolUseId === 'string' &&
              lc.toolUseId === msg.toolUseId,
          ) ??
          ((namedPluginTool || candidateGhostId) && i >= latestTurnStart
            ? guessableLiveCards.find(
                (lc) =>
                  !claimedLiveCallIds.has(lc.callId) &&
                  !settledCardIds.has(lc.callId) &&
                  lc.toolUseId === null &&
                  (lc.startupToolName
                    ? cardToolName === `mcp__cindy__${lc.startupToolName}` || cardToolName === `mcp:cindy:${lc.startupToolName}`
                    : !namedPluginTool && ((lc.logicalGhostId ?? lc.ghostId) === candidateGhostId ||
                      (lc.logicalGhostId === undefined && inp?.namespace === undefined &&
                        lc.ghostId === candidateGhostId))),
              )
            : undefined);
        if (!live) return;
        const liveEntry = ghostCards.byCallId.get(live.callId);
        if (liveEntry?.status !== 'ready') return;
        claimedLiveCallIds.add(live.callId);
        hideRowForCard = true;
        if (readGhostCardSupersededBy(liveEntry.html)) { suppressMediaForCard = true; return; }
        const isTurnEnd = isTurnEndGhostCardHtml(liveEntry.html);
        const liveCardItem: Extract<RenderItem, { type: 'ghost_card' }> = {
          type: 'ghost_card',
          key: `ghostcard-${msg.clientId}`,
          callId: live.callId,
          ghostId: live.ghostId,
          tool: toolFromInput,
          toolCall: msg,
          settled: false,
          html: liveEntry.html,
          placement: isTurnEnd ? 'turn-end' : 'inline',
          dataGhostPlacement: isTurnEnd ? 'turn-end' : undefined,
          ghostCardPlacement: isTurnEnd ? 'turn-end' : 'inline',
        };
        queueGhostCardItem(liveCardItem, liveEntry.html);
        ghostCardItemByCallId.set(live.callId, liveCardItem);
      };
      const collectResultMedia = (result: string): void => {
        let media: ToolMediaItem[] = [...extractToolResultMedia(result), ...generatedImageStepImages(toolName, result)];
        const inlineMediaUrls = inlineMediaUrlsByTurnStart.get(turnStartIdx);
        if (inlineMediaUrls?.size) {
          media = media.filter((item) => !inlineMediaUrls.has(item.url));
        }
        if (media.length === 0) return;
        if (isGhostCallToolName(cardToolName)) {
          const anchor = extractAnchorCardId(result);
          const inp = (msg.toolInput ?? null) as Record<string, unknown> | null;
          const ghostIdFromInput = typeof inp?.ghost_id === 'string' ? inp.ghost_id : '';
          const candidateGhostId = ghostCardInstanceId(ghostIdFromInput, inp?.namespace);
          const target = anchor ? ghostCardItemByCallId.get(anchor) : undefined;
          const targetInput = target?.toolCall.toolInput as Record<string, unknown> | undefined;
          const targetGhostId = typeof targetInput?.ghost_id === 'string'
            ? ghostCardInstanceId(targetInput.ghost_id, targetInput.namespace)
            : null;
          const physicalOwnerMatches = target && (target.ghostId === ghostIdFromInput ||
            ((inp?.namespace !== undefined || !isValidGhostId(ghostIdFromInput)) &&
              ghostCardInstanceId(target.ghostId, undefined) === candidateGhostId));
          const sameGhostTarget = target && candidateGhostId !== null && candidateGhostId === targetGhostId &&
            inp?.namespace === targetInput?.namespace && physicalOwnerMatches
            ? target : undefined;
          if (media.some((m) => m.audioInCard || m.imageInCard)) {
            const anchorEntry = anchor ? ghostCards?.byCallId.get(anchor) : undefined;
            const cardHtml =
              sameGhostTarget && anchorEntry?.status === 'ready' ? anchorEntry.html : '';
            media = media.filter(
              (m) =>
                !(
                  m.kind === 'audio' &&
                  m.audioInCard &&
                  cardHtml.includes(`data-ghost-audio="${m.url}"`)
                ) &&
                !(m.kind === 'image' && m.imageInCard && cardHtml.includes(m.url)),
            );
            if (media.length === 0) return;
          }
          if (sameGhostTarget) {
            const seen = new Set((sameGhostTarget.media ?? []).map((x) => x.url));
            const fresh = media.filter((x) => !seen.has(x.url));
            if (fresh.length > 0)
              sameGhostTarget.media = [...(sameGhostTarget.media ?? []), ...fresh];
            return;
          }
        }
        pendingSegmentMedia.push(...media);
      };
      const mainResult =
        hasOccurrenceResult ? pairedResult?.content : typeof msg.toolUseId === 'string' && msg.toolUseId.length > 0
          ? resultByToolUseId.get(msg.toolUseId)
          : undefined;
      const mainResultIsError =
        hasOccurrenceResult ? pairedResult?.toolResultIsError : typeof msg.toolUseId === 'string' && msg.toolUseId.length > 0
          ? resultIsErrorByToolUseId.get(msg.toolUseId)
          : undefined;
      maybeQueueGhostCard(mainResult);

      if (!hideRowForCard) {
        if (pendingToolCalls.length > 0) {
          const currentCallMs = messageTs(msg);
          if (
            pendingSegmentEndMs !== null &&
            currentCallMs !== null &&
            currentCallMs - pendingSegmentEndMs > HISTORY_GAP_SPLIT_MS
          ) {
            flushSegment();
          }
        }
        pendingToolCalls.push(msg);
        notePendingSegmentEnd(messageTs(msg));
        if (mainResult !== undefined) {
          pendingSettledIds.add(msg.clientId);
          const resultTs = mainResultTsMs;
          if (resultTs !== undefined) {
            pendingResultTsMap.set(msg.clientId, resultTs);
            notePendingSegmentEnd(resultTs);
          }
        }
        if (mainResult !== undefined && !shouldHideToolResult(toolName, mainResult)) {
          pendingResultMap.set(msg.clientId, mainResult);
          if (mainResultIsError !== undefined) pendingResultIsErrorMap.set(msg.clientId, mainResultIsError);
          if (!suppressMediaForCard) {
            collectResultMedia(mainResult);
          }
        }
      }
      let j = i + 1;
      while (j < messages.length && messages[j].role === 'tool_result') {
        if (!hideRowForCard && !resultOfAnotherTool(msg, messages[j])) {
          pendingSettledIds.add(msg.clientId);
          const adjacencyTs = Date.parse(messages[j].createdAt ?? '');
          if (Number.isFinite(adjacencyTs)) {
            notePendingSegmentEnd(adjacencyTs);
            const known = pendingResultTsMap.get(msg.clientId);
            if (known === undefined || adjacencyTs > known) {
              pendingResultTsMap.set(msg.clientId, adjacencyTs);
            }
          }
          const result = messages[j].content;
          if (!pendingResultMap.has(msg.clientId) && !shouldHideToolResult(toolName, result)) {
            pendingResultMap.set(msg.clientId, result);
            const resultIsError = messages[j].toolResultIsError;
            if (typeof resultIsError === 'boolean') {
              pendingResultIsErrorMap.set(msg.clientId, resultIsError);
            }
            if (!suppressMediaForCard) {
              collectResultMedia(result);
            }
          }
        }
        j++;
      }

      i = j;
    } else if (msg.role === 'tool_result') {
      i++;
    } else if (msg.role === 'assistant' && !msg.systemCardType && msg.content.trim().length === 0) {
      i++;
    } else {
      flushSegment();
      items.push({ type: 'message', key: `msg-${msg.clientId}`, message: msg });
      i++;
    }
  }

  flushSegment();
  flushTurnEnd(turnStartIdx, messages.length);

  if (taskUpdates) {
    const historyWindowIncomplete = opts?.historyWindowIncomplete === true;
    const parentBashToolUseIds = new Set<string>();
    for (const m of messages) {
      if (
        m.role === 'tool_use' &&
        m.toolName === 'Bash' &&
        typeof m.toolUseId === 'string' &&
        m.toolUseId.length > 0
      ) {
        parentBashToolUseIds.add(m.toolUseId);
      }
    }
    const seenTaskIds = new Set<string>();
    for (const update of taskUpdates.values()) {
      if (
        update.taskType === 'local_bash' &&
        !historyWindowIncomplete &&
        !(update.parentToolUseId && parentBashToolUseIds.has(update.parentToolUseId))
      ) {
        continue;
      }
      const primaryKey = update.parentToolUseId ?? update.taskId;
      if (
        seenTaskIds.has(update.taskId) ||
        renderedTaskKeys.has(primaryKey) ||
        renderedTaskKeys.has(update.taskId)
      ) {
        continue;
      }
      seenTaskIds.add(update.taskId);
      const durableStatus = lookupSubagentRunStatus(opts?.subagentRunStatuses, undefined, update);
      const item: AgentTaskRenderItem = {
        type: 'agent_task',
        key: `task-update-${primaryKey}`,
        update,
        ...(durableStatus ? { durableStatus } : {}),
      };
      const itemMs = renderItemStartMs(item);
      if (itemMs === null) {
        items.push(item);
        continue;
      }
      const insertAt = items.findIndex((candidate) => {
        const candidateMs = renderItemStartMs(candidate);
        return candidateMs !== null && candidateMs > itemMs;
      });
      if (insertAt < 0) items.push(item);
      else items.splice(insertAt, 0, item);
    }
  }

  return { items, singleResultMap };
}

type RenderProjection = ReturnType<typeof buildRenderItems> & { readingTail?: HistoryReadingTail };
const recentRenderProjections: {
  dependencies: readonly unknown[];
  projection: RenderProjection;
  characters: number;
}[] = [];
let renderProjectionOwner = getDataOwnerGeneration();
let floorViewSeq = 0;

export function buildCachedRenderItems(
  ...args: Parameters<typeof buildRenderItems>
): RenderProjection {
  const [messages, taskUpdates, ghostCards, opts] = args;
  const owner = getDataOwnerGeneration();
  if (owner !== renderProjectionOwner) {
    recentRenderProjections.length = 0;
    renderProjectionOwner = owner;
  }
  const dependencies = [
    messages,
    taskUpdates,
    ghostCards,
    ghostCards?.version,
    opts?.sessionId,
    opts?.historyWindowIncomplete,
    opts?.turnChangeSets,
    opts?.workingDir,
    opts?.botSessionId,
    opts?.suppressStartedTasks,
    opts?.activeVoiceCallId,
    opts?.subagentRunStatuses,
    opts?.settledSubagentTurn,
    opts?.historyArtifacts,
    opts?.cindyMakeSessionId,
    opts?.cindyMakeCompletionInComposer,
    opts?.pendingAskUserRequestIds,
  ];
  const index = recentRenderProjections.findIndex((entry) =>
    entry.dependencies.every((value, i) => Object.is(value, dependencies[i])),
  );
  if (index >= 0) {
    const [entry] = recentRenderProjections.splice(index, 1);
    recentRenderProjections.push(entry);
    return entry.projection;
  }
  const projection = buildRenderItems(...args);
  const characters = messages.reduce((sum, message) => sum + message.content.length, 0);
  const maxCharacters = 32 * 1024 * 1024;
  if (characters <= maxCharacters) {
    const old = recentRenderProjections.findIndex((entry) => entry.dependencies[0] === messages);
    if (old >= 0) recentRenderProjections.splice(old, 1);
    recentRenderProjections.push({ dependencies, projection, characters });
    while (
      recentRenderProjections.length > 3 ||
      recentRenderProjections.reduce((sum, entry) => sum + entry.characters, 0) > maxCharacters
    ) {
      recentRenderProjections.shift();
    }
  }
  return projection;
}

const isEphemeralHistoryRow = (row: ChatMessage) => row.isLocalSystemCard === true;

function pendingRemoteTool(
  snapshot: HistoryViewSnapshot<HistoryChatMessage>,
  row: HistoryChatMessage | undefined,
) {
  if (row?.role !== 'tool_use' || !row.remoteToolReceipt || row.cacheHydrated) return;
  if (!historyCacheReceiptFollows(row.remoteToolReceipt, snapshot.readReceipt, snapshot.stale)) return;
  const last = snapshot.items.at(-1);
  const receipt = row.remoteToolReceipt;
  const sameRead = receipt.readReceipt?.run === snapshot.readReceipt?.run
    && receipt.readReceipt?.order === snapshot.readReceipt?.order;
  if (last?.type === 'work' && ((sameRead && last.summary.revision !== receipt.workRevision)
    || last.summary.anchorClientId === row.clientId
    || last.summary.lines?.some(line => line.key === row.clientId || line.key.startsWith(`${row.clientId}:action:`)))) return;
  return row;
}

export function buildMessageStreamRenderProjection({
  historyView,
  historySnapshot,
  historyLiveMessages,
  historyClearedAtMs = null,
  includeCloudScrollback = false,
  isSessionStreaming,
  handoff,
  taskUpdates,
  ghostCardSnapshot,
  renderOptions,
  generatedFilesItemCache,
  toolMediaItemCache,
  historyProjection,
  buildRaw,
}: {
  historyView: HistoryViewController<HistoryChatMessage> | null | undefined;
  historySnapshot: HistoryViewSnapshot<HistoryChatMessage> | null;
  historyLiveMessages: readonly HistoryChatMessage[];
  historyClearedAtMs?: number | null;
  includeCloudScrollback?: boolean;
  isSessionStreaming: boolean;
  handoff?: ReturnType<HistoryViewHandoff<HistoryChatMessage>['reconcile']> | null;
  taskUpdates?: Parameters<typeof buildRenderItems>[1];
  ghostCardSnapshot?: Parameters<typeof buildRenderItems>[2];
  renderOptions?: Parameters<typeof buildRenderItems>[3];
  generatedFilesItemCache: Map<string, GeneratedFilesRenderItemRef>;
  toolMediaItemCache?: Map<string, ToolMediaRenderItemRef>;
  historyProjection?: ReturnType<typeof createStreamingMessageProjection>;
  buildRaw: () => RenderProjection;
}): RenderProjection {
  if (historyView && historySnapshot?.ready) {
    const buildHistory = (): RenderProjection => {
      const results = new Map<string, string>();
      const sourceIds = (item: RenderItem): readonly string[] =>
        item.type === 'message'
          ? [item.message.clientId]
          : item.type === 'tool_segment'
            ? item.toolCalls.map((tool) => tool.clientId)
            : item.type === 'agent_task' && item.toolCall
              ? [item.toolCall.clientId]
              : item.type === 'subagent_batch'
                ? item.items.flatMap((child) => (child.toolCall ? [child.toolCall.clientId] : []))
                : [];
      let orderedOverlayTail: HistoryChatMessage | undefined;
      const liveAnsweredAskByClientId = new Map<string, HistoryChatMessage>();
      const liveAnsweredAskByRequestId = new Map<string, HistoryChatMessage>();
      const cloudRows: HistoryChatMessage[] = [];
      for (const row of historyLiveMessages) {
        if ((includeCloudScrollback || renderOptions?.botSessionId) && isCloudScrollbackMessage(row)) cloudRows.push(row);
        if (row.role === 'ask_user' && row.askUserStatus === 'answered') {
          liveAnsweredAskByClientId.set(row.clientId, row);
          if (row.askUserRequestId) liveAnsweredAskByRequestId.set(row.askUserRequestId, row);
        }
      }
      const pendingTool = isSessionStreaming ? pendingRemoteTool(historySnapshot, historyLiveMessages.at(-1)) : undefined;
      const items = renderHistoryView<HistoryChatMessage, RenderItem>({
        view: historyView,
        snapshot: historySnapshot,
        liveMessages: historyLiveMessages,
        streaming: isSessionStreaming,
        isLive: (row) => row.isStreaming === true,
        pendingHandoff: handoff?.pending,
        onOrderedOverlayTail: row => { orderedOverlayTail = row; },
        precedingAssistantIds: row => row.awaitingPrecedingAssistantIds ?? row.localSendPrecedingClientIds,
        staleTail: handoff?.tail,
        isLocalMessage: row => row === pendingTool || isEphemeralHistoryRow(row),
        placeBeforeLaterWork: row => row.systemCardType === 'orca-team-enable' || row.systemCardType === 'compact',
        preserveWorkDetailAnchor: row => row.systemCardType === 'compact',
        isLocalUser: (row) =>
          row.role === 'user' &&
          (row.isPendingPersist === true ||
            !!row.blockedByGhost ||
            !!row.localSendPrecedingClientIds),
        build: (rows, _streaming, historyArtifacts, partialWorkBySourceId) => {
          const overlaidRows = liveAnsweredAskByClientId.size > 0
            ? rows.map((row) => {
                if (row.role !== 'ask_user' || row.askUserStatus !== 'expired') return row;
                const answered =
                  liveAnsweredAskByClientId.get(row.clientId) ??
                  (row.askUserRequestId ? liveAnsweredAskByRequestId.get(row.askUserRequestId) : undefined);
                if (!answered) return row;
                return {
                  ...row,
                  askUserStatus: 'answered' as const,
                  askUserReply: answered.askUserReply,
                  askUserAnswers: answered.askUserAnswers,
                  askUserSkippedKeys: answered.askUserSkippedKeys,
                  askUserAnsweredBy: answered.askUserAnsweredBy,
                  ...(answered.askUserImages ? { askUserImages: answered.askUserImages } : {}),
                };
              })
            : [...rows];
          const timeline = mergeCloudPrependMessages(cloudRows, overlaidRows, historyClearedAtMs ?? null);
          const chunk = buildRenderItems(timeline, taskUpdates, ghostCardSnapshot, {
            ...renderOptions,
            settledSubagentTurn: isSessionStreaming || historySnapshot.loading || historySnapshot.stale ||
              historySnapshot.error || historySnapshot.earlier || partialWorkBySourceId.size
              ? undefined : renderOptions?.settledSubagentTurn,
            historyWindowIncomplete: true,
            historyArtifacts,
          });
          for (const [key, value] of chunk.singleResultMap) results.set(key, value);
          if (!partialWorkBySourceId.size) return groupWorkRuns(chunk.items, isSessionStreaming);
          const rangeEnds = new Map<RenderItem, number>();
          const seenRanges = new Set<string>();
          for (let index = chunk.items.length - 1; index >= 0; index--) {
            const item = chunk.items[index];
            for (const id of sourceIds(item)) {
              const range = partialWorkBySourceId.get(id);
              if (!range || seenRanges.has(range.key)) continue;
              seenRanges.add(range.key);
              rangeEnds.set(item, Math.max(rangeEnds.get(item) ?? range.endedAtMs, range.endedAtMs));
            }
          }
          return groupWorkRuns(chunk.items, isSessionStreaming, rangeEnds);
        },
        structure: {
          placeholder: (summary) => ({
            id: summary.firstMessageId,
            clientId: summary.anchorClientId ?? summary.key.slice('work-'.length),
            role: 'thinking',
            content: '',
            createdAt: new Date(summary.startedAtMs).toISOString(),
            thinkingDurationMs: Math.max(0, summary.endedAtMs - summary.startedAtMs),
            thinkingRedacted: true,
            isStreaming: summary.isStreaming,
          }),
          children: (item) => (item.type === 'work_group' ? item.children : undefined),
          sourceIds,
          rebuild: (item, children, deferred) => {
            if (item.type !== 'work_group') return item;
            const nextChildren = children as WorkGroupChildItem[];
            if (pendingTool && deferred?.lines && nextChildren.some(child =>
              child.type === 'tool_segment' && child.toolCalls.includes(pendingTool))) {
              const lines = projectHistoryWorkLines([{
                ...pendingTool, content: { toolName: pendingTool.toolName, input: pendingTool.toolInput },
              }], true);
              deferred = { ...deferred, lines: [...deferred.lines, ...lines] };
            }
            const foldedCount = item.key.startsWith('work-summary-')
              ? Math.max(0, nextChildren.length - Math.max(0, item.openTail ?? 0))
              : nextChildren.length;
            const hasRunningTools = item.hasRunningTools === true
              || deferred?.hasRunningTools === true
              || nextChildren.slice(0, foldedCount).some(
                (child) => child.type === 'work_group' && child.hasRunningTools === true,
              );
            return {
              ...item,
              children: nextChildren,
              ...(hasRunningTools ? { hasRunningTools: true } : {}),
              deferred,
            };
          },
        },
      });
      const keys = new Set<string>();
      const unique = items.filter((item) => {
        if (keys.has(item.key)) return false;
        keys.add(item.key);
        return true;
      });
      pruneMarkdownImageTargetCache(unique, renderOptions?.markdownImageTargetCache);
      return {
        items: reuseToolMediaRenderItems(
          reuseGeneratedFilesRenderItems(unique, generatedFilesItemCache),
          toolMediaItemCache,
        ),
        singleResultMap: results,
        readingTail: resolveHistoryReadingTail(historySnapshot.items, historyLiveMessages,
          orderedOverlayTail, isEphemeralHistoryRow),
      };
    };
    if (!historyProjection) return buildHistory();
    const tail = historyLiveMessages.at(-1);
    return historyProjection(
      historyLiveMessages,
      [
        getDataOwnerGeneration(),
        historyView,
        historySnapshot,
        isSessionStreaming,
        taskUpdates,
        ghostCardSnapshot,
        ghostCardSnapshot?.version,
        renderOptions?.sessionId,
        renderOptions?.turnChangeSets,
        renderOptions?.workingDir,
        renderOptions?.botSessionId,
        includeCloudScrollback,
        historyClearedAtMs,
        renderOptions?.activeVoiceCallId,
        renderOptions?.subagentRunStatuses,
        renderOptions?.settledSubagentTurn,
        renderOptions?.cindyMakeSessionId,
        renderOptions?.cindyMakeCompletionInComposer,
        renderOptions?.pendingAskUserRequestIds,
        handoff?.pending.size,
        ...(handoff?.pending ?? []),
        handoff?.tail.size,
        ...(handoff?.tail ?? []),
      ],
      buildHistory,
      isSessionStreaming &&
        !renderOptions?.botSessionId &&
        !includeCloudScrollback &&
        !!tail &&
        !isCompletedAssistantMessage(tail),
      true,
    );
  }
  const built = buildRaw();
  pruneMarkdownImageTargetCache(built.items, renderOptions?.markdownImageTargetCache);
  return {
    items: reuseToolMediaRenderItems(
      reuseGeneratedFilesRenderItems(built.items, generatedFilesItemCache),
      toolMediaItemCache,
    ),
    singleResultMap: built.singleResultMap,
  };
}

function pruneMarkdownImageTargetCache(
  items: readonly RenderItem[],
  cache: MarkdownImageTargetCache | undefined,
): void {
  if (!cache || cache.size === 0) return;
  const liveIds = new Set<string>();
  const collect = (node: RenderItem | WorkGroupChildItem) => {
    if (node.type === 'work_group') {
      for (const child of node.children) collect(child);
      return;
    }
    if (node.type === 'message' && node.message.role === 'assistant') {
      liveIds.add(node.message.clientId);
    }
  };
  for (const item of items) collect(item);
  for (const key of cache.keys()) {
    if (!liveIds.has(key)) cache.delete(key);
  }
}

type GeneratedFilesRenderItemRef = Extract<RenderItem, { type: 'generated_files' }>;

export function reuseGeneratedFilesRenderItems(
  items: RenderItem[],
  cache: Map<string, GeneratedFilesRenderItemRef>,
): RenderItem[] {
  const seen = new Set<string>();
  let next: RenderItem[] | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.type !== 'generated_files') continue;
    seen.add(item.key);
    const previous = cache.get(item.key);
    if (previous === item) continue;
    if (
      previous &&
      generatedFilesCheckKey(
        previous.files,
        previous.turnStartMs,
        previous.turnEndMs,
        previous.turnSealed,
      ) === generatedFilesCheckKey(item.files, item.turnStartMs, item.turnEndMs, item.turnSealed)
    ) {
      next ??= items.slice();
      next[index] = previous;
    } else {
      cache.set(item.key, item);
    }
  }
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }
  return next ?? items;
}

type ToolMediaRenderItemRef = Extract<RenderItem, { type: 'tool_media' }>;

function sameToolMediaModelFile(
  a: ToolMediaItem['modelFile'],
  b: ToolMediaItem['modelFile'],
): boolean {
  if (a === b) return true;
  return Boolean(a && b && a.provider === b.provider && a.url === b.url && a.format === b.format);
}

function sameToolAudioTrack(
  a: ToolMediaItem['audioTrack'],
  b: ToolMediaItem['audioTrack'],
): boolean {
  if (a === b) return true;
  return Boolean(
    a &&
      b &&
      a.kind === b.kind &&
      a.audioUrl === b.audioUrl &&
      a.coverUrl === b.coverUrl &&
      a.title === b.title &&
      a.tags === b.tags &&
      a.lyrics === b.lyrics &&
      a.durationSeconds === b.durationSeconds &&
      a.sunoId === b.sunoId,
  );
}

function sameToolMediaItem(a: ToolMediaItem, b: ToolMediaItem): boolean {
  return (
    a === b ||
    (a.kind === b.kind &&
      a.url === b.url &&
      a.audioInCard === b.audioInCard &&
      a.imageInCard === b.imageInCard &&
      sameToolMediaModelFile(a.modelFile, b.modelFile) &&
      sameToolAudioTrack(a.audioTrack, b.audioTrack))
  );
}

function sameToolMediaItems(
  a: readonly ToolMediaItem[],
  b: readonly ToolMediaItem[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!sameToolMediaItem(a[index]!, b[index]!)) return false;
  }
  return true;
}

export function reuseToolMediaRenderItems(
  items: RenderItem[],
  cache: Map<string, ToolMediaRenderItemRef> | undefined,
): RenderItem[] {
  if (!cache) return items;
  const seen = new Set<string>();
  let next: RenderItem[] | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.type !== 'tool_media') continue;
    seen.add(item.key);
    const previous = cache.get(item.key);
    if (previous === item) continue;
    if (previous && sameToolMediaItems(previous.items, item.items)) {
      next ??= items.slice();
      next[index] = previous;
    } else {
      cache.set(item.key, item);
    }
  }
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }
  return next ?? items;
}

function collectWorkGroupClientIds(children: readonly RenderItem[]): string[] {
  return collectDeleteAnchorClientIds(children, true);
}

export function renderItemContainsClientId(item: RenderItem, clientId: string): boolean {
  if (item.type === 'fork_origin') return false;
  if (item.type === 'message') {
    return item.message.clientId === clientId || item.collapsedClientIds?.includes(clientId) === true;
  }
  if (item.type === 'tool_segment')
    return item.toolCalls.some((toolCall) => toolCall.clientId === clientId);
  if (item.type === 'agent_task') return item.toolCall?.clientId === clientId;
  if (item.type === 'subagent_batch') {
    return item.items.some((child) => renderItemContainsClientId(child, clientId));
  }
  if (item.type === 'agent_plan') return item.sourceClientIds.includes(clientId);
  if (item.type === 'work_group') {
    return (
      deferredWorkContainsClientId(item, clientId) ||
      item.children.some((child) => renderItemContainsClientId(child, clientId))
    );
  }
  if (item.type === 'silent_turns') {
    return item.turns.some((turn) => turn.items.some((child) => renderItemContainsClientId(child, clientId)));
  }
  return item.key.endsWith(`-${clientId}`);
}

export function insertForkOriginItem(
  items: RenderItem[],
  forkOrigin: MessageStreamProps['forkOrigin'],
): RenderItem[] {
  if (!forkOrigin) return items;
  const marker: ForkOriginRenderItem = {
    type: 'fork_origin',
    key: `fork-origin-${forkOrigin.parentSessionId}-${forkOrigin.forkedAtMessageId}`,
    parentSessionId: forkOrigin.parentSessionId,
    forkedAtMessageId: forkOrigin.forkedAtMessageId,
  };
  const forkCreatedMs = Date.parse(forkOrigin.forkedSessionCreatedAt);
  if (Number.isNaN(forkCreatedMs)) return items;

  let hasLoadedItemBeforeFork = false;
  const insertAt = items.findIndex((item) => {
    const itemMs = renderItemStartMs(item);
    if (itemMs !== null && itemMs < forkCreatedMs) {
      hasLoadedItemBeforeFork = true;
      return false;
    }
    return itemMs !== null && itemMs >= forkCreatedMs;
  });
  if (!hasLoadedItemBeforeFork || insertAt < 0) return items;
  return [...items.slice(0, insertAt), marker, ...items.slice(insertAt)];
}

function renderItemKeyForClientId(items: readonly RenderItem[], clientId: string): string | null {
  const item = items.find((candidate) => renderItemContainsClientId(candidate, clientId));
  return item?.key ?? null;
}

export function ToolMediaList({ items, sessionId }: { items: ToolMediaItem[]; sessionId?: string }) {
  const mediaKeyCounts = new Map<string, number>();
  const galleryItems = items.filter(
    (m) => m.kind === 'image' && m.url && !opensModelViewer(m.modelFile),
  );
  const galleryRepeats = repeatIndexes(galleryItems.map((m) => m.url));
  return (
    <>
      {items.map((m, i) => {
        const mediaKeyBase = `${m.kind}-${m.url}`;
        const mediaKeyOccurrence = mediaKeyCounts.get(mediaKeyBase) ?? 0;
        mediaKeyCounts.set(mediaKeyBase, mediaKeyOccurrence + 1);
        const mediaKey =
          mediaKeyOccurrence === 0 ? mediaKeyBase : `${mediaKeyBase}-${mediaKeyOccurrence}`;
        if (m.kind === 'image') {
          const galleryAt = galleryItems.indexOf(m);
          return (
            <div key={mediaKey} className="flex flex-col gap-1.5">
              <ChatImageView
                src={m.url}
                filename={`tool-image-${i + 1}`}
                variant="tool-output"
                modelFile={m.modelFile}
                sessionId={sessionId}
                galleryOccurrence={
                  galleryAt >= 0 ? structuredImageOccurrence(galleryRepeats[galleryAt]!) : undefined
                }
              />
            </div>
          );
        }
        if (m.kind === 'video') {
          return (
            <div
              key={mediaKey}
              {...{ [SHARE_EXCLUDE_ATTR]: '' }}
              className="flex flex-col gap-1.5"
            >
              <ChatVideoView
                src={m.url}
                filename={`tool-video-${i + 1}`}
                variant="tool-output"
                sessionId={sessionId}
              />
            </div>
          );
        }
        if (m.audioTrack) {
          return (
            <div key={mediaKey} {...{ [SHARE_EXCLUDE_ATTR]: '' }} className="contents">
              {m.audioTrack.kind === 'sound_effect' ? (
                <ChatSoundEffectCard track={m.audioTrack} sessionId={sessionId} />
              ) : (
                <ChatAudioCard track={m.audioTrack} sessionId={sessionId} />
              )}
            </div>
          );
        }
        return null;
      })}
    </>
  );
}

const ShareableToolMedia = memo(function ShareableToolMedia({
  shareId,
  renderItemKey,
  items,
  sessionId,
  selectionActive,
  replyColumnSpacer,
}: {
  shareId: string;
  renderItemKey?: string;
  items: ToolMediaItem[];
  sessionId?: string;
  selectionActive: boolean;
  replyColumnSpacer?: ReactNode;
}) {
  const shareable = Boolean(sessionId) && isShareableToolMedia(items);
  return (
    <div
      {...(renderItemKey ? { 'data-render-item-key': renderItemKey } : {})}
      {...(shareable && sessionId
        ? { [SHARE_SESSION_ATTR]: sessionId, [SHARE_MESSAGE_ATTR]: shareId }
        : {})}
      className={cn('flex flex-col gap-2', shareable && 'relative')}
    >
      {shareable && selectionActive ? <ShareMessageCheckbox clientId={shareId} /> : null}
      {replyColumnSpacer ? withAssistantAvatar(replyColumnSpacer, (
        <div className="flex flex-col gap-2">
          <ToolMediaList items={items} sessionId={sessionId} />
        </div>
      )) : <ToolMediaList items={items} sessionId={sessionId} />}
    </div>
  );
});

function renderWorkGroupChild(
  item: Exclude<WorkChildItem, ToolSegmentRenderItem>,
  props: {
    pluginUi: PluginUiMessageCandidates;
    workingDir: string;
    sessionId?: string;
    sessionTitle?: string | null;
    agentKind?: 'cc' | 'codex' | 'pi';
    remoteHostId?: string | null;
    catalogDeviceId?: string | null;
    errorProviderDirectory?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
    sessionSource?: string | null;
    canConfigureAutoReview?: boolean;
    canOpenPluginSettings?: boolean;
    readOnly?: boolean;
    onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
    isSessionStreaming: boolean;
    firstUserMessageClientId: string | null;
    lastUserMessageClientId: string | null;
    lastUserInputClientId: string | null;
    continuationTurnClientId: string | null;
    continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability;
    localFileRefs: readonly KnownLocalFileRef[];
    singleResultMap: Map<string, string>;
    assistantsWithFollowingUserBoundary: ReadonlySet<string>;
    turnFinalAssistantClientIds: ReadonlySet<string>;
    subagentModelByToolUseId: ReadonlyMap<string, string>;
    userTurnUsageDetailsByAssistantId: ReadonlyMap<string, TurnUsageDetails>;
  },
  highlightClientId?: string | null,
): ReactNode {
  if (item.type === 'agent_task') {
    return (
      <AgentTaskCard
        toolCall={item.toolCall}
        update={item.update}
        result={item.result}
        persistedStatus={item.persistedStatus}
        fallbackStatus={item.fallbackStatus}
        durableStatus={item.durableStatus}
        sessionAgentKind={props.agentKind}
        {...(props.sessionId ? { sessionId: props.sessionId } : {})}
        subagentModel={
          item.toolCall?.toolUseId
            ? props.subagentModelByToolUseId.get(item.toolCall.toolUseId)
            : undefined
        }
      />
    );
  }

  return (
    <div
      data-message-client-id={item.message.clientId}
      className={cn(
        CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
        highlightClientId === item.message.clientId && CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS,
      )}
    >
      <MessageItem
        pluginUi={props.pluginUi}
        message={item.message}
        toolResult={props.singleResultMap.get(item.message.clientId)}
        workingDir={props.workingDir}
        sessionId={props.sessionId}
        sessionTitle={props.sessionTitle}
        agentKind={props.agentKind}
        remoteHostId={props.remoteHostId}
        catalogDeviceId={props.catalogDeviceId}
        errorProviderDirectory={props.errorProviderDirectory}
        sessionSource={props.sessionSource}
        canConfigureAutoReview={props.canConfigureAutoReview}
        canOpenPluginSettings={props.canOpenPluginSettings}
        readOnly={props.readOnly}
        onDiagnoseError={props.onDiagnoseError}
        sessionRunning={props.isSessionStreaming}
        assistantForkBlocked={shouldBlockAssistantFork(
          props.isSessionStreaming,
          item.message,
          props.assistantsWithFollowingUserBoundary,
        )}
        assistantIsTurnFinal={props.turnFinalAssistantClientIds.has(item.message.clientId)}
        userTurnUsageDetails={props.userTurnUsageDetailsByAssistantId.get(item.message.clientId)}
        isFirstUserMessage={item.message.clientId === props.firstUserMessageClientId}
        isLastUserMessage={item.message.clientId === props.lastUserMessageClientId}
        isLastUserInput={item.message.clientId === props.lastUserInputClientId}
        isContinuationTurnOwner={item.message.clientId === props.continuationTurnClientId}
        continuationInFlightProjectionCapability={props.continuationInFlightProjectionCapability}
        localFileRefs={props.localFileRefs}
      />
    </div>
  );
}

type WorkGroupRenderContext = Parameters<typeof renderWorkGroupChild>[1];

export const WorkGroupRenderItemView = memo(function WorkGroupRenderItemView({
  item,
  context,
  compact,
  companionAvatar,
  companionContinuation = false,
  startsUnread = false,
  groupTimestamp,
  focusClientId,
  focusRequestKey,
  highlightClientId,
  onJumpToMessage,
}: {
  item: Extract<RenderItem, { type: 'work_group' }>;
  context: WorkGroupRenderContext;
  compact: boolean;
  companionAvatar?: ReactNode;
  companionContinuation?: boolean;
  startsUnread?: boolean;
  groupTimestamp?: number;
  focusClientId?: string | null;
  focusRequestKey?: string | null;
  highlightClientId?: string | null;
  onJumpToMessage?: (clientId: string) => void;
}) {
  const summary = !item.teammateJournal && item.key.startsWith('work-summary-');
  const foldedChildCount = summary ? item.children.length - (item.openTail ?? 0) : item.children.length;
  const expandRequestKey = focusRequestKey && focusClientId && item.children.some((child, index) => (
    index < foldedChildCount && renderItemContainsClientId(child, focusClientId)
  ))
    ? focusRequestKey
    : undefined;
  const toWorkGroupChild = (child: WorkGroupChildItem): WorkGroupChild => {
    if (child.type === 'work_group') {
      const childExpandRequestKey =
        focusRequestKey && focusClientId && renderItemContainsClientId(child, focusClientId)
          ? focusRequestKey
          : undefined;
      return {
        kind: 'group',
        key: child.key,
        blockId: `work:${child.key.slice('work-'.length)}`,
        durationMs: child.durationMs,
        isStreaming: child.isStreaming,
        hasRunningTools: child.hasRunningTools,
        startedAtMs: child.startedAtMs,
        deferred: child.deferred,
        ...(childExpandRequestKey ? { expandRequestKey: childExpandRequestKey } : {}),
        childItems: child.children.map(toWorkGroupChild),
      };
    }
    if (child.type === 'tool_segment') {
      return {
        kind: 'tools',
        key: child.key,
        toolCalls: child.toolCalls,
        resultMap: child.resultMap,
        resultIsErrorMap: child.resultIsErrorMap,
        settledIds: child.settledIds,
      };
    }
    if (child.type === 'message' && child.message.role === 'thinking') {
      return { kind: 'thinking', key: child.key, message: child.message };
    }
    return {
      kind: 'rendered',
      key: child.key,
      renderNode: () => renderWorkGroupChild(child, context, highlightClientId),
      ...(child.type === 'message' && child.message.role === 'assistant' ? { text: child.message.content } : {}),
    };
  };
  const childItems = item.children.map(toWorkGroupChild);
  const block = (
    <WorkGroupBlock
      pluginUi={context.pluginUi}
      blockId={`work:${item.key.slice('work-'.length)}`}
      durationMs={item.durationMs}
      isStreaming={item.isStreaming}
      hasRunningTools={item.hasRunningTools}
      startedAtMs={item.startedAtMs}
      childItems={childItems}
      compact={compact}
      deferred={item.deferred}
      fitHeader={Boolean(companionAvatar)}
      summary={summary}
      openTail={item.openTail}
      expandRequestKey={expandRequestKey}
      onJumpToMessage={summary ? onJumpToMessage : undefined}
      highlightClientId={highlightClientId}
      journal={item.teammateJournal}
      journalTitle={item.isStreaming ? (elapsed) => (
              <TeammateProcessStatus sessionId={context.sessionId}>{elapsed}</TeammateProcessStatus>
            )
          : undefined}
    />
  );
  return (
    <div
      key={item.key}
      data-render-item-key={item.key}
      className={cn(
        'scroll-mt-20',
        companionContinuation && !startsUnread && groupTimestamp === undefined && '-mt-2.5',
      )}
      data-work-row={!companionAvatar && !startsUnread && groupTimestamp === undefined && !item.teammateJournal ? '' : undefined}
      data-message-client-ids={collectWorkGroupClientIds(item.children).join(' ')}
    >
      {startsUnread || groupTimestamp !== undefined ? (
        <BotMessageTimelineHeader startsUnread={startsUnread} groupTimestamp={groupTimestamp} />
      ) : null}
      {companionAvatar ? withAssistantAvatar(companionAvatar, block) : block}
    </div>
  );
});

const NOOP_HISTORY_VIEW_SUBSCRIBE = () => () => undefined;
const NOOP_HISTORY_VIEW_SNAPSHOT = () => null;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_BOT_TIME_GROUPS: ReadonlyMap<string, number> = new Map();
const EMPTY_CHAT_MESSAGES: ChatMessage[] = [];
const EMPTY_PENDING_MESSAGES: readonly ChatMessage[] = [];
const EMPTY_GALLERY_IMAGES: GalleryImage[] = [];
const EMPTY_ATTACHMENT_COLLECTION: AttachmentCollectionItem[] = [];
const EMPTY_ASK_USER_CONTEXT_MESSAGES: ReturnType<typeof toAskQuestionContextMessages> = [];
const EMPTY_ASK_USER_SOURCE_TARGETS: ReadonlyMap<string, AskQuestionContextTarget | null> = new Map();

function sameMediaSourceItem(a: RenderItem, b: RenderItem): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  if (a.type === 'message' && b.type === 'message') return a.message === b.message;
  if (a.type === 'tool_media' && b.type === 'tool_media') return a.items === b.items;
  if (a.type === 'ghost_card' && b.type === 'ghost_card') {
    return a.callId === b.callId && a.settled === b.settled && a.media === b.media;
  }
  return false;
}

function sameGalleryImage(
  a: GalleryImage,
  b: GalleryImage,
  sameAddressContext: boolean,
): boolean {
  return (
    a.src === b.src &&
    a.resolveActionSource === b.resolveActionSource &&
    a.galleryId === b.galleryId &&
    a.annotationSourceUrl === b.annotationSourceUrl &&
    a.annotationStrokes === b.annotationStrokes &&
    a.scope === b.scope &&
    a.target === b.target &&
    a.name === b.name &&
    a.caption === b.caption &&
    a.occurrence?.section === b.occurrence?.section &&
    a.occurrence?.index === b.occurrence?.index &&
    (a.workspace === b.workspace ||
      (a.workspace != null &&
        b.workspace != null &&
        a.workspace.path === b.workspace.path &&
        a.workspace.workingDir === b.workspace.workingDir &&
        (sameAddressContext || a.workspace.address === b.workspace.address)))
  );
}

function sameGalleryImages(
  a: readonly GalleryImage[] | null,
  b: readonly GalleryImage[] | null,
  sameAddressContext: boolean,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameGalleryImage(a[i]!, b[i]!, sameAddressContext)) return false;
  }
  return true;
}

export function MessageStream({
  header,
  footer,
  pendingMessages: tailPendingMessages,
  renderPendingMessage,
  onAskInSideChat,
  historyVisibleAfter,
  readingLocation,
  onResumeTimeline,
  onLoadFollowingMessages,
  onExitReadingLocation,
  onLocateNavTarget,
  sessionId,
  quoteDraftKey,
  sessionTitle,
  agentKind,
  remoteHostId,
  ownerDeviceId,
  viewerAccountId,
  catalogDeviceId,
  errorProviderDirectory,
  sessionSource,
  canConfigureAutoReview,
  canOpenPluginSettings,
  readOnly = false,
  onDiagnoseError,
  workingDir,
  assistantAvatar,
  liveAssistantAvatar,
  simplifiedBotConversation = false,
  foldsSilentTurns = false,
  botUnreadBoundaryAt = null,
  onBotReadThrough,
  messages: tailMessages,
  activeErrorClientId = null,
  retryErrorClientId = null,
  onRetryError,
  onViewBalance,
  onReselectFailedModel,
  showSavedPiInterruptedReplies = false,
  activeVoiceCallId = null,
  cindyMakeSessionId,
  cindyMakeCompletionInComposer,
  historyLoaded,
  historyReadSource,
  historyCleared = false,
  historyClearedAtMs = null,
  includeCloudScrollback = simplifiedBotConversation,
  taskUpdates,
  subagentRunStatuses,
  settledSubagentTurn: sessionSettledTurn,
  isSessionStreaming: tailStreaming = false,
  isPlanTurnWorking: tailPlanWorking = false,
  continuationTurnClientId = null,
  continuationInFlightProjectionCapability = 'unknown',
  onLoadMore: loadTailHistory,
  isLoadingMore: tailLoadingMore,
  hasMoreMessages: fullHasMoreMessages,
  hasMoreLocalMessages = fullHasMoreMessages,
  historyWindowHasIsland = false,
  bottomPadding,
  wallpaperViewport,
  prioritizeViewport,
  bottomCenterClearanceOffset,
  contentWidth,
  getContentWidth,
  focusMessageClientId,
  focusMessageRequestId,
  onJumpToMessage,
  reopenAskClientId,
  pendingQueueClientIds,
  pendingAskUserRequestIds,
  forkOrigin,
  onOpenForkOrigin,
  isLocalUserSend,
  ownsHardwareScrollActions = true,
  onInlinePlanVisibilityChange,
}: MessageStreamProps) {
  const { i18n, t } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates(sessionId);
  const tailView = sessionId ? getRemoteHistoryView(sessionId) : undefined;
  const section = readingLocation && readingLocation.tail === tailView ? readingLocation.section : null;
  const historyView = section ?? tailView;
  const isSessionStreaming = !section && tailStreaming;
  const isPlanTurnWorking = !section && tailPlanWorking;
  const sectionRef = useRef(section);
  sectionRef.current = section;
  const followingRef = useRef<ReturnType<typeof useFollowingMessages> | null>(null);
  const pendingMessages = section ? undefined : tailPendingMessages;
  const fullHistorySnapshot = useSyncExternalStore(
    historyView?.subscribe ?? NOOP_HISTORY_VIEW_SUBSCRIBE,
    historyView?.getSnapshot ?? NOOP_HISTORY_VIEW_SNAPSHOT,
    historyView?.getSnapshot ?? NOOP_HISTORY_VIEW_SNAPSHOT,
  );
  const historySnapshot = useMemo(() => historyAfter(fullHistorySnapshot, historyVisibleAfter), [fullHistorySnapshot, historyVisibleAfter]);
  const messages = useMemo(() => section && historySnapshot
    ? historyViewLeaves(historySnapshot.items).flatMap(item => item.type === 'messages' ? item.messages : [])
    : tailMessages, [section, historySnapshot, tailMessages]);
  const isLoadingMore = section ? section.isLoadingOlder() : tailLoadingMore;
  const loadSectionHistory = useCallback(async () => {
    if (!section || !historySnapshot?.hasMore) return false;
    const before = section.getSnapshot().nextCursor;
    await section.refresh(true);
    return section.getSnapshot().nextCursor !== before;
  }, [section, historySnapshot?.hasMore]);
  const onLoadMore = section ? loadSectionHistory : loadTailHistory;
  const scopedHistory = (section || historyVisibleAfter !== undefined) && historySnapshot;
  const hasMoreMessages = scopedHistory ? scopedHistory.hasMore : fullHasMoreMessages;
  const displayMessages = useMemo(() => {
    if (!historySnapshot) return messages;
    const historyIds = new Set(
      historyViewLeaves(historySnapshot.items).flatMap((item) =>
        item.type === 'messages' ? item.messages.map((row) => row.clientId) : [],
      ),
    );
    for (const detail of historySnapshot.details.values()) {
      for (const row of detail.messages) historyIds.add(row.clientId);
    }
    if (includeCloudScrollback) {
      for (const row of messages) {
        if (isCloudScrollbackMessage(row)) historyIds.add(row.clientId);
      }
    }
    return projectRemoteUsers(messages, historyIds);
  }, [historySnapshot, messages, includeCloudScrollback]);
  const historyHandoff = useMemo(
    () => new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true),
    [historyView],
  );
  const historyLiveMessages = useMemo(
    () =>
      historyView && !section
        ? displayMessages.map((row) => ({
            ...row,
            id: row.id ?? row.clientId,
            createdAt: row.createdAt ?? '',
          }))
        : [],
    [historyView, displayMessages, section],
  );
  const handoff = useMemo(
    () => (historySnapshot ? historyHandoff.reconcile(historySnapshot, historyLiveMessages) : null),
    [historyHandoff, historySnapshot, historyLiveMessages],
  );
  const chipSlot = useTopRightChipSlot();

  const sessionFileValue = useChatSessionFileValue(sessionId, workingDir, remoteHostId, ownerDeviceId);

  const shareSelectionActive = useShareSelectionActive(sessionId);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);

  const hasOutline = historySnapshot?.ready === true;
  const canUseRawTail = historyReadSource !== 'outline'
    && (!historyView || isHistoryViewUnavailable(historySnapshot?.error));
  const currentTail = !hasOutline && canUseRawTail
    ? resolveHistoryReadingTail(undefined, messages, undefined, isEphemeralHistoryRow)
    : undefined;
  const readingTailRef = useRef<HistoryReadingTail | undefined>(undefined);
  if (!hasOutline && canUseRawTail) readingTailRef.current = currentTail;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const scrollKey = sessionId && !section ? sessionScrollKey(sessionId, ownerDeviceId) : undefined;
  const initialSavedScrollRef = useRef(scrollKey ? readSessionScroll(scrollKey) : undefined);
  const bookmarkInvalidatedRef = useRef(false);
  useLayoutEffect(() => {
    bookmarkInvalidatedRef.current = false;
    if (!scrollKey) return;
    return subscribeSessionScrollInvalidation(scrollKey, () => {
      bookmarkInvalidatedRef.current = true;
    });
  }, [scrollKey]);
  const entryTailReady = historyLoaded && (hasOutline ? !historySnapshot.stale : canUseRawTail
    && (historyReadSource === 'raw' || (!ownerDeviceId && historyReadSource === undefined)));
  const rawEntryReady = entryTailReady && !hasOutline;
  const entryTailCheckedRef = useRef(rawEntryReady);
  const initialRestoreAllowed = shouldRestoreSessionScrollSnapshot(
    initialSavedScrollRef.current,
    rawEntryReady ? currentTail : undefined,
  );
  const restoreSnapshotRef = useRef<SessionScrollSnapshot | undefined>(
    initialRestoreAllowed ? initialSavedScrollRef.current : undefined,
  );
  const restoringRef = useRef<boolean>(initialRestoreAllowed);
  const droppedStaleRestoreOnMountRef = useRef<boolean>(
    Boolean(initialSavedScrollRef.current?.isNearBottom === false && !initialRestoreAllowed),
  );
  const restoreLoadRef = useRef<'idle' | 'pending' | 'loaded' | 'failed' | 'settled'>('idle');
  const restoredScrollGeometryRef = useRef<RestoredScrollGeometry | null>(null);
  const restoreMountedRef = useRef(false);
  const [restoreRevision, setRestoreRevision] = useState(0);
  const restoreCancelledRef = useRef(false);
  const initialHistoryClearedRef = useRef(historyCleared);
  if (historyCleared !== initialHistoryClearedRef.current || focusMessageClientId) {
    restoreCancelledRef.current = true;
  }
  useLayoutEffect(() => {
    restoreMountedRef.current = true;
    return () => {
      restoreMountedRef.current = false;
    };
  }, []);
  const isNearBottomRef = useRef(!restoringRef.current);
  const programmaticScrollRef = useRef(false);
  const programmaticScrollGenerationRef = useRef(0);
  const prevScrollHeightRef = useRef(0);
  const prevScrollTopAtLoadRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const prevVisibleItemsRef = useRef<readonly RenderItem[]>([]);
  const prevAllItemsRef = useRef<readonly RenderItem[]>([]);
  const lastViewportTopRef = useRef<ViewportTopSnapshot | null>(null);
  const pendingReanchorScrollRef = useRef<ViewportTopSnapshot | null>(null);
  const deferredDeleteCompensationRef = useRef(false);
  const [deleteCompensationReplay, setDeleteCompensationReplay] = useState(0);
  const lastUserMsgIdRef = useRef<string | null>(
    findLastMatchingId(messages, (message) => (message.role === 'user' ? message.clientId : null)),
  );
  const knownUserMessageIdsRef = useRef<Set<string>>(
    collectKnownUserMessageIds(messages, (message) =>
      message.role === 'user' ? message.clientId : null,
    ),
  );
  const followLatestRequestKey = useSyncExternalStore(
    subscribeFollowLatestRequests,
    () => readFollowLatestRequestKey(sessionId),
    () => 0,
  );
  const prevFollowLatestRequestKeyRef = useRef(followLatestRequestKey);

  const [firstVisibleItemKey, setFirstVisibleItemKey] = useState<string | null>(() => {
    return resolveRestoredRenderWindow(restoreSnapshotRef.current).anchor;
  });
  const defaultWindowItems = RENDER_WINDOW_INITIAL_ITEMS;
  const [anchoredForwardItems, setAnchoredForwardItems] = useState(() => {
    return resolveRestoredRenderWindow(restoreSnapshotRef.current).forwardItems;
  });
  const [highlightMessageClientId, setHighlightMessageClientId] = useState<string | null>(null);
  useEffect(() => {
    if (!highlightMessageClientId) return;
    const timer = window.setTimeout(() => setHighlightMessageClientId(null), 1200);
    return () => window.clearTimeout(timer);
  }, [highlightMessageClientId, focusMessageRequestId]);
  const lastAppliedFocusRef = useRef<string | null>(null);
  const lastMissingFocusRef = useRef<{
    clientId: string;
    requestKey: string;
    itemCount: number;
    lastItemKey: string | null;
  } | null>(null);
  const focusScrollTimerRef = useRef<number | null>(null);
  const focusHighlightTimerRef = useRef<number | null>(null);
  const focusJumpRef = useRef<{
    requestKey: string;
    clientId: string;
    targetKey: string;
    keysAtJump: readonly string[];
    messageClientIdsAtJump: readonly string[];
    scrollGeneration: number;
    settling?: boolean;
    cancelAnimation?: () => void;
  } | null>(null);
  useEffect(
    () => () => {
      focusJumpRef.current?.cancelAnimation?.();
      focusJumpRef.current = null;
      if (focusScrollTimerRef.current !== null) {
        window.clearTimeout(focusScrollTimerRef.current);
      }
      if (focusHighlightTimerRef.current !== null) {
        window.clearTimeout(focusHighlightTimerRef.current);
      }
    },
    [],
  );

  const ghostCardSnapshot = useSyncExternalStore(subscribeGhostCards, getGhostCardSnapshot);
  const remoteCardDeviceId = ownerDeviceId && !isSharedTaskPeer(ownerDeviceId) ? ownerDeviceId : null;
  useEffect(() => {
    if (remoteCardDeviceId && sessionId) return retainRemoteCardSession(remoteCardDeviceId, sessionId);
  }, [remoteCardDeviceId, sessionId]);
  useEffect(() => {
    if (sessionId && !ownerDeviceId) return retainLocalCardSession(sessionId);
  }, [sessionId, ownerDeviceId]);
  const metadataProjection = useMemo(createMessageMetadataProjection, [sessionId]);
  const metadataMessages = metadataProjection(displayMessages);
  const rawMetadataProjection = useMemo(createMessageMetadataProjection, [sessionId]);
  const rawMetadataMessages = rawMetadataProjection(messages);
  const visibleMetadataMessages = useMemo(
    () => selectVisibleMessages(metadataMessages),
    [metadataMessages],
  );
  const visibleMessagesProjection = useMemo(createVisibleMessagesProjection, [sessionId]);
  useEffect(() => {
    for (const m of rawMetadataMessages) {
      if (m.role === 'tool_result') {
        const cardId = extractGhostCardId(m.content);
        if (!cardId) continue;
        if (remoteCardDeviceId && sessionId) ensureRemoteCard(remoteCardDeviceId, sessionId, cardId);
        else ensureCard(cardId, sessionId ?? undefined);
      }
    }
  }, [rawMetadataMessages, remoteCardDeviceId, sessionId]);

  const turnChangeSets = useTurnChangeSets(sessionId, remoteHostId);
  const { enabled: navRailEnabled } = useMessageNavRailPreference();

  const visibleMessages = useMemo(
    () => (navRailEnabled ? visibleMessagesProjection(displayMessages) : EMPTY_CHAT_MESSAGES),
    [visibleMessagesProjection, displayMessages, navRailEnabled],
  );
  const askUserFollowUpIndex = useMemo(
    () => buildAskUserFollowUpIndex(metadataMessages, pendingQueueClientIds),
    [metadataMessages, pendingQueueClientIds],
  );
  const hasAskUserContext = useMemo(
    () => metadataMessages.some((message) => message.role === 'ask_user'),
    [metadataMessages],
  );
  const askUserContextMessages = useMemo(
    () => (hasAskUserContext ? toAskQuestionContextMessages(metadataMessages) : EMPTY_ASK_USER_CONTEXT_MESSAGES),
    [metadataMessages, hasAskUserContext],
  );
  const askUserSourceTargets = useMemo(() => {
    if (!hasAskUserContext) return EMPTY_ASK_USER_SOURCE_TARGETS;
    const targets = new Map<string, AskQuestionContextTarget | null>();
    for (const msg of metadataMessages) {
      if (msg.role !== 'ask_user') continue;
      targets.set(
        msg.clientId,
        findAskQuestionContextTarget(askUserContextMessages, {
          messageClientId: msg.clientId,
          persistId: msg.id,
          requestId: msg.askUserRequestId,
          questions: msg.askUserQuestions,
          isPending: false,
        }),
      );
    }
    return targets;
  }, [hasAskUserContext, metadataMessages, askUserContextMessages]);
  const streamProjection = useMemo(createStreamingMessageProjection, [sessionId]);
  const historyProjection = useMemo(createStreamingMessageProjection, [sessionId]);
  const workGroupProjection = useMemo(createStreamingWorkGroupProjection, [sessionId]);
  const renderMetadataProjection = useMemo(createRenderItemMetadataProjection, [sessionId]);
  const visibleMetadataProjection = useMemo(createRenderItemMetadataProjection, [sessionId]);
  const navigationProjection = useMemo(createMessageNavigationProjection, [sessionId]);

  const generatedFilesItemCache = useMemo(
    () => new Map<string, Extract<RenderItem, { type: 'generated_files' }>>(),
    [sessionId],
  );
  const toolMediaItemCache = useMemo(
    () => new Map<string, Extract<RenderItem, { type: 'tool_media' }>>(),
    [sessionId],
  );
  const markdownImageTargetCache = useMemo<MarkdownImageTargetCache>(
    () => new Map(),
    [sessionId],
  );
  const replyGalleryTargetCache = useMemo<ReplyImageCache>(
    () => new Map(),
    [sessionId],
  );
  const sharedGuest = Boolean(ownerDeviceId && isSharedTaskPeer(ownerDeviceId));
  const settledSubagentTurn = !tailStreaming && !section && historyLoaded && !isLoadingMore &&
    !historyWindowHasIsland && (!historyView || historySnapshot?.ready)
    ? sessionSettledTurn : undefined;
  const { items: ungroupedRenderItems, singleResultMap, readingTail: outlineReadingTail } = useMemo(() => buildMessageStreamRenderProjection({
    historyView, historySnapshot, historyLiveMessages, historyClearedAtMs, includeCloudScrollback, isSessionStreaming, handoff,
    taskUpdates, ghostCardSnapshot,
    historyProjection,
    generatedFilesItemCache,
    toolMediaItemCache,
    renderOptions: {
      sessionId, turnChangeSets, workingDir,
      botSessionId: simplifiedBotConversation ? sessionId : undefined,
      suppressStartedTasks: sharedGuest,
      activeVoiceCallId,
      markdownImageTargetCache,
      cindyMakeSessionId, cindyMakeCompletionInComposer, subagentRunStatuses,
      settledSubagentTurn,
      pendingAskUserRequestIds,
    },
    buildRaw: () => streamProjection(
      displayMessages,
      [
        getDataOwnerGeneration(),
        taskUpdates,
        ghostCardSnapshot,
        ghostCardSnapshot.version,
        historyLoaded,
        hasMoreMessages,
        historyWindowHasIsland,
        turnChangeSets,
        workingDir,
        simplifiedBotConversation,
        sharedGuest,
        activeVoiceCallId,
        sessionId,
        cindyMakeSessionId,
        cindyMakeCompletionInComposer,
        subagentRunStatuses,
        settledSubagentTurn,
        pendingAskUserRequestIds,
        historyView,
      ],
      () =>
        buildCachedRenderItems(displayMessages, taskUpdates, ghostCardSnapshot, {
          sessionId,
          historyWindowIncomplete:
            !historyLoaded || Boolean(hasMoreMessages) || historyWindowHasIsland,
          turnChangeSets,
          workingDir,
          botSessionId: simplifiedBotConversation ? sessionId : undefined,
          suppressStartedTasks: sharedGuest,
          activeVoiceCallId,
          markdownImageTargetCache,
          cindyMakeSessionId,
          cindyMakeCompletionInComposer,
          subagentRunStatuses,
          settledSubagentTurn,
          pendingAskUserRequestIds,
        }),
      !simplifiedBotConversation && !historyView,
    ),
  }), [
    displayMessages,
    activeVoiceCallId,
    cindyMakeSessionId,
    cindyMakeCompletionInComposer,
    historyView,
    historySnapshot,
    historyLiveMessages,
    historyClearedAtMs,
    includeCloudScrollback,
    handoff,
    isSessionStreaming,
    taskUpdates,
    subagentRunStatuses,
    settledSubagentTurn,
    pendingAskUserRequestIds,
    ghostCardSnapshot,
    historyLoaded,
    hasMoreMessages,
    historyWindowHasIsland,
    turnChangeSets,
    workingDir,
    simplifiedBotConversation,
    sharedGuest,
    sessionId,
    streamProjection,
    historyProjection,
    generatedFilesItemCache,
    toolMediaItemCache,
    markdownImageTargetCache,
  ]);
  if (hasOutline) readingTailRef.current = outlineReadingTail;
  const assistantsWithFollowingUserBoundary = useMemo(
    () => collectAssistantsWithFollowingUserBoundary(visibleMetadataMessages),
    [visibleMetadataMessages],
  );
  const turnFinalAssistantClientIds = useMemo(
    () => collectTurnFinalAssistantClientIds(visibleMetadataMessages),
    [visibleMetadataMessages],
  );
  const subagentModelByToolUseId = useMemo(() => {
    const models = buildSubagentModelMap(rawMetadataMessages);
    for (const summary of historyWorkSummaries(historySnapshot?.items ?? [])) {
      if (summary.parentToolUseId && summary.model && !models.has(summary.parentToolUseId)) {
        models.set(summary.parentToolUseId, summary.model);
      }
    }
    return models;
  }, [rawMetadataMessages, historySnapshot?.items]);

  const botTailReplyIds = useMemo(
    () => (simplifiedBotConversation ? tailReplyClientIds(displayMessages) : undefined),
    [displayMessages, simplifiedBotConversation],
  );
  const hiddenTurnStarts = useMemo(() => new Set<string>(), [sessionId]);
  const unfoldedRenderItems = useMemo(() => {
    hiddenTurnStarts.clear();
    const noteHiddenTurnStart = (first: RenderItem) => hiddenTurnStarts.add(first.key);
    const grouped = insertForkOriginItem(
      workGroupProjection(
        ungroupedRenderItems,
        isSessionStreaming,
        Boolean(historySnapshot?.ready),
      ),
      forkOrigin,
    );
    return appendPendingQueueItems(
      attachBotStartedTasks(
        simplifiedBotConversation
          ? botProcessItems(grouped, isSessionStreaming, botTailReplyIds, noteHiddenTurnStart)
          : grouped,
      ),
      pendingMessages ?? EMPTY_PENDING_MESSAGES,
      messages,
    );
  }, [
    ungroupedRenderItems,
    isSessionStreaming,
    forkOrigin,
    simplifiedBotConversation,
    historySnapshot?.ready,
    workGroupProjection,
    pendingMessages,
    messages,
    botTailReplyIds,
    hiddenTurnStarts,
  ]);
  const renderMetadataItems = renderMetadataProjection(unfoldedRenderItems);
  const silentTurnsFold = foldsSilentTurns && simplifiedBotConversation && !sharedGuest && !shareSelectionActive;
  const silentTurnGate = useMemo(createSilentTurnGate, [sessionId]);
  const [silentTurnRelease, setSilentTurnRelease] = useState(0);
  const dmThreads = useBotDmThreads();
  const silentTurnTopicsRef = useRef(NO_SILENT_TURN_TOPICS);
  const silentTurnTopics = reuseSilentTurnTopics(silentTurnTopicsRef.current,
    dmThreads && dmThreads.rootSessionId === sessionId ? dmThreads.threads : undefined);
  silentTurnTopicsRef.current = silentTurnTopics;
  const silentTurnProjection = useMemo(
    () => (silentTurnsFold ? projectSilentTurns(unfoldedRenderItems, hiddenTurnStarts, silentTurnGate, silentTurnTopics) : null),
    [silentTurnsFold, unfoldedRenderItems, hiddenTurnStarts, silentTurnGate, silentTurnTopics, silentTurnRelease],
  );
  const allRenderItems = silentTurnProjection?.items ?? unfoldedRenderItems;
  const progressIds = useMemo(
    () => simplifiedBotConversation ? EMPTY_STRING_SET : collectProgressIds(renderMetadataItems, isSessionStreaming),
    [renderMetadataItems, isSessionStreaming, simplifiedBotConversation],
  );
  const { onGeneratedFilesVisibilityChange } = useBotGeneratedFileDeliveries(
    renderMetadataItems,
    sessionFileValue,
  );
  const botContinuationKeys = useMemo(
    () => (simplifiedBotConversation ? botTurnContinuations(renderMetadataItems) : EMPTY_STRING_SET),
    [renderMetadataItems, simplifiedBotConversation],
  );
  const botMessageTimeGroups = useMemo(() => {
    if (!simplifiedBotConversation) return EMPTY_BOT_TIME_GROUPS;
    return collectBotMessageTimeGroups(
      renderMetadataItems.flatMap((item) => {
        if (
          item.type !== 'message' ||
          (item.message.role !== 'user' && item.message.role !== 'assistant')
        ) {
          return [];
        }
        return [{ clientId: item.message.clientId, createdAt: item.message.createdAt }];
      }),
    );
  }, [renderMetadataItems, simplifiedBotConversation]);
  const botUnreadBoundaryClientId = useMemo(() => {
    if (!simplifiedBotConversation) return null;
    return findFirstUnreadBotReplyClientId(
      renderMetadataItems.flatMap((item) =>
        item.type === 'message'
          ? [
              {
                clientId: item.message.clientId,
                createdAt: item.message.createdAt,
                role: item.message.role,
                systemCardType: item.message.systemCardType,
                botPrivateReply: item.message.botPrivateReply,
              },
            ]
          : [],
      ),
      botUnreadBoundaryAt,
    );
  }, [renderMetadataItems, botUnreadBoundaryAt, simplifiedBotConversation]);
  const latestInlinePlan = useMemo(() => {
    for (let index = renderMetadataItems.length - 1; index >= 0; index -= 1) {
      const item = renderMetadataItems[index];
      if (item.type === 'agent_plan') return item;
    }
    return null;
  }, [renderMetadataItems]);
  const latestInlinePlanKey = latestInlinePlan?.key ?? null;
  const latestInlinePlanBelongsToActiveTurn = useMemo(
    () =>
      latestInlinePlan
        ? planSessionBelongsToLatestUserTurn(metadataMessages, latestInlinePlan.sourceClientIds)
        : false,
    [latestInlinePlan, metadataMessages],
  );

  const { items: visibleRenderItems, startIdx: visibleStartIdx } = useMemo(() => {
    if (allRenderItems.length === 0) return { items: allRenderItems, startIdx: 0 };
    if (firstVisibleItemKey === null) {
      const countStartIdx = Math.max(0, allRenderItems.length - defaultWindowItems);
      const snappedStartIdx = snapRenderWindowStartIdx(allRenderItems, countStartIdx);
      return { items: allRenderItems.slice(snappedStartIdx), startIdx: snappedStartIdx };
    }
    let idx = allRenderItems.findIndex((it) => it.key === firstVisibleItemKey);
    if (idx < 0) {
      idx = recoverLostAnchorIdx(allRenderItems, firstVisibleItemKey);
      if (idx < 0) {
        const defaultStartIdx = snapRenderWindowStartIdx(
          allRenderItems,
          Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS),
        );
        return { items: allRenderItems.slice(defaultStartIdx), startIdx: defaultStartIdx };
      }
    }

    const startIdx = snapRenderWindowStartIdx(allRenderItems, idx);
    const windowItemCount = resolveAnchoredWindowItemCount(startIdx, idx, anchoredForwardItems);
    return {
      items: allRenderItems.slice(startIdx, startIdx + windowItemCount),
      startIdx,
    };
  }, [
    allRenderItems,
    firstVisibleItemKey,
    defaultWindowItems,
    anchoredForwardItems,
  ]);
  const visibleMetadataItems = visibleMetadataProjection(visibleRenderItems);
  const unfoldedMetadataItems = useMemo(() => unfoldSilentTurns(visibleMetadataItems), [visibleMetadataItems]);

  const botTimeGroupsByRow = useMemo(
    () =>
      simplifiedBotConversation
        ? silentTurnTimeGroups(visibleMetadataItems,
            botTimeGroupRows(unfoldedMetadataItems, botMessageTimeGroups, botContinuationKeys))
        : EMPTY_BOT_TIME_GROUPS,
    [simplifiedBotConversation, visibleMetadataItems, unfoldedMetadataItems, botMessageTimeGroups, botContinuationKeys],
  );
  const botUnreadBoundaryKey = useMemo(
    () => {
      if (!simplifiedBotConversation) return null;
      const key = botUnreadBoundaryItemKey(unfoldedMetadataItems, botUnreadBoundaryClientId, botContinuationKeys);
      return visibleMetadataItems.find((item) => item.type === 'silent_turns'
        && item.turns.some((turn) => turn.items.some((child) => child.key === key)))?.key ?? key;
    },
    [simplifiedBotConversation, visibleMetadataItems, unfoldedMetadataItems, botUnreadBoundaryClientId, botContinuationKeys],
  );
  const liveBotAvatarKey = useMemo(
    () => (simplifiedBotConversation && liveAssistantAvatar
      ? latestBotAvatarItemKey(unfoldedMetadataItems, botContinuationKeys)
      : null),
    [simplifiedBotConversation, liveAssistantAvatar, unfoldedMetadataItems, botContinuationKeys],
  );
  const automationInlineLayout = useMemo(() => {
    const pairedKeys = new Set<string>();
    const alignedKeys = new Set<string>();
    if (simplifiedBotConversation || shareSelectionActive) {
      return { active: false, pairedKeys, alignedKeys };
    }
    const isWorkRow = (index: number): boolean => {
      const candidate = visibleRenderItems[index];
      if (!candidate || candidate.type !== 'work_group') return false;
      return (
        botUnreadBoundaryKey !== candidate.key &&
        botTimeGroupsByRow.get(candidate.key) === undefined &&
        !candidate.teammateJournal
      );
    };
    for (let i = 0; i < visibleRenderItems.length; i++) {
      const candidate = visibleRenderItems[i];
      if (
        candidate.type === 'message' &&
        candidate.message.role === 'user' &&
        isRealAutomationOrigin(candidate.message.automationOrigin) &&
        isWorkRow(i + 1)
      ) {
        pairedKeys.add(candidate.key);
        if (isWorkRow(i - 1) || isWorkRow(i + 3)) {
          alignedKeys.add(candidate.key);
        }
      }
    }
    return { active: pairedKeys.size > 0, pairedKeys, alignedKeys };
  }, [simplifiedBotConversation, shareSelectionActive, visibleRenderItems, botUnreadBoundaryKey, botTimeGroupsByRow]);

  const floorViewId = useMemo(() => `floor-${++floorViewSeq}`, []);
  useEffect(() => {
    if (!scrollKey) return;
    return () => clearRenderWindowFloor(scrollKey, floorViewId);
  }, [scrollKey, floorViewId]);
  useEffect(() => {
    if (!scrollKey) return;
    const floor = renderWindowFloorClientId(visibleMetadataItems);
    if (floor) updateRenderWindowFloor(scrollKey, floor, floorViewId);
  }, [scrollKey, visibleMetadataItems, floorViewId]);

  const visibleRenderItemsRef = useRef(visibleRenderItems);
  visibleRenderItemsRef.current = visibleRenderItems;
  const focusRequestKey = focusMessageClientId ? `${focusMessageRequestId ?? 0}:${focusMessageClientId}` : null;
  const pendingFocusRequestKey = lastAppliedFocusRef.current !== focusRequestKey ? focusRequestKey : null;
  const focusAnchorClientId = pendingFocusRequestKey ? focusMessageClientId : highlightMessageClientId;
  const focusedRenderItemKey = useMemo(() => focusAnchorClientId
    ? renderItemKeyForClientId(renderMetadataItems, focusAnchorClientId)
    : null, [renderMetadataItems, focusAnchorClientId]);
  const focusedRowKey = useMemo(() => focusAnchorClientId && silentTurnsFold
    ? renderItemKeyForClientId(allRenderItems, focusAnchorClientId)
    : focusedRenderItemKey, [allRenderItems, focusAnchorClientId, silentTurnsFold, focusedRenderItemKey]);
  const focusNeedsWindow = Boolean(pendingFocusRequestKey && focusedRowKey &&
    !visibleRenderItems.some((item) => item.key === focusedRowKey));
  const prevViewportEntriesRef = useRef<MessageViewportEntry[]>([]);
  const viewportEntries = useMemo(() => {
    const next = visibleMetadataItems.map((item, index): MessageViewportEntry => ({
      key: item.key,
      retain: item.type === 'work_group' ||
        (item.type === 'tool_media' && item.items.every(media => media.kind === 'image' && !media.modelFile))
        ? 'nearby'
        : item.type !== 'message' ||
        item.message.isStreaming === true ||
        Boolean(item.message.systemCardType) ||
        (item.message.role === 'user' && visibleMetadataItems[index + 1]?.type === 'work_group'
          && isRealAutomationOrigin(item.message.automationOrigin)) ||
        (item.message.role !== 'user' &&
          item.message.role !== 'assistant' &&
          item.message.role !== 'thinking') ||
        item.message.clientId === focusMessageClientId ||
        Boolean(focusMessageClientId && item.collapsedClientIds?.includes(focusMessageClientId)),
    }));
    const prev = prevViewportEntriesRef.current;
    if (
      prev.length === next.length &&
      prev.every((entry, index) => entry.key === next[index].key && entry.retain === next[index].retain)
    ) {
      return prev;
    }
    prevViewportEntriesRef.current = next;
    return next;
  }, [visibleMetadataItems, focusMessageClientId]);
  const messageViewportRef = useRef<MessageViewportApi>(null);
  useLayoutEffect(() => { messageViewportRef.current?.connect(); });
  const syncMessageViewport = useCallback(() => messageViewportRef.current?.syncViewport(), []);
  const reconcileMessageViewport = useCallback(() => messageViewportRef.current?.reconcileViewport(), []);
  const measureViewportTop = useCallback((): ViewportTopSnapshot | null => {
    const container = scrollRef.current;
    const items = itemsRef.current;
    if (!container || !items) return null;
    const cTop = container.getBoundingClientRect().top;
    const indexedRow = messageViewportRef.current?.getViewportTopRow();
    let children: ArrayLike<Element> = items.children;
    if (indexedRow) {
      const indexedRect = indexedRow.getBoundingClientRect();
      const prevSibling = indexedRow.previousElementSibling as HTMLElement | null;
      const indexedIsTop =
        indexedRect.height > 0 &&
        indexedRect.bottom - cTop > 0 &&
        (indexedRect.top <= cTop ||
          !prevSibling ||
          prevSibling.getBoundingClientRect().bottom - cTop <= 0);
      if (indexedIsTop) children = [indexedRow];
    }
    for (let i = 0; i < children.length; i++) {
      const itemElement = children[i] as HTMLElement;
      const rect = itemElement.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom - cTop > 0) {
        const key = children[i].getAttribute('data-render-item-key');
        if (!key) return null;
        const snapshot: ViewportTopSnapshot = {
          viewportTopKey: key,
          offset: cTop - rect.top,
        };
        const childAnchor = pickIntersectingChildAnchor(
          Array.from(
            [itemElement, ...itemElement.querySelectorAll<HTMLElement>('[data-message-client-id]')],
            (element) => {
              const clientId = readViewportChildAnchorClientId(element);
              if (!clientId) return null;
              const rect = element.getBoundingClientRect();
              if (rect.bottom <= rect.top) return null;
              return { clientId, top: rect.top, bottom: rect.bottom };
            },
          ).filter((candidate): candidate is ChildAnchorRect => candidate !== null),
          cTop,
        );
        if (childAnchor) {
          snapshot.messageClientId = childAnchor.clientId;
          snapshot.messageOffset = childAnchor.offset;
        } else {
          const rootClientId = readViewportChildAnchorClientId(itemElement);
          if (rootClientId) {
            snapshot.messageClientId = rootClientId;
            snapshot.messageOffset = snapshot.offset;
          }
        }
        return snapshot;
      }
    }
    return null;
  }, []);
  const refreshViewportAnchor = useCallback((preserveAligned = false): ViewportTopSnapshot | null => {
    const previous = lastViewportTopRef.current;
    const container = scrollRef.current;
    if (preserveAligned && previous && container) {
      const target = previous.messageClientId
        ? queryMessageElement(container, previous.messageClientId)
        : findRenderItemElement(itemsRef.current, previous.viewportTopKey);
      const rect = target?.getBoundingClientRect();
      const viewport = container.getBoundingClientRect();
      const offset = previous.messageClientId ? (previous.messageOffset ?? 0) : previous.offset;
      if (
        rect && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
        && viewportAnchorCorrection(viewport.top, rect.top, offset) === 0
      ) return previous;
    }
    const measured = measureViewportTop();
    if (measured) lastViewportTopRef.current = measured;
    return measured;
  }, [measureViewportTop]);
  const beginProgrammaticScroll = useCallback((): number => {
    programmaticScrollRef.current = true;
    programmaticScrollGenerationRef.current += 1;
    return programmaticScrollGenerationRef.current;
  }, []);
  const finishProgrammaticScroll = useCallback(
    (
      generation: number,
      { consumeDeferredDelete = false }: { consumeDeferredDelete?: boolean } = {},
    ): boolean | null => {
      const decision = resolveProgrammaticScrollEndDecision({
        generation,
        activeGeneration: programmaticScrollGenerationRef.current,
        hasDeferredDelete: deferredDeleteCompensationRef.current,
        consumeDeferredDelete,
      });
      if (decision === 'stale') return null;
      programmaticScrollGenerationRef.current += 1;
      programmaticScrollRef.current = false;
      if (decision === 'finished') return false;
      deferredDeleteCompensationRef.current = false;
      if (decision === 'consume-deferred-delete') return false;
      setDeleteCompensationReplay((version) => version + 1);
      return true;
    },
    [],
  );
  const bottomPaddingRef = useRef(bottomPadding);
  bottomPaddingRef.current = bottomPadding;
  const allRenderItemsRef = useRef(allRenderItems);
  allRenderItemsRef.current = allRenderItems;
  const hasTerminalError = useMemo(() => {
    let lastUserIdx = -1;
    for (let i = renderMetadataItems.length - 1; i >= 0; i--) {
      const it = renderMetadataItems[i];
      if (it.type === 'message' && it.message.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = Math.max(0, lastUserIdx); i < renderMetadataItems.length; i++) {
      const it = renderMetadataItems[i];
      if (it.type === 'message' && it.message.role === 'error') return true;
    }
    return false;
  }, [renderMetadataItems]);
  const latestTurnReplySpan = useMemo(
    () => selectLatestTurnReplySpanFromRenderItems(renderMetadataItems),
    [renderMetadataItems],
  );
  const latestTurnReplyKey = latestTurnReplySpan?.startKey ?? null;
  const latestTurnReplySpanRef = useRef(latestTurnReplySpan);
  latestTurnReplySpanRef.current = latestTurnReplySpan;
  const latestTurnReplyKeyRef = useRef<string | null>(null);
  const explicitBottomOverrideKeyRef = useRef<string | null>(null);
  const turnTopAnchoredKeyRef = useRef<string | null>(null);
  const turnTopAnchoredTargetKeyRef = useRef<string | null>(null);
  const turnTopAnchoredWhileCollapsedRef = useRef(false);
  const [isTurnTopAnchored, setIsTurnTopAnchored] = useState(false);
  if (latestTurnReplyKey && (hasTerminalError || latestTurnReplyKey === initialSavedScrollRef.current?.bottomReplyKey)) {
    explicitBottomOverrideKeyRef.current = latestTurnReplyKey;
  } else if (shouldResetTurnTopOverride(latestTurnReplyKeyRef.current, latestTurnReplyKey)) {
    explicitBottomOverrideKeyRef.current = null;
  }
  latestTurnReplyKeyRef.current = latestTurnReplyKey;
  const refreshHiddenChildViewportAnchor = useCallback(() => {
    const snapshot = lastViewportTopRef.current;
    const clientId = snapshot?.messageClientId;
    if (clientId && snapshot) {
      const root = scrollRef.current;
      const exact = root ? queryMessageElement(root, clientId) : null;
      const rect = exact?.getBoundingClientRect();
      if (
        !shouldRefreshHiddenChildViewportAnchor({
          snapshotMessageClientId: clientId,
          exactChildVisible: Boolean(rect && rect.bottom > rect.top),
          childStillInRenderItems: allRenderItemsRef.current.some((item) =>
            renderItemContainsClientId(item, clientId),
          ),
        })
      ) {
        return;
      }
      lastViewportTopRef.current = toRenderItemViewportSnapshot(snapshot);
      refreshViewportAnchor();
      return;
    }
    const itemElement = findRenderItemElement(itemsRef.current, snapshot?.viewportTopKey);
    if (
      !shouldRefreshExpandedChildViewportAnchor({
        snapshotMessageClientId: clientId,
        viewportTopItemHasVisibleExactChild: Boolean(
          itemElement && hasVisibleExactChildAnchor(itemElement),
        ),
      })
    ) {
      return;
    }
    refreshViewportAnchor();
  }, [refreshViewportAnchor]);
  const scrollKeyToViewportTop = useCallback(
    (key: string, offset: number) => {
      const container = scrollRef.current;
      const child = findRenderItemElement(itemsRef.current, key);
      if (!container || !child) return false;
      const delta = viewportAnchorCorrection(
        container.getBoundingClientRect().top,
        child.getBoundingClientRect().top,
        offset,
      );
      if (!isLoadingMore) {
        prevScrollHeightRef.current = 0;
        prevScrollTopAtLoadRef.current = 0;
      }
      if (delta === 0) return true;
      const generation = beginProgrammaticScroll();
      container.scrollTop += delta;
      requestAnimationFrame(() => finishProgrammaticScroll(generation));
      return true;
    },
    [beginProgrammaticScroll, finishProgrammaticScroll, isLoadingMore],
  );
  const scrollMessageToViewportTop = useCallback(
    (clientId: string, offset: number) => {
      const container = scrollRef.current;
      const target = container ? queryMessageElement(container, clientId) : null;
      if (!container || !target) return false;
      const rect = target.getBoundingClientRect();
      if (rect.height <= 0) return false;
      const delta = viewportAnchorCorrection(
        container.getBoundingClientRect().top,
        rect.top,
        offset,
      );
      if (!isLoadingMore) {
        prevScrollHeightRef.current = 0;
        prevScrollTopAtLoadRef.current = 0;
      }
      if (delta === 0) return true;
      const generation = beginProgrammaticScroll();
      container.scrollTop += delta;
      requestAnimationFrame(() => finishProgrammaticScroll(generation));
      return true;
    },
    [beginProgrammaticScroll, finishProgrammaticScroll, isLoadingMore],
  );
  const restoreViewportSnapshot = useCallback(
    (snapshot: ViewportTopSnapshot, itemOffset = snapshot.offset): boolean => {
      if (
        snapshot.messageClientId &&
        scrollMessageToViewportTop(snapshot.messageClientId, snapshot.messageOffset ?? 0)
      ) {
        lastViewportTopRef.current = snapshot;
        return true;
      }
      const itemSnapshot = toRenderItemViewportSnapshot(snapshot, itemOffset);
      lastViewportTopRef.current = itemSnapshot;
      if (visibleRenderItemsRef.current.some((item) => item.key === itemSnapshot.viewportTopKey)) {
        return scrollKeyToViewportTop(itemSnapshot.viewportTopKey, itemSnapshot.offset);
      }
      return false;
    },
    [scrollKeyToViewportTop, scrollMessageToViewportTop],
  );
  const restoreViewportSnapshotOrRebuildWindow = useCallback(
    (snapshot: ViewportTopSnapshot, itemOffset = snapshot.offset) => {
      if (restoreViewportSnapshot(snapshot, itemOffset)) return;
      pendingReanchorScrollRef.current = lastViewportTopRef.current;
      const key = lastViewportTopRef.current?.viewportTopKey;
      if (key) setFirstVisibleItemKey(key);
    },
    [restoreViewportSnapshot],
  );
  const cancelFocusJump = useCallback(
    ({
      consumeDeferredDelete = false,
      refreshAnchor = false,
    }: {
      consumeDeferredDelete?: boolean;
      refreshAnchor?: boolean;
    } = {}): boolean => {
      const jump = focusJumpRef.current;
      if (!jump) return false;
      jump.cancelAnimation?.();
      focusJumpRef.current = null;
      if (focusScrollTimerRef.current !== null) {
        window.clearTimeout(focusScrollTimerRef.current);
        focusScrollTimerRef.current = null;
      }
      if (focusHighlightTimerRef.current !== null) {
        window.clearTimeout(focusHighlightTimerRef.current);
        focusHighlightTimerRef.current = null;
      }
      if (jump.scrollGeneration === programmaticScrollGenerationRef.current) {
        const root = scrollRef.current;
        if (root) root.scrollTo({ top: root.scrollTop, behavior: 'auto' });
      }
      const replayingDelete = finishProgrammaticScroll(jump.scrollGeneration, {
        consumeDeferredDelete,
      });
      if (refreshAnchor && replayingDelete === false) refreshViewportAnchor();
      return true;
    },
    [finishProgrammaticScroll, refreshViewportAnchor],
  );
  const railJumpSeqRef = useRef(0);
  const [railJumpRequest, setRailJumpRequest] = useState<{
    id: string;
    seq: number;
    loading: boolean;
    awaitingReadingExit?: boolean;
  } | null>(null);
  const lastAppliedRailJumpRef = useRef(0);
  const cancelRailJump = useCallback(() => {
    railJumpSeqRef.current += 1;
    lastAppliedRailJumpRef.current = railJumpSeqRef.current;
    setRailJumpRequest((prev) => (prev === null ? prev : null));
  }, []);
  const cancelRailJumpRef = useRef(cancelRailJump);
  cancelRailJumpRef.current = cancelRailJump;
  useLayoutEffect(() => {
    cancelRailJump();
  }, [sessionId, cancelRailJump]);
  const settleFocusJump = useCallback(() => {
    const jump = focusJumpRef.current;
    if (!jump || jump.settling) return;
    jump.cancelAnimation?.();
    jump.cancelAnimation = undefined;
    jump.settling = true;
    if (focusScrollTimerRef.current !== null) {
      window.clearTimeout(focusScrollTimerRef.current);
      focusScrollTimerRef.current = null;
    }
    if (focusHighlightTimerRef.current !== null) {
      window.clearTimeout(focusHighlightTimerRef.current);
      focusHighlightTimerRef.current = null;
    }
    if (jump.scrollGeneration !== programmaticScrollGenerationRef.current) {
      focusJumpRef.current = null;
      return;
    }
    deferredDeleteCompensationRef.current = false;
    let snapshotPinned = false;
    const root = scrollRef.current;
    if (root) {
      setHighlightMessageClientId(jump.clientId);
      const all = allRenderItemsRef.current;
      const target = queryFocusElement(root, jump.clientId);
      if (target) {
        target.scrollIntoView({ block: 'center' });
        syncMessageViewport();
        const measured = refreshViewportAnchor();
        const rootTop = root.getBoundingClientRect().top;
        const targetRect = target.getBoundingClientRect();
        if (
          jump.messageClientIdsAtJump.includes(jump.clientId) &&
          shouldUseFocusedElementAsViewportAnchor({
            focusClientId: jump.clientId,
            elementClientId: target.dataset.messageClientId,
            containerTop: rootTop,
            elementTop: targetRect.top,
            elementBottom: targetRect.bottom,
          })
        ) {
          lastViewportTopRef.current = {
            ...(measured ?? {
              viewportTopKey: renderItemKeyForClientId(all, jump.clientId) ?? jump.targetKey,
              offset: 0,
            }),
            messageClientId: jump.clientId,
            messageOffset: Math.max(0, rootTop - targetRect.top),
          };
        }
      } else {
        const targetExists = all.some((item) => renderItemContainsClientId(item, jump.clientId));
        const landMessageClientId =
          !targetExists && jump.messageClientIdsAtJump.includes(jump.clientId)
            ? pickDeleteCompensationAnchorKey(
                jump.messageClientIdsAtJump,
                collectDeleteAnchorClientIds(all),
                jump.clientId,
              )
            : null;
        let landKey = landMessageClientId
          ? renderItemKeyForClientId(all, landMessageClientId)
          : null;
        if (!landKey) {
          const recoveredIdx = findRestorableViewportItemIdx(all, jump.targetKey);
          landKey =
            recoveredIdx >= 0
              ? (all[recoveredIdx]?.key ?? null)
              : pickDeleteCompensationAnchorKey(
                  jump.keysAtJump,
                  all.map((item) => item.key),
                  jump.targetKey,
                );
        }
        if (landKey) {
          snapshotPinned = true;
          restoreViewportSnapshotOrRebuildWindow({
            viewportTopKey: landKey,
            offset: 0,
            ...(landMessageClientId
              ? { messageClientId: landMessageClientId, messageOffset: 0 }
              : {}),
          });
        }
      }
    }
    let stableFrames = 0;
    let frames = 0;
    const finishAfterLayout = () => {
      if (focusJumpRef.current !== jump) return;
      if (!snapshotPinned && jump.scrollGeneration === programmaticScrollGenerationRef.current && root) {
        const target = queryFocusElement(root, jump.clientId);
        if (target) {
          const before = root.scrollTop;
          target.scrollIntoView({ block: 'center' });
          syncMessageViewport();
          stableFrames = Math.abs(root.scrollTop - before) <= 1 ? stableFrames + 1 : 0;
          if (++frames < 8 && stableFrames < 3) {
            requestAnimationFrame(finishAfterLayout);
            return;
          }
        }
      }
      focusJumpRef.current = null;
      const replayingDelete = finishProgrammaticScroll(jump.scrollGeneration);
      if (!snapshotPinned && replayingDelete === false) {
        refreshViewportAnchor();
        followingRef.current?.alignJump({ clientId: jump.clientId, place: 'center' });
      }
    };
    requestAnimationFrame(finishAfterLayout);
  }, [finishProgrammaticScroll, refreshViewportAnchor, restoreViewportSnapshotOrRebuildWindow, syncMessageViewport]);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onUserInput = () => {
      cancelFocusJump();
      if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    };
    const onNavigationKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!isScrollNavigationKey(event.key)) return;
      if (editableTargetConsumesKey(event.target, event.key)) return;
      onUserInput();
    };
    let disposed = false;
    const onScrollEnd = () => {
      const jump = focusJumpRef.current;
      if (!jump || jump.cancelAnimation) return;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!disposed && focusJumpRef.current === jump) settleFocusJump();
      }));
    };
    root.addEventListener('wheel', onUserInput, { passive: true });
    root.addEventListener('touchstart', onUserInput, { passive: true });
    root.addEventListener('mousedown', onUserInput);
    window.addEventListener('keydown', onNavigationKey);
    root.addEventListener('scrollend', onScrollEnd);
    return () => {
      disposed = true;
      root.removeEventListener('wheel', onUserInput);
      root.removeEventListener('touchstart', onUserInput);
      root.removeEventListener('mousedown', onUserInput);
      window.removeEventListener('keydown', onNavigationKey);
      root.removeEventListener('scrollend', onScrollEnd);
    };
  }, [cancelFocusJump, settleFocusJump]);

  useLayoutEffect(() => {
    if (!focusMessageClientId || !focusRequestKey) {
      setHighlightMessageClientId(null);
      lastAppliedFocusRef.current = null;
      lastMissingFocusRef.current = null;
      cancelFocusJump({ refreshAnchor: true });
      return;
    }
    if (focusJumpRef.current && focusJumpRef.current.requestKey !== focusRequestKey) {
      cancelFocusJump({ refreshAnchor: true });
    }
    if (lastAppliedFocusRef.current === focusRequestKey) return;
    if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    setHighlightMessageClientId(null);
    const lastItemKey = allRenderItems.at(-1)?.key ?? null;
    const missingFocus = lastMissingFocusRef.current;
    if (
      !focusedRowKey &&
      missingFocus?.clientId === focusMessageClientId &&
      missingFocus.requestKey === focusRequestKey &&
      missingFocus.itemCount === allRenderItems.length &&
      missingFocus.lastItemKey === lastItemKey
    ) {
      return;
    }
    const targetKey = focusedRowKey;
    if (!targetKey) {
      lastMissingFocusRef.current = {
        clientId: focusMessageClientId,
        requestKey: focusRequestKey,
        itemCount: allRenderItems.length,
        lastItemKey,
      };
      return;
    }
    lastMissingFocusRef.current = null;
    followingRef.current?.cancelJump();
    bookmarkInvalidatedRef.current = false;
    restoringRef.current = false;
    isNearBottomRef.current = false;
    setIsNearBottom(false);
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    if (focusNeedsWindow) {
      setFirstVisibleItemKey(targetKey);
      setAnchoredForwardItems(RENDER_WINDOW_FIRST_PAINT_ITEMS);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const el = queryFocusElement(root, focusMessageClientId);
    if (!el) return;
    const scrollGeneration = beginProgrammaticScroll();
    focusJumpRef.current = {
      requestKey: focusRequestKey,
      clientId: focusMessageClientId,
      targetKey,
      keysAtJump: allRenderItems.map((item) => item.key),
      messageClientIdsAtJump: collectDeleteAnchorClientIds(allRenderItems),
      scrollGeneration,
    };
    const jump = focusJumpRef.current;
    jump.cancelAnimation = animateFocusScroll({
      root,
      getTarget: () => queryFocusElement(root, jump.clientId),
      reconcile: syncMessageViewport,
      onFinish: () => {
        if (focusJumpRef.current !== jump) return;
        jump.cancelAnimation = undefined;
        settleFocusJump();
      },
    });
    lastAppliedFocusRef.current = focusRequestKey;
    if (focusScrollTimerRef.current !== null) {
      window.clearTimeout(focusScrollTimerRef.current);
    }
    if (focusHighlightTimerRef.current !== null) {
      window.clearTimeout(focusHighlightTimerRef.current);
    }
    focusScrollTimerRef.current = window.setTimeout(
      settleFocusJump,
      2500,
    );
    focusHighlightTimerRef.current = window.setTimeout(() => {
      setHighlightMessageClientId(focusMessageClientId);
      focusHighlightTimerRef.current = null;
    }, 600);
  }, [
    allRenderItems,
    focusMessageClientId,
    focusRequestKey,
    focusedRowKey,
    focusNeedsWindow,
    visibleRenderItems,
    beginProgrammaticScroll,
    cancelFocusJump,
    settleFocusJump,
    syncMessageViewport,
  ]);

  const galleryMediaOrigin = useMemo(
    () => toRemoteMediaOrigin(sessionFileValue.origin, sessionFileValue.workingDir),
    [sessionFileValue],
  );
  const ghostCardSpawnIndex = useMemo(
    () => createGhostCardSpawnIndex(ghostCardSnapshot),
    [ghostCardSnapshot],
  );
  const taskImageGalleryCacheRef = useRef<TaskImageGalleryCache>({
    context: null,
    entries: new Map(),
  });
  const taskImageGalleryContext = useMemo(
    () => ({
      galleryMediaOrigin,
      ghostCardSnapshot,
      isSessionStreaming,
      localConfirmed: sessionFileValue.localConfirmed === true,
      sessionId,
      simplifiedBotConversation,
      workingDir,
    }),
    [
      galleryMediaOrigin,
      ghostCardSnapshot,
      isSessionStreaming,
      sessionFileValue.localConfirmed,
      sessionId,
      simplifiedBotConversation,
      workingDir,
    ],
  );
  const messageImageCacheRef = useRef<{
    mediaOrigin: RemoteMediaOrigin | undefined;
    ghostCards: GhostCardSnapshot;
    isSessionStreaming: boolean;
    entries: Map<string, { item: RenderItem; images: GalleryImage[] }>;
  } | null>(null);
  const messageImageCollections = useMemo(() => {
    const prevCache = messageImageCacheRef.current;
    const sameOrigin = prevCache?.mediaOrigin === galleryMediaOrigin;
    const sameGhostCards = prevCache?.ghostCards === ghostCardSnapshot;
    const sameStreaming = prevCache?.isSessionStreaming === isSessionStreaming;
    const nextCacheEntries = new Map<string, { item: RenderItem; images: GalleryImage[] }>();
    const map = new Map<string, GalleryImage[]>();
    for (const item of renderMetadataItems) {
      const prevEntry = sameOrigin ? prevCache?.entries.get(item.key) : undefined;
      const itemUsesGhostCards =
        item.type === 'ghost_card' || (item.type === 'message' && item.message.role === 'assistant');
      const itemUsesStreaming = item.type === 'ghost_card';
      let images: GalleryImage[];
      if (
        prevEntry &&
        sameMediaSourceItem(prevEntry.item, item) &&
        (!itemUsesGhostCards || sameGhostCards) &&
        (!itemUsesStreaming || sameStreaming)
      ) {
        images = prevEntry.images;
      } else {
        const computed = collectSessionImageSrcs(
          [item],
          galleryMediaOrigin,
          ghostCardSnapshot,
          isSessionStreaming,
          ghostCardSpawnIndex,
        );
        images = computed.length > 0 ? computed : EMPTY_GALLERY_IMAGES;
      }
      nextCacheEntries.set(item.key, { item, images });
      map.set(item.key, images);
    }
    messageImageCacheRef.current = {
      mediaOrigin: galleryMediaOrigin,
      ghostCards: ghostCardSnapshot,
      isSessionStreaming,
      entries: nextCacheEntries,
    };
    return map;
  }, [renderMetadataItems, galleryMediaOrigin, ghostCardSnapshot, ghostCardSpawnIndex, isSessionStreaming]);

  const prevSessionImageGalleryRef = useRef<{
    gallery: GalleryImage[];
    mediaOrigin: RemoteMediaOrigin | undefined;
    workingDir: string;
    localConfirmed: boolean;
    sessionId: string | undefined;
  } | null>(null);
  const sessionImageGallery = useMemo(() => {
    if (simplifiedBotConversation) {
      prevSessionImageGalleryRef.current = null;
      return null;
    }
    const localConfirmed = sessionFileValue.localConfirmed === true;
    const replyOptions: ReplyGalleryOptions = {
      cache: replyGalleryTargetCache,
      workingDir,
      allowPrivilegedLinks: true,
      remoteMediaOrigin: sessionId ? galleryMediaOrigin : undefined,
      ownershipPending: Boolean(sessionId) && !localConfirmed,
      resolveInWorkspace: Boolean(sessionId) && localConfirmed,
    };
    const rows = new Set<RenderItem | WorkGroupChildItem>(renderMetadataItems);
    const next = collectTaskImageGallery(
      renderMetadataItems,
      (node) =>
        (rows.has(node) ? messageImageCollections.get(node.key) : undefined) ??
        collectSessionImageSrcs(
          [node as RenderItem],
          galleryMediaOrigin,
          ghostCardSnapshot,
          isSessionStreaming,
          ghostCardSpawnIndex,
        ),
      replyOptions,
      ghostCardSnapshot,
      taskImageGalleryCacheRef.current,
      taskImageGalleryContext,
    );
    const prev = prevSessionImageGalleryRef.current;
    const sameAddressContext =
      prev != null &&
      prev.mediaOrigin === galleryMediaOrigin &&
      prev.workingDir === workingDir &&
      prev.localConfirmed === localConfirmed &&
      prev.sessionId === sessionId;
    if (sameAddressContext && sameGalleryImages(prev.gallery, next, true)) {
      return prev.gallery;
    }
    prevSessionImageGalleryRef.current = {
      gallery: next,
      mediaOrigin: galleryMediaOrigin,
      workingDir,
      localConfirmed,
      sessionId,
    };
    return next;
  }, [
    renderMetadataItems,
    messageImageCollections,
    isSessionStreaming,
    sessionFileValue,
    galleryMediaOrigin,
    workingDir,
    sessionId,
    ghostCardSnapshot,
    ghostCardSpawnIndex,
    simplifiedBotConversation,
    replyGalleryTargetCache,
    taskImageGalleryContext,
  ]);

  const messageAttachmentCacheRef = useRef<{
    mediaOrigin: RemoteMediaOrigin | undefined;
    entries: Map<
      string,
      { item: RenderItem; images: readonly GalleryImage[]; attachments: AttachmentCollectionItem[] }
    >;
  } | null>(null);
  const messageAttachmentCollections = useMemo(() => {
    const prevCache = messageAttachmentCacheRef.current;
    const sameOrigin = prevCache?.mediaOrigin === galleryMediaOrigin;
    const nextCacheEntries = new Map<
      string,
      { item: RenderItem; images: readonly GalleryImage[]; attachments: AttachmentCollectionItem[] }
    >();
    const map = new Map<string, AttachmentCollectionItem[]>();
    for (const item of renderMetadataItems) {
      const images = messageImageCollections.get(item.key) ?? EMPTY_GALLERY_IMAGES;
      const prevEntry = sameOrigin ? prevCache?.entries.get(item.key) : undefined;
      let entries: AttachmentCollectionItem[];
      if (prevEntry && sameMediaSourceItem(prevEntry.item, item) && prevEntry.images === images) {
        entries = prevEntry.attachments;
      } else {
        const built: AttachmentCollectionItem[] = images.map((image, index) =>
          galleryImagePreviewItem(image, `${item.key}:image:${index}`),
        );
        if (item.type === 'message' && item.message.role === 'user') {
          for (const [index, file] of (item.message.files ?? []).entries())
            built.push({
              id: `${item.key}:file:${index}`,
              name: file.name,
              source: file.path,
              kind: attachmentPreviewKind(file.name),
            });
        }
        if (item.type === 'tool_media') {
          for (const [index, media] of item.items.entries()) {
            if ((media.kind === 'video' || media.kind === 'audio') && media.url)
              built.push({
                id: `${item.key}:media:${index}`,
                name: previewSourceName(media.url, media.kind),
                source: rewriteToRemoteMediaOrigin(media.url, galleryMediaOrigin),
                kind: media.kind,
                media: true,
              });
          }
        }
        entries = built.length > 0 ? built : EMPTY_ATTACHMENT_COLLECTION;
      }
      nextCacheEntries.set(item.key, { item, images, attachments: entries });
      map.set(item.key, entries);
    }
    messageAttachmentCacheRef.current = {
      mediaOrigin: galleryMediaOrigin,
      entries: nextCacheEntries,
    };
    return map;
  }, [renderMetadataItems, messageImageCollections, galleryMediaOrigin]);

  const expandWindow = useCallback(() => {
    if (allRenderItems.length === 0) return;
    let currentStartIdx: number;
    const wasDefaultWindow = firstVisibleItemKey === null;
    if (wasDefaultWindow) {
      currentStartIdx = resolveDefaultWindowStartIdx({
        allItemCount: allRenderItems.length,
        defaultWindowItems,
        visibleStartIdx,
        visibleItemCount: visibleRenderItems.length,
      });
    } else {
      currentStartIdx = allRenderItems.findIndex((it) => it.key === firstVisibleItemKey);
      if (currentStartIdx < 0) {
        currentStartIdx = recoverLostAnchorIdx(allRenderItems, firstVisibleItemKey);
        if (currentStartIdx < 0) {
          currentStartIdx = Math.max(0, allRenderItems.length - RENDER_WINDOW_INITIAL_ITEMS);
        }
      }
    }
    if (currentStartIdx <= 0) return;
    const newIdx = Math.max(0, currentStartIdx - RENDER_WINDOW_GROWTH_ITEMS);
    const newAnchorIdx = snapRenderWindowStartIdx(allRenderItems, newIdx);
    const newAnchor = allRenderItems[newAnchorIdx]?.key ?? null;
    if (newAnchor) {
      setFirstVisibleItemKey(newAnchor);
      if (wasDefaultWindow) {
        setAnchoredForwardItems(allRenderItems.length - newAnchorIdx);
      } else {
        setAnchoredForwardItems((prev) => prev + (currentStartIdx - newAnchorIdx));
      }
    }
  }, [
    allRenderItems,
    firstVisibleItemKey,
    defaultWindowItems,
    visibleStartIdx,
    visibleRenderItems.length,
  ]);

  const windowAtTop = visibleStartIdx === 0;

  const windowCoversEnd =
    firstVisibleItemKey === null ||
    allRenderItems.length === 0 ||
    visibleStartIdx + visibleRenderItems.length >= allRenderItems.length;

  const windowCoversEndRef = useRef(windowCoversEnd);
  windowCoversEndRef.current = windowCoversEnd;
  const firstVisibleItemKeyRef = useRef(firstVisibleItemKey);
  firstVisibleItemKeyRef.current = firstVisibleItemKey;
  const anchoredForwardItemsRef = useRef(anchoredForwardItems);
  anchoredForwardItemsRef.current = anchoredForwardItems;

  const prevWindowCoversEndRef = useRef(windowCoversEnd);
  useLayoutEffect(() => {
    const wasCovering = prevWindowCoversEndRef.current;
    prevWindowCoversEndRef.current = windowCoversEnd;

    const coverageLossAction = resolveWindowCoverageLossAction({
      hasWindowAnchor: firstVisibleItemKey !== null,
      wasCoveringEnd: wasCovering,
      windowCoversEnd,
      wasFollowingTail: isNearBottomRef.current,
    });
    if (coverageLossAction === 'handoff-to-tail') {
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      setUnreadKeys(NO_UNREAD_KEYS);
      setFirstVisibleItemKey(null);
      return;
    }
    if (coverageLossAction === 'preserve-anchor') {
      isNearBottomRef.current = false;
      setIsNearBottom(false);
      return;
    }
    if (
      !sectionRef.current && !restoringRef.current && !programmaticScrollRef.current &&
      !wasCovering && windowCoversEnd && firstVisibleItemKey !== null
    ) {
      const el = scrollRef.current;
      if (!el) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom <= REPIN_AT_BOTTOM_PX) {
        if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof latestTurnReplyKeyRef !== 'undefined') {
          explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
        }
        if (typeof turnTopAnchoredKeyRef !== 'undefined') {
          turnTopAnchoredKeyRef.current = null;
        }
        if (typeof setIsTurnTopAnchored !== 'undefined') {
          setIsTurnTopAnchored(false);
        }
        isNearBottomRef.current = true;
        setIsNearBottom(true);
        setUnreadKeys(NO_UNREAD_KEYS);
        setFirstVisibleItemKey(null);
      }
    }
  }, [firstVisibleItemKey, windowCoversEnd]);

  useLayoutEffect(() => {
    if (!restoringRef.current) return;
    const items = itemsRef.current;
    const sizes = restoreSnapshotRef.current?.itemHeights;
    if (!items || !sizes) return;
    const width = items.getBoundingClientRect().width;
    for (const child of Array.from(items.children)) {
      const element = child as HTMLElement;
      const key = element.getAttribute('data-render-item-key');
      element.style.containIntrinsicBlockSize = key
        ? (rememberedItemIntrinsicSize(sizes.byKey[key], sizes.width, width) ?? '')
        : '';
    }
  }, [visibleRenderItems]);

  const applyRestore = useCallback(() => {
    const snap = restoreSnapshotRef.current;
    const container = scrollRef.current;
    const items = itemsRef.current;
    if (!snap || !container || !items) return false;
    const idx = findRestorableViewportItemIdx(visibleRenderItemsRef.current, snap.viewportTopKey);
    if (idx < 0) return false;
    const item = visibleRenderItemsRef.current[idx];
    if (!item) return false;
    const child = findRenderItemElement(items, item.key);
    if (!child) return false;
    const childRect = child.getBoundingClientRect();
    const { clientId, itemOffset, messageOffset } = resolveViewportRestoreMessage(item, snap, childRect.height);
    const messageTarget = clientId ? queryMessageElement(container, clientId) : null;
    const useMessageTarget = messageTarget && messageTarget.getBoundingClientRect().height > 0;
    const target = useMessageTarget ? messageTarget : child;
    const offset = useMessageTarget ? messageOffset : itemOffset;
    const desiredScrollTop =
      container.scrollTop +
      viewportAnchorCorrection(
        container.getBoundingClientRect().top,
        target.getBoundingClientRect().top,
        offset,
      );
    if (
      viewportRestoreNeedsMoreContent(
        desiredScrollTop,
        container.scrollHeight,
        container.clientHeight,
        windowCoversEndRef.current,
      )
    ) {
      restoreLoadRef.current = 'loaded';
      const nextCount = Math.max(
        anchoredForwardItemsRef.current + RENDER_WINDOW_GROWTH_ITEMS,
        anchoredForwardItemsRef.current * 2,
      );
      setAnchoredForwardItems((count) => Math.max(count, nextCount));
      return false;
    }
    if (
      clientId &&
      scrollMessageToViewportTop(clientId, messageOffset)
    ) {
      restoreLoadRef.current = 'settled';
      refreshViewportAnchor();
      restoredScrollGeometryRef.current = measureRestoredScrollGeometry(container, target);
      return true;
    }
    const cTop = container.getBoundingClientRect().top;
    const delta = childRect.top - (cTop - itemOffset);
    if (Math.abs(delta) < 1) {
      restoreLoadRef.current = 'settled';
      refreshViewportAnchor();
      restoredScrollGeometryRef.current = measureRestoredScrollGeometry(container, target);
      return true;
    }
    const generation = beginProgrammaticScroll();
    container.scrollTop += delta;
    restoreLoadRef.current = 'settled';
    restoredScrollGeometryRef.current = measureRestoredScrollGeometry(container, target);
    requestAnimationFrame(() => {
      if (finishProgrammaticScroll(generation) === false) refreshViewportAnchor();
    });
    return true;
  }, [
    beginProgrammaticScroll,
    finishProgrammaticScroll,
    refreshViewportAnchor,
    scrollMessageToViewportTop,
  ]);
  const applyRestoreRef = useRef(applyRestore);
  applyRestoreRef.current = applyRestore;
  const pinToBottomRef = useRef<(fromLayout?: boolean) => void>(() => {});

  useLayoutEffect(() => {
    if (droppedStaleRestoreOnMountRef.current && scrollKey) {
      droppedStaleRestoreOnMountRef.current = false;
      resetSessionScrollToLatest(scrollKey);
    }
    if (!entryTailReady || entryTailCheckedRef.current) return;
    entryTailCheckedRef.current = true;
    if (!restoringRef.current || restoreCancelledRef.current) return;
    const snap = restoreSnapshotRef.current;
    if (!snap || !scrollKey) return;
    if (shouldRestoreSessionScrollSnapshot(snap, readingTailRef.current)) return;
    restoreLoadRef.current = 'settled';
    restoringRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setFirstVisibleItemKey(null);
    resetSessionScrollToLatest(scrollKey);
    if (firstVisibleItemKeyRef.current === null) pinToBottomRef.current(true);
  }, [entryTailReady, scrollKey]);

  useLayoutEffect(() => {
    if (!restoringRef.current || !historyLoaded) return;
    if (restoreCancelledRef.current) {
      restoringRef.current = false;
      return;
    }
    const snap = restoreSnapshotRef.current;
    if (!snap || !sessionId) return;
    const clientId =
      snap.restoreClientId ?? snap.messageClientId ?? restoreClientIdFromKey(snap.viewportTopKey);
    const restoredKey = resolveSavedViewportKey(allRenderItems, snap);
    if (restoredKey) {
      restoreSnapshotRef.current = { ...snap, viewportTopKey: restoredKey };
      if (!visibleRenderItems.some((item) => item.key === restoredKey)) {
        restoreLoadRef.current = 'loaded';
        setFirstVisibleItemKey(restoredKey);
        setAnchoredForwardItems(RENDER_WINDOW_FIRST_PAINT_ITEMS);
      } else {
        restoreLoadRef.current = applyRestoreRef.current() ? 'settled' : 'loaded';
      }
      return;
    }
    if (restoreLoadRef.current === 'pending') return;
    if (restoreLoadRef.current === 'idle' && clientId) {
      restoreLoadRef.current = 'pending';
      const finish = (found: boolean) => {
        if (!restoreMountedRef.current || !restoringRef.current || restoreCancelledRef.current)
          return;
        restoreLoadRef.current = found ? 'loaded' : 'failed';
        setRestoreRevision((value) => value + 1);
      };
      void makerChatStore.loadAroundMessageClientId(sessionId, clientId, { radius: 60 }).then(
        (row) => finish(row !== null),
        () => finish(false),
      );
      return;
    }
    restoreLoadRef.current = 'settled';
    restoringRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setFirstVisibleItemKey(null);
  }, [
    allRenderItems,
    visibleRenderItems,
    historyLoaded,
    historyCleared,
    sessionId,
    restoreRevision,
  ]);

  const saveRafRef = useRef<number | null>(null);
  const saveScrollSnapshot = useCallback(
    (includeHeights = false) => {
      if (restoringRef.current && restoreLoadRef.current !== 'settled') return;
      if (!scrollKey) {
        refreshViewportAnchor(true);
        return;
      }
      const items = itemsRef.current;
      const container = scrollRef.current;
      const fastBottomOnLeave =
        includeHeights &&
        isNearBottomRef.current &&
        windowCoversEndRef.current;
      if (fastBottomOnLeave) {
        const cached = lastViewportTopRef.current;
        if (bookmarkInvalidatedRef.current) return;
        if (!cached) {
          resetSessionScrollToLatest(scrollKey);
          return;
        }
        const visible = visibleRenderItemsRef.current;
        const windowFloorClientId = renderWindowFloorClientId(visible);
        saveSessionScroll(scrollKey, {
          windowAnchorKey: null,
          viewportTopKey: cached.viewportTopKey,
          offset: cached.offset,
          messageClientId: cached.messageClientId,
          restoreClientId:
            cached.messageClientId ??
            (() => {
              const item = visible.find((item) => item.key === cached.viewportTopKey);
              return item ? restoreClientIdForItem(item) : undefined;
            })(),
          messageOffset: cached.messageOffset,
          itemHeights: undefined,
          isNearBottom: true,
          ...(latestTurnReplyKeyRef.current
            ? { bottomReplyKey: latestTurnReplyKeyRef.current } : {}),
          windowFloorClientId,
          anchoredForwardCount: undefined,
        });
        return;
      }
      const withinBottomToleranceOnLeave =
        includeHeights &&
        windowCoversEndRef.current &&
        container !== null &&
        container.clientHeight > 0 &&
        container.scrollHeight - container.scrollTop - container.clientHeight <= 100;
      const savedIsNearBottom = isNearBottomRef.current || withinBottomToleranceOnLeave;
      const hiddenContainer = container !== null && container.clientHeight === 0;
      const measured = hiddenContainer && lastViewportTopRef.current
        ? lastViewportTopRef.current
        : refreshViewportAnchor(true);
      if (bookmarkInvalidatedRef.current) return;
      if (!measured) {
        if (savedIsNearBottom) resetSessionScrollToLatest(scrollKey);
        return;
      }
      let itemHeights: SessionScrollSnapshot['itemHeights'];
      const visible = visibleRenderItemsRef.current;
      if (includeHeights && !savedIsNearBottom && !hiddenContainer && items) {
        const byKey: Record<string, number> = {};
        const elements = new Map<string, Element>();
        for (const child of Array.from(items.children)) {
          const key = child.getAttribute('data-render-item-key');
          if (key && !elements.has(key)) elements.set(key, child);
        }
        for (
          let index = Math.max(0, visible.length - RENDER_WINDOW_INITIAL_ITEMS);
          index < visible.length;
          index++
        ) {
          const element = elements.get(visible[index].key);
          if (!element) continue;
          const style = getComputedStyle(element);
          byKey[visible[index].key] =
            element.getBoundingClientRect().height -
            (parseFloat(style.paddingTop) || 0) -
            (parseFloat(style.paddingBottom) || 0) -
            (parseFloat(style.borderTopWidth) || 0) -
            (parseFloat(style.borderBottomWidth) || 0);
        }
        itemHeights = { width: items.getBoundingClientRect().width, byKey };
      }
      const windowFloorClientId = renderWindowFloorClientId(visible);
      const readingTail = savedIsNearBottom
        ? undefined
        : (readingTailRef.current ??
          readSessionScroll(scrollKey)?.readingTail ??
          resolveHistoryReadingTail(undefined, messagesRef.current, undefined, isEphemeralHistoryRow));
      saveSessionScroll(scrollKey, {
        windowAnchorKey: savedIsNearBottom ? null : firstVisibleItemKeyRef.current,
        viewportTopKey: measured.viewportTopKey,
        offset: measured.offset,
        messageClientId: measured.messageClientId,
        restoreClientId:
          measured.messageClientId ??
          (() => {
            const item = visible.find((item) => item.key === measured.viewportTopKey);
            return item ? restoreClientIdForItem(item) : undefined;
          })(),
        messageOffset: measured.messageOffset,
        itemHeights,
        isNearBottom: savedIsNearBottom,
        ...(savedIsNearBottom && windowCoversEndRef.current && latestTurnReplyKeyRef.current
          ? { bottomReplyKey: latestTurnReplyKeyRef.current } : {}),
        ...(readingTail ? { readingTail } : {}),
        windowFloorClientId,
        anchoredForwardCount:
          !savedIsNearBottom && firstVisibleItemKeyRef.current !== null
            ? anchoredForwardItemsRef.current
            : undefined,
      });
    },
    [scrollKey, refreshViewportAnchor],
  );

  const perfMountTimeRef = useRef<number>(performance.now());
  const perfFirstPaintLoggedRef = useRef<boolean>(false);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    perfLog.debug(
      `stream:mount sid=${sessionId ?? 'null'} initialMsgs=${messages.length} initialItems=${allRenderItems.length} renderedItems=${visibleRenderItems.length}`,
    );
  }, []);

  useEffect(() => {
    return () => {
      stopAllMedia();
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer: number | null = null;
    const mark = () => {
      el.setAttribute('data-message-scrolling', '');
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        el.removeAttribute('data-message-scrolling');
      }, SCROLL_ACTIVITY_IDLE_MS);
    };
    el.addEventListener('scroll', mark, { passive: true });
    return () => {
      el.removeEventListener('scroll', mark);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [scrollRef]);

  const activityDeactivatedRef = useRef(false);
  const pinnedOnActivityRestoreRef = useRef(false);
  const activityTailValidationPendingRef = useRef(false);
  const [activityFollowLatestPending, setActivityFollowLatestPending] = useState(false);
  useLayoutEffect(() => {
    if (activityDeactivatedRef.current) {
      activityDeactivatedRef.current = false;
      const el = scrollRef.current;
      if (el) {
        const followRequested = readFollowLatestRequestKey(sessionId) !== prevFollowLatestRequestKeyRef.current;
        if (!followRequested) {
          const snap = scrollKey ? readSessionScroll(scrollKey) : null;
          const restoreBookmarkIsCurrent = shouldRestoreSessionScrollSnapshot(snap ?? undefined, readingTailRef.current);
          const localBookmarkWasReading = restoreSnapshotRef.current?.isNearBottom === false ||
            firstVisibleItemKeyRef.current !== null || !isNearBottomRef.current;
          const resetBookmarkWhileHidden = !snap || (snap.isNearBottom && localBookmarkWasReading);
          if (sessionId && scrollKey && !focusMessageClientId && (
            bookmarkInvalidatedRef.current ||
            resetBookmarkWhileHidden ||
            (snap?.isNearBottom === false && !restoreBookmarkIsCurrent)
          )) {
            bookmarkInvalidatedRef.current = false;
            resetSessionScrollToLatest(scrollKey);
            setActivityFollowLatestPending(true);
            requestFollowLatest(sessionId);
          } else if (isNearBottomRef.current) {
            pinnedOnActivityRestoreRef.current = true;
            pinToBottomRef.current(true);
          } else if (snap && !snap.isNearBottom) {
            activityTailValidationPendingRef.current = !entryTailReady && !focusMessageClientId;
            restoreSnapshotRef.current = snap;
            restoringRef.current = true;
            restoreCancelledRef.current = false;
            restoreLoadRef.current = 'idle';
            if (applyRestoreRef.current()) {
              restoringRef.current = false;
              restoreLoadRef.current = 'settled';
            }
          }
        }
        reconcileMessageViewport();
      }
    }
  }, [scrollKey, sessionId, reconcileMessageViewport]);
  useLayoutEffect(() => () => {
    activityDeactivatedRef.current = true;
  }, []);

  useLayoutEffect(() => {
    if (!entryTailReady || !activityTailValidationPendingRef.current) return;
    activityTailValidationPendingRef.current = false;
    if (!sessionId || !scrollKey || focusMessageClientId) return;
    const snap = readSessionScroll(scrollKey);
    if (shouldRestoreSessionScrollSnapshot(snap ?? undefined, readingTailRef.current)) return;
    resetSessionScrollToLatest(scrollKey);
    setActivityFollowLatestPending(true);
    requestFollowLatest(sessionId);
  }, [entryTailReady, focusMessageClientId, scrollKey, sessionId]);

  useLayoutEffect(() => {
    return () => {
      if (saveRafRef.current !== null) {
        cancelAnimationFrame(saveRafRef.current);
        saveRafRef.current = null;
      }
      if (readFollowLatestRequestKey(sessionId) !== prevFollowLatestRequestKeyRef.current) {
        return;
      }
      if (scrollKey && turnTopAnchoredKeyRef.current !== null && turnTopAnchoredWhileCollapsedRef.current) {
        resetSessionScrollToLatest(scrollKey);
        return;
      }
      saveScrollSnapshot(true);
    };
  }, [saveScrollSnapshot, scrollKey, sessionId]);
  useLayoutEffect(() => {
    if (!import.meta.env.DEV) return;
    if (!perfFirstPaintLoggedRef.current && visibleRenderItems.length > 0) {
      perfFirstPaintLoggedRef.current = true;
      perfLog.debug(
        `stream:first-paint sid=${sessionId ?? 'null'} totalMsgs=${messages.length} totalItems=${allRenderItems.length} renderedItems=${visibleRenderItems.length} elapsed=${Math.round(performance.now() - perfMountTimeRef.current)}ms`,
      );
    }
  }, [allRenderItems, visibleRenderItems, sessionId, messages.length]);

  const {
    viewportAttemptsRef: autoLoadAttemptCountRef,
    navRailRoundsRef: navRailBackfillRoundsRef,
    runAutomaticLoad,
  } = useAutomaticHistoryLoadBudget(
    sessionId,
    MAX_AUTO_LOAD_ATTEMPTS,
    NAV_RAIL_BACKFILL_MAX_ROUNDS,
    {
      historyLoaded,
      messageCount: messages.length,
      firstMessageClientId: messages[0]?.clientId ?? null,
    },
  );
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (visibleRenderItems.length === 0) return;
    if (windowAtTop && !hasMoreMessages && (firstVisibleItemKey === null || windowCoversEnd)) return;

    let cancelObserver: (() => void) | undefined;
    const frame = requestAnimationFrame(() => {
      cancelObserver = runWhenViewportHasHeight(el, () => {
        const action = decideAutoFillAction({
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          windowAtTop,
          hasMoreMessages: hasMoreMessages ?? false,
          isLoadingMore: isLoadingMore ?? false,
          attemptCount: autoLoadAttemptCountRef.current,
        });

        switch (action) {
          case 'expand-window': {
            prevScrollHeightRef.current = el.scrollHeight;
            prevScrollTopAtLoadRef.current = el.scrollTop;
            expandWindow();
            return;
          }
          case 'load-from-db': {
            if (!onLoadMore) return;
            autoLoadAttemptCountRef.current += 1;
            prevScrollHeightRef.current = el.scrollHeight;
            prevScrollTopAtLoadRef.current = el.scrollTop;
            void runAutomaticLoad(onLoadMore);
            return;
          }
          case 'none':
            if (
              firstVisibleItemKey !== null &&
              !windowCoversEnd &&
              Math.abs(el.scrollHeight - el.clientHeight) <= NO_SCROLL_TOLERANCE_PX
            ) {
              setAnchoredForwardItems((prev) => prev + RENDER_WINDOW_GROWTH_ITEMS);
            }
            return;
        }
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelObserver?.();
    };
  }, [
    visibleRenderItems.length,
    bottomPadding,
    hasMoreMessages,
    isLoadingMore,
    onLoadMore,
    runAutomaticLoad,
    sessionId,
    windowAtTop,
    expandWindow,
    windowCoversEnd,
    firstVisibleItemKey,
  ]);

  const [isNearBottom, setIsNearBottom] = useState<boolean>(() => isNearBottomRef.current);
  const [unreadKeys, setUnreadKeys] = useState<ReadonlySet<string>>(NO_UNREAD_KEYS);
  const unreadCount = unreadKeys.size;
  useEffect(() => {
    if (section || !onBotReadThrough || !historyLoaded || !isNearBottom || isSessionStreaming) return;
    const acknowledge = () => {
      if (restoringRef.current || document.visibilityState !== 'visible' || !document.hasFocus() || !isNearBottomRef.current) return;
      const at = latestSettledAssistantMs(unfoldedRenderItems);
      const saved = latestSettledAssistant(unfoldedRenderItems, 'saved');
      if (at > 0) onBotReadThrough(at, saved.at, latestSettledAssistantMs(unfoldedRenderItems, 'finished'), saved.message);
    };
    const frame = requestAnimationFrame(acknowledge);
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [section, onBotReadThrough, historyLoaded, isNearBottom, isSessionStreaming, unfoldedRenderItems]);
  const shownSilentTurns = silentTurnProjection?.shownTurnIds;
  const heldSilentTurns = silentTurnProjection?.heldTurns;
  useEffect(() => {
    if (!shownSilentTurns || !heldSilentTurns) return;
    const settle = () => {
      const hidden = document.visibilityState !== 'visible';
      if (!hidden) silentTurnGate.noteShown(shownSilentTurns);
      if (!heldSilentTurns.length) return;
      const selection = document.getSelection();
      const reading = !isNearBottomRef.current || restoringRef.current || focusJumpRef.current !== null
        || Boolean(selection && !selection.isCollapsed && itemsRef.current?.contains(selection.anchorNode));
      if (reading) return;
      const ready = heldSilentTurns.filter((turn) => !silentTurnIsOpened(turn));
      if (!ready.length) return;
      silentTurnGate.release(ready.map((turn) => turn.turnId), !hidden);
      setSilentTurnRelease((version) => version + 1);
    };
    settle();
    document.addEventListener('visibilitychange', settle);
    if (!heldSilentTurns.length) return () => document.removeEventListener('visibilitychange', settle);
    let timer: number | undefined;
    const recheck = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, SILENT_TURN_RECHECK_MS);
    };
    document.addEventListener('selectionchange', recheck);
    const unsubscribe = subscribeExpandedBlocks(recheck);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('selectionchange', recheck);
      document.removeEventListener('visibilitychange', settle);
    };
  }, [shownSilentTurns, heldSilentTurns, silentTurnGate, isNearBottom]);
  const prevMessageIdsRef = useRef<Set<string>>(new Set());

  const unpinAutoFollowForUserUpIntent = useCallback(() => {
    restoringRef.current = false;
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    if (!isNearBottomRef.current) return;
    bumpSendFollowCancelGeneration(sessionId);
    isNearBottomRef.current = false;
    setIsNearBottom(false);
  }, [sessionId]);

  const pinAutoFollowForUserDownIntent = useCallback(() => {
    restoringRef.current = false;
    if (!windowCoversEndRef.current) return;
    if (sectionRef.current) return;
    if (contentRef.current?.style.minHeight) {
      contentRef.current.style.minHeight = '';
      if (scrollRef.current) prevScrollTopRef.current = scrollRef.current.scrollTop;
    }
    if (isNearBottomRef.current) return;
    if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof latestTurnReplyKeyRef !== 'undefined') {
      explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
    }
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnreadKeys(NO_UNREAD_KEYS);
    setFirstVisibleItemKey(null);
  }, []);

  const scrollbarDragStartTopRef = useRef<number | null>(null);
  const endScrollbarDrag = useCallback(() => {
    if (scrollbarDragStartTopRef.current == null) return;
    scrollbarDragStartTopRef.current = null;
    if (isNearBottomRef.current) pinToBottomRef.current();
  }, []);

  const { visible: showJumpDown, onScroll: updateJumpDown } = useJumpToBottomVisibility();

  const chipJumpInProgressRef = useRef<boolean>(false);
  const chipJumpGenerationRef = useRef<number | null>(null);
  const chipJumpTargetRef = useRef<ChipJumpTarget | null>(null);
  const chipJumpClearTimerRef = useRef<number | null>(null);
  const userHistoryTouchStartYRef = useRef<number | null>(null);
  const userIntentLoadInFlightRef = useRef<boolean>(false);
  const finishChipJump = useCallback(
    (
      generation: number,
      {
        consumeDeferredDelete = false,
        refreshAnchor = false,
      }: { consumeDeferredDelete?: boolean; refreshAnchor?: boolean } = {},
    ): boolean | null => {
      if (chipJumpGenerationRef.current !== generation) return null;
      chipJumpGenerationRef.current = null;
      if (chipJumpTargetRef.current?.generation === generation) {
        chipJumpTargetRef.current = null;
      }
      chipJumpInProgressRef.current = false;
      if (chipJumpClearTimerRef.current !== null) {
        window.clearTimeout(chipJumpClearTimerRef.current);
        chipJumpClearTimerRef.current = null;
      }
      const replayingDelete = finishProgrammaticScroll(generation, { consumeDeferredDelete });
      if (refreshAnchor && replayingDelete === false) refreshViewportAnchor();
      return replayingDelete;
    },
    [finishProgrammaticScroll, refreshViewportAnchor],
  );
  const clearChipJumpSuppression = useCallback(() => {
    if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    followingRef.current?.cancelAlignment();
    restoringRef.current = false;
    suppressHeightCompensationUntilRef.current = 0;
    disclosureAnchorRef.current = null;
    if (
      deferredDeleteCompensationRef.current ||
      chipJumpGenerationRef.current !== null ||
      focusJumpRef.current
    ) {
      unpinAutoFollowForUserUpIntent();
    }
    const generation = chipJumpGenerationRef.current;
    if (generation !== null) {
      finishChipJump(generation);
      const root = scrollRef.current;
      if (root) root.scrollTo({ top: root.scrollTop, behavior: 'auto' });
      return;
    }
    chipJumpInProgressRef.current = false;
    if (chipJumpClearTimerRef.current !== null) {
      window.clearTimeout(chipJumpClearTimerRef.current);
      chipJumpClearTimerRef.current = null;
    }
    if (focusJumpRef.current) {
      cancelFocusJump();
      return;
    }
    if (programmaticScrollRef.current) {
      finishProgrammaticScroll(programmaticScrollGenerationRef.current);
      const root = scrollRef.current;
      if (root) root.scrollTo({ top: root.scrollTop, behavior: 'auto' });
    }
  }, [cancelFocusJump, finishChipJump, finishProgrammaticScroll, unpinAutoFollowForUserUpIntent]);
  const settleChipJump = useCallback(
    (expectedGeneration?: number) => {
      const generation = expectedGeneration ?? chipJumpGenerationRef.current;
      if (generation === null || chipJumpGenerationRef.current !== generation) return;
      const target = chipJumpTargetRef.current;
      let targetResolved = false;
      const root = scrollRef.current;
      if (root && target?.generation === generation) {
        const selectorAttribute =
          target.selector === 'user-message' ? 'data-user-msg-id' : 'data-message-client-id';
        const element = root.querySelector<HTMLElement>(
          `[${selectorAttribute}="${CSS.escape(target.clientId)}"]`,
        );
        if (element) {
          const correctedScrollTop = resolveChipJumpTargetScrollTop({
            scrollTop: root.scrollTop,
            containerTop: root.getBoundingClientRect().top,
            targetTop: element.getBoundingClientRect().top,
            topOffset: target.topOffset,
          });
          if (Math.abs(correctedScrollTop - root.scrollTop) >= 1)
            root.scrollTop = correctedScrollTop;
          targetResolved = true;
          if (target.alignAfterSettle) {
            followingRef.current?.alignJump({ clientId: target.clientId, place: 'top', offset: target.topOffset });
          }
        }
      }
      if (targetResolved) deferredDeleteCompensationRef.current = false;
      requestAnimationFrame(() => finishChipJump(generation, { refreshAnchor: true }));
    },
    [finishChipJump],
  );
  const beginChipJump = useCallback(
    (target: Omit<ChipJumpTarget, 'generation'>) => {
      restoringRef.current = false;
      if (typeof turnTopAnchoredKeyRef !== 'undefined') {
        turnTopAnchoredKeyRef.current = null;
      }
      if (typeof setIsTurnTopAnchored !== 'undefined') {
        setIsTurnTopAnchored(false);
      }
      if (chipJumpClearTimerRef.current !== null) {
        window.clearTimeout(chipJumpClearTimerRef.current);
      }
      chipJumpInProgressRef.current = true;
      const generation = beginProgrammaticScroll();
      chipJumpGenerationRef.current = generation;
      chipJumpTargetRef.current = { ...target, generation };
      chipJumpClearTimerRef.current = window.setTimeout(() => {
        settleChipJump(generation);
      }, CHIP_JUMP_SAFETY_MS);
    },
    [beginProgrammaticScroll, settleChipJump],
  );
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const navigateText = (event: Event) => {
      const range = (event as CustomEvent<Range>).detail;
      const element = range?.startContainer?.parentElement?.closest<HTMLElement>('[data-message-client-id]');
      const clientId = element?.dataset.messageClientId;
      if (!element || !clientId || !root.contains(element)) return;
      event.preventDefault();
      cancelFocusJump({ consumeDeferredDelete: true });
      followingRef.current?.cancelJump();
      unpinAutoFollowForUserUpIntent();
      scrollRangeIntoView(range, root);
      const topOffset = Math.min(80, root.clientHeight / 3)
        - (range.getBoundingClientRect().top - element.getBoundingClientRect().top);
      beginChipJump({ clientId, selector: 'message', topOffset });
      root.scrollTop = resolveChipJumpTargetScrollTop({
        scrollTop: root.scrollTop, containerTop: root.getBoundingClientRect().top,
        targetTop: element.getBoundingClientRect().top, topOffset,
      });
      syncMessageViewport();
    };
    root.addEventListener(PAGE_TEXT_NAVIGATION_EVENT, navigateText);
    return () => root.removeEventListener(PAGE_TEXT_NAVIGATION_EVENT, navigateText);
  }, [beginChipJump, cancelFocusJump, syncMessageViewport, unpinAutoFollowForUserUpIntent]);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onScrollEnd = () => {
      settleChipJump();
      if (chipJumpGenerationRef.current !== null || focusJumpRef.current !== null) return;
      if (!programmaticScrollRef.current) return;
      const generation = programmaticScrollGenerationRef.current;
      if (finishProgrammaticScroll(generation) === false) refreshViewportAnchor(true);
    };
    root.addEventListener('scrollend', onScrollEnd);
    return () => root.removeEventListener('scrollend', onScrollEnd);
  }, [finishProgrammaticScroll, refreshViewportAnchor, settleChipJump]);
  useEffect(() => {
    return () => {
      if (chipJumpClearTimerRef.current !== null) {
        window.clearTimeout(chipJumpClearTimerRef.current);
        chipJumpClearTimerRef.current = null;
      }
      chipJumpGenerationRef.current = null;
      chipJumpTargetRef.current = null;
      chipJumpInProgressRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (isLoadingMore !== true) {
      userIntentLoadInFlightRef.current = false;
    }
  }, [isLoadingMore]);
  const triggerUserIntentFill = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (visibleRenderItems.length === 0) return;
    if (chipJumpInProgressRef.current) return;

    const action = decideUserIntentFillAction({
      scrollTop: el.scrollTop,
      triggerDistancePx: historyPrefetchThreshold(el.clientHeight),
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      windowAtTop,
      hasMoreMessages: hasMoreMessages ?? false,
      isLoadingMore: (isLoadingMore ?? false) || userIntentLoadInFlightRef.current,
    });

    if (action !== 'none') refreshViewportAnchor();

    switch (action) {
      case 'expand-window': {
        prevScrollHeightRef.current = el.scrollHeight;
        prevScrollTopAtLoadRef.current = el.scrollTop;
        expandWindow();
        return;
      }
      case 'load-from-db': {
        if (!onLoadMore) return;
        userIntentLoadInFlightRef.current = true;
        prevScrollHeightRef.current = el.scrollHeight;
        prevScrollTopAtLoadRef.current = el.scrollTop;
        const release = () => {
          userIntentLoadInFlightRef.current = false;
        };
        void onLoadMore().then(release, release);
        return;
      }
      case 'none':
        return;
    }
  }, [
    visibleRenderItems.length,
    windowAtTop,
    hasMoreMessages,
    isLoadingMore,
    onLoadMore,
    expandWindow,
    refreshViewportAnchor,
  ]);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onUserScrollInput = (event: Event) => {
      if (root.clientWidth === 0) return;
      if (event instanceof KeyboardEvent && !shouldHandleNavigationKey(event.key, event.target)) return;
      turnTopAnchoredWhileCollapsedRef.current = false;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      clearChipJumpSuppression();
      if (isUpwardWheelIntent(event)) {
        if (hasNestedScrollableAncestorThatCanScrollUp(root, event.target)) return;
        bookmarkInvalidatedRef.current = false;
        if (
          shouldUnpinOnWheel({
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            scrollHeight: root.scrollHeight,
            clientHeight: root.clientHeight,
          })
        ) {
          unpinAutoFollowForUserUpIntent();
        }
        triggerUserIntentFill();
        return;
      }
      if (event.deltaY > 0) {
        if (hasNestedScrollableAncestorThatCanScrollDown(root, event.target)) return;
        bookmarkInvalidatedRef.current = false;
        const distanceFromBottom = root.scrollHeight - root.scrollTop - root.clientHeight;
        if (
          shouldRepinOnWheel({
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            distanceFromBottom,
          })
        ) {
          pinAutoFollowForUserDownIntent();
        }
        followingRef.current?.loadOnScrollDown();
      }
    };
    const onTouchStart = (event: TouchEvent) => {
      clearChipJumpSuppression();
      userHistoryTouchStartYRef.current = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const startY = userHistoryTouchStartYRef.current;
      const currentY = event.touches[0]?.clientY;
      if (startY == null || currentY == null) return;
      if (currentY - startY > TOUCH_HISTORY_INTENT_THRESHOLD_PX) {
        userHistoryTouchStartYRef.current = currentY;
        if (hasNestedScrollableAncestorThatCanScrollUp(root, event.target)) return;
        bookmarkInvalidatedRef.current = false;
        if (
          shouldUnpinOnUpIntent({
            scrollHeight: root.scrollHeight,
            clientHeight: root.clientHeight,
          })
        ) {
          unpinAutoFollowForUserUpIntent();
        }
        triggerUserIntentFill();
        return;
      }
      if (startY - currentY > TOUCH_HISTORY_INTENT_THRESHOLD_PX) {
        userHistoryTouchStartYRef.current = currentY;
        if (hasNestedScrollableAncestorThatCanScrollDown(root, event.target)) return;
        bookmarkInvalidatedRef.current = false;
        const distanceFromBottom = root.scrollHeight - root.scrollTop - root.clientHeight;
        if (shouldRepinOnDownIntent({ distanceFromBottom })) {
          pinAutoFollowForUserDownIntent();
        }
        followingRef.current?.loadOnScrollDown();
      }
    };
    const onTouchEnd = () => {
      userHistoryTouchStartYRef.current = null;
    };
    const onMouseDown = (event: MouseEvent) => {
      clearChipJumpSuppression();
      if (
        isVerticalScrollbarPress({
          targetIsRoot: event.target === root,
          offsetX: event.offsetX,
          clientWidth: root.clientWidth,
        })
      ) {
        scrollbarDragStartTopRef.current = root.scrollTop;
      }
    };
    const onMouseMove = () => {
      const startTop = scrollbarDragStartTopRef.current;
      if (startTop == null) return;
      if (
        shouldUnpinOnScrollbarDrag({
          pointerDown: true,
          scrollDelta: root.scrollTop - startTop,
          directionDeadZonePx: SCROLL_DIRECTION_DEAD_ZONE_PX,
        }) &&
        shouldUnpinOnUpIntent({ scrollHeight: root.scrollHeight, clientHeight: root.clientHeight })
      ) {
        unpinAutoFollowForUserUpIntent();
      }
    };
    const onMouseUp = () => {
      endScrollbarDrag();
    };
    const onPointerCancel = () => {
      endScrollbarDrag();
    };
    const onWindowBlur = () => {
      endScrollbarDrag();
    };
    const onVisibilityChange = () => {
      if (document.hidden) endScrollbarDrag();
    };
    root.addEventListener('wheel', onUserScrollInput, { passive: true });
    root.addEventListener('touchmove', onUserScrollInput, { passive: true });
    root.addEventListener('keydown', onUserScrollInput);
    root.addEventListener('wheel', onWheel, { passive: true });
    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchmove', onTouchMove, { passive: true });
    root.addEventListener('touchend', onTouchEnd, { passive: true });
    root.addEventListener('touchcancel', onTouchEnd, { passive: true });
    root.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      root.removeEventListener('wheel', onUserScrollInput);
      root.removeEventListener('touchmove', onUserScrollInput);
      root.removeEventListener('keydown', onUserScrollInput);
      root.removeEventListener('wheel', onWheel);
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchmove', onTouchMove);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', onTouchEnd);
      root.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [
    clearChipJumpSuppression,
    endScrollbarDrag,
    pinAutoFollowForUserDownIntent,
    triggerUserIntentFill,
    unpinAutoFollowForUserUpIntent,
  ]);
  useEffect(() => {
    const onHistoryNavigationKey = (event: KeyboardEvent) => {
      if (!ownsHardwareScrollActions) return;
      if (event.defaultPrevented) return;
      if (event.key === 'Tab') {
        clearChipJumpSuppression();
        return;
      }
      if (event.key === 'End') {
        const root = scrollRef.current;
        if (root && event.target instanceof Node && root.contains(event.target)
          && !editableTargetConsumesKey(event.target, event.key) && contentRef.current?.style.minHeight
          && shouldRepinOnDownIntent({ distanceFromBottom: root.scrollHeight - root.scrollTop - root.clientHeight })) {
          clearChipJumpSuppression();
          pinAutoFollowForUserDownIntent();
        }
        return;
      }
      if (FOLLOWING_NAVIGATION_KEYS.has(event.key)) {
        if (editableTargetConsumesKey(event.target, event.key)) return;
        followingRef.current?.loadOnScrollDown();
        return;
      }
      if (!HISTORY_NAVIGATION_KEYS.has(event.key)) return;
      if (editableTargetConsumesKey(event.target, event.key)) return;
      bookmarkInvalidatedRef.current = false;
      clearChipJumpSuppression();
      const el = scrollRef.current;
      if (
        el &&
        shouldUnpinOnUpIntent({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })
      ) {
        unpinAutoFollowForUserUpIntent();
      }
      triggerUserIntentFill();
    };
    window.addEventListener('keydown', onHistoryNavigationKey);
    return () => {
      window.removeEventListener('keydown', onHistoryNavigationKey);
    };
  }, [
    clearChipJumpSuppression,
    ownsHardwareScrollActions,
    pinAutoFollowForUserDownIntent,
    triggerUserIntentFill,
    unpinAutoFollowForUserUpIntent,
  ]);
  useNavigationKeyListener(clearChipJumpSuppression, ownsHardwareScrollActions);

  const runViewportProgrammaticScroll = useCallback((write: () => void) => {
    if (programmaticScrollRef.current) {
      write();
      return;
    }
    const generation = beginProgrammaticScroll();
    write();
    requestAnimationFrame(() => {
      if (finishProgrammaticScroll(generation) === false && !isNearBottomRef.current) {
        refreshViewportAnchor();
      }
    });
  }, [beginProgrammaticScroll, finishProgrammaticScroll, refreshViewportAnchor]);

  const holdRenderWindow = useCallback(() => {
    const items = visibleRenderItemsRef.current;
    const first = items[0]?.key;
    if (!first) return;
    setFirstVisibleItemKey(first);
    setAnchoredForwardItems(items.length + RENDER_WINDOW_GROWTH_ITEMS);
  }, []);
  const following = useFollowingMessages({
    section,
    scrollRef,
    renderedItems: visibleRenderItems,
    windowCoversEnd:
      firstVisibleItemKey === null ||
      allRenderItems.length === 0 ||
      visibleStartIdx + visibleRenderItems.length >= allRenderItems.length,
    load: onLoadFollowingMessages,
    findTarget: queryFocusElement,
    syncViewport: syncMessageViewport,
    writeScrollTop: (root, top) => {
      suppressScrollbarActivation(root);
      runViewportProgrammaticScroll(() => {
        root.scrollTop = top;
        syncMessageViewport();
      });
    },
    growWindow: () => setAnchoredForwardItems((count) => count + RENDER_WINDOW_GROWTH_ITEMS),
    holdWindow: holdRenderWindow,
    beforeExit: () => {
      holdRenderWindow();
      const snapshot = refreshViewportAnchor();
      pendingReanchorScrollRef.current = snapshot;
      isNearBottomRef.current = false;
      setIsNearBottom(false);
    },
  });
  followingRef.current = following;

  const pinToBottom = useCallback((fromLayout = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (scrollbarDragStartTopRef.current != null) return;

    const span = latestTurnReplySpanRef.current;
    const latestReplyKey = span?.startKey ?? latestTurnReplyKeyRef.current;
    const allowTopAnchor =
      Boolean(latestReplyKey) &&
      explicitBottomOverrideKeyRef.current !== latestReplyKey &&
      el.clientHeight > 0;
    let anchorTopInContent: number | null = null;
    let replyHeightPx: number | null = null;
    let resolvedAnchorKey: string | null = span?.startKey ?? null;
    if (allowTopAnchor && itemsRef.current && span) {
      const startEl = findRenderItemElement(itemsRef.current, span.startKey);
      if (startEl) {
        const startRect = startEl.getBoundingClientRect();
        if (startRect.height > 0) {
          const endEl =
            span.endKey !== span.startKey
              ? findRenderItemElement(itemsRef.current, span.endKey)
              : null;
          const endRect = endEl ? endEl.getBoundingClientRect() : null;
          const containerTop = el.getBoundingClientRect().top;
          const replyBottom =
            endRect && endRect.height > 0
              ? Math.max(startRect.bottom, endRect.bottom)
              : startRect.bottom;
          const readableViewportHeight = Math.max(
            0,
            el.clientHeight - Math.max(0, bottomPaddingRef.current || 0),
          );
          const questionEl = span.questionKey
            ? findRenderItemElement(itemsRef.current, span.questionKey)
            : null;
          const questionRect = questionEl ? questionEl.getBoundingClientRect() : null;
          const leadHeightPx =
            questionRect && questionRect.height > 0
              ? startRect.top - questionRect.top
              : -1;
          const useQuestionAnchor =
            questionRect !== null &&
            questionRect.height > 0 &&
            shouldAnchorTurnToQuestion({
              leadHeightPx,
              readableViewportHeightPx: readableViewportHeight,
            });
          const anchorRect = useQuestionAnchor ? questionRect : startRect;
          resolvedAnchorKey =
            useQuestionAnchor && span.questionKey ? span.questionKey : span.startKey;
          replyHeightPx = Math.max(anchorRect.height, replyBottom - anchorRect.top);
          anchorTopInContent = anchorRect.top - containerTop + el.scrollTop;
        }
      }
    }
    const pinned = computePinnedScrollTop({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      anchorTopInContent,
      replyHeightPx,
      bottomOverlayPx: bottomPaddingRef.current,
      allowTopAnchor,
    });

    if (pinned.anchoredAtTop) {
      if (typeof turnTopAnchoredKeyRef !== 'undefined') {
        turnTopAnchoredKeyRef.current = latestReplyKey;
      }
      if (typeof turnTopAnchoredTargetKeyRef !== 'undefined') {
        turnTopAnchoredTargetKeyRef.current = resolvedAnchorKey;
      }
      turnTopAnchoredWhileCollapsedRef.current = el.clientWidth === 0;
      const generation = beginProgrammaticScroll();
      suppressScrollbarActivation(el);
      el.scrollTop = pinned.scrollTop;
      isNearBottomRef.current = false;
      setIsNearBottom(false);
      if (typeof setIsTurnTopAnchored !== 'undefined') {
        setIsTurnTopAnchored(true);
      }
      if (fromLayout) reconcileMessageViewport();
      else syncMessageViewport();
      const applyAnchoredReplyTopSnapshot = () => {
        if (!resolvedAnchorKey || !itemsRef.current) {
          refreshViewportAnchor();
          return;
        }
        const startTarget = findRenderItemElement(itemsRef.current, resolvedAnchorKey);
        if (!startTarget || !el) {
          refreshViewportAnchor();
          return;
        }
        const startTargetRect = startTarget.getBoundingClientRect();
        const containerRect = el.getBoundingClientRect();
        const rootCId = readViewportChildAnchorClientId(startTarget);
        lastViewportTopRef.current = {
          viewportTopKey: resolvedAnchorKey,
          offset: containerRect.top - startTargetRect.top,
          ...(rootCId ? { messageClientId: rootCId, messageOffset: containerRect.top - startTargetRect.top } : {}),
        };
      };
      applyAnchoredReplyTopSnapshot();
      requestAnimationFrame(() => {
        if (finishProgrammaticScroll(generation) === false && !isNearBottomRef.current) {
          if (turnTopAnchoredKeyRef.current !== null && span) {
            applyAnchoredReplyTopSnapshot();
          } else {
            refreshViewportAnchor();
          }
        }
      });
      return;
    }

    const wasTurnTopAnchored =
      typeof turnTopAnchoredKeyRef !== 'undefined' && turnTopAnchoredKeyRef.current !== null;
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof turnTopAnchoredTargetKeyRef !== 'undefined') {
      turnTopAnchoredTargetKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    if (wasTurnTopAnchored) {
      isNearBottomRef.current = true;
      setIsNearBottom(true);
    }
    const generation = beginProgrammaticScroll();
    suppressScrollbarActivation(el);
    if (messageViewportRef.current) {
      messageViewportRef.current.writeOwnedScrollTop(el.scrollHeight);
    } else {
      el.scrollTop = el.scrollHeight;
    }
    if (fromLayout) reconcileMessageViewport();
    else syncMessageViewport();
    requestAnimationFrame(() => {
      if (finishProgrammaticScroll(generation) === false && !isNearBottomRef.current) {
        refreshViewportAnchor();
      }
    });
  }, [beginProgrammaticScroll, finishProgrammaticScroll, refreshViewportAnchor, reconcileMessageViewport, syncMessageViewport]);
  pinToBottomRef.current = pinToBottom;

  useLayoutEffect(() => {
    if (
      turnTopAnchoredKeyRef.current !== null &&
      (latestTurnReplyKey !== turnTopAnchoredKeyRef.current || hasTerminalError)
    ) {
      if (hasTerminalError) {
        explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
      }
      turnTopAnchoredKeyRef.current = null;
      setIsTurnTopAnchored(false);
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      pinToBottom(true);
    }
  }, [hasTerminalError, latestTurnReplyKey, pinToBottom]);
  const applyFollowLatest = useCallback(() => {
    followingRef.current?.cancelJump();
    if (section) void onResumeTimeline?.();
    explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    cancelFocusJump({ consumeDeferredDelete: true });
    if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    const chipJumpGeneration = chipJumpGenerationRef.current;
    if (chipJumpGeneration !== null) {
      finishChipJump(chipJumpGeneration, { consumeDeferredDelete: true });
    }
    setHighlightMessageClientId(null);
    lastAppliedFocusRef.current = focusMessageClientId
      ? `${focusMessageRequestId ?? 0}:${focusMessageClientId}`
      : null;
    lastMissingFocusRef.current = null;
    restoreCancelledRef.current = true;
    setFirstVisibleItemKey(null);
    restoringRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    setUnreadKeys(NO_UNREAD_KEYS);
    if (contentRef.current) contentRef.current.style.minHeight = '';
    pinToBottom(true);
  }, [
    cancelFocusJump,
    finishChipJump,
    focusMessageClientId,
    focusMessageRequestId,
    followLatestRequestKey,
    section,
    onResumeTimeline,
    pinToBottom,
  ]);
  useLayoutEffect(() => {
    if (prevFollowLatestRequestKeyRef.current === followLatestRequestKey && !activityFollowLatestPending) return;
    prevFollowLatestRequestKeyRef.current = followLatestRequestKey;
    if (activityFollowLatestPending) setActivityFollowLatestPending(false);
    applyFollowLatest();
  }, [activityFollowLatestPending, applyFollowLatest, followLatestRequestKey]);

  const scrollToBottomSmooth = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof latestTurnReplyKeyRef !== 'undefined') {
      explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
    }
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    if (contentRef.current) contentRef.current.style.minHeight = '';
    restoringRef.current = false;
    cancelFocusJump({ consumeDeferredDelete: true });
    if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    followingRef.current?.cancelJump();
    const chipJumpGeneration = chipJumpGenerationRef.current;
    if (chipJumpGeneration !== null) {
      finishChipJump(chipJumpGeneration, { consumeDeferredDelete: true });
    }
    setUnreadKeys(NO_UNREAD_KEYS);
    setIsNearBottom(true);
    isNearBottomRef.current = true;
    const generation = beginProgrammaticScroll();
    flushSync(() => setFirstVisibleItemKey(null));
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    syncMessageViewport();
    window.setTimeout(() => {
      if (finishProgrammaticScroll(generation) === false) refreshViewportAnchor();
    }, CHIP_JUMP_SAFETY_MS);
  }, [
    beginProgrammaticScroll,
    cancelFocusJump,
    finishChipJump,
    finishProgrammaticScroll,
    refreshViewportAnchor,
    syncMessageViewport,
  ]);

  const joystickScrollRef = useRef<{ direction: 'up' | 'down'; intensity: number } | null>(null);
  const joystickScrollFrameRef = useRef<number | null>(null);
  const stopJoystickScroll = useCallback(() => {
    joystickScrollRef.current = null;
    if (joystickScrollFrameRef.current !== null) {
      cancelAnimationFrame(joystickScrollFrameRef.current);
      joystickScrollFrameRef.current = null;
    }
  }, []);
  useEffect(() => stopJoystickScroll, [stopJoystickScroll]);

  useEffect(() => {
    if (!ownsHardwareScrollActions) stopJoystickScroll();
    const canScrollInDirection = (el: HTMLElement, direction: 'up' | 'down'): boolean => (
      direction === 'up'
        ? el.scrollTop > 0
        : el.scrollHeight - el.clientHeight - el.scrollTop > 0
    );
    return subscribeWorkLouderCodexAction((action) => {
      if (action.type === 'scroll-stop') {
        stopJoystickScroll();
        return ownsHardwareScrollActions;
      }
      if (!ownsHardwareScrollActions) return false;
      if (action.type === 'scroll') {
        clearChipJumpSuppression();
        joystickScrollRef.current = { direction: action.direction, intensity: action.intensity };
        if (joystickScrollFrameRef.current !== null) return true;
        let lastAt = performance.now();
        const step = (now: number): void => {
          joystickScrollFrameRef.current = null;
          const active = joystickScrollRef.current;
          const el = scrollRef.current;
          if (!active || !el) return;
          const delta = joystickScrollDelta(active.intensity, now - lastAt);
          lastAt = now;
          const prevTop = el.scrollTop;
          const canMove = delta > 0 && canScrollInDirection(el, active.direction);
          if (active.direction === 'up') {
            unpinAutoFollowForUserUpIntent();
            el.scrollTop -= delta;
          } else {
            el.scrollTop += delta;
          }
          if (canMove && el.scrollTop !== prevTop && sessionId) {
            cancelPendingHistorySearch(sessionId);
          }
          syncMessageViewport();
          joystickScrollFrameRef.current = requestAnimationFrame(step);
        };
        joystickScrollFrameRef.current = requestAnimationFrame(step);
        return true;
      }
      if (action.type !== 'command') return false;
      if (action.commandId === 'conversation.scrollBottom') {
        const el = scrollRef.current;
        if (el && canScrollInDirection(el, 'down') && sessionId) {
          cancelPendingHistorySearch(sessionId);
        }
        scrollToBottomSmooth();
        return true;
      }
      if (
        action.commandId !== 'conversation.scrollUp' &&
        action.commandId !== 'conversation.scrollDown'
      ) {
        return false;
      }
      const el = scrollRef.current;
      if (!el) return false;
      const direction = action.commandId === 'conversation.scrollUp' ? -1 : 1;
      clearChipJumpSuppression();
      if (direction < 0) unpinAutoFollowForUserUpIntent();
      if (canScrollInDirection(el, direction < 0 ? 'up' : 'down') && sessionId) {
        cancelPendingHistorySearch(sessionId);
      }
      el.scrollBy({
        top: direction * Math.max(160, el.clientHeight * 0.7),
        behavior: 'smooth',
      });
      return true;
    });
  }, [
    clearChipJumpSuppression,
    ownsHardwareScrollActions,
    scrollToBottomSmooth,
    sessionId,
    stopJoystickScroll,
    unpinAutoFollowForUserUpIntent,
    syncMessageViewport,
  ]);

  const initialUnreadSeededRef = useRef(false);
  const unreadBaselineFromSectionRef = useRef(false);

  useEffect(() => {
    const prev = prevMessageIdsRef.current;
    const currentIds = new Set<string>();
    for (const m of rawMetadataMessages) currentIds.add(m.clientId);

    const fromSection = unreadBaselineFromSectionRef.current;
    unreadBaselineFromSectionRef.current = Boolean(section);
    if (!initialUnreadSeededRef.current || section || fromSection) {
      initialUnreadSeededRef.current = true;
      prevMessageIdsRef.current = currentIds;
      return;
    }

    const { keys: addedKeys, supersedes } = collectUnreadKeys({
      prevIds: prev,
      messages: rawMetadataMessages,
      nearBottom: isNearBottomRef.current,
      isLocalUserSend,
    });
    if (addedKeys.length > 0) {
      setUnreadKeys((keys) => {
        const next = new Set(keys);
        for (const key of supersedes) next.delete(key);
        for (const key of addedKeys) next.add(key);
        return next.size === keys.size && addedKeys.every((key) => keys.has(key)) ? keys : next;
      });
    }
    prevMessageIdsRef.current = currentIds;
  }, [rawMetadataMessages, isLocalUserSend, section]);

  const lastKnownUserRenderMetaRef = useRef<RenderItem[] | null>(null);
  useLayoutEffect(() => {
    const tailUserMessageId = selectTailUserMessageId({
      windowCoversEnd,
      visibleItems: visibleRenderItems,
      allItems: allRenderItems,
      userMessageId: (item) =>
        item?.type === 'message' && item.message.role === 'user' ? item.message.clientId : null,
    });
    const lastUserMsg =
      tailUserMessageId === null
        ? null
        : findLastMatching(allRenderItems, (item) =>
            item.type === 'message' && item.message.clientId === tailUserMessageId
              ? item.message
              : null,
          );

    const sentFromThisRenderer = lastUserMsg
      ? isLocalUserSend
        ? isLocalUserSend(lastUserMsg.clientId) === true
        : true
      : false;
    const userMessageObservation = resolveLastUserMessageObservation({
      restoring: restoringRef.current,
      tailUserMessageId,
      previousTailUserMessageId: lastUserMsgIdRef.current,
      knownUserMessageIds: knownUserMessageIdsRef.current,
    });
    if (lastKnownUserRenderMetaRef.current !== renderMetadataItems) {
      lastKnownUserRenderMetaRef.current = renderMetadataItems;
      for (const id of collectKnownUserMessageIds(renderMetadataItems, (item) =>
        item.type === 'message' && item.message.role === 'user' ? item.message.clientId : null,
      )) {
        knownUserMessageIdsRef.current.add(id);
      }
    }
    lastUserMsgIdRef.current = userMessageObservation.baselineUserMessageId;
    const decision = resolveRenderPinDecision({
      restoring: restoringRef.current,
      newUserSend: false,
      sentFromThisRenderer,
      nearBottom: isNearBottomRef.current,
    });
    const windowHandoff = resolveSendWindowHandoff({
      isNewUserSend: false,
      sentFromThisRenderer,
      hasWindowAnchor: firstVisibleItemKey !== null,
      windowCoversEnd,
    });
    if (windowHandoff.clearWindowAnchor) {
      setFirstVisibleItemKey(null);
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      setUnreadKeys(NO_UNREAD_KEYS);
    }

    if (userMessageObservation.isNewUserSend && lastUserMsg) {
      lastUserMsgIdRef.current = lastUserMsg.clientId;
    }
    if (decision.clearRestoring) {
      restoringRef.current = false;
      isNearBottomRef.current = true;
    }
    if (pinnedOnActivityRestoreRef.current) {
      pinnedOnActivityRestoreRef.current = false;
    } else if (decision.pinToBottom && !windowHandoff.deferPinToNextRender) {
      pinToBottom(true);
    }

    const el = scrollRef.current;
    if (el) prevScrollTopRef.current = el.scrollTop;
  }, [
    visibleRenderItems,
    bottomPadding,
    pinToBottom,
    firstVisibleItemKey,
    windowCoversEnd,
    allRenderItems,
    renderMetadataItems,
  ]);

  useLayoutEffect(() => {
    if (!restoringRef.current) return;
    applyRestore();
  }, [visibleRenderItems, applyRestore]);

  const suppressHeightCompensationUntilRef = useRef(0);
  const disclosureAnchorRef = useRef<{ element: Element; offset: number } | null>(null);
  const compensateMessageHeight = useCallback(() => {
    if (
      !canCompensateMessageHeight({
        restoring: restoringRef.current,
        nearBottom: isNearBottomRef.current,
        programmatic: programmaticScrollRef.current,
        loadingMore: isLoadingMore === true,
        pendingPrepend: prevScrollHeightRef.current > 0,
        pendingUserScroll: saveRafRef.current !== null,
        dragging: scrollbarDragStartTopRef.current !== null,
        expanding: performance.now() < suppressHeightCompensationUntilRef.current,
      })
    )
      return;
    const snapshot = lastViewportTopRef.current;
    if (!snapshot) {
      refreshViewportAnchor();
      return;
    }
    if (!visibleRenderItemsRef.current.some((item) => item.key === snapshot.viewportTopKey)) return;
    const messageClientId = snapshot.messageClientId;
    if (
      messageClientId !== undefined &&
      !allRenderItemsRef.current.some((item) => renderItemContainsClientId(item, messageClientId))
    )
      return;
    restoreViewportSnapshot(snapshot);
  }, [isLoadingMore, refreshViewportAnchor, restoreViewportSnapshot]);

  const reevaluateActiveQuestionAnchor = useCallback((): boolean => {
    if (
      turnTopAnchoredKeyRef.current === null ||
      isNearBottomRef.current ||
      restoringRef.current ||
      scrollbarDragStartTopRef.current !== null ||
      performance.now() < suppressHeightCompensationUntilRef.current
    ) {
      return false;
    }
    const el = scrollRef.current;
    if (el && el.clientWidth > 0 && turnTopAnchoredWhileCollapsedRef.current) {
      pinToBottom(true);
      return true;
    }
    const span = latestTurnReplySpanRef.current;
    if (!el || !itemsRef.current || !span?.questionKey) return false;
    if (turnTopAnchoredTargetKeyRef.current !== span.questionKey) return false;
    const questionEl = findRenderItemElement(itemsRef.current, span.questionKey);
    const startEl = findRenderItemElement(itemsRef.current, span.startKey);
    if (!questionEl || !startEl) return false;
    const questionRect = questionEl.getBoundingClientRect();
    const startRect = startEl.getBoundingClientRect();
    if (questionRect.height <= 0 || startRect.height <= 0) return false;
    const readableViewportHeight = Math.max(
      0,
      el.clientHeight - Math.max(0, bottomPaddingRef.current || 0),
    );
    if (
      !shouldAnchorTurnToQuestion({
        leadHeightPx: startRect.top - questionRect.top,
        readableViewportHeightPx: readableViewportHeight,
      })
    ) {
      pinToBottom(true);
      return true;
    }
    return false;
  }, [pinToBottom]);

  useLayoutEffect(() => {
    reevaluateActiveQuestionAnchor();
  }, [bottomPadding, reevaluateActiveQuestionAnchor]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      reevaluateActiveQuestionAnchor();
    });
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    if (itemsRef.current) observer.observe(itemsRef.current);
    return () => observer.disconnect();
  }, [reevaluateActiveQuestionAnchor]);

  useLayoutEffect(() => {
    compensateMessageHeight();
  }, [visibleRenderItems, bottomPadding, compensateMessageHeight]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const onCardExpandToggle = (event: Event, preserveHeader = true) => {
      suppressHeightCompensationUntilRef.current = performance.now() + CARD_EXPAND_PIN_SUPPRESS_MS;
      restoringRef.current = false;
      if (typeof turnTopAnchoredKeyRef !== 'undefined' && turnTopAnchoredKeyRef.current !== null) {
        turnTopAnchoredKeyRef.current = null;
        if (typeof setIsTurnTopAnchored !== 'undefined') {
          setIsTurnTopAnchored(false);
        }
      }
      const target = preserveHeader && event.target instanceof Element ? event.target : null;
      const header = target?.closest('button') ?? (event.type === CARD_EXPAND_TOGGLE_EVENT &&
        target?.matches('.msg-markdown :is(p, li, tr, pre, h1, h2, h3, h4, h5, h6)') ? target : null);
      const container = scrollRef.current;
      if (header && container) {
        unpinAutoFollowForUserUpIntent();
        content.style.minHeight = `${container.scrollTop + container.clientHeight}px`;
      }
      disclosureAnchorRef.current =
        header && container
          ? {
              element: header,
              offset: container.getBoundingClientRect().top - header.getBoundingClientRect().top,
            }
          : null;
      refreshViewportAnchor();
    };
    const onDisclosureClick = (event: MouseEvent) => {
      const button =
        event.target instanceof Element ? event.target.closest('button[aria-expanded]') : null;
      if (button) {
        onCardExpandToggle(event, button.hasAttribute('data-scroll-disclosure-header'));
      }
    };
    content.addEventListener('click', onDisclosureClick, true);
    content.addEventListener(CARD_EXPAND_TOGGLE_EVENT, onCardExpandToggle);
    let lastPinHeight = -1;
    const ro = new ResizeObserver(() => {
      if (restoringRef.current) {
        applyRestoreRef.current();
        return;
      }
      if (performance.now() < suppressHeightCompensationUntilRef.current) {
        const anchor = disclosureAnchorRef.current;
        const container = scrollRef.current;
        if (container && anchor?.element.isConnected) {
          const delta = viewportAnchorCorrection(
            container.getBoundingClientRect().top,
            anchor.element.getBoundingClientRect().top,
            anchor.offset,
          );
          if (delta !== 0) {
            const generation = beginProgrammaticScroll();
            container.scrollTop += delta;
            requestAnimationFrame(() => finishProgrammaticScroll(generation));
          }
        }
        refreshViewportAnchor();
        return;
      }
      disclosureAnchorRef.current = null;
      if (isNearBottomRef.current) {
        const container = scrollRef.current;
        if (container && container.scrollHeight === lastPinHeight) return;
        if (container) lastPinHeight = container.scrollHeight;
        pinToBottom();
        return;
      }
      lastPinHeight = -1;
      compensateMessageHeight();
      refreshHiddenChildViewportAnchor();
    });
    ro.observe(content);
    if (itemsRef.current) ro.observe(itemsRef.current);
    return () => {
      content.removeEventListener(CARD_EXPAND_TOGGLE_EVENT, onCardExpandToggle);
      content.removeEventListener('click', onDisclosureClick, true);
      ro.disconnect();
    };
  }, [
    pinToBottom,
    refreshViewportAnchor,
    refreshHiddenChildViewportAnchor,
    compensateMessageHeight,
    beginProgrammaticScroll,
    finishProgrammaticScroll,
    unpinAutoFollowForUserUpIntent,
  ]);

  useEffect(() => {
    const items = itemsRef.current;
    if (!items) return;
    const observer = new MutationObserver(() => {
      if (isNearBottomRef.current || restoringRef.current) return;
      compensateMessageHeight();
      refreshHiddenChildViewportAnchor();
    });
    observer.observe(items, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [compensateMessageHeight, refreshHiddenChildViewportAnchor]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || isLoadingMore) return;

    if (prevScrollHeightRef.current > 0) {
      const snapshot = lastViewportTopRef.current;
      if (!isNearBottomRef.current && snapshot && restoreViewportSnapshot(snapshot)) return;
      const newScrollHeight = el.scrollHeight;
      const delta = newScrollHeight - prevScrollHeightRef.current;
      const anchoringApplied = detectScrollAnchoringApplied({
        prevScrollHeight: prevScrollHeightRef.current,
        prevScrollTop: prevScrollTopAtLoadRef.current,
        currentScrollHeight: newScrollHeight,
        currentScrollTop: el.scrollTop,
      });
      if (delta > 0 && !anchoringApplied) {
        const generation = beginProgrammaticScroll();
        el.scrollTop += delta;
        requestAnimationFrame(() => finishProgrammaticScroll(generation));
      }
      prevScrollHeightRef.current = 0;
      prevScrollTopAtLoadRef.current = 0;
    }
  }, [
    visibleRenderItems,
    isLoadingMore,
    beginProgrammaticScroll,
    finishProgrammaticScroll,
    restoreViewportSnapshot,
  ]);

  useLayoutEffect(() => {
    const prevVisibleItems = prevVisibleItemsRef.current;
    const prevAllItems = prevAllItemsRef.current;
    prevVisibleItemsRef.current = visibleRenderItems;
    prevAllItemsRef.current = allRenderItems;

    if (
      consumePendingReanchorForAutoFollow({
        isNearBottom: isNearBottomRef.current,
        clearPendingReanchor: () => {
          pendingReanchorScrollRef.current = null;
        },
      })
    ) {
      return;
    }

    const snapshot = lastViewportTopRef.current;
    const prevSeq = prevAllItems.length > 0 ? prevAllItems : prevVisibleItems;

    const pending = pendingReanchorScrollRef.current;
    if (pending) {
      pendingReanchorScrollRef.current = null;
      restoreViewportSnapshot(pending);
      return;
    }

    const shrank = visibleRenderItems.length < prevVisibleItems.length;
    const snapshotKeyGone =
      snapshot !== null && !visibleRenderItems.some((it) => it.key === snapshot.viewportTopKey);
    const snapshotMessageClientId = snapshot?.messageClientId;
    const snapshotMessageGone =
      snapshotMessageClientId !== undefined &&
      !allRenderItems.some((item) => renderItemContainsClientId(item, snapshotMessageClientId));
    if (!shrank && !snapshotKeyGone && !snapshotMessageGone) return;

    const recoverableMessageClientId = snapshotMessageClientId;
    const recoverableMessageExists =
      recoverableMessageClientId !== undefined &&
      allRenderItems.some((item) => renderItemContainsClientId(item, recoverableMessageClientId));

    const recoveredIdx = snapshot
      ? findRestorableViewportItemIdx(visibleRenderItems, snapshot.viewportTopKey)
      : -1;
    const recoveredKey = recoveredIdx >= 0 ? visibleRenderItems[recoveredIdx]?.key : undefined;
    const windowAnchorLost =
      firstVisibleItemKey !== null &&
      findRestorableViewportItemIdx(allRenderItems, firstVisibleItemKey) < 0;
    if (snapshot && recoveredKey && !snapshotMessageGone) {
      if (recoveredKey !== snapshot.viewportTopKey) {
        const rebased: ViewportTopSnapshot = {
          ...snapshot,
          viewportTopKey: recoveredKey,
          offset: snapshot.offset,
          ...(recoverableMessageExists
            ? {
                messageClientId: recoverableMessageClientId,
                messageOffset: snapshot.messageOffset ?? snapshot.offset,
              }
            : {}),
        };
        lastViewportTopRef.current = rebased;
        if (!windowAnchorLost && !programmaticScrollRef.current && !isLoadingMore) {
          restoreViewportSnapshot(rebased);
        }
      }
      if (!windowAnchorLost && !programmaticScrollRef.current && !isLoadingMore) return;
    }

    if (!sessionId) return;
    if (programmaticScrollRef.current || isLoadingMore) {
      prevVisibleItemsRef.current = prevVisibleItems;
      prevAllItemsRef.current = prevAllItems;
      if (programmaticScrollRef.current) deferredDeleteCompensationRef.current = true;
      return;
    }
    let anchor = snapshot;
    if (restoringRef.current) {
      if (restoreLoadRef.current !== 'settled') return;
      const snap = restoreSnapshotRef.current;
      if (
        !snap?.viewportTopKey ||
        findRestorableViewportItemIdx(visibleRenderItems, snap.viewportTopKey) >= 0
      ) {
        return;
      }
      anchor = { viewportTopKey: snap.viewportTopKey, offset: snap.offset };
      restoringRef.current = false;
    }
    if (!anchor) return;
    const { viewportTopKey: anchorKey, offset: anchorOffset } = anchor;
    const anchorItemStillVisible = visibleRenderItems.some((item) => item.key === anchorKey);
    if (anchor.messageClientId && snapshotMessageGone && anchorItemStillVisible) {
      const survivorMessageId = pickDeleteCompensationAnchorKey(
        collectDeleteAnchorClientIds(prevSeq),
        collectDeleteAnchorClientIds(allRenderItems),
        anchor.messageClientId,
      );
      if (survivorMessageId) {
        const survivorItemKey = renderItemKeyForClientId(allRenderItems, survivorMessageId);
        const root = scrollRef.current;
        const exact = root ? queryMessageElement(root, survivorMessageId) : null;
        const fallback = root ? queryVisibleAggregateContainer(root, survivorMessageId) : null;
        const landing = resolveDeleteCompensationLanding({
          exactVisible: isVisibleDeleteCompensationElement(exact),
          fallbackContainerVisible: isVisibleDeleteCompensationElement(fallback),
        });
        if (landing === 'exact') {
          const itemOffset = survivorItemKey === anchorKey ? anchorOffset : 0;
          restoreViewportSnapshotOrRebuildWindow(
            {
              viewportTopKey: survivorItemKey ?? anchorKey,
              offset: itemOffset,
              messageClientId: survivorMessageId,
              messageOffset: 0,
            },
            itemOffset,
          );
          return;
        }
        if (landing === 'container' && root && fallback) {
          const delta = fallback.getBoundingClientRect().top - root.getBoundingClientRect().top;
          if (Math.abs(delta) >= 1) {
            const generation = beginProgrammaticScroll();
            root.scrollTop += delta;
            requestAnimationFrame(() => finishProgrammaticScroll(generation));
          }
          lastViewportTopRef.current = toRenderItemViewportSnapshot({
            viewportTopKey: survivorItemKey ?? anchorKey,
            offset: 0,
          });
          refreshViewportAnchor();
          return;
        }
        restoreViewportSnapshotOrRebuildWindow(
          { viewportTopKey: survivorItemKey ?? anchorKey, offset: 0 },
          0,
        );
        return;
      }
    }
    if (anchorItemStillVisible) return;

    if (windowAnchorLost) {
      const aliveIdx = findRestorableViewportItemIdx(allRenderItems, anchorKey);
      let targetKey: string | null;
      let targetOffset = 0;
      if (aliveIdx >= 0) {
        targetKey = allRenderItems[aliveIdx]?.key ?? null;
        if (targetKey === anchorKey) targetOffset = anchorOffset;
      } else {
        targetKey = pickDeleteCompensationAnchorKey(
          prevSeq.map((it) => it.key),
          allRenderItems.map((it) => it.key),
          anchorKey,
        );
      }
      if (!targetKey) return;
      const targetSnapshot: ViewportTopSnapshot = snapshotMessageGone
        ? { viewportTopKey: targetKey, offset: targetOffset }
        : {
            ...anchor,
            viewportTopKey: targetKey,
            offset: targetOffset,
            ...(recoverableMessageExists
              ? {
                  messageClientId: recoverableMessageClientId,
                  messageOffset: anchor.messageOffset ?? anchor.offset,
                }
              : {}),
          };
      lastViewportTopRef.current = targetSnapshot;
      pendingReanchorScrollRef.current = targetSnapshot;
      setFirstVisibleItemKey(targetKey);
      return;
    }

    const survivorKey = pickDeleteCompensationAnchorKey(
      prevVisibleItems.map((it) => it.key),
      visibleRenderItems.map((it) => it.key),
      anchorKey,
    );
    if (!survivorKey) return;
    restoreViewportSnapshot({ viewportTopKey: survivorKey, offset: 0 });
  }, [
    visibleRenderItems,
    allRenderItems,
    firstVisibleItemKey,
    sessionId,
    isLoadingMore,
    deleteCompensationReplay,
    restoreViewportSnapshot,
    restoreViewportSnapshotOrRebuildWindow,
    beginProgrammaticScroll,
    finishProgrammaticScroll,
    refreshViewportAnchor,
  ]);

  const prevIsLoadingMoreRef = useRef<boolean>(false);
  useEffect(() => {
    const wasLoading = prevIsLoadingMoreRef.current;
    const isNowDone = isLoadingMore === false;
    prevIsLoadingMoreRef.current = isLoadingMore === true;

    if (!wasLoading || !isNowDone) return;
    if (windowAtTop) return;

    const el = scrollRef.current;
    if (!el) return;
    prevScrollHeightRef.current = el.scrollHeight;
    prevScrollTopAtLoadRef.current = el.scrollTop;
    expandWindow();
  }, [isLoadingMore, windowAtTop, expandWindow]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const currentScrollTop = el.scrollTop;
    const content = contentRef.current;
    if (content?.style.minHeight && performance.now() >= suppressHeightCompensationUntilRef.current) {
      const clamped = Math.min(parseFloat(content.style.minHeight), currentScrollTop + el.clientHeight);
      if (clamped !== parseFloat(content.style.minHeight)) {
        content.style.minHeight = `${clamped}px`;
      }
    }
    const distanceFromBottom = el.scrollHeight - currentScrollTop - el.clientHeight;
    const threshold = 100;

    const draggingScrollbar = scrollbarDragStartTopRef.current != null;
    if (restoringRef.current && !draggingScrollbar) {
      if (isRestoredScrollTakeover(
        el, restoredScrollGeometryRef.current,
        restoreLoadRef.current === 'settled', programmaticScrollRef.current,
      )) {
        clearChipJumpSuppression();
      } else {
        applyRestoreRef.current();
        prevScrollTopRef.current = el.scrollTop;
        return;
      }
    }
    const draggingUp =
      draggingScrollbar &&
      currentScrollTop < prevScrollTopRef.current - SCROLL_DIRECTION_DEAD_ZONE_PX;
    if (!programmaticScrollRef.current || draggingScrollbar) {
      const delta = currentScrollTop - prevScrollTopRef.current;
      if (draggingScrollbar && Math.abs(delta) > SCROLL_DIRECTION_DEAD_ZONE_PX) {
        bookmarkInvalidatedRef.current = false;
      }
      restoringRef.current = false;
      if (sectionRef.current || isLoadingMore || prevScrollHeightRef.current > 0) {
        if (saveRafRef.current !== null) cancelAnimationFrame(saveRafRef.current);
        saveRafRef.current = null;
        saveScrollSnapshot();
      } else if (saveRafRef.current === null) {
        saveRafRef.current = requestAnimationFrame(() => {
          saveRafRef.current = null;
          saveScrollSnapshot();
        });
      }
      if (
        shouldUnpinOnScrollbarDrag({
          pointerDown: draggingScrollbar,
          scrollDelta: delta,
          directionDeadZonePx: SCROLL_DIRECTION_DEAD_ZONE_PX,
        }) &&
        shouldUnpinOnUpIntent({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })
      ) {
        unpinAutoFollowForUserUpIntent();
      }

      const nowNearBottom = resolveNearBottomOnScroll({
        wasNearBottom: isNearBottomRef.current,
        distanceFromBottom,
        scrollDelta: delta,
        thresholdPx: threshold,
        directionDeadZonePx: SCROLL_DIRECTION_DEAD_ZONE_PX,
      });
      const effectiveNearBottom = !sectionRef.current && resolveEffectiveNearBottom({
        windowCoversEnd,
        nowNearBottom,
        wasNearBottom: isNearBottomRef.current,
      });
      if (
        shouldBumpSendFollowCancelOnScroll({
          wasNearBottom: isNearBottomRef.current,
          effectiveNearBottom,
          scrollDelta: delta,
          directionDeadZonePx: SCROLL_DIRECTION_DEAD_ZONE_PX,
        })
      ) {
        bumpSendFollowCancelGeneration(sessionId);
      }
      if (
        Math.abs(delta) > SCROLL_DIRECTION_DEAD_ZONE_PX && !effectiveNearBottom &&
        typeof turnTopAnchoredKeyRef !== 'undefined' && turnTopAnchoredKeyRef.current !== null
      ) {
        const target = findRenderItemElement(itemsRef.current, turnTopAnchoredTargetKeyRef.current ?? undefined);
        const rect = target?.getBoundingClientRect();
        const awaitingExpandedMeasure = el.clientWidth > 0 && turnTopAnchoredWhileCollapsedRef.current;
        if (
          draggingScrollbar || (!awaitingExpandedMeasure && (!rect?.height ||
          viewportAnchorCorrection(el.getBoundingClientRect().top, rect.top, -DEFAULT_TURN_TOP_PADDING_PX) !== 0))
        ) {
          turnTopAnchoredKeyRef.current = null;
          setIsTurnTopAnchored(false);
        }
      }
      if (effectiveNearBottom !== isNearBottomRef.current) {
        if (effectiveNearBottom) {
          if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof latestTurnReplyKeyRef !== 'undefined') {
            explicitBottomOverrideKeyRef.current = latestTurnReplyKeyRef.current;
          }
          if (typeof turnTopAnchoredKeyRef !== 'undefined') {
            turnTopAnchoredKeyRef.current = null;
          }
          if (typeof setIsTurnTopAnchored !== 'undefined') {
            setIsTurnTopAnchored(false);
          }
        }
        isNearBottomRef.current = effectiveNearBottom;
        setIsNearBottom(effectiveNearBottom);
        if (effectiveNearBottom) {
          setUnreadKeys(NO_UNREAD_KEYS);
          if (firstVisibleItemKey !== null && windowCoversEnd) {
            setFirstVisibleItemKey(null);
          }
        }
      }
      updateJumpDown(delta, effectiveNearBottom);
      if (delta > SCROLL_DIRECTION_DEAD_ZONE_PX) followingRef.current?.loadOnScrollDown();

      if (
        !windowCoversEnd &&
        delta > SCROLL_DIRECTION_DEAD_ZONE_PX &&
        distanceFromBottom < threshold
      ) {
        const nextForward = anchoredForwardItems + RENDER_WINDOW_GROWTH_ITEMS;
        setAnchoredForwardItems(nextForward);
      }
    }
    prevScrollTopRef.current = currentScrollTop;

    if (
      programmaticScrollRef.current &&
      focusJumpRef.current === null &&
      chipJumpGenerationRef.current === null &&
      distanceFromBottom < 5
    ) {
      const generation = programmaticScrollGenerationRef.current;
      requestAnimationFrame(() => {
        if (finishProgrammaticScroll(generation) === false) refreshViewportAnchor();
      });
    }

    if (draggingUp) {
      triggerUserIntentFill();
      return;
    }
    if (el.scrollTop >= TOP_HISTORY_TRIGGER_PX) return;

    if (chipJumpInProgressRef.current || focusJumpRef.current !== null) {
      return;
    }

    if (!windowAtTop) {
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopAtLoadRef.current = el.scrollTop;
      expandWindow();
      return;
    }

    if (!onLoadMore || isLoadingMore || !hasMoreMessages) return;
    prevScrollHeightRef.current = el.scrollHeight;
    prevScrollTopAtLoadRef.current = el.scrollTop;
    void onLoadMore().catch(() => false);
  }, [
    updateJumpDown,
    onLoadMore,
    isLoadingMore,
    hasMoreMessages,
    windowAtTop,
    expandWindow,
    saveScrollSnapshot,
    triggerUserIntentFill,
    refreshViewportAnchor,
    finishProgrammaticScroll,
    windowCoversEnd,
    anchoredForwardItems,
    visibleStartIdx,
    allRenderItems.length,
    setFirstVisibleItemKey,
    setAnchoredForwardItems,
    sessionId,
    unpinAutoFollowForUserUpIntent,
    clearChipJumpSuppression,
  ]);

  const { userMessageIds, previewById } = useMemo(
    () => collectPrevUserMessageTargets(visibleMetadataItems),
    [visibleMetadataItems],
  );

  const handlePrevUserMsgJump = useCallback((clientId: string) => {
    const root = scrollRef.current;
    if (!root) return;
    const el = root.querySelector(
      `[data-user-msg-id="${CSS.escape(clientId)}"]`,
    ) as HTMLElement | null;
    if (!el) return;
    cancelFocusJump({ consumeDeferredDelete: true });
    if (typeof cancelRailJumpRef !== 'undefined') cancelRailJumpRef.current();
    followingRef.current?.cancelJump();
    beginChipJump({
      clientId,
      selector: 'user-message',
      topOffset: 0,
    });
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [beginChipJump, cancelFocusJump]);

  const navIndexEnabled = navRailEnabled && !simplifiedBotConversation;
  const loadedNavRailEntries = useMemo(
    () => navigationProjection(visibleMessages, navRailEnabled),
    [navigationProjection, visibleMessages, navRailEnabled],
  );
  const loadedNavEntryIds = useMemo(
    () => new Set(loadedNavRailEntries.map((entry) => entry.id)),
    [loadedNavRailEntries],
  );
  const [indexedNavRailEntries, setIndexedNavRailEntries] = useState<NavRailEntry[] | null>(null);
  const indexedNavRailEntriesRef = useRef<NavRailEntry[] | null>(indexedNavRailEntries);
  indexedNavRailEntriesRef.current = indexedNavRailEntries;
  const [navIndexStatus, setNavIndexStatus] = useState<'idle' | 'ready' | 'unavailable'>('idle');
  const navIndexStatusRef = useRef(navIndexStatus);
  navIndexStatusRef.current = navIndexStatus;
  const [hasMoreOlderNavIndex, setHasMoreOlderNavIndex] = useState(false);
  const navIndexPagingRef = useRef<{
    scopeGeneration: number;
    hasMore: boolean;
    nextCursor: NavIndexCursor | null;
    clearedAtMs: number | null;
    loadingOlder: boolean;
    abortController: AbortController | null;
  }>({
    scopeGeneration: 0,
    hasMore: false,
    nextCursor: null,
    clearedAtMs: null,
    loadingOlder: false,
    abortController: null,
  });
  const [navIndexRefreshTick, setNavIndexRefreshTick] = useState(0);
  const navIndexRefreshTimerRef = useRef<number | null>(null);
  const prevHistoryStaleForNavRef = useRef<boolean | undefined>(historySnapshot?.stale);
  const prevLoadedNavEntriesRef = useRef<{
    scopeKey: string;
    entries: readonly NavRailEntry[];
  } | null>(null);
  const removedNavEntryIdsRef = useRef<Set<string>>(new Set());
  const hasUnloadedHistory = Boolean(hasMoreMessages) || Boolean(historyWindowHasIsland) || Boolean(section);
  const showClearMarker = historyLoaded && historyCleared && windowAtTop && !hasUnloadedHistory
    && !isLoadingMore && historyVisibleAfter === undefined && !historySnapshot?.hasMore
    && !historySnapshot?.stale && !historySnapshot?.error;
  const hasUnloadedHistoryRef = useRef(hasUnloadedHistory);
  hasUnloadedHistoryRef.current = hasUnloadedHistory;
  const historyVisibleAfterRef = useRef(historyVisibleAfter);
  historyVisibleAfterRef.current = historyVisibleAfter;

  const scheduleNavIndexRefresh = useCallback(() => {
    if (!hasUnloadedHistoryRef.current) return;
    if (navIndexRefreshTimerRef.current !== null) return;
    navIndexRefreshTimerRef.current = window.setTimeout(() => {
      navIndexRefreshTimerRef.current = null;
      if (!hasUnloadedHistoryRef.current) return;
      setNavIndexRefreshTick((n) => n + 1);
    }, 150);
  }, []);

  useEffect(() => {
    return () => {
      if (navIndexRefreshTimerRef.current !== null) {
        window.clearTimeout(navIndexRefreshTimerRef.current);
        navIndexRefreshTimerRef.current = null;
      }
      navIndexPagingRef.current.abortController?.abort();
      navIndexPagingRef.current.abortController = null;
    };
  }, []);

  useEffect(() => {
    const prevStale = prevHistoryStaleForNavRef.current;
    const currentStale = historySnapshot?.stale;
    prevHistoryStaleForNavRef.current = currentStale;
    if (prevStale === true && currentStale === false && navIndexStatusRef.current === 'unavailable') {
      scheduleNavIndexRefresh();
    }
  }, [historySnapshot?.stale, scheduleNavIndexRefresh]);

  useEffect(() => {
    if (!navIndexEnabled || !ownerDeviceId) return;
    const isConnected = () => remoteProjectsStore.getDeviceIds().includes(ownerDeviceId);
    let wasConnected = isConnected();
    let prevEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(ownerDeviceId);
    return remoteProjectsStore.subscribe(() => {
      const connected = isConnected();
      const epoch = remoteProjectsStore.getDeviceLifecycleEpoch(ownerDeviceId);
      const reconnected = connected && (!wasConnected || epoch !== prevEpoch);
      wasConnected = connected;
      prevEpoch = epoch;
      if (reconnected && navIndexStatusRef.current === 'unavailable') {
        scheduleNavIndexRefresh();
      }
    });
  }, [navIndexEnabled, ownerDeviceId, scheduleNavIndexRefresh]);

  useEffect(() => {
    if (!navIndexEnabled || !sessionId) return;
    if (typeof makerChatStore.subscribeToMessageRemovals !== 'function') return;
    return makerChatStore.subscribeToMessageRemovals(sessionId, (removedClientIds) => {
      const removed = new Set(removedClientIds);
      if (removed.size > 0) {
        for (const id of removed) {
          removedNavEntryIdsRef.current.add(id);
        }
        setIndexedNavRailEntries((prev) =>
          prev ? prev.filter((entry) => !removed.has(entry.id)) : prev,
        );
      }
      if (hasUnloadedHistoryRef.current) {
        scheduleNavIndexRefresh();
      }
    });
  }, [navIndexEnabled, sessionId, scheduleNavIndexRefresh]);

  useEffect(() => {
    if (!navIndexEnabled || !sessionId || !historyLoaded) {
      prevLoadedNavEntriesRef.current = null;
      removedNavEntryIdsRef.current.clear();
      return;
    }
    const scopeKey = `${sessionId}\0${historyCleared ? '1' : '0'}\0${historyClearedAtMs ?? ''}\0${historyVisibleAfter ?? ''}`;
    const prev = prevLoadedNavEntriesRef.current;
    if (!prev || prev.scopeKey !== scopeKey) {
      removedNavEntryIdsRef.current.clear();
      prevLoadedNavEntriesRef.current = { scopeKey, entries: loadedNavRailEntries };
      return;
    }
    if (removedNavEntryIdsRef.current.size > 0) {
      for (const entry of loadedNavRailEntries) {
        removedNavEntryIdsRef.current.delete(entry.id);
      }
    }
    prevLoadedNavEntriesRef.current = { scopeKey, entries: loadedNavRailEntries };
    if (!hasUnloadedHistory) return;
    const dropped = collectDroppedUnindexedNavRailEntries(
      indexedNavRailEntriesRef.current,
      prev.entries,
      loadedNavRailEntries,
      removedNavEntryIdsRef.current,
    );
    if (dropped.length === 0) return;
    setIndexedNavRailEntries((current) => appendDroppedNavRailEntries(current, dropped));
    if (indexedNavRailEntriesRef.current === null && navIndexStatusRef.current !== 'unavailable') {
      scheduleNavIndexRefresh();
    }
  }, [
    navIndexEnabled,
    sessionId,
    historyLoaded,
    historyCleared,
    historyClearedAtMs,
    historyVisibleAfter,
    hasUnloadedHistory,
    loadedNavRailEntries,
    scheduleNavIndexRefresh,
  ]);

  useEffect(() => {
    const paging = navIndexPagingRef.current;
    paging.scopeGeneration += 1;
    const scopeGeneration = paging.scopeGeneration;
    paging.abortController?.abort();
    paging.abortController = null;
    paging.hasMore = false;
    paging.nextCursor = null;
    paging.clearedAtMs = null;
    paging.loadingOlder = false;
    setHasMoreOlderNavIndex(false);

    if (
      !shouldFetchFullNavIndex({
        navRailEnabled,
        simplifiedBotConversation,
        sessionId,
        historyLoaded,
        hasUnloadedHistory,
      })
    ) {
      setIndexedNavRailEntries(null);
      setNavIndexStatus('idle');
      return;
    }
    const activeSessionId = sessionId!;
    const abortController = new AbortController();
    let cancelled = false;
    const filterVisibleRows = (rows: readonly NavRailEntry[]): NavRailEntry[] =>
      historyVisibleAfter !== undefined
        ? rows.filter((entry) => {
            const ms = entry.sender.createdAt ? Date.parse(entry.sender.createdAt) : Number.NaN;
            return Number.isNaN(ms) || ms >= historyVisibleAfter;
          })
        : [...rows];
    setNavIndexStatus('idle');
    void navIndexPageFor(activeSessionId, {
      clearedAtMs: historyClearedAtMs,
      signal: abortController.signal,
    }).then(
      (page) => {
        if (cancelled || navIndexPagingRef.current.scopeGeneration !== scopeGeneration) return;
        if (page.source === 'aborted') return;
        const visibleRows = filterVisibleRows(page.entries);
        const legacyUnavailable =
          page.source === 'legacy' && page.budgetExhausted && visibleRows.length === 0;
        if (legacyUnavailable) {
          setIndexedNavRailEntries(null);
          setNavIndexStatus('unavailable');
          return;
        }
        setIndexedNavRailEntries(visibleRows);
        navIndexPagingRef.current.hasMore = page.hasMore;
        navIndexPagingRef.current.nextCursor = page.nextCursor;
        navIndexPagingRef.current.clearedAtMs = page.clearedAtMs;
        setHasMoreOlderNavIndex(page.hasMore);
        setNavIndexStatus('ready');
      },
      () => {
        if (cancelled || navIndexPagingRef.current.scopeGeneration !== scopeGeneration) return;
        setIndexedNavRailEntries(null);
        setNavIndexStatus('unavailable');
      },
    );
    return () => {
      cancelled = true;
      abortController.abort();
      if (navIndexPagingRef.current.scopeGeneration === scopeGeneration) {
        navIndexPagingRef.current.abortController?.abort();
        navIndexPagingRef.current.abortController = null;
        navIndexPagingRef.current.loadingOlder = false;
      }
    };
  }, [
    navRailEnabled,
    simplifiedBotConversation,
    sessionId,
    historyLoaded,
    hasUnloadedHistory,
    historyCleared,
    historyClearedAtMs,
    historyVisibleAfter,
    navIndexRefreshTick,
  ]);

  const handleLoadOlderNavIndex = useCallback(() => {
    const paging = navIndexPagingRef.current;
    if (!sessionId || !paging.hasMore || !paging.nextCursor || paging.loadingOlder) return;
    const scopeGeneration = paging.scopeGeneration;
    const before = paging.nextCursor;
    const expectedClearedAtMs = paging.clearedAtMs;
    const abortController = new AbortController();
    paging.loadingOlder = true;
    paging.abortController = abortController;
    void navIndexPageFor(sessionId, {
      before,
      clearedAtMs: expectedClearedAtMs,
      signal: abortController.signal,
    }).then(
      (page) => {
        if (navIndexPagingRef.current.scopeGeneration !== scopeGeneration) return;
        navIndexPagingRef.current.loadingOlder = false;
        if (navIndexPagingRef.current.abortController === abortController) {
          navIndexPagingRef.current.abortController = null;
        }
        if (page.source === 'aborted') return;
        if (page.clearedAtMs !== expectedClearedAtMs) {
          navIndexPagingRef.current.hasMore = false;
          navIndexPagingRef.current.nextCursor = null;
          setHasMoreOlderNavIndex(false);
          scheduleNavIndexRefresh();
          return;
        }
        const visibleAfter = historyVisibleAfterRef.current;
        const visibleRows =
          visibleAfter !== undefined
            ? page.entries.filter((entry) => {
                const ms = entry.sender.createdAt ? Date.parse(entry.sender.createdAt) : Number.NaN;
                return Number.isNaN(ms) || ms >= visibleAfter;
              })
            : page.entries;
        const hitVisibleBoundary =
          visibleAfter !== undefined &&
          page.entries.length > 0 &&
          visibleRows.length < page.entries.length;
        setIndexedNavRailEntries((prev) => prependOlderNavIndexPage(visibleRows, prev));
        const nextHasMore = !hitVisibleBoundary && page.hasMore && page.nextCursor !== null;
        navIndexPagingRef.current.hasMore = nextHasMore;
        navIndexPagingRef.current.nextCursor = nextHasMore ? page.nextCursor : null;
        setHasMoreOlderNavIndex(nextHasMore);
      },
      () => {
        if (navIndexPagingRef.current.scopeGeneration !== scopeGeneration) return;
        navIndexPagingRef.current.loadingOlder = false;
        if (navIndexPagingRef.current.abortController === abortController) {
          navIndexPagingRef.current.abortController = null;
        }
      },
    );
  }, [sessionId, scheduleNavIndexRefresh]);

  const navRailEntries = useMemo(
    () => mergeNavRailEntries(indexedNavRailEntries, loadedNavRailEntries, hasUnloadedHistory),
    [indexedNavRailEntries, loadedNavRailEntries, hasUnloadedHistory],
  );

  const [navRailCoversNav, setNavRailCoversNav] = useState(false);

  useEffect(() => {
    if (!navRailEnabled || simplifiedBotConversation || !onLoadMore) return;
    if (navIndexStatus !== 'unavailable') return;
    if (
      !shouldBackfillForNavRail({
        entryCount: navRailEntries.length,
        hasMoreMessages: hasMoreMessages ?? false,
        isLoadingMore: isLoadingMore ?? false,
        rounds: navRailBackfillRoundsRef.current,
      })
    ) {
      return;
    }
    const run = () => {
      const el = scrollRef.current;
      if (!el) return;
      navRailBackfillRoundsRef.current += 1;
      prevScrollHeightRef.current = el.scrollHeight;
      prevScrollTopAtLoadRef.current = el.scrollTop;
      void runAutomaticLoad(onLoadMore);
    };
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(run, 300);
    return () => window.clearTimeout(id);
  }, [
    sessionId,
    navRailEnabled,
    simplifiedBotConversation,
    navIndexStatus,
    navRailEntries.length,
    hasMoreMessages,
    isLoadingMore,
    onLoadMore,
    runAutomaticLoad,
  ]);

  const tailMessagesRef = useRef(tailMessages);
  tailMessagesRef.current = tailMessages;

  const handleNavRailJump = useCallback(
    (clientId: string) => {
      cancelFocusJump();
      followingRef.current?.cancelJump();
      restoringRef.current = false;
      isNearBottomRef.current = false;
      setIsNearBottom(false);
      if (typeof turnTopAnchoredKeyRef !== 'undefined') {
        turnTopAnchoredKeyRef.current = null;
      }
      if (typeof setIsTurnTopAnchored !== 'undefined') {
        setIsTurnTopAnchored(false);
      }
      railJumpSeqRef.current += 1;
      const seq = railJumpSeqRef.current;
      const alreadyLoaded = Boolean(renderItemKeyForClientId(allRenderItemsRef.current, clientId));
      if (!alreadyLoaded && sessionId) {
        const isCurrent = () => railJumpSeqRef.current === seq;
        const finishLoading = () => {
          if (!isCurrent()) return;
          setRailJumpRequest((prev) =>
            prev && prev.seq === seq ? { ...prev, loading: false } : prev,
          );
        };
        const failLoading = () => {
          if (!isCurrent()) return;
          toast.error(t('ccAgent.search.jumpFailed'));
          finishLoading();
        };
        if (onLocateNavTarget) {
          setRailJumpRequest({ id: clientId, seq, loading: true });
          void onLocateNavTarget(clientId, isCurrent).then(finishLoading, finishLoading);
          return;
        }
        if (section) {
          if (onExitReadingLocation) {
            const tailSnapshot = tailView?.getSnapshot();
            const targetInTail = tailSnapshot?.ready
              ? historyViewLeaves(tailSnapshot.items).some(
                  (item) =>
                    item.type === 'messages' &&
                    item.messages.some((row) => row.clientId === clientId),
                )
              : tailMessagesRef.current.some((row) => row.clientId === clientId);
            if (targetInTail) {
              onExitReadingLocation();
              setRailJumpRequest({
                id: clientId,
                seq,
                loading: false,
                awaitingReadingExit: true,
              });
              return;
            }
            setRailJumpRequest({ id: clientId, seq, loading: true });
            void makerChatStore
              .loadAroundMessageClientId(
                sessionId,
                clientId,
                { radius: 60, skipBackfill: true },
                isCurrent,
              )
              .then((row) => {
                if (!isCurrent()) return;
                if (row) {
                  onExitReadingLocation();
                  setRailJumpRequest((prev) =>
                    prev && prev.seq === seq
                      ? { ...prev, loading: false, awaitingReadingExit: true }
                      : prev,
                  );
                  return;
                }
                failLoading();
              }, failLoading);
            return;
          }
          setRailJumpRequest({ id: clientId, seq, loading: true });
          void aroundMessagesByClientIdFor(sessionId, clientId, { radius: 0 })
            .then((rows) => {
              if (!isCurrent()) return null;
              const target = rows.find((row) => row.clientId === clientId);
              return target ? section.locate(clientId, target.createdAt, isCurrent) : null;
            })
            .then((found) => {
              if (!isCurrent()) return;
              if (!found) {
                failLoading();
                return;
              }
              finishLoading();
            }, failLoading);
          return;
        }
        setRailJumpRequest({ id: clientId, seq, loading: true });
        void makerChatStore
          .loadAroundMessageClientId(
            sessionId,
            clientId,
            { radius: 60, skipBackfill: true },
            isCurrent,
          )
          .then((found) => {
            if (!isCurrent()) return;
            if (!found) {
              failLoading();
              return;
            }
            finishLoading();
          }, failLoading);
        return;
      }
      setRailJumpRequest({ id: clientId, seq, loading: false });
    },
    [cancelFocusJump, sessionId, section, tailView, onExitReadingLocation, onLocateNavTarget, t],
  );

  useLayoutEffect(() => {
    if (!railJumpRequest) return;
    if (lastAppliedRailJumpRef.current === railJumpRequest.seq) return;
    if (railJumpRequest.awaitingReadingExit && section) return;
    const targetKey = renderItemKeyForClientId(allRenderItems, railJumpRequest.id);
    if (!targetKey) {
      if (!railJumpRequest.loading) {
        lastAppliedRailJumpRef.current = railJumpRequest.seq;
        setRailJumpRequest((prev) => (prev && prev.seq === railJumpRequest.seq ? null : prev));
      }
      return;
    }
    if (!visibleRenderItems.some((item) => item.key === targetKey)) {
      if (typeof turnTopAnchoredKeyRef !== 'undefined') {
        turnTopAnchoredKeyRef.current = null;
      }
      if (typeof setIsTurnTopAnchored !== 'undefined') {
        setIsTurnTopAnchored(false);
      }
      setFirstVisibleItemKey(targetKey);
      setAnchoredForwardItems(RENDER_WINDOW_FIRST_PAINT_ITEMS);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const el = root.querySelector(
      `[data-message-client-id="${CSS.escape(railJumpRequest.id)}"]`,
    ) as HTMLElement | null;
    if (!el) return;
    lastAppliedRailJumpRef.current = railJumpRequest.seq;
    setRailJumpRequest((prev) => (prev && prev.seq === railJumpRequest.seq ? null : prev));
    if (typeof turnTopAnchoredKeyRef !== 'undefined') {
      turnTopAnchoredKeyRef.current = null;
    }
    if (typeof setIsTurnTopAnchored !== 'undefined') {
      setIsTurnTopAnchored(false);
    }
    beginChipJump({
      clientId: railJumpRequest.id,
      selector: 'message',
      topOffset: NAV_RAIL_JUMP_TOP_OFFSET_PX,
      alignAfterSettle: true,
    });
    const targetTop =
      root.scrollTop +
      (el.getBoundingClientRect().top - root.getBoundingClientRect().top) -
      NAV_RAIL_JUMP_TOP_OFFSET_PX;
    const reachableTop = Math.max(0, Math.min(targetTop, root.scrollHeight - root.clientHeight));
    const cannotMove = Math.abs(reachableTop - root.scrollTop) < 1;
    root.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    if (cannotMove) settleChipJump();
  }, [railJumpRequest, section, allRenderItems, visibleRenderItems, beginChipJump, settleChipJump]);

  const hasOlderLocalRows = scopedHistory ? scopedHistory.hasMore : hasMoreLocalMessages;
  const firstUserMessageClientId = useMemo(
    () => findFirstUserMessageClientId(metadataMessages, Boolean(hasOlderLocalRows)),
    [metadataMessages, hasOlderLocalRows],
  );

  const lastUserMessageClientId = useMemo(
    () => findLastUserMessageClientId(visibleMetadataMessages),
    [visibleMetadataMessages],
  );
  const lastUserInputClientId = useMemo(
    () => findLastUserInputClientId(visibleMetadataMessages),
    [visibleMetadataMessages],
  );

  const userTurnUsageDetailsByAssistantId = useMemo(() => {
    return collectAssistantTurnUsageDetails(metadataMessages, turnFinalAssistantClientIds);
  }, [metadataMessages, turnFinalAssistantClientIds]);

  const previousLocalFileRefsRef = useRef<readonly KnownLocalFileRef[]>([]);
  const localFileRefs = useMemo<readonly KnownLocalFileRef[]>(() => {
    return collectStableLocalFileRefs(rawMetadataMessages, previousLocalFileRefsRef.current);
  }, [rawMetadataMessages]);
  useEffect(() => {
    previousLocalFileRefsRef.current = localFileRefs;
  }, [localFileRefs]);

  const botReplyColumnSpacer = useMemo(
    () =>
      simplifiedBotConversation && assistantAvatar ? (
        <span aria-hidden="true" className="block w-7" />
      ) : undefined,
    [assistantAvatar, simplifiedBotConversation],
  );
  const botAvatarFor = (key: string) => botContinuationKeys.has(key)
    ? botReplyColumnSpacer
    : key === liveBotAvatarKey ? liveAssistantAvatar : assistantAvatar;
  const renderBotArtifacts = useCallback(
    (content: ReactNode, renderItemKey?: string) => (
      <div data-render-item-key={renderItemKey}>
        {withAssistantAvatar(botReplyColumnSpacer, content)}
      </div>
    ),
    [botReplyColumnSpacer],
  );
  const workGroupRenderContext = useMemo<WorkGroupRenderContext>(
    () => ({
      pluginUi,
      workingDir,
      sessionId,
      sessionTitle,
      agentKind,
      remoteHostId,
      catalogDeviceId,
      errorProviderDirectory,
      sessionSource,
      canConfigureAutoReview,
      canOpenPluginSettings,
      readOnly,
      onDiagnoseError,
      isSessionStreaming,
      firstUserMessageClientId,
      lastUserMessageClientId,
      lastUserInputClientId,
      continuationTurnClientId,
      continuationInFlightProjectionCapability,
      localFileRefs,
      singleResultMap,
      assistantsWithFollowingUserBoundary,
      turnFinalAssistantClientIds,
      subagentModelByToolUseId,
      userTurnUsageDetailsByAssistantId,
    }),
    [
      pluginUi,
      workingDir,
      sessionId,
      sessionTitle,
      agentKind,
      remoteHostId,
      catalogDeviceId,
      errorProviderDirectory,
      sessionSource,
      canConfigureAutoReview,
      canOpenPluginSettings,
      readOnly,
      onDiagnoseError,
      isSessionStreaming,
      firstUserMessageClientId,
      lastUserMessageClientId,
      lastUserInputClientId,
      continuationTurnClientId,
      continuationInFlightProjectionCapability,
      localFileRefs,
      singleResultMap,
      assistantsWithFollowingUserBoundary,
      turnFinalAssistantClientIds,
      subagentModelByToolUseId,
      userTurnUsageDetailsByAssistantId,
    ],
  );

  const resolvedBottomPadding = bottomPadding ?? 200;
  const indicatorBottomOffset = resolveMessageStreamIndicatorBottomOffset({
    bottomPadding,
    bottomCenterClearanceOffset,
  });

  const latestInlinePlanRendered = Boolean(
    latestInlinePlanKey && visibleRenderItems.some((item) => item.key === latestInlinePlanKey),
  );
  useLayoutEffect(() => {
    if (!onInlinePlanVisibilityChange) return;
    if (!latestInlinePlanKey) {
      onInlinePlanVisibilityChange(null);
      return;
    }
    const root = scrollRef.current;
    const card = root
      ? [...root.querySelectorAll<HTMLElement>('[data-inline-plan-key]')].find(
          (candidate) => candidate.dataset.inlinePlanKey === latestInlinePlanKey,
        )
      : undefined;
    if (!root || !card || !latestInlinePlanRendered) {
      onInlinePlanVisibilityChange({ key: latestInlinePlanKey, visible: false });
      return;
    }

    const bottomInset = Math.min(
      Math.max(0, resolvedBottomPadding),
      Math.max(0, root.clientHeight - 1),
    );
    const reportMeasuredVisibility = () => {
      onInlinePlanVisibilityChange({
        key: latestInlinePlanKey,
        visible: isPlanCardVisibleInViewport(
          card.getBoundingClientRect(),
          root.getBoundingClientRect(),
          bottomInset,
        ),
      });
    };

    reportMeasuredVisibility();

    if (typeof IntersectionObserver !== 'undefined') {
      const observer = new IntersectionObserver(reportMeasuredVisibility, {
        root,
        rootMargin: `0px 0px -${bottomInset}px 0px`,
        threshold: 0,
      });
      observer.observe(card);
      return () => observer.disconnect();
    }

    root.addEventListener('scroll', reportMeasuredVisibility, { passive: true });
    window.addEventListener('resize', reportMeasuredVisibility);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reportMeasuredVisibility) : null;
    resizeObserver?.observe(root);
    resizeObserver?.observe(card);
    return () => {
      root.removeEventListener('scroll', reportMeasuredVisibility);
      window.removeEventListener('resize', reportMeasuredVisibility);
      resizeObserver?.disconnect();
    };
  }, [
    latestInlinePlanKey,
    latestInlinePlanRendered,
    onInlinePlanVisibilityChange,
    resolvedBottomPadding,
  ]);

  const ghostCallsByUserTurnRaw = useMemo(
    () => collectGhostCallsByUserTurn(selectVisibleMessages(rawMetadataMessages), isSessionStreaming, historySnapshot?.items),
    [rawMetadataMessages, isSessionStreaming, historySnapshot?.items],
  );
  const ghostCallsCacheRef = useRef(ghostCallsByUserTurnRaw);
  if (!ghostCallMapsEqual(ghostCallsCacheRef.current, ghostCallsByUserTurnRaw)) {
    ghostCallsCacheRef.current = ghostCallsByUserTurnRaw;
  }
  const ghostCallsByUserTurn = ghostCallsCacheRef.current;

  return (
    <ChatSessionFileProvider value={sessionFileValue}>
      <PrLinkAddScope sessionId={sessionId}>
      <FilePreviewLightboxProvider key={sessionId}>
      <MemoryEntryInspectorProvider key={`memory-inspector:${sessionId ?? ''}`}>
      <GhostFulfillmentContext.Provider value={ghostCallsByUserTurn}>
        <>
          {sessionId ? (
            <SelectionQuoteButton sessionId={sessionId} draftKey={quoteDraftKey} containerRef={scrollRef} dismissOnCopy onAskInSideChat={onAskInSideChat} />
          ) : null}
          <div className="relative h-full w-full">
            <div
              ref={scrollRef}
              data-scroll-container=""
              data-wallpaper-scroll={wallpaperViewport ? '' : undefined}
              style={
                wallpaperViewport || (bottomPadding !== undefined && bottomPadding > 0)
                  ? {
                      ...(wallpaperViewport ? { '--wallpaper-composer-height': `${resolvedBottomPadding}px` } as CSSProperties : {}),
                      ...(bottomPadding !== undefined && bottomPadding > 0 ? { scrollPaddingBottom: `${bottomPadding}px` } : {}),
                    }
                  : undefined
              }
              onCopy={copyChatSelection}
              className="h-full w-full overflow-y-auto overflow-x-hidden [contain:size_layout_style] [scrollbar-gutter:stable_both-edges]"
              onScroll={handleScroll}
              onPointerDownCapture={() => refreshViewportAnchor()}
              onKeyDownCapture={() => refreshViewportAnchor()}
            >
              <div
                ref={contentRef}
                className="relative mx-auto w-full pt-7"
                style={{
                  paddingBottom: resolvedBottomPadding,
                  maxWidth: contentWidth ?? 880,
                }}
              >
                {header ? <div className="mb-3.5">{header}</div> : null}
                {showClearMarker && <HistoryClearedMarker />}
                {isLoadingMore && (
                  <div className="pointer-events-none absolute inset-x-0 top-1 flex items-center justify-center">
                    <Spinner size={20} className="text-[var(--msg-tool-text)]" />
                  </div>
                )}

                <GeneratedImagesShownOutsideContext.Provider value>
                <MessageViewport apiRef={messageViewportRef} options={{
                  entries: viewportEntries, scrollRef, itemsRef, followRef: isNearBottomRef,
                  prioritizeViewport,
                  ownerPositionsEntry: focusNeedsWindow,
                  initialAnchor: restoringRef.current ? restoreSnapshotRef.current?.viewportTopKey : undefined,
                  initialHeights: restoringRef.current ? restoreSnapshotRef.current?.itemHeights?.byKey : undefined,
                  heightCacheKey: scrollKey ?? undefined,
                  disabled: shareSelectionActive,
                  onProgrammaticScroll: handleScroll,
                  runProgrammaticScroll: runViewportProgrammaticScroll,
                }}>{(messageViewport) => (
                    <div
                  ref={itemsRef}
                  data-share-selection-active={shareSelectionActive ? '' : undefined}
                  data-automation-inline-layout={automationInlineLayout.active ? '' : undefined}
                  className={cn(
                    'msg-stream-items flex flex-col gap-3.5',
                    shareSelectionActive && 'pl-10',
                    'transition-[padding] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
                  )}
                >
                  {visibleRenderItems.map(function renderRow(item: RenderItem, itemIndex: number): ReactNode { return (
                        <AttachmentCollectionContext.Provider
                          key={item.key}
                          value={messageAttachmentCollections.get(item.key) ?? null}
                        >
                          <ImageGalleryContext.Provider value={sessionImageGallery}>
                          <ImageGalleryScopeContext.Provider value={item.key}>
                            {(() => {
                    const shouldMount = itemIndex < 0 || messageViewport.shouldMount(viewportEntries[itemIndex]);
                    if (!shouldMount && item.type !== 'work_group') {
                      return (
                                  <div key={item.key} data-render-item-key={item.key}
                        data-message-client-id={item.type === 'message' ? item.message.clientId : undefined}
                        data-user-msg-id={item.type === 'message' && item.message.role === 'user'
                          && !item.message.isSyntheticTrigger ? item.message.clientId : undefined}
                        data-message-placeholder="" aria-hidden="true"
                        style={{ height: messageViewport.placeholderHeight(item.key), flexShrink: 0 }} />
                                );
                    }
                    if (item.type === 'silent_turns') {
                      const startsUnread = botUnreadBoundaryKey === item.key;
                      const groupTimestamp = botTimeGroupsByRow.get(item.key);
                      return (
                        <div key={item.key} data-render-item-key={item.key} className="scroll-mt-20">
                          {startsUnread || groupTimestamp !== undefined ? (
                            <BotMessageTimelineHeader startsUnread={startsUnread} groupTimestamp={groupTimestamp} />
                          ) : null}
                          <SilentTurnsBlock
                            item={item}
                            gate={silentTurnGate}
                            revealKey={focusedRowKey === item.key ? pendingFocusRequestKey
                              : railJumpRequest && renderItemContainsClientId(item, railJumpRequest.id)
                                ? `rail:${railJumpRequest.seq}` : undefined}
                            hostSessionId={sessionId}
                            spacer={botReplyColumnSpacer}
                            renderItem={(child) => renderRow(child, -1)}
                          />
                        </div>
                      );
                    }
                    if (item.type === 'fork_origin') {
                      return (
                        <ForkOriginMarker
                          renderItemKey={item.key}
                          key={item.key}
                          onClick={onOpenForkOrigin}
                        />
                      );
                    }

                    if (item.type === 'agent_plan') {
                      return (
                        <div
                          key={item.key}
                          data-render-item-key={item.key}
                          data-inline-plan-key={item.key}
                        >
                          {withAssistantAvatar(botReplyColumnSpacer, (
                            <InlinePlanCard
                              todos={item.todos}
                              animated={
                                isPlanTurnWorking &&
                                !item.sealed &&
                                latestInlinePlanBelongsToActiveTurn &&
                                item.key === latestInlinePlanKey
                              }
                            />
                          ))}
                        </div>
                      );
                    }

                    if (item.type === 'turn_changes') {
                      if (!sessionId) return null;
                      return (
                        <TurnChangesCard
                          key={item.key}
                          renderItemKey={item.key}
                          sessionId={sessionId}
                          changeSet={item.changeSet}
                        />
                      );
                    }

                    if (item.type === 'bot_started_tasks') {
                      const tasks = <BotStartedTasks tasks={item.tasks} replyAccess={item.replyAccess} hostSessionId={sessionId} />;
                      return botReplyColumnSpacer
                        ? withAssistantAvatar(botReplyColumnSpacer, tasks, item.key)
                        : <div key={item.key} data-render-item-key={item.key}>{tasks}</div>;
                    }

                    if (item.type === 'generated_files') {
                      return (
                        <GeneratedFilesCard
                          key={item.key}
                          renderItemKey={item.key}
                          renderBotArtifacts={botReplyColumnSpacer ? renderBotArtifacts : undefined}
                          files={item.files}
                          turnStartMs={item.turnStartMs}
                          turnEndMs={item.turnEndMs}
                          turnSealed={item.turnSealed === true}
                          botArtifacts={simplifiedBotConversation}
                          onVisibilityChange={
                            simplifiedBotConversation ? onGeneratedFilesVisibilityChange : undefined
                          }
                        />
                      );
                    }

                    if (item.type === 'tool_segment') {
                      return (
                        <AgentActionsBlock
                          pluginUi={pluginUi}
                          key={item.key}
                          renderItemKey={item.key}
                          toolCalls={item.toolCalls}
                          resultMap={item.resultMap}
                          resultIsErrorMap={item.resultIsErrorMap}
                          settledIds={item.settledIds}
                          isSessionStreaming={isSessionStreaming}
                        />
                      );
                    }

                    if (item.type === 'agent_task') {
                      const card = (
                        <AgentTaskCard
                          key={item.key}
                          renderItemKey={botReplyColumnSpacer ? undefined : item.key}
                          toolCall={item.toolCall}
                          update={item.update}
                          result={item.result}
                          persistedStatus={item.persistedStatus}
                          fallbackStatus={item.fallbackStatus}
                          durableStatus={item.durableStatus}
                          sessionAgentKind={agentKind}
                          {...(sessionId ? { sessionId } : {})}
                          subagentModel={
                            item.toolCall?.toolUseId
                              ? subagentModelByToolUseId.get(item.toolCall.toolUseId)
                              : undefined
                          }
                        />
                      );
                      return botReplyColumnSpacer
                        ? withAssistantAvatar(botReplyColumnSpacer, card, item.key)
                        : card;
                    }

                    if (item.type === 'subagent_batch') {
                      const batchCard = (
                        <SubagentBatchCard
                          key={item.key}
                          renderItemKey={botReplyColumnSpacer ? undefined : item.key}
                          batchKey={item.key}
                          items={item.items}
                          sessionAgentKind={agentKind}
                          {...(sessionId ? { sessionId } : {})}
                          subagentModelByToolUseId={subagentModelByToolUseId}
                          focusClientId={focusedRenderItemKey === item.key ? focusMessageClientId : undefined}
                          focusRequestKey={focusedRenderItemKey === item.key ? pendingFocusRequestKey : undefined}
                          highlightClientId={focusedRenderItemKey === item.key ? highlightMessageClientId : undefined}
                        />
                      );
                      return botReplyColumnSpacer
                        ? withAssistantAvatar(botReplyColumnSpacer, batchCard, item.key)
                        : batchCard;
                    }

                    if (item.type === 'work_group') {
                      return (
                        <WorkFoldImagesMounted.Provider key={item.key} value={shouldMount}>
                          <WorkGroupRenderItemView
                            item={item}
                            context={workGroupRenderContext}
                            focusClientId={focusedRenderItemKey === item.key ? focusMessageClientId : undefined}
                            focusRequestKey={focusedRenderItemKey === item.key ? pendingFocusRequestKey : undefined}
                            highlightClientId={focusedRenderItemKey === item.key ? highlightMessageClientId : undefined}
                            onJumpToMessage={onJumpToMessage}
                            startsUnread={botUnreadBoundaryKey === item.key}
                            groupTimestamp={botTimeGroupsByRow.get(item.key)}
                            compact={false}
                            companionAvatar={simplifiedBotConversation ? botAvatarFor(item.key) : undefined}
                            companionContinuation={simplifiedBotConversation && botContinuationKeys.has(item.key)}
                          />
                        </WorkFoldImagesMounted.Provider>
                      );
                    }

                    if (item.type === 'ghost_card') {
                      const entry = ghostCardSnapshot.byCallId.get(item.callId);
                      if (!entry || entry.status !== 'ready') return null;
                      if (readGhostCardSupersededBy(entry.html)) return null;
                      const card = (
                        <div
                          key={item.key}
                          {...(botReplyColumnSpacer ? {} : { 'data-render-item-key': item.key })}
                          className="flex flex-col gap-2"
                        >
                          <GhostToolCard
                            callId={item.callId}
                            ghostId={item.ghostId}
                            toolName={item.tool}
                            toolInput={item.toolCall.toolInput ?? null}
                            html={entry.html}
                            animatedHtml={entry.animatedHtml}
                            height={entry.height}
                            running={!item.settled && isSessionStreaming}
                            sessionId={sessionId}
                          />
                          {item.media && item.media.length > 0 ? (
                            <ShareableToolMedia
                              shareId={`${item.key}:media`}
                              items={item.media}
                              sessionId={sessionId}
                              selectionActive={shareSelectionActive}
                            />
                          ) : null}
                        </div>
                      );
                      return botReplyColumnSpacer
                        ? withAssistantAvatar(botReplyColumnSpacer, card, item.key)
                        : card;
                    }

                    if (item.type === 'tool_media') {
                      return (
                        <ShareableToolMedia
                          key={item.key}
                          renderItemKey={item.key}
                          shareId={item.key}
                          items={item.items}
                          sessionId={sessionId}
                          selectionActive={shareSelectionActive}
                          replyColumnSpacer={botReplyColumnSpacer}
                        />
                      );
                    }

                    const msg = item.message;

                    if (msg.role === 'thinking') {
                      return (
                        <ThinkingCard
                          key={item.key}
                          renderItemKey={item.key}
                          blockKey={msg.clientId}
                          content={msg.content}
                          isStreaming={msg.isStreaming}
                          startedAt={msg.thinkingStartedAt}
                          durationMs={msg.thinkingDurationMs}
                          isRedacted={msg.thinkingRedacted}
                        />
                      );
                    }

                    const pending = item.pending === true;
                    const shareable = !pending && Boolean(sessionId) && Boolean(msg.clientId) && isShareableMessage(msg);
                    const messageNode = pending && renderPendingMessage ? renderPendingMessage(msg, pluginUi) : (
                      <MessageItem
                        pluginUi={pluginUi}
                        message={msg}
                        toolResult={singleResultMap.get(msg.clientId)}
                        workingDir={workingDir}
                        sessionId={sessionId}
                        sessionTitle={sessionTitle}
                        agentKind={agentKind}
                        remoteHostId={remoteHostId}
                        viewerAccountId={viewerAccountId}
                        catalogDeviceId={catalogDeviceId}
                        errorProviderDirectory={errorProviderDirectory}
                        sessionRunning={isSessionStreaming}
                        assistantForkBlocked={shouldBlockAssistantFork(
                          isSessionStreaming,
                          msg,
                          assistantsWithFollowingUserBoundary,
                        )}
                        assistantIsTurnFinal={turnFinalAssistantClientIds.has(msg.clientId)}
                        progressDisclosure={!shareSelectionActive && progressIds.has(msg.clientId)
                          ? (pendingFocusRequestKey && focusMessageClientId === msg.clientId ? 'reveal' : 'available')
                          : undefined}
                        userTurnUsageDetails={userTurnUsageDetailsByAssistantId.get(msg.clientId)}
                        isFirstUserMessage={msg.clientId === firstUserMessageClientId}
                        isLastUserMessage={msg.clientId === lastUserMessageClientId}
                        isLastUserInput={msg.clientId === lastUserInputClientId}
                        isContinuationTurnOwner={msg.clientId === continuationTurnClientId}
                        continuationInFlightProjectionCapability={
                          continuationInFlightProjectionCapability
                        }
                        isActiveError={msg.role === 'error' && msg.clientId === activeErrorClientId}
                        onViewBalance={msg.role === 'error' ? onViewBalance : undefined}
                        onReselectFailedModel={msg.role === 'error' && msg.clientId === messages.at(-1)?.clientId
                          ? onReselectFailedModel : undefined}
                        onRetryError={
                          msg.role === 'error' && msg.clientId === retryErrorClientId ? onRetryError : undefined
                        }
                        savedInterruptedReply={showSavedPiInterruptedReplies && msg.role === 'error'
                          && hasSavedPiInterruptedReply(messages, msg)}
                        localFileRefs={localFileRefs}
                        assistantAvatar={botAvatarFor(item.key)}
                        simplifiedBotConversation={simplifiedBotConversation}
                        starterOptionsLocked={Boolean(lastUserMessageClientId)}
                        sessionSource={sessionSource}
                        canConfigureAutoReview={canConfigureAutoReview}
                        canOpenPluginSettings={canOpenPluginSettings}
                        readOnly={readOnly}
                        onDiagnoseError={onDiagnoseError}
                        ownerDeviceId={ownerDeviceId}
                        askUserFollowUpEntry={
                          msg.role === 'ask_user' && msg.askUserRequestId
                            ? askUserFollowUpIndex.get(msg.askUserRequestId) ?? null
                            : null
                        }
                        askUserSourceTarget={
                          msg.role === 'ask_user'
                            ? askUserSourceTargets.get(msg.clientId) ?? null
                            : null
                        }
                        reopenAskFollowUp={msg.role === 'ask_user' && msg.clientId === reopenAskClientId}
                        onJumpToMessage={onJumpToMessage}
                      />
                    );
                    const highlightClass =
                      highlightMessageClientId === msg.clientId
                        ? CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS
                        : undefined;
                    const shareAttributes = shareable
                      ? {
                          [SHARE_SESSION_ATTR]: sessionId,
                          [SHARE_MESSAGE_ATTR]: msg.clientId,
                        }
                      : {};
                    if (simplifiedBotConversation) {
                      const groupTimestamp =
                        msg.systemCardType === 'voice-call'
                          ? undefined
                          : botTimeGroupsByRow.get(item.key);
                      const startsUnread = botUnreadBoundaryKey === item.key;
                      const continued = botContinuationKeys.has(item.key) && !startsUnread && groupTimestamp === undefined;
                      return (
                        <div
                          key={item.key}
                          data-render-item-key={item.key}
                          data-message-client-id={msg.clientId}
                          className={cn(
                            'scroll-mt-20 rounded-xl',
                            continued && '-mt-2.5',
                            CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
                            highlightClass,
                          )}
                        >
                          {startsUnread || groupTimestamp !== undefined ? (
                            <BotMessageTimelineHeader startsUnread={startsUnread} groupTimestamp={groupTimestamp} />
                          ) : null}
                          <div {...shareAttributes} className={cn(shareable && 'relative')}>
                            {shareable && shareSelectionActive ? (
                              <ShareMessageCheckbox clientId={msg.clientId} />
                            ) : null}
                            {((msg.role === 'assistant' && msg.systemCardType === 'mcp-app') ||
                              (msg.role === 'user' && !msg.systemCardType && msg.hookSource))
                              ? withAssistantAvatar(botReplyColumnSpacer, messageNode)
                              : messageNode}
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={item.key}
                        data-render-item-key={item.key}
                        data-message-client-id={msg.clientId}
                        data-automation-pair={automationInlineLayout.pairedKeys.has(item.key) ? '' : undefined}
                        data-automation-pair-aligned={automationInlineLayout.alignedKeys.has(item.key) ? '' : undefined}
                        {...shareAttributes}
                        className={cn(
                          'scroll-mt-20 rounded-xl', CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
                          shareable && 'relative',
                          highlightClass,
                        )}
                      >
                        {shareable && shareSelectionActive ? (
                          <ShareMessageCheckbox clientId={msg.clientId} />
                        ) : null}
                        {messageNode}
                      </div>
                    );
                  })()}
                          </ImageGalleryScopeContext.Provider>
                          </ImageGalleryContext.Provider>
                        </AttachmentCollectionContext.Provider>
                      ); })}
                </div>
                  )}</MessageViewport>
                </GeneratedImagesShownOutsideContext.Provider>
                {section && onResumeTimeline && (
                  <div className="flex items-center justify-center gap-2 border-t border-border py-2" data-history-gap>
                    {following.needsManualLoad && (
                      <Button variant="secondary" tone="quiet" size="sm" loading={following.loading} onClick={async () => {
                        if (await following.loadFollowing() === 'failed') toast.error(t('ccAgent.search.jumpFailed'));
                      }}>{t('chat.loadFollowingMessages')}</Button>
                    )}
                    <Button variant="secondary" tone="quiet" size="sm" onClick={() => void onResumeTimeline()}>
                      {t('chat.jumpToBottom')}
                    </Button>
                  </div>
                )}
                {!section && footer ? (
                  <div className="mt-3.5" data-message-stream-footer>{footer}</div>
                ) : null}
              </div>
            </div>

            <NewMessageIndicator
              visible={!isNearBottom && unreadCount > 0}
              count={unreadCount}
              onClick={section ? () => void onResumeTimeline?.() : scrollToBottomSmooth}
              bottomOffset={indicatorBottomOffset}
            />

            <JumpToBottomChip
              visible={(showJumpDown || isTurnTopAnchored) && unreadCount === 0 && !isNearBottom}
              onClick={section ? () => void onResumeTimeline?.() : scrollToBottomSmooth}
              bottomOffset={indicatorBottomOffset}
            />

            {navRailEnabled && (
              <MessageNavRail
                entries={navRailEntries}
                loadedEntryIds={loadedNavEntryIds}
                hasMoreOlder={hasMoreOlderNavIndex}
                onLoadOlder={handleLoadOlderNavIndex}
                scrollRef={scrollRef}
                contentMaxWidth={getContentWidth?.() || 880}
                getContentMaxWidth={getContentWidth}
                bottomOffset={resolvedBottomPadding}
                onJump={handleNavRailJump}
                onNavCoverageChange={setNavRailCoversNav}
                sessionId={sessionId}
                viewerAccountId={viewerAccountId}
                remoteDeviceId={originDeviceId(sessionFileValue.origin) ?? ownerDeviceId ?? undefined}
                resetKey={sessionId}
              />
            )}

            <PrevMessageJumpChipHost
              scrollRef={scrollRef}
              portalTarget={chipSlot}
              userMessageIds={userMessageIds}
              previewById={previewById}
              resetKey={sessionId}
              enabled={Boolean(chipSlot) && !navRailCoversNav}
              onJump={handlePrevUserMsgJump}
            />

          </div>
        </>
      </GhostFulfillmentContext.Provider>
      </MemoryEntryInspectorProvider>
      </FilePreviewLightboxProvider>
      </PrLinkAddScope>
    </ChatSessionFileProvider>
  );
}

export function withAssistantAvatar(
  avatar: ReactNode | undefined,
  bubble: ReactNode,
  renderItemKey?: string,
): ReactNode {
  if (!avatar) return bubble;
  return (
    <div
      className="flex items-start gap-2.5"
      {...(renderItemKey ? { 'data-render-item-key': renderItemKey } : {})}
    >
      <span className="mt-0.5 inline-flex shrink-0">{avatar}</span>
      <div className="min-w-0 flex-1">{bubble}</div>
    </div>
  );
}

export const MessageItem = memo(function MessageItem({
  pluginUi,
  message,
  toolResult,
  workingDir,
  sessionId,
  sessionTitle,
  agentKind,
  remoteHostId,
  viewerAccountId,
  catalogDeviceId,
  errorProviderDirectory,
  sessionRunning,
  assistantForkBlocked,
  assistantIsTurnFinal,
  progressDisclosure,
  userTurnUsageDetails,
  isFirstUserMessage,
  isLastUserMessage,
  isLastUserInput,
  isContinuationTurnOwner,
  continuationInFlightProjectionCapability,
  isActiveError,
  onRetryError,
  onViewBalance,
  onReselectFailedModel,
  savedInterruptedReply,
  localFileRefs,
  assistantAvatar,
  simplifiedBotConversation,
  starterOptionsLocked,
  sessionSource,
  canConfigureAutoReview,
  canOpenPluginSettings,
  readOnly = false,
  onDiagnoseError,
  ownerDeviceId,
  askUserFollowUpEntry,
  askUserSourceTarget,
  reopenAskFollowUp = false,
  onJumpToMessage,
}: {
  pluginUi: PluginUiMessageCandidates;
  message: ChatMessage;
  toolResult?: string;
  workingDir: string;
  sessionId?: string;
  sessionTitle?: string | null;
  remoteHostId?: string | null;
  viewerAccountId?: string | null;
  catalogDeviceId?: string | null;
  errorProviderDirectory?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
  agentKind?: 'cc' | 'codex' | 'pi';
  sessionRunning?: boolean;
  assistantForkBlocked?: boolean;
  assistantIsTurnFinal?: boolean;
  progressDisclosure?: 'available' | 'reveal';
  userTurnUsageDetails?: TurnUsageDetails;
  isFirstUserMessage?: boolean;
  isLastUserMessage?: boolean;
  isLastUserInput?: boolean;
  isContinuationTurnOwner?: boolean;
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  isActiveError?: boolean;
  onRetryError?: () => Promise<void>;
  onViewBalance?: () => void;
  onReselectFailedModel?: () => void;
  savedInterruptedReply?: boolean;
  localFileRefs: readonly KnownLocalFileRef[];
  assistantAvatar?: ReactNode;
  simplifiedBotConversation?: boolean;
  starterOptionsLocked?: boolean;
  sessionSource?: string | null;
  canConfigureAutoReview?: boolean;
  canOpenPluginSettings?: boolean;
  readOnly?: boolean;
  onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
  ownerDeviceId?: string | null;
  askUserFollowUpEntry?: AskUserFollowUpEntry | null;
  askUserSourceTarget?: AskQuestionContextTarget | null;
  reopenAskFollowUp?: boolean;
  onJumpToMessage?: (clientId: string) => void;
}) {
  const [messageSnapshot] = useState(() =>
    message.role === 'assistant' && !message.isStreaming && canReuseSyntax(message.content) ? message : undefined,
  );
  if (message.role === 'user' && message.systemCardType === 'input-handoff') {
    const record = readInputHandoffRecordData(message.systemCardData);
    return record ? <InputHandoffRecordRow record={record} at={message.createdAt} /> : null;
  }
  if (message.role === 'user' && message.systemCardType) {
    return (
      <SystemCard
        cardType={message.systemCardType}
        catalogDeviceId={catalogDeviceId}
        providers={errorProviderDirectory}
        data={message.systemCardData}
        sessionId={sessionId}
        workingDir={workingDir}
        voiceCallAssistantLabel={simplifiedBotConversation ? undefined : 'Cindy'}
        onDiagnoseError={onDiagnoseError}
        autoResumeInFlight={isAutoResumeRowInFlight({
          isContinuationTurnOwner: isContinuationTurnOwner === true,
          sessionRunning: sessionRunning === true,
          isLastUserInput: isLastUserInput === true,
          projectionCapability: continuationInFlightProjectionCapability ?? 'unknown',
        })}
      />
    );
  }
  if (message.isSyntheticTrigger) return null;
  const isCloudOnly = isCloudScrollbackMessage(message);
  switch (message.role) {
    case 'user':
      return (
        <>
          <UserMessage
            pluginUi={pluginUi}
            sharedAuthorName={message.sharedAuthorName}
            sharedAuthorMemberId={message.sharedAuthorMemberId}
            sharedAuthorAccountId={message.sharedAuthorAccountId}
            viewerAccountId={viewerAccountId}
            workingDir={workingDir}
            content={message.content}
            quotesEncoded={message.quotesEncoded}
            agentReferences={message.agentReferences}
            pastedTextRanges={message.pastedTextRanges}
            slashCommandRanges={message.slashCommandRanges}
            images={message.images}
            files={message.files}
            createdAt={message.createdAt}
            sessionId={sessionId}
            agentKind={agentKind}
            remoteHostId={remoteHostId}
            messageClientId={message.clientId}
            sessionRunning={sessionRunning}
            isFirstUserMessage={isFirstUserMessage}
            isLastUserMessage={isLastUserMessage}
            isPendingPersist={message.isPendingPersist}
            cloudOnly={isCloudOnly}
            automationOrigin={message.automationOrigin}
            hookSource={message.hookSource}
            sourceDevice={message.sourceDevice}
            dispatchRoute={message.dispatchRoute}
            sourcePlugin={message.sourcePlugin}
            delivery={message.delivery}
            queuedBatchHeadClientId={message.queuedBatchHeadClientId}
            goalBadge={message.goalBadge}
            blockedByGhost={message.blockedByGhost}
            inputNotice={message.inputNotice}
            simplifiedBotConversation={simplifiedBotConversation}
            replyQuote={message.replyQuote}
          />
          {message.usageLimitAutoResumeInfo && (
            <SystemCard
              cardType="auto-resume"
              data={message.usageLimitAutoResumeInfo}
              sessionId={sessionId}
              workingDir={workingDir}
            />
          )}
        </>
      );
    case 'assistant':
      if (message.systemCardType === 'mcp-app') {
        return sessionId ? (
          <McpAppCard sessionId={sessionId} clientId={message.clientId}
            title={String(message.systemCardData?.title ?? '')}
            plugin={message.systemCardData?.plugin} customMcp={message.systemCardData?.customMcp} initialHeight={message.systemCardData?.initialHeight}
            fallbackText={String(message.systemCardData?.fallbackText ?? '')} />
        ) : null;
      }
      if (message.systemCardType) {
        const card = (
          <SystemCard
            cardType={message.systemCardType}
            catalogDeviceId={catalogDeviceId}
            providers={errorProviderDirectory}
            data={message.systemCardData}
            sessionId={sessionId}
            workingDir={workingDir}
            voiceCallAssistantLabel={simplifiedBotConversation ? undefined : 'Cindy'}
            onDiagnoseError={onDiagnoseError}
          />
        );
        return simplifiedBotConversation && (message.systemCardType === 'bot-session-task'
          || message.systemCardType === 'bot-session-task-result'
          || message.systemCardType === 'bot-session-task-message'
          || message.systemCardType === 'bot-direct-message')
          ? withAssistantAvatar(
              assistantAvatar ? (
                <span aria-hidden="true" className="invisible">
                  {assistantAvatar}
                </span>
              ) : undefined,
              card,
            )
          : card;
      }
      return withAssistantAvatar(
        assistantAvatar,
        <>
          <MessageSourceLabels sourceGroup={message.sourceGroup} align="start" />
          <AssistantMessage
            messageSnapshot={messageSnapshot}
            pluginUi={pluginUi}
            workingDir={workingDir}
            localFileRefs={localFileRefs}
            currentSessionId={sessionId}
            currentSessionTitle={sessionTitle}
            content={message.content}
            isStreaming={message.isStreaming}
            createdAt={message.createdAt}
            messageClientId={message.clientId}
            replyToClientId={message.replyToClientId}
            agentKind={agentKind}
            remoteHostId={remoteHostId}
            forkBlocked={assistantForkBlocked}
            cloudOnly={isCloudOnly}
            sessionRunning={sessionRunning}
            progressDisclosure={progressDisclosure}
            showActionBar={Boolean(assistantIsTurnFinal) && !assistantForkBlocked}
            turnMoney={message.turnMoney}
            turnCostUsd={message.turnCostUsd}
            turnCostIsEstimate={message.turnCostIsEstimate}
            userTurnMoney={message.userTurnMoney}
            userTurnCostUsd={message.userTurnCostUsd}
            userTurnCostIsEstimate={message.userTurnCostIsEstimate}
            turnUsageDetails={message.turnUsageDetails}
            userTurnUsageDetails={userTurnUsageDetails}
            modelMismatch={message.modelMismatch}
            failedSamplingAttempt={message.failedSamplingAttempt}
            ghostReplyPending={message.ghostReplyPending}
            simplifiedBotConversation={simplifiedBotConversation}
            botLearning={simplifiedBotConversation || sessionSource !== 'bot' ? message.botLearning : undefined}
            memoryReads={simplifiedBotConversation || sessionSource !== 'bot' ? message.memoryReads : undefined}
            botStarterOptions={message.botStarterOptions}
            starterOptionsLocked={starterOptionsLocked}
            botTaskResults={message.turnCompleted === true ? message.botTaskResults : undefined}
            botStartedTasks={message.botStartedTasks}
            replyAccess={message.replyAccess}
          />
        </>,
      );
    case 'tool_use':
      return (
        <ToolCallCard
          toolName={message.toolName ?? ''}
          toolInput={message.toolInput}
          summary={getToolSummary(message.toolName ?? '', message.toolInput)}
          toolResult={toolResult}
        />
      );
    case 'tool_result':
      return null;
    case 'ask_user':
      return (
        <AskUserQuestionBubble
          ownerDeviceId={ownerDeviceId}
          message={message}
          sessionId={sessionId}
          readOnly={readOnly}
          followUpEntry={askUserFollowUpEntry}
          sourceContextTarget={askUserSourceTarget}
          autoOpenFollowUp={reopenAskFollowUp}
          onJumpToMessage={onJumpToMessage}
        />
      );
    case 'plan_review':
      return (
        <PlanReviewBubble
          message={message}
          workingDir={workingDir}
          currentSessionId={sessionId}
          currentSessionTitle={sessionTitle}
          localFileRefs={localFileRefs}
        />
      );
    case 'error':
      if (message.errorReason === APP_EXIT_INTERRUPTED_REASON) return null;
      if (isActiveError) return null;
      return (
        <ErrorMessageCard
          message={message.content}
          savedInterruptedReply={savedInterruptedReply}
          reason={message.errorReason}
          providerId={message.errorProviderId}
          usageResetAt={message.errorUsageResetAt}
          providers={errorProviderDirectory}
          reconnectHandoff={message.reconnectHandoff}
          modelGroupRecoveryStop={message.modelGroupRecoveryStop}
          toolLoop={message.toolLoop}
          outputLimit={message.outputLimit}
          actionRequired={message.actionRequired}
          sessionSource={sessionSource}
          canConfigureAutoReview={canConfigureAutoReview}
          canOpenPluginSettings={canOpenPluginSettings}
          onDiagnose={onDiagnoseError}
          onRetry={onRetryError}
          onViewBalance={onViewBalance}
          onReselectFailedModel={onReselectFailedModel}
        />
      );
    case 'thinking':
      return (
        <ThinkingCard
          content={message.content}
          isStreaming={message.isStreaming}
          startedAt={message.thinkingStartedAt}
          durationMs={message.thinkingDurationMs}
          isRedacted={message.thinkingRedacted}
        />
      );
    default:
      return null;
  }
});
