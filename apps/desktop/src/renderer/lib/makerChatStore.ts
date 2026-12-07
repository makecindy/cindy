import { isBotGroupInTaskClientId } from '../../shared/botGroupChat';
import { recordGithubStarPromptSend, recordGithubStarPromptCompletion } from './githubStarPrompt';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { pendingGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import { isExecutionPausedLocks, isHiddenPendingQueueClientId, isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { applySessionRebalancePreferencePatch } from '@/features/provider-group/sessionRebalanceCache';
import { hasUnpausedQueuedInput } from '@/features/cc-agent/lib/queuedInputStatus';
import { isVoiceCallTaskMessage } from '../../shared/voiceConversation';
import { remoteAgentLimitErrorKey } from '../../shared/remoteAgentLimits';
import { chatRemoteErrorGuidanceKey } from './autoReviewUnavailableGuidance';
import { sharedTaskRecoveryReason } from '../../shared/sharedTaskRecovery';
import { readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import {
  asyncQuestionNeedsSupplement, asyncQuestionReplyDisplayText, formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId,
  normalizeAskQuestionResponder, normalizeAskSkippedKeys, remoteInteractionHandling,
  type AskQuestionResponder,
} from '@cindy/maker-shared/interaction';
import { clearComposerTypingActivity, isComposerTypingRecently } from './composerTypingActivity';
import { findErrorTailMessage } from './errorTailMessage';
import { receiveTokenSpeedSnapshot, type TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { remotePluginSetupErrorCode, type PluginSetupCommandError } from './pluginSetupCommandError';
export type { PluginSetupCommandError } from './pluginSetupCommandError';
import { emitTaskTagCatalog } from '@/features/task-tags/taskTagEvents';
import { normalizeTaskTags } from '@cindy/maker-shared';
import { createPluginRelayImSource, type ImMessageSource } from '../../shared/imMessageSource';
import { splitPluginMessage } from '../../shared/pluginMessage';
import { sharedTaskAuthorMemberId, sharedTaskAuthorName } from '@cindy/maker-shared';
import { readBotAuthorizationCard } from '../../shared/botAuthorization';
import { readBotStarterOptions } from '../../shared/botStarterOptions';
import { applyCindyMakeCardAttention } from './cindyMakeAttention';
import { confirmRemoteUsers, reserveRemoteUser } from './remoteUserHandoff';
import { readRemoteHistoryCache, remoteHistoryCacheWriter } from './remoteHistoryCache';
import { encodeRemoteHistory, fitsRemoteHistoryCache } from '../../shared/remoteHistoryCache';
import { createPluginSecretPresentation, createPluginConnectionPresentation } from '../../shared/pluginOauth';
import { TOOL_RESULT_PERSIST_CONTENT_LIMIT } from '../../shared/toolResultPersistCap';
import { parsePluginConnectionInput, type InputHandoffSnapshot } from '@cindy/device-link';
/**
 * makerChatStore — Module-level store for Maker chat (Claude / Codex), sharded by sessionId.
 * ---------------------------------------------------------------------------
 * This store replaces the previous hook-local state in `useCCAgentChat`. The
 * hook used to keep `messages / isStreaming / agentStatus / refs...` in a
 * single React instance, which meant switching `sessionId` wiped the state
 * of the previous session and — worse — the effect cleanup called
 * `stopCCAgentSession`, killing the running SDK query in the main process.
 *
 * Here every session owns its own `SessionChatState` slice inside a module-
 * level `Map`. IPC events are received through a single global listener
 * (installed once via `initGlobalListeners`) and routed to the correct slice
 * by `event.sessionId`. Components subscribe to a single slice via
 * `useSyncExternalStore`; slices for other sessions keep updating in the
 * background and are preserved across switches.
 *
 * Preserved semantics:
 * - F-CHAT-2 auto-naming (Haiku + 3s fallback, once per session)
 * - F-CHAT-3 tool_use / tool_result / assistant persistence
 * - F-SYNC-2 paginated loadOlderMessages
 * - User-initiated stopSession (NOT called on session switch anymore)
 */

import { HISTORY_VIEW_VERSION, HISTORY_WORK_PATCH_CHANNEL, HistoryViewController, isHistoryViewUnavailable, mapHistoryViewMessages, historyViewLeaves, historyWorkSummaries, historyPrefetchVersion, historySnapshotCovers, historySnapshotForCache, selectHistoryPrefetchSessions, type HistoryViewPage, type HistoryDetailPage, type HistoryWorkPatch } from '@cindy/maker-shared/message-window';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import { nextHistoryCacheReceipt, isHistoryCacheReceipt, historyCacheReceiptFollows, mergeHistoryPrefetchRequest, readContinuousHistoryPage, type HistoryCacheReceipt, type HistoryPrefetchRequest } from '@cindy/maker-shared/message-window';
import { isHistoryDetailTool, hasVisibleHistoryResult, historyViewEndMs } from '@cindy/maker-shared/message-window';
import { SESSION_SYNC_CHANNEL, projectionContainsInput, remoteInputRefusal, type UnsentInputMutation } from '@cindy/device-link';
import { isRemoteTextDelta, readRemoteTextSnapshot, reconcileRemoteText, consumeRemoteSessionSync } from '@cindy/maker-shared/message-window';
import { compactAcpToolInput } from '@cindy/maker-shared/tool-use-descriptor';
import { mergeTruncatedToolPresentation, parseMessageToolUse, type AcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { isPluginInstanceKey } from '../../shared/pluginIdentity';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion';
import { isPluginEngineKind, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines';
import {
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isCindyGatewayProviderId,
  isGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
  parseAgentErrorCode,
  localizeSubscriptionAccountError,
  localizeUnavailableModelGroup,
} from '@cindy/maker-shared/error-redaction';
import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import {
  applyCodexPlanSnapshotOnDone,
  readAcpPlanTerminal,
  getLatestMessageTodoState,
  isAgentPlanToolName,
  isSubagentParentToolUseId,
  markCodexPlanTurnFailed,
} from '@cindy/maker-shared/message-render';
import {
  normalizeAgentTaskTerminalStatus,
  normalizeSubagentLastToolSummary,
  normalizeSubagentRecentActivities,
  normalizeWorkflowProgressEntries,
  type AgentTaskTerminalStatus,
  type SubagentRecentActivity,
  type WorkflowProgressEntry,
  reportedSubagentActivity, type ReportedSubagentActivity,
} from '@cindy/maker-shared/agent-task';
import {
  isProductTurnDoneEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { parseToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';
import type { AgentMeta, MessageRole, Message, MessageAutomationOrigin } from '@/lib/ccAgent.types';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { cancelPendingGhostCardTaskAutoArchive } from '@/cindy-brain/ghostCardTaskArchive';
import {
  clearSilentTurnArchivePending,
  markSilentTurnArchivePending,
} from '@/lib/silencedSessionDoneStore';
import {
  readMessageSourceDevice,
  readMessageDispatchRoute,
  readMessageSourceGroup,
  readMessageSourcePlugin,
  type MessageSourceDevice,
  type MessageSourceGroup,
  type MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import {
  type AttachedFile,
  type MentionedResource,
  type SerializedAttachedFile,
} from '@/lib/fileTypes';
import type {
  AgentInputCreateOpts,
  AgentInputProjection,
  ReconnectHandoff,
  AgentInputQueuedMessage,
  AgentInputRecovery,
  AgentInputSessionRef,
  AgentInputReference,
} from '../../shared/agentInputQueue';
import { normalizeAgentInputClearBoundaryMs } from '../../shared/agentInputQueue';
import { hasUserVisibleText } from '../../shared/visibleText';
import { readReviewRunMeta } from '../../shared/reviewRun';
import { readBotCollaborationMeta } from '../../shared/botCollaboration';
import { readBotDirectMessageMeta } from '../../shared/botDirectMessage';
import {
  deriveAutoTitleSeed,
  extractSessionRefDevices,
  reconcileSessionRefsForText,
  selectSessionRefsForHydration,
  type AutoTitleFallbackLabels,
  type AutoTitleSeed,
} from '../../shared/agentInputQueue';
import { providerSecretStorageKey } from '../../shared/providerSecrets';
import {
  GHOST_HOST_NOTICE_KEYS,
  GHOST_SECRET_VALUE_MAX_CHARS,
  GHOST_SETUP_MAX_INTERACTION_STEPS,
  isGhostSetupErrorCode,
} from '../../shared/ghost';
import type {
  GhostSetupActionKind,
  GhostSetupAllowedAction,
  GhostSetupErrorCode,
  GhostSetupStepPhase,
} from '../../shared/ghost';
import * as messageService from '@/lib/messageService';
import { parseMcpAppHistory } from '@cindy/maker-shared/mcp-apps';
import * as sessionService from '@/lib/sessionService';
// device-link 透明传输:远程(被控设备)会话的操作/读取走隧道,本地会话零变化。
import {
  makerApiFor,
  assistRemotePluginOauth,
  submitRemotePluginSecret,
  submitRemotePluginConnection,
  makerApiForDevice,
  getSessionFor,
  listMessagesFor,
  aroundMessagesFor,
  aroundMessagesByClientIdFor,
  aroundMessagesByClientIdForDevice,
  dismissErrorMessageFor,
  isRemoteSession,
  isRemoteSessionSticky,
  prewarmSessionFor,
  type RoutableMaker,
} from '@/lib/makerTransport';
import {
  remoteProjectsStore,
  isRemoteDeviceMarkedDisconnected,
  requestRemoteReseed,
} from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { inputHandoffDialogHasContent, isInputHandoffAwaitingOwner, parsePendingInputHandoff } from '@/features/input-handoff/inputHandoffModel';
import { clearCachedMessages, readCachedMessages, persistListMessage, sessionCacheInvalidationToken } from '@/features/device-link/mirrorCacheClient';
import {
  noteRemoteSessionSyncCompleted,
  noteRemoteSessionSyncStarted,
  setRemoteTerminalErrorProbe,
} from '@/lib/sessionAttentionStore';
import {
  applyRemoteSessionActivity,
  removeRemoteSessionActivityEntry,
} from '@/features/device-link/remoteSessionActivityStore';
import { setMirrorEffort, setMirrorFast } from '@/state/deviceLinkModelMirror';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared, emitPatch } from '@/lib/sessionsBus';
import { clearSessionStarting, markSessionStarting, noteStartingTerminal } from '@/lib/sessionStartingStore';
import { createLogger } from '@/lib/logger';
import {
  traceRemoteSendAccepted,
  traceRemoteSendDispatching,
  traceRemoteSendDropped,
  traceRemoteSendEcho,
  traceRemoteSendRegistered,
} from '@/lib/remoteSendTrace';
import {
  markSessionAutomaticHistoryLoadCompleted,
  readSessionScroll,
  resetSessionAutomaticHistoryLoadCompletion,
  sessionScrollKey,
} from '@/lib/sessionScrollStore';
import {
  isInsideMainContiguousRun,
  mainContiguousRunStartIndex,
  type LoadedWindowIsland,
} from '@/lib/searchJumpTargeting';
import { extractIpcError, extractRemoteOptionalReadMiss, hostProfileHoldI18nKey } from '@/utils/ipcError';
import { tryBeginAgentSendDispatch } from '@/lib/agentSwitchCoordinator';
import { getUserPrompt } from '@/lib/userPromptStore';
import { getMakerMemoryEnabled } from '@/lib/memorySettingsStore';
import {
  isRemoteDataOwnerPushCurrent,
  resetRemoteDataOwnerPushFence,
} from '@/lib/remoteDataOwnerPushFence';
import {
  buildUserMessageAttachmentPayload,
  type RenderImageAttachment,
} from '@/lib/messageAttachmentPayload';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import {
  parseIssueEnvHarness,
  parseIssueEnvModelId,
  parseIssueEnvRegion,
  parseOptionalGithubUserIdentity,
  parseIssueSuggestedPublicName,
  parseIssueSubmissionIdentity,
  type IssueSubmissionIdentity,
} from '@/lib/issueConfirmPayload';
import type { IssueHarness } from '../../shared/issueRuntimeMetadata';
import { resolveStaleCodexSubscriptionValueEstimate } from '../../shared/codexSubscriptionValue';
import { normalizeTurnUsageDetails, type TurnUsageDetails } from '../../shared/turnUsageDetails';
import {
  legacyUsdMoney,
  normalizeRegionalMoney,
  type RegionalMoney,
} from '../../shared/regionalMoney';
import type { PersistedSessionReferenceMetadata } from '../../shared/sessionReferenceMetadata';
import { isSessionUpgrading } from '@/state/ccMgrUpgradeStore';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { openPluginTaskTab } from '@/features/right-sidebar/lib/openPluginTaskTab';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import {
  extractUsageLimitRecoveryHint,
  type UsageLimitRecoveryHint,
} from '@/lib/usageLimitRecovery';
import { hasProviderErrorDetails } from '@/utils/streamInterruptError';
import { parseReconnectAttemptMessage } from '@/utils/networkError';
import { isOverloadErrorMessage, matchesOverloadRetryError, parseOverloadRetryProgress } from '@/utils/overloadError';
import { parseTerminalRateLimitRetryProgress, TERMINAL_RATE_LIMIT_RETRY_REASON } from '@/utils/rateLimitRetry';
import {
  collectInlineMessageReferenceKeys,
  modelRetryCounts,
  readModelRecoveryAction,
  readModelRequestRetry,
} from '@cindy/maker-shared/agent-input-projection';

import {
  isAnnotationBurnInError,
  materializeAnnotatedAttachmentsForSend,
  needsAnnotationMaterialize,
} from '@/lib/annotationBurnIn';
import {
  annotationStrokesEqual,
  queuedAnnotationEditMeta,
  toEditableAnnotatedAttachment,
} from '@/lib/annotationRestore';

const log = createLogger('CcAgentChatStore');
// perf-baseline(与 MessageStream / sidebar 的 perf/session-switch 探针同通道):
// history:ingest 量化首次历史加载的同步摄取段(mapServerMessages + mergeMessages
// + setState),用于会话切换卡顿归因;<30ms 不打,避免噪音。
const perfLog = createLogger('perf/session-switch');
export const EMPTY_TASK_UPDATES: ReadonlyMap<string, AgentTaskUpdate> = new Map();
/** Max consecutive legacy CC/XD auto auth-retries per remote session before surfacing the error. */
const MAX_REMOTE_AUTH_RETRIES = 2;
/** Bound best-effort main-side /clear guard arming so local cleanup cannot hang forever. */
const CLEAR_SESSION_GUARD_TIMEOUT_MS = 500;
const REMOTE_CONTENT_TRUNCATED_PLACEHOLDER = '[remote content truncated: payload too large]';

const REMOTE_HEAVY_INBOUND_CHANNELS: ReadonlySet<string> = new Set([
  SESSION_SYNC_CHANNEL,
  'maker:event',
  'maker:status-changed',
  'maker:input:projection',
  'maker:interaction-request',
  'maker:interaction-dismissed',
  'local-db:messages:created',
  'usage:message-turn-cost',
  'maker:session-model-pref:changed',
]);

type RemoteTerminalSessionTombstone = {
  deviceId: string;
  status: 'deleted' | 'archived';
};

/**
 * A terminal session push is a lifecycle boundary, not just another clear.
 * Keep that fact outside the evictable session slice so late remote frames
 * cannot call getOrCreateState and resurrect a deleted/archived task.
 */
const remoteTerminalSessionTombstones = new Map<string, RemoteTerminalSessionTombstone>();

function markRemoteTerminalSessionTombstone(
  deviceId: string,
  sessionId: string,
  status: 'deleted' | 'archived',
): void {
  const previous = remoteTerminalSessionTombstones.get(sessionId);
  if (previous?.status === 'deleted') return;
  remoteTerminalSessionTombstones.set(sessionId, { deviceId, status });
}

function isRemoteTerminalSessionTombstoned(sessionId: string, deviceId: string): boolean {
  const tombstone = remoteTerminalSessionTombstones.get(sessionId);
  return tombstone !== undefined && tombstone.deviceId === deviceId;
}

function isRemoteDeletedSessionSendBlocked(sessionId: string): boolean {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return false;
  return (
    remoteTerminalSessionTombstones.get(sessionId)?.deviceId === deviceId &&
    remoteTerminalSessionTombstones.get(sessionId)?.status === 'deleted'
  );
}

/**
 * Archived tasks may be explicitly unarchived.  Only an authoritative active
 * session row from a fresh remote snapshot can release that tombstone; an
 * out-of-order `status: active` patch is intentionally ignored and merely
 * requests a reseed through remoteProjectsStore.
 *
 * 读分片里的权威行,不读投影:恢复写库仍在途时,乐观叠加层已把行投影成 active,
 * 写库失败回滚后墓碑却已经没了。
 */
function releaseArchivedRemoteTerminalTombstones(): void {
  if (remoteTerminalSessionTombstones.size === 0) return;
  for (const [sessionId, tombstone] of remoteTerminalSessionTombstones) {
    if (tombstone.status !== 'archived') continue;
    const active = remoteProjectsStore
      .getDeviceSessions(tombstone.deviceId)
      .some(
        (session) =>
          session.id === sessionId &&
          session.status !== 'archived' &&
          session.status !== 'deleted',
      );
    if (active) remoteTerminalSessionTombstones.delete(sessionId);
  }
}

/**
 * 本端发起的远程恢复(unarchive)写库已成功:被控端已确认任务回到 active,直接释放
 * 归档墓碑,后续 patch / 消息帧不再被丢弃,也不必等一次 reseed 快照来解除。
 * 删除墓碑不可逆,不在此列。
 */
function releaseRemoteArchivedTombstone(sessionId: string, deviceId: string): void {
  const tombstone = remoteTerminalSessionTombstones.get(sessionId);
  if (tombstone?.status === 'archived' && tombstone.deviceId === deviceId) {
    remoteTerminalSessionTombstones.delete(sessionId);
  }
}

function resolveEstimatedTurnCostUsd(
  rawCostUsd: number,
  turnCostIsEstimate: boolean,
  turnUsageDetails: TurnUsageDetails | undefined,
  modelOverride?: string | null,
): number {
  if (!turnCostIsEstimate) return rawCostUsd;
  const recomputed = resolveStaleCodexSubscriptionValueEstimate(
    rawCostUsd,
    turnUsageDetails,
    modelOverride,
  );
  return typeof recomputed === 'number' && Number.isFinite(recomputed) && recomputed > 0
    ? recomputed
    : rawCostUsd;
}

/** Translation candidate only; callers must check their active i18n resources.
 * Unknown-code fallback text is diagnostic content, not curated guidance. */
export function remoteErrorI18nKey(msg: string): string | undefined {
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return held;
  const recovery = sharedTaskRecoveryReason(msg);
  if (recovery) return `sharedTaskRecovery.reason.${recovery}`;
  const limitKey = remoteAgentLimitErrorKey(msg);
  if (limitKey) return limitKey;
  const parsed = parseAgentErrorCode(msg);
  return parsed ? chatRemoteErrorGuidanceKey(parsed.code, null) : undefined;
}

export function decodeRemoteErrorMessage(msg: string): string {
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return i18n.t(held);
  const routeGuidance = localizeUnavailableModelGroup(msg, i18n.t);
  if (routeGuidance) return routeGuidance;
  const subscriptionGuidance = localizeSubscriptionAccountError(msg, i18n.t, i18n.resolvedLanguage ?? i18n.language);
  if (subscriptionGuidance) return subscriptionGuidance;
  const recovery = sharedTaskRecoveryReason(msg);
  if (recovery) return i18n.t(`sharedTaskRecovery.reason.${recovery}`);
  const limitKey = remoteAgentLimitErrorKey(msg);
  if (limitKey) return i18n.t(limitKey);
  const parsed = parseAgentErrorCode(msg);
  return parsed
    ? i18n.t(chatRemoteErrorGuidanceKey(parsed.code, null)!, { defaultValue: parsed.fallback })
    : msg;
}

/** Keep known codes for the banner's active locale; retain unknown-code fallback behavior. */
export function remoteErrorMessageForBanner(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  // A Host refusal while a Cindy desktop app uses its data: the banner reads no key from it, so
  // say why and what to do here, in the window's language (the Host's own sentence is not shown).
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return i18n.t(held);
  // Subscription guidance has its own keys and reset metadata. Keep the raw
  // error so live/tail banners can translate it after locale changes.
  if (localizeSubscriptionAccountError(msg, i18n.t, i18n.resolvedLanguage ?? i18n.language)) return msg;
  const key = remoteErrorI18nKey(msg);
  return key && i18n.exists(key) ? msg : decodeRemoteErrorMessage(msg);
}

/**
 * 终态 error 事件写进 live 横幅的文案。空响应/无详情失败 banner 文案走 i18n(四语言),不直接
 * 渲染 maker-core 发来的中文 message(规则 18:UI 文案必须 i18n)。maker-core 用稳定 reason 当
 * key('empty-response' / 'turn-failed'), message 仅作非 renderer 消费方(IM/orca)的兜底。
 */
function liveErrorBannerText(message: string, reason: string | undefined): string {
  // The banner localizes its summary and decides which details are safe to show inline.
  if (hasProviderErrorDetails(message)) return message;
  // Preserve raw upstream safety refusal copy (e.g. plain-text Claude refusal) for
  // ErrorBanner detection and collapsed details even if an older host sent turn-failed.
  if (reason === PROVIDER_SAFETY_REFUSAL_REASON || isProviderSafetyRefusalError(message, reason)) {
    return message;
  }
  if (reason === 'unexecuted-tool-markup') return i18n.t('logic.errors.unexecutedToolMarkup');
  // The banner localizes this stable reason. Keep the host's bounded cause in
  // the raw detail/diagnosis path instead of replacing it with summary copy.
  if (reason === 'silent-stop-exhausted') return message;
  return reason === 'empty-response'
    ? i18n.t('logic.errors.emptyResponse')
    : reason === 'turn-failed'
      ? i18n.t('logic.errors.turnFailed')
      : reason === 'codex-auto-review-unavailable'
        ? i18n.t('logic.errors.codexAutoReviewUnavailable')
        : reason === 'malformed-tool-markup'
          ? i18n.t('logic.errors.malformedToolMarkup')
          : remoteErrorMessageForBanner(message);
}
// 专门给"出现在用户面前的红色 ErrorBanner"打日志,scope 以 `maker/` 开头
// 是为了让它落在统一 agent 流(agent-*.ndjson,跟 agent runtime 抛出的底层错误同一份,
// 且带 sessionId 可按 session 过滤),用户截图反馈时直接拉这一份就能看到完整因果链。
const bannerErrLog = createLogger('maker/error-banner');
import {
  type ImageRef,
  type PastedTextRange,
  type SlashCommandRange,
  parseUserContent,
  stringifyUserContent,
} from '@/lib/imageRef';
import {
  saveDraft as saveComposerDraft,
  plainTextToTiptapDoc,
  setRemoteOptimisticAttachmentUrls,
} from '@/lib/composerDraftStore';
import {
  clearIssueConfirmDraft,
  clearIssueConfirmDraftsForSession,
  type IssueConfirmDraft,
} from '@/lib/issueConfirmDraftStore';
import {
  canStartComposerSteer,
  canStartQueuedSteer,
  deriveErrorRetryText,
  isQueuePausedWithPending,
  isSendBusyForQueue,
  popQueueTailState,
} from '@/lib/makerQueueState';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Mirror: also defined in main/agentManager.ts
export interface AskUserQuestionItem {
  id?: string;
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
  answerConstraints?: import('@cindy/maker-shared').AskAnswerConstraints;
}

function parseReconnectHandoff(reason: unknown, value: unknown): ReconnectHandoff | undefined {
  return reason === 'codex_reconnect_stalled' && (value === 'disabled' || value === 'exhausted')
    ? value : undefined;
}

export interface ChatMessage {
  acp?: AcpToolPresentation;
  /** Presentation-only timestamp for placing a retained row in the message stream. */
  unsentInputReceivedAt?: number;
  /** Local durable-push order, retained by the display cache. */
  cacheReceipt?: HistoryCacheReceipt;
  /** Private Bot reply provenance, projected from persisted/live agent metadata. */
  botPrivateReply?: boolean;
  /** The user input (clientId) this assistant reply answers, from the turn's accepted input. */
  replyToClientId?: string;
  /** Companion-chat quote reply carried by this user message. */
  replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
  botLearning?: import('@cindy/maker-shared/bot-learning').BotLearningReceipt[];
  botTaskResults?: import('@cindy/maker-shared/botCollaboration').BotCollaborationMeta[];
  /** Teammate chat, display only: the tasks this reply's turn started or handed work to (BotStartedTasks). */
  botStartedTasks?: { sessionId: string; title: string | null; created: boolean }[];
  clientId: string;
  /** Server message id when this row came from history; used as a pagination cursor. */
  id?: string;
  /** chat-text-quote:开头 blockquote 为引用功能产出(渲染判据),见 imageRef.ts。 */
  quotesEncoded?: boolean;
  /** Hidden semantic projection metadata for rich user-message references. */
  agentReferences?: AgentInputReference[];
  /** Local display metadata; the Agent receives `content` without markers. */
  pastedTextRanges?: PastedTextRange[];
  /** Exact slash ranges; empty means the composer confirmed no slash command. */
  slashCommandRanges?: SlashCommandRange[];
  /**
   * DB-backed remote history row order. Required for stable merges when several
   * messages share the same createdAt millisecond.
   */
  rowid?: number;
  role: MessageRole;
  content: string;
  /** Display-safe summaries for resolved session links in this user message. */
  sessionReferences?: PersistedSessionReferenceMetadata[];
  /**
   * SDK 的 tool_use_id (toolu_vrtx_...)。
   * - tool_use 消息: 自身的 id
   * - tool_result 消息: 关联的 tool_use id (多对一时存第一个,其余用 adjacency 兜底)
   * MessageStream 用它做 toolUseId-based 配对,不再依赖消息相邻顺序——这样
   * 在 case 'done' 给 SDK 不发 tool_use_summary 的工具自建 orphan
   * tool_result 消息时,即便插在末尾或重新从 DB 加载乱序,也能正确配对。
   */
  toolUseId?: string;
  mcpToolName?: string;
  toolName?: string;
  toolInput?: unknown;
  /**
   * True when an older completed, persisted tool_use / tool_result row had its heavy
   * in-memory payload slimmed during a long single turn (P0-3). Full payload stays in
   * SQLite and is rehydrated on demand when expanded or opened.
   */
  payloadCompacted?: true;
  /** Durable Agent/Task terminal state restored from the tool_use row. */
  agentTaskStatus?: AgentTaskTerminalStatus;
  /**
   * Renderer-local timestamp for the latest in-place `update_plan` payload.
   * `createdAt` remains the persisted message creation time and must not be
   * rewritten because it also participates in message ordering.
   */
  planUpdatedAtMs?: number;
  /** Main stamped this persisted Codex plan at the successful done boundary. */
  terminalPlanSnapshot?: boolean;
  /** Host time when the successful Codex plan seal was applied. */
  terminalPlanAtMs?: number;
  /**
   * 产生这条消息的模型 raw id(读自 agentMeta.model)。对 subagent 子消息而言
   * 即子代理实际跑的模型(如 'claude-haiku-4-5-20251001')。仅 SDK 带 model 的
   * 消息有值。用于在 Agent/Task 工具行上反查并渲染子代理模型 chip。
   */
  model?: string;
  /**
   * Host 在 SDK `done` 边界写入的持久化 turn seal。通常位于最后一条 assistant；
   * 无 assistant 文本的 Codex 失败轮会把 false 写在所属 update_plan 行，防止后续轮次
   * 的成功边界误收口旧计划。
   */
  turnCompleted?: boolean;
  /**
   * 若本消息由 subagent(Agent/Task 工具)spawn 的子代理产生,则为父 Agent
   * 工具调用的 toolUseId(读自 agentMeta.parentUuid = SDK parent_tool_use_id)。
   * 主线程消息无此字段。MessageStream 据此建 parentToolUseId→model 映射,
   * 把子代理模型挂回对应的 Agent 行。命名避开 transcriptParentUuid 混淆。
   */
  parentToolUseId?: string;
  isStreaming?: boolean;
  /**
   * agent-meta: user 消息走"乐观显示先、main 落库后转正"的两阶段。
   * 落库未确认时 true；收到 cc-agent:user-message-persisted 事件后清掉。
   * UI 可以据此显示 spinner / 灰色态（本轮不做，留给后续）。
   */
  isPendingPersist?: boolean;
  /** Renderer-only position; DB acknowledgement does not yet transfer ownership to history. */
  localSendPrecedingClientIds?: readonly string[];
  awaitingPrecedingAssistantIds?: readonly string[];
  /**
   * 意识拦截(订阅槽①):本条用户消息被某意识钩子拦下(未入库、未起 turn)。
   * 气泡照常显示(未发出),其下渲一条 error 红条,内容 = 意识返回的文本
   * (reason,直接显示,主机不加框)。用户用消息的编辑铅笔改了重发(普通
   * 重发,不 rewind)。纯 UI 态,不落库:离开会话再回来即消失。
   */
  blockedByGhost?: { ghostId: string; ghostName: string; reason: string };
  /**
   * 出口钩子(will-assistant-message)后台处理中标记:该 assistant 回复已显示,
   * 意识还在跑(润色/自绘,最长 5 分钟)。AssistantMessage 据此挂一条"意识处理中"
   * 轻指示;意识返回(rewrite/render)或超时后由 pending=false 广播清掉。纯 UI 瞬态。
   * 注:自绘卡本身走 ghostCardStore(byCallId 命中本条 clientId),不在此字段。
   */
  ghostReplyPending?: boolean;
  /**
   * scheduler / 其他任务注入的 user 消息来源标记(读自 agentMeta.origin),UserMessage
   * 据此在气泡上方渲染可点击的来源标签。手动输入的消息无此字段。
   */
  automationOrigin?: MessageAutomationOrigin;
  sharedAuthorName?: string;
  /** 共享任务成员 id(作者行悬停显示,与模型 `[消息来源]` 的 member_id 同源)。 */
  sharedAuthorMemberId?: string;
  /** 手机 / 另一台电脑远程发来时的发送设备(读自 agentMeta.sourceDevice)。 */
  sourceDevice?: MessageSourceDevice;
  dispatchRoute?: import('@cindy/maker-shared/message-source').MessageDispatchRoute;
  /** 插件任务派发的消息来源(读自 agentMeta.sourcePlugin)。 */
  sourcePlugin?: MessageSourcePlugin;
  /** Group source of an explicitly sent private assistant message. */
  sourceGroup?: MessageSourceGroup;
  /** Host-stamped delivery remains visible after source identity is redacted. */
  explicitDelivery?: boolean;
  /** Market opening: starter choices shown as buttons below this message (agentMeta.botStarterOptions). */
  botStarterOptions?: string[];
  /** Provider phase survives live deltas and durable history projection. */
  assistantPhase?: string;
  failedSamplingAttempt?: boolean;
  /** 采样尚未确认(运行时关闭时遗留的未封口输出):属于工作过程,不是正式回复(#8655 review)。 */
  samplingAttemptPending?: boolean;
  /**
   * 历史恢复时被过滤掉的隐藏 thinking 行(redacted / omitted 占位)留下的活动边界。
   * 它已不在渲染序列里，但主进程 `canonicalReplyVisibility` 仍把 thinking 行算作
   * 「后续活动」，所以边界挂在时间线上相邻的可见消息上：`hiddenThinkingBefore` 表示
   * 本行之前有一段隐藏思考，`hiddenThinkingAfter` 表示本行之后还有(#8655 review)。
   */
  hiddenThinkingBefore?: boolean;
  hiddenThinkingAfter?: boolean;
  /** user 消息投递方式:普通新 turn 或运行中 steer。 */
  delivery?: 'turn' | 'steer';
  queuedBatchHeadClientId?: string;
  /** Hook 来源元数据(IM 平台 + 用户干净原文 + thread 上下文),UserMessage 据此渲染 Cindy 任务卡片。 */
  hookSource?: ImMessageSource;
  /** /goal 目标设定/更新标记:该 user 消息是目标文案,renderer 在气泡上方渲「目标 / 目标已更新」徽标。 */
  goalBadge?: { updated: boolean };
  /** F7.2: ask_user message fields */
  askUserStatus?: 'pending' | 'answered' | 'expired';
  askUserWithdrawalReason?: string;
  askUserRequestId?: string;
  askUserReply?: string | null;
  /** All questions in this AskUserQuestion call */
  askUserQuestions?: AskUserQuestionItem[];
  /** All answers: questionText → reply */
  askUserAnswers?: Record<string, string>;
  /** Explicit keys the user clicked Skip on (distinct from omitted/unanswered keys). */
  askUserSkippedKeys?: string[];
  /** Main-verified responder attribution in shared tasks. */
  askUserAnsweredBy?: AskQuestionResponder;
  /** Images submitted with an async ask_user_question answer */
  askUserImages?: RenderImageAttachment[];
  // Legacy single-question fields (kept for history compat)
  askUserOptions?: Array<{ label: string; description?: string }>;
  askUserPageIndicator?: string;
  /** Renderer-only command result; history reads must retain it at its local position. */
  isLocalSystemCard?: boolean;
  /**
   * F-CMD: local-only system card (not persisted)。
   * 例外:'goal-complete' 不是 ephemeral —— 它由 mapServerMessages 从持久化的
   * agentMeta.goalCompletion 派生(仿 fork divider 从 session 元数据派生),重开会话仍在。
   */
  systemCardType?:
    | 'plugin-model-route'
    | 'voice-call'
    | 'voice-call-task'
    | 'cindy-make-doctor'
    | 'cindy-make'
    | 'help'
    | 'cost'
    | 'context'
    | 'pwd'
    | 'status'
    | 'compact'
    | 'cmd'
    | 'goal-complete'
    | 'goal-resumed'
    /** 个人版制作任务的完成记录,由持久化的 agentMeta.cindyMakeCompletion 派生,重开仍在。 */
    | 'cindy-make-complete'
    | 'learn'
    | 'review'
    | 'auto-resume'
    /**
     * 中断自愈**进行中**(退避窗口内,由 projection.autoResumePending 驱动的 ephemeral
     * 卡)。与 'auto-resume' 的分工:那条是自愈**已完成**、由落库的 autoResume user 行
     * 派生、重开会话仍在;这条只活在退避那几秒,补发一发出就撤掉。
     */
    | 'auto-resume-pending'
    | 'agent-switch'
    /** 对进行中后台任务的补充消息留痕。 */
    | 'bot-session-task-message'
    /** 伙伴发起的可追踪后台任务。 */
    | 'bot-session-task'
    | 'bot-session-task-result'
    /**
     * 伙伴之间的私聊入口：消息正文单独存储，这里只投影一枚可打开的时间线痕迹。
     * 它不进入左栏，也不与后台任务卡混用。
     */
    | 'bot-direct-message'
    | 'bot-authorization'
    /** 代输入结束留痕:由隐藏续接行派生,只有步数、设备与域名,没有任何输入值。 */
    | 'input-handoff'
    | 'context-rebuild'
    /** 任务导入的时间线标记：开头的来源说明与结尾的分隔。 */
    | 'session-import'
    /** 换电脑继续的分隔：「已从 A 移到 B」，两台电脑的对话里各一条。 */
    | 'task-move'
    | 'mcp-app';
  mcpAppClientId?: string;
  systemCardData?: Record<string, unknown>;
  /** First input resumed after group quota recovery; its user bubble stays visible. */
  usageLimitAutoResumeInfo?: Record<string, unknown>;
  inputNotice?: AgentMeta['inputNotice'];
  /** FP-3: plan_review message fields */
  planReviewStatus?: 'pending' | 'approved' | 'revised' | 'expired' | 'cancelled';
  planReviewRequestId?: string;
  planReviewPlan?: string; // Markdown content
  planReviewFilePath?: string; // Path to the plan file
  planReviewFeedback?: string; // User's revision feedback (when revised)
  /**
   * role='error' 持久化行的稳定失败原因 key(maker-core 下发,如 'empty-response' /
   * 'turn-failed')。ErrorMessageCard 渲染时优先按它走 i18n,无 key 时显示 content
   * 里的原始 message 文案。live 报错仍走 ErrorBanner(store.error),与本字段无关。
   */
  errorReason?: string;
  reconnectHandoff?: ReconnectHandoff;
  /** Structured details for a tool-loop terminal error. */
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  /**
   * 产生这条 error 行的 provider(错误发生时刻的快照,main 侧 onTurnErrorEvent
   * 从 session-provider-store 同步取值落进 content.providerId)。错误分类必须绑
   * 这个来源,不能用可中途切换的 session.providerId —— 否则恢复历史错误时会把
   * 别家 provider 的额度错误误判成 Cindy AI 余额不足(或反向丢失充值入口)。
   * undefined = 来源不明(老行 / 未显式选择 provider),读侧不启用余额分类。
   */
  errorProviderId?: string;
  /**
   * interrupted-turn-resume:app 退出中断行(errorReason='app-exit-interrupted')
   * 被用户点「忽略」后置 true(content.dismissed 持久化)。banner 与红点判定
   * 都排除 dismissed 的行。其它 error 行恒为 undefined。
   */
  errorDismissed?: boolean;
  /**
   * [UI_ACTION_TRIGGER] 合成指令行(隐藏续跑 / Mivo 图片按钮):保留在 messages
   * 里参与时序判定(error-tail banner 的「尾部」不能忽视它 —— 过滤掉会让旧
   * error 行在续跑已被接受后仍被判为尾部,banner 重现可重复发送,review P2),
   * 但 MessageStream 渲染 null、content 置空不外泄原文。
   */
  isSyntheticTrigger?: boolean;
  /** Recovery identity retained after the synthetic prompt body is hidden. */
  isContinuationTrigger?: boolean;
  /**
   * image-local-cache: image attachments for rendering in the message stream.
   * Two shapes coexist:
   *   - ImageRef ({ url, mimeType, originalName }) — primary, persisted form.
   *   - { base64, mimeType, originalName? }       — F6 fallback, in-memory only.
   * Renderers branch on `'url' in img` to pick the right `<img src>`.
   */
  images?: Array<ImageRef | { base64: string; mimeType: string; originalName?: string }>;
  /** F-MSG-DOC: document/file attachments (path) for rendering as @path in message stream */
  files?: Array<{ name: string; path: string }>;
  /**
   * Legacy CC/XD remote auth-retry / cc-mgr upgrade retry payload: the original send's
   * attachments + mentions, kept on the user message so an auto-retry (or the
   * UpgradeBanner resend) can replay the exact same turn. Set at send time,
   * not persisted to the server.
   */
  retryFiles?: AttachedFile[];
  retryMentions?: MentionedResource[];
  /**
   * Thinking message fields (extended thinking from Anthropic API).
   *
   * thinking messages stream in memory, then persist once at final/redacted so
   * reopening a session can restore the final card without per-token writes.
   *
   * - thinkingDurationMs: 0 while streaming; final ms when block closes.
   * - thinkingStartedAt:  Date.now() at first delta (used for live elapsed display).
   * - thinkingRedacted:   true → server-redacted, no plaintext available.
   */
  thinkingDurationMs?: number;
  thinkingStartedAt?: number;
  thinkingRedacted?: boolean;
  /** Epoch ms of the persisted final/redacted thinking event. */
  thinkingFinishedAtMs?: number;
  /**
   * ISO timestamp used by MessageActionBar to render relative-time text
   * ("刚刚" / "N 分钟前" / ...). Set at creation time for live messages and
   * preserved from server `Message.createdAt` on history restore.
   * Optional: hook tolerates undefined and renders empty (no crash).
   */
  createdAt?: string;
  /**
   * Per-turn 费用 (USD) — main 在 turn 结束时挂到该轮最后一条 assistant 上
   * (agentMeta.turnCostUsd 持久化 + usage:message-turn-cost 实时推送)。
   * 仅 assistant 消息可能有值;MessageActionBar 据此显示"本轮消耗"。
   */
  turnCostUsd?: number;
  turnMoney?: RegionalMoney;
  /** true = 订阅模式下的 token 价值;false = API 账单 cost / API 单价折算 cost。 */
  turnCostIsEstimate?: boolean;
  /** 用户从最近一条真实输入至本消息的累计成本；只用于消息旁展示。 */
  userTurnCostUsd?: number;
  userTurnMoney?: RegionalMoney;
  userTurnCostIsEstimate?: boolean;
  /** 本轮 token/cache 明细;旧消息或未拿到 usage 时缺省。 */
  turnUsageDetails?: TurnUsageDetails;
  /**
   * 本轮模型降级标记 — main 在 turn 结束检测到所选模型家族整轮缺席于实际
   * modelUsage 时挂到该轮收尾 assistant 上(agentMeta.modelMismatch 持久化 +
   * usage:message-model-mismatch 实时推送)。AssistantMessage 渲染降级提示行。
   */
  modelMismatch?: { selected: string; actual: string; providerName?: string };
  /** 历史行由 device-link 压缩过;merge 时不能覆盖控制端已有的完整实时内容。 */
  remoteContentTruncated?: boolean;
  /** 历史页由 device-link 裁掉过部分行;分页状态需保持可继续加载。 */
  remoteRowsTrimmed?: boolean;
  /**
   * 这一行来自远程会话的本地冷缓存(见 features/device-link/mirrorCacheClient.ts),
   * **不是**被控端本次确认过的权威行。首拉落地前必须整批剔除:mergeMessages 只增不删,
   * 留着的话被控端 /clear、rewind 或删掉的消息会在控制端永久残留。纯内存标记,不落 DB。
   */
  cacheHydrated?: boolean;
}

export type AgentTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface AgentTaskUpdate {
  reportedActivity?: ReportedSubagentActivity;
  provider: 'claude-code' | 'codex' | 'pi' | 'acp';
  taskId: string;
  parentToolUseId?: string;
  status: AgentTaskStatus;
  title?: string;
  description?: string;
  summary?: string;
  outputFile?: string;
  usage?: {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  taskType?: string;
  /** 后台命令(local_bash)是会自己结束的工作还是长驻服务;main 按命令写法判断,缺省按 work。 */
  backgroundCommandKind?: 'work' | 'service';
  workflowName?: string;
  /** `null` is an explicit live-update instruction to clear a stale model badge. */
  model?: string | null;
  reasoningEffort?: string;
  receiverThreadIds?: string[];
  /**
   * workflow 逐 agent 进度树(taskType=local_workflow 时由 task_progress 事件携带)。
   * CLI 对纯心跳帧节流省略本字段,merge 必须沿用上一帧,绝不能清空。
   * 与 `@cindy/maker-shared/agent-task` 的 AgentTaskUpdate 保持 lockstep。
   */
  workflowProgress?: WorkflowProgressEntry[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AgentStatus {
  status: string;
  tokenUsage: number;
  /** Accumulated session cost in USD across all turns. */
  costUsd: number;
  /** Current context window fill level (latest single API call input_tokens). */
  contextTokens: number;
  /** Context window size from SDK modelUsage (0 = not yet known). */
  contextWindow: number;
  /** Model-picker metadata is replaceable until a runtime snapshot arrives. */
  contextWindowFromRuntime?: boolean;
  isRunning: boolean;
  manualCompact?: boolean;
  startedAt: number | null;
  /**
   * Start clock of the turn that is current. Written to that turn's own
   * `startedAt` every time a turn begins (stream start, continuation, reconnect
   * recovery) and never copied forward from the previous turn. Unlike
   * `startedAt`, it stays after the turn stops so a following needs-reply or
   * error can still name this turn.
   */
  lastStartedAt?: number | null;
  /** Turn-cumulative output tokens for live TPS. */
  outputTokens?: number;
  /** Generation-only milliseconds including any open interval at emit time. */
  generationDurationMs?: number;
  /** True while the model currently owns the turn. */
  generationActive?: boolean;
  /** False hides live TPS. Omitted on placeholder status frames. */
  generationReliable?: boolean;
  /** Host-measured live tok/s; absent from old hosts and before the first output. */
  tokenSpeed?: TokenSpeedSnapshot;
  /**
   * Side-channel running (mivo MJ 按钮等不走 LLM 的后台任务)。
   * RunningStatusBar 据此把 token 计数行隐藏掉, 避免显示"上一轮残留 718 tokens"
   * 误导用户以为这次 mivo 也消耗了 token。
   */
  sideTaskRunning?: boolean;
}

/** F-PERM-2: Pending permission request data stored per-session. */
export interface PendingPermission {
  sourceDescription?: string;
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  suggestions?: unknown[];
  autoReviewUnavailable?: boolean;
  autoReviewQuotaExhausted?: boolean;
  autoReviewReason?: string;
  /** Renderer-only delivery state; never part of the permission decision. */
  submitting?: boolean;
  submissionFailed?: boolean;
}

export interface PendingAppPermission extends PendingPermission {
  mcpApp: { clientId: string; serverId: string; title: string; scope: string };
}

/** F7.2: Pending ask-user-question data — holds ALL questions for the wizard. */
export interface PendingAskUser {
  requestId: string;
  withdrawalReason?: string;
  questions: AskUserQuestionItem[];
  delivery?: 'async';
  isBlocking?: boolean;
  persistId?: string;
  resumeOnSubmit?: boolean;
}

export type PluginSetupAction = GhostSetupAllowedAction;
type PluginSetupInlineFormAction = Extract<GhostSetupAllowedAction, { kind: 'inline_form' }>;

export interface PendingPluginSetup {
  remoteOauth?: true;
  remoteSecret?: true;
  remoteConnection?: true;
  reopenActionId?: string;
  requestId: string;
  revision: number;
  /** Settled but retained briefly so the card can show terminal feedback. */
  terminal?: true;
  ghost: {
    id: string;
    name: string;
    iconDataUrl?: string;
  };
  intro?: string;
  steps: Array<{
    id: string;
    groupId: string;
    groupMode: 'any_of';
    title: string;
    description: string;
    phase: GhostSetupStepPhase;
    action?: PluginSetupAction;
    /** Preferred stable failure identity; localized by this Renderer. */
    errorCode?: GhostSetupErrorCode;
    /** Legacy controlled-Desktop fallback only. */
    errorMessage?: string;
  }>;
}

function isPluginSetupInteractionPending(setup: PendingPluginSetup | null): boolean {
  return setup !== null && setup.terminal !== true;
}

function hasPendingPluginSetupInteraction(
  current: PendingPluginSetup | null,
  queue: readonly PendingPluginSetup[],
): boolean {
  return (
    isPluginSetupInteractionPending(current) ||
    queue.some((setup) => isPluginSetupInteractionPending(setup))
  );
}

export type PluginSetupViewerState = 'expanded' | 'minimized';

export interface PluginSetupCommandInFlight {
  requestId: string;
  action: 'run_action' | 'submit_form' | 'cancel';
  actionId?: string;
}

export interface PluginSetupInlineFormValues {
  value: string;
  host?: string;
}

/**
 * F-AUQ-DRAFT: Per-session draft of in-progress AskUserQuestion answers.
 *
 * Why this exists: AskUserQuestionPrompt is rendered inside a conditional
 * branch in CCAgentSessionView (`pendingAskUser ? <Prompt> : ...`). Switching
 * to another session unmounts it, losing local useState (currentIndex /
 * answers). On return, the prompt remounts with `useState(0)` and the user is
 * forced to re-answer from step 1.
 *
 * The draft is keyed by `requestId` so that a NEW question batch (different
 * requestId) is not contaminated by a stale draft — the component compares
 * `draft.requestId === pending.requestId` before hydrating.
 *
 * Only `currentIndex` + `answers` are persisted; `selectedLabels` /
 * `customInput` / `showCustomInput` are derived (see
 * `computeSelectionForIndex` in AskUserQuestionPrompt) and intentionally
 * recomputed on remount to avoid double-source-of-truth.
 */
export interface AskUserDraft {
  requestId: string;
  currentIndex: number;
  answers: Record<string, string>;
  skippedKeys?: string[];
  confirmedKeys?: string[];
  started?: boolean;
  customInput?: string;
  selectedLabels?: string[];
  showCustomInput?: boolean;
  attachments?: AttachedFile[];
}

/** FP-3: Pending plan-review data for the Plan Viewer Card. */
export interface PendingPlanReview {
  requestId: string;
  plan: string;
  planFilePath: string;
}

/**
 * submit_github_issue 工具的提交前确认卡片数据(kind='issue_confirm')。
 * main 侧 IssueConfirmBridge broadcast 过来,用户在 IssueConfirmCard 上
 * 编辑/确认/取消后经 respondToIssueConfirm 回包。ephemeral —— 不落库,
 * 超时/会话清理由 main 兜底并广播 INTERACTION_DISMISSED 清卡。
 */
export interface PendingIssueConfirm {
  submitting?: boolean;
  requestId: string;
  draft: IssueConfirmDraft;
  /**
   * 只读展示的环境信息(main 会附进 issue body)。`region` 是本构建的区域身份
   * (中国版 / 国际版 / 开发版);main 侧 payload 未带时按 undefined 处理,卡片
   * 省略该段而不是猜一个区域。
   */
  env: {
    appVersion: string;
    platform: string;
    arch: string;
    osVersion: string;
    harness?: IssueHarness;
    modelId?: string;
    region?: CindyRegion;
  };
  /**
   * Main 提供的默认身份。新版 Main 始终传平台 Bot；旧版 Main 可能已经固定为
   * GitHub 用户，Renderer 必须保留该形状，不能让升级中的确认卡静默消失。
   */
  submissionIdentity: IssueSubmissionIdentity;
  /** 当前验证可用时才提供的 GitHub 用户本人身份。 */
  githubUserIdentity?: Extract<IssueSubmissionIdentity, { kind: 'github-user' }>;
  /** 平台代发的建议公开署名；缺失时卡片使用本地化“匿名”。 */
  suggestedPublicName?: string;
}

/**
 * ghost_call 过户 workdir 外文件的确认卡片数据(kind='ghost_grant_confirm')。
 * main 侧 GhostGrantConfirmBridge broadcast 要过户的文件清单(路径/大小/图片
 * 缩略预览);用户点允许后 main 才继续过户给意识。ephemeral —— 不落库,
 * 超时/会话清理由 main 兜底并广播 INTERACTION_DISMISSED 清卡。
 */
export interface PendingGhostGrantConfirm {
  requestId: string;
  /** 远程提交等待宿主回执期间锁定按钮，避免丢失回执前过早移除卡片。 */
  submitting?: boolean;
  ghostId: string;
  ghostName: string;
  /**
   * attachments = 媒体文件交给意识;dir = 上传目录/文件;save_dir = 允许意识
   * 往目录里存文件;reveal_path = 允许当前 Agent 获得单个媒体仓本机路径;
   * fs_write = 意识申请写工作目录文件(会话 permission 为
   * 逐条确认档时逐次弹,同目录本会话批一次);workspace = 意识申请以该目录
   * 为工作区在侧边栏创建/复用会话入口(不过户字节);
   * forge_source = Forge 打包/骨架/安装的源码目录在工作目录外;
   * handoff = 非媒体文件交给插件一份 7 天后自动删除的副本;
   * outside_workdir = 文档/电脑等内置工具读写工作目录外的路径。
   */
  lane:
    | 'attachments' | 'handoff' | 'dir' | 'save_dir' | 'reveal_path' | 'fs_write' | 'workspace' | 'forge_source' | 'outside_workdir';
  sourceTool?: string;
  operation?: 'read' | 'write';
  items: Array<{
    name: string;
    absPath: string;
    size: number;
    mimeType?: string;
    previewDataUrl?: string;
    isDirectory?: boolean;
    fileCount?: number;
  }>;
}

/**
 * rename_sessions 工具的写入前确认卡片数据(kind='rename_sessions_confirm')。
 * main 侧确认桥 broadcast 当前将写入的变更清单;用户确认后 main 才继续写库。
 */
export interface PendingRenameSessionsConfirm {
  requestId: string;
  changes: Array<{
    sessionId: string;
    currentTitle: string | null;
    newTitle: string;
    workingDir: string | null;
    updatedAt: string;
  }>;
}

/**
 * Device Link 控制端对 Desktop-only 确认的只读投影。
 *
 * 真实 requestId 与确认内容只留在被控 Desktop；控制端只持有不可用于 resolve 的
 * opaque id，以便显示等待状态并和 INTERACTION_DISMISSED 收敛。
 */
export interface PendingRemoteDesktopConfirmation {
  requestId: string;
  kind: 'issue_confirm' | 'rename_sessions_confirm' | 'ghost_grant_confirm';
}

/** FP-3: Plan Viewer Card display state. */
export type PlanViewerState = 'expanded' | 'half' | 'minimized' | 'edit';

/**
 * F-AUQ-MIN-1: AskUserQuestion viewer display state.
 * - expanded:  full-height Prompt card (default for every new pendingAskUser)
 * - minimized: 880×44 collapsed bar in the ChatInput slot (UI-only fold; SDK
 *   stays suspended, pendingAskUser is unchanged)
 *
 * Lives at SessionChatState top level for symmetry with `planViewerState`.
 * Only meaningful when `pendingAskUser != null`. Never persisted (no IPC, no
 * localStorage, no DB column).
 *
 * 重置行为：会话切换后回到 'expanded' 由 CCAgentSessionView 的 sessionId useEffect
 * 负责（不在 store 内做，因为 store 不感知"当前活跃 sessionId"）。
 */
export type AskUserViewerState = 'expanded' | 'minimized';

/**
 * F-QUEUE-1 / F-QUEUE-DEFER: Queued user message — captured at send time so
 * subsequent UI changes (model swap, permission mode swap, workingDir change)
 * don't affect already-queued messages.
 *
 * F-QUEUE-DEFER (2026-05): The user-facing ChatMessage (the bubble in the
 * message stream) is NOT pushed to `messages[]` at sendMessage time anymore.
 * It rides along inside `chatMessage`; main input projection decides whether
 * it remains queued or has been accepted into the visible message stream.
 * Until then, the message lives only in `pendingQueue` and is rendered by
 * `PendingQueuePanel` above the ChatInput.
 */
export interface QueuedMessage extends Omit<
  AgentInputQueuedMessage,
  'chatMessage' | 'files' | 'mentions'
> {
  files?: SerializedAttachedFile[];
  mentions?: MentionedResource[];
  /**
   * F-QUEUE-DEFER: 预构建的 user ChatMessage 形态。sendMessage 时一次性 build
   * 好(含 images/files/createdAt),交给 main input coordinator 做接受/排队判定。
   * 在 main projection 确认接受前 UI 只能在 `pendingQueue` 里看到这条(由
   * PendingQueuePanel 渲染),消息流里不出现。
   */
  chatMessage: ChatMessage & { role: 'user' };
  /** device-link 控制端本地态：enqueue 尚未确认受理；不进入 wire / DB。 */
  isPendingEnqueue?: boolean;
  remoteDelivery?: RemoteQueueDelivery | { state: 'waiting' };
}

export type RemoteQueueDelivery = {
  state: 'failed' | 'unconfirmed';
  refusal?: Exclude<ReturnType<typeof remoteInputRefusal>, undefined>;
  checking?: boolean;
};

interface RemoteOptimisticSendRecord {
  queued: QueuedMessage;
  recoverySequence: number;
  /** 注册发送时的账号代际；切号后任何迟到 Promise 都必须失效。 */
  dataOwner: DataOwnerGeneration;
  /** 首次解析到的被控设备；重试期间绝不重新按 sessionId 路由。 */
  deviceId: string;
  /** Click-time remote `/clear` token; null means the controller knew no clear yet. */
  /** `undefined` means the controller has not observed a boundary yet. */
  expectedClearBoundaryMs: number | null | undefined;
  /** Clear generation captured at click time, used when the token was unknown. */
  clearGeneration: number;
  /** An unknown-token record is probing the pinned host before first dispatch. */
  clearBoundaryProbeInFlight: boolean;
  /** The first probe settled, including the legacy projection-without-token path. */
  clearBoundaryProbeCompleted: boolean;
  /** A stale-token rejection may reopen the boundary probe at most once. */
  clearBoundaryRecoveryAttempted: boolean;
  /** Skip the cached boundary once after a stale-token rejection. */
  forceClearBoundaryProbe: boolean;
  deliveryMode: MessageDeliveryMode;
  accepted: boolean;
  currentlyQueued: boolean;
  /** Stable across consecutive snapshots reporting no queue, steer or dispatch ownership. */
  absentFromHostQueue?: symbol;
  phase: 'preflight' | 'dispatching' | 'waiting-for-connection' | 'accepted';
  dispatching: boolean;
  attempt: number;
  localDelivery?: RemoteQueueDelivery;
  /** The original enqueue was prepared using a v1 projection. */
  retrySafe?: boolean;
  needsDeliveryProof?: boolean;
  retryProofCurrent?: () => boolean;
  /** Invalidates confirmation in progress when this device's link changes. */
  receiptEpoch?: number;
  beforeEnqueue?: () => Promise<boolean>;
  preflightCompleted: boolean;
  /** 标注附件仍在本机烧录；完成前必须挡住本条及后续 FIFO 派发。 */
  materializationPending: boolean;
  /** steer 已可能送达但 ACK 丢失；后续 pump 只对账，绝不再次 steer。 */
  steerDispatchUncertain: boolean;
  authRetryPersistOnProjectionError?: SendMessageOpts['authRetryPersistOnProjectionError'];
  onRemoteOptimisticFailure?: SendMessageOpts['onRemoteOptimisticFailure'];
  /** Media needed by either dispatch or composer recovery while this item is pending. */
  attachmentUrls: string[];
  /** 点击时副作用中必须等附件烧录成功的部分（当前为自动起名）。 */
  onMaterializationReady?: (queued: QueuedMessage) => void;
  /** Composer already resolved true; a later pump failure must restore it. */
  composerResolvedOptimistically: boolean;
}

interface RemoteOptimisticSendScope {
  /** 点击发送时解析到的被控设备；附件物化期间不得重新路由。 */
  deviceId: string;
  /** 点击发送时的账号代际；附件物化迟到后必须按它判失效。 */
  dataOwner: DataOwnerGeneration;
  /** 跨物化/outbox 的点击顺序；owner boundary 恢复 composer 时保持 FIFO。 */
  recoverySequence: number;
  /** 点击时的 /clear 代际；预注册等待期间发生 clear 时旧发送必须失效。 */
  clearGeneration: number;
  /** Click-time remote `/clear` token used as the main-side precondition. */
  /** `undefined` means the controller has not observed a boundary yet. */
  expectedClearBoundaryMs: number | null | undefined;
}

let nextRemoteOptimisticRecoverySequence = 0;

function captureRemoteOptimisticSendScope(
  sessionId: string,
  callback?: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>,
): RemoteOptimisticSendScope | null {
  const transition = findRemoteOptimisticComposerTransition(sessionId, callback);
  if (transition) {
    return {
      deviceId: transition.deviceId,
      dataOwner: transition.dataOwner,
      recoverySequence: transition.recoverySequence,
      clearGeneration: transition.clearGeneration,
      expectedClearBoundaryMs: transition.expectedClearBoundaryMs,
    };
  }
  const deviceId = getStickySessionDeviceId(sessionId);
  return deviceId
    ? {
        deviceId,
        dataOwner: getDataOwnerGeneration(),
        recoverySequence: nextRemoteOptimisticRecoverySequence++,
        clearGeneration: rendererClearGenerationBySession.get(sessionId) ?? 0,
        expectedClearBoundaryMs: getKnownRemoteInputClearBoundary(sessionId),
      }
    : null;
}

interface RemoteOptimisticMaterializationRecovery {
  clientId: string;
  sessionId: string;
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  recoverySequence: number;
  clearGeneration: number;
  /** `undefined` means the controller has not observed a boundary yet. */
  expectedClearBoundaryMs: number | null | undefined;
  attachmentUrls: string[];
  kind: 'composer-transition' | 'materialization';
  /** Delete/archive ended the task; a late ChatInput continuation must not restore it. */
  invalidatedByPurge: boolean;
  callback?: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>;
}

/** device-link 乐观发送事实账本，独立于可被 projection 覆盖的 pendingQueue。 */
const remoteOptimisticSends = new Map<string, Map<string, RemoteOptimisticSendRecord>>();
/**
 * Last clear token observed from the remote mirror/projection. Missing map entry
 * means unknown (for example an older controlled desktop omitted the field);
 * an entry with `null` is an explicit "never cleared" boundary.
 */
const remoteInputClearBoundaryBySession = new Map<string, number | null>();
type RemoteInputProjectionProbeState = {
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearGeneration: number;
  status: 'ready' | 'blocked';
  inputDeliveryVersion?: 1;
  /** `undefined` is a successful legacy projection with no boundary field. */
  boundary: number | null | undefined;
  error?: unknown;
};

type RemoteInputProjectionRequest = {
  restartHost?: string;
  epoch: number;
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearGeneration: number;
  settled: boolean;
  promise: Promise<InputProjectionRequestResult>;
};

type InputProjectionRequestResult = {
  projection: AgentInputProjection;
  current: boolean;
};

/**
 * Projection reads are shared between the normal session hydration path and
 * the optimistic outbox preflight. Auto-title / origin reconciliation can
 * start a read in the same tick as a send; issuing a second read here both
 * wastes a weak-link round trip and can consume a different transient result.
 */
const remoteInputProjectionProbeStateBySession = new Map<string, RemoteInputProjectionProbeState>();
const remoteInputProjectionRequests = new Map<string, RemoteInputProjectionRequest>();
const remoteOptimisticMaterializationRecoveries = new Map<
  string,
  RemoteOptimisticMaterializationRecovery
>();
const remoteOptimisticLocallyRemoved = new Map<string, Set<string>>();
const remoteOptimisticSettlingTimers = new Map<
  string,
  Map<string, ReturnType<typeof setTimeout>>
>();
const remoteOptimisticSettlingChecks = new Set<string>();
const REMOTE_OPTIMISTIC_SETTLING_TIMEOUT_MS = 10_000;
const REMOTE_OUTBOX_RETRY_DELAY_MS = 1_500;
const remoteOptimisticPumps = new Map<string, Promise<void>>();
const remoteOptimisticRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Last remote presence state observed by this renderer, used to detect real reconnect edges. */
const remotePresenceOnlineByDevice = new Map<string, boolean>();
const remoteClearInFlight = new Set<string>();
/**
 * A remote clear is a content fence, not just a renderer-side reset.  When the
 * controlled device is offline the local UI may still accept new messages, but
 * those messages must not be sent until the host has acknowledged the clear.
 * Keep this state separate from `remoteClearInFlight`: the latter only covers
 * the initial invoke, while this fence survives a timeout/rejection and retries
 * on reconnect.
 */
interface RemoteClearFence {
  sessionId: string;
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearedAt: string;
  /** Host-owned boundary observed before this clear request was dispatched. */
  clearBoundaryBeforeRequest: number | null | undefined;
  clearGeneration: number;
  /** The last clear invoke may have reached the host but lost its response. */
  deliveryUncertain: boolean;
  dispatching: boolean;
}

const remoteClearFences = new Map<string, RemoteClearFence>();
const remoteClearRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const REMOTE_CLEAR_RETRY_DELAY_MS = 1_500;
const DEFINITELY_UNDELIVERED_REMOTE_STEER_MARKERS = [
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_UNRESPONSIVE',
] as const;
const REMOTE_OPTIMISTIC_DATA_OWNER_BOUNDARY_ERROR_CODE = 'REMOTE_OPTIMISTIC_DATA_OWNER_BOUNDARY';
const REMOTE_OPTIMISTIC_SESSION_PURGED_ERROR_CODE = 'REMOTE_OPTIMISTIC_SESSION_PURGED';

function clearRemoteClearRetryTimer(sessionId: string): void {
  const timer = remoteClearRetryTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  remoteClearRetryTimers.delete(sessionId);
}

function isRemoteClearFenceCurrent(sessionId: string, fence?: RemoteClearFence): boolean {
  const current = fence ?? remoteClearFences.get(sessionId);
  return Boolean(
    current &&
    remoteClearFences.get(sessionId) === current &&
    isDataOwnerGenerationCurrent(current.dataOwner) &&
    getStickySessionDeviceId(sessionId) === current.deviceId &&
    (rendererClearGenerationBySession.get(sessionId) ?? 0) === current.clearGeneration,
  );
}

function hasPendingRemoteClearFence(sessionId: string): boolean {
  const fence = remoteClearFences.get(sessionId);
  if (!fence) return false;
  if (isRemoteClearFenceCurrent(sessionId, fence)) return true;
  clearRemoteClearRetryTimer(sessionId);
  remoteClearFences.delete(sessionId);
  return false;
}

function scheduleRemoteClearRetry(sessionId: string): void {
  if (!hasPendingRemoteClearFence(sessionId) || remoteClearRetryTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    remoteClearRetryTimers.delete(sessionId);
    void retryRemoteClearFence(sessionId);
  }, REMOTE_CLEAR_RETRY_DELAY_MS);
  remoteClearRetryTimers.set(sessionId, timer);
}

function armRemoteClearFence(sessionId: string, deviceId: string, clearedAt: string): void {
  const dataOwner = getDataOwnerGeneration();
  const clearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
  // `clearedAt` is the request identity and local renderer fence only. The
  // controlled host owns the authoritative boundary and may have a different
  // wall clock, so never seed the remote boundary map with the controller's
  // timestamp. The ACK projection below is the first value allowed to update
  // `remoteInputClearBoundaryBySession`.
  clearRemoteClearRetryTimer(sessionId);
  remoteClearFences.set(sessionId, {
    sessionId,
    deviceId,
    dataOwner,
    clearedAt,
    clearBoundaryBeforeRequest: getKnownRemoteInputClearBoundary(sessionId),
    clearGeneration,
    deliveryUncertain: true,
    dispatching: false,
  });
}

function noteRemoteClearDispatchError(
  sessionId: string,
  deviceId: string,
  clearedAt: string,
  error: unknown,
): void {
  const fence = remoteClearFences.get(sessionId);
  if (
    !fence ||
    fence.deviceId !== deviceId ||
    fence.clearedAt !== clearedAt ||
    !isRemoteClearFenceCurrent(sessionId, fence)
  ) {
    return;
  }
  fence.deliveryUncertain = !isDefinitelyUndeliveredRemoteMutationError(error);
}

function clearRemoteClearFence(sessionId: string, opts: { pump?: boolean } = {}): void {
  clearRemoteClearRetryTimer(sessionId);
  if (!remoteClearFences.delete(sessionId)) return;
  if (opts.pump !== false) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

type RemoteClearProbeAssessment = 'applied' | 'not-applied' | 'inconclusive';

function assessRemoteClearProbe(
  fence: RemoteClearFence,
  projection: AgentInputProjection,
): RemoteClearProbeAssessment {
  if (!Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')) {
    // Legacy hosts cannot prove the clear through a projection. Preserve their
    // existing retry behavior after a successful round trip confirms the host
    // is reachable again.
    return 'not-applied';
  }
  const observed = normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs);
  if (observed === undefined) return 'inconclusive';
  const baseline = fence.clearBoundaryBeforeRequest;
  if (baseline === undefined) {
    // A current authoritative numeric projection is safer to treat as the lost
    // clear ACK than to risk destructively clearing post-request messages a
    // second time. Normal hydrated sessions always have a null/numeric baseline;
    // this is only the legacy/incomplete-hydration edge.
    return typeof observed === 'number' ? 'applied' : 'not-applied';
  }
  if (baseline === null) {
    return typeof observed === 'number' ? 'applied' : 'not-applied';
  }
  if (typeof observed !== 'number' || observed < baseline) return 'inconclusive';
  return observed > baseline ? 'applied' : 'not-applied';
}

function resolveRemoteClearFenceFromProjection(
  sessionId: string,
  deviceId: string,
  clearedAt: string,
  projection: AgentInputProjection,
  opts: { pump?: boolean; acknowledgment?: 'direct' | 'probe' } = {},
): boolean {
  const fence = remoteClearFences.get(sessionId);
  if (
    !fence ||
    fence.deviceId !== deviceId ||
    fence.clearedAt !== clearedAt ||
    !isRemoteClearFenceCurrent(sessionId, fence)
  ) {
    return false;
  }
  if (opts.acknowledgment === 'probe' && assessRemoteClearProbe(fence, projection) !== 'applied') {
    return false;
  }
  const hasAuthoritativeBoundary = Object.prototype.hasOwnProperty.call(
    projection,
    'clearBoundaryMs',
  );
  if (hasAuthoritativeBoundary) {
    const observed = normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs);
    const known = remoteInputClearBoundaryBySession.get(sessionId);
    // The host timestamp is authoritative; do not compare it with the
    // controller's `clearedAt`. We can still reject malformed or regressing
    // host projections against a token already observed from that same host.
    if (
      observed === undefined ||
      (typeof known === 'number' &&
        (observed === null || (typeof observed === 'number' && observed < known)))
    ) {
      return false;
    }
  }
  // For modern projections, record the host token and retire the fence through
  // the same acknowledgement path used by push/session patches. This keeps
  // the clock-independent ordering rule in one place even if the caller later
  // drops the rest of the projection as stale. Legacy projections omit the
  // field, so resolve immediately for compatibility.
  if (hasAuthoritativeBoundary) {
    observeRemoteInputClearBoundary(sessionId, projection.clearBoundaryMs, {
      acknowledgePendingFence: true,
    });
  } else {
    clearRemoteClearFence(sessionId, opts);
  }
  return true;
}

type RemoteClearOperationResult<T> =
  { kind: 'value'; value: T } | { kind: 'error'; error: unknown } | { kind: 'timeout' };

async function awaitRemoteClearOperation<T>(
  promise: Promise<T>,
): Promise<RemoteClearOperationResult<T>> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ kind: 'value' as const, value }),
        (error) => ({ kind: 'error' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timeoutId = setTimeout(() => resolve({ kind: 'timeout' }), CLEAR_SESSION_GUARD_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function retryRemoteClearFence(sessionId: string): Promise<void> {
  const fence = remoteClearFences.get(sessionId);
  if (!isRemoteClearFenceCurrent(sessionId, fence) || fence!.dispatching) return;
  const current = fence!;
  current.dispatching = true;
  try {
    if (current.deliveryUncertain) {
      const probeOperation = beginInputProjectionOperation(sessionId, current.deviceId);
      const probeResult = await awaitRemoteClearOperation(
        probeOperation.api.input.getProjection(sessionId),
      );
      if (!isRemoteClearFenceCurrent(sessionId, current)) return;
      if (probeResult.kind !== 'value') {
        scheduleRemoteClearRetry(sessionId);
        return;
      }
      const assessment = assessRemoteClearProbe(current, probeResult.value);
      if (assessment === 'applied') {
        const resolved = resolveRemoteClearFenceFromProjection(
          sessionId,
          current.deviceId,
          current.clearedAt,
          probeResult.value,
          { pump: false, acknowledgment: 'probe' },
        );
        applyInputProjectionOperationResponse(sessionId, probeOperation, probeResult.value);
        if (resolved) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
        else scheduleRemoteClearRetry(sessionId);
        return;
      }
      const applied = applyInputProjectionOperationResponse(
        sessionId,
        probeOperation,
        probeResult.value,
      );
      if (!applied || assessment === 'inconclusive') {
        scheduleRemoteClearRetry(sessionId);
        return;
      }
      current.deliveryUncertain = false;
    }

    if (!isRemoteClearFenceCurrent(sessionId, current)) return;
    const operation = beginInputProjectionOperation(sessionId, current.deviceId);
    current.deliveryUncertain = true;
    const result = await awaitRemoteClearOperation(
      operation.api.input.clearSession(sessionId, current.clearedAt),
    );
    if (!isRemoteClearFenceCurrent(sessionId, current)) return;
    if (result.kind === 'value') {
      const resolved = resolveRemoteClearFenceFromProjection(
        sessionId,
        current.deviceId,
        current.clearedAt,
        result.value,
        { pump: false },
      );
      applyInputProjectionOperationResponse(sessionId, operation, result.value);
      if (resolved) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
      else scheduleRemoteClearRetry(sessionId);
    } else {
      if (result.kind === 'error') {
        current.deliveryUncertain = !isDefinitelyUndeliveredRemoteMutationError(result.error);
      }
      scheduleRemoteClearRetry(sessionId);
    }
  } catch (error) {
    if (isRemoteClearFenceCurrent(sessionId, current)) {
      log.warn('remote clear retry failed; keeping clear fence:', error);
      scheduleRemoteClearRetry(sessionId);
    }
  } finally {
    if (remoteClearFences.get(sessionId) === current) current.dispatching = false;
  }
}

function createRemoteOptimisticSessionPurgedError(): Error {
  return Object.assign(
    new Error('Remote optimistic send cancelled because the session was purged'),
    {
      code: REMOTE_OPTIMISTIC_SESSION_PURGED_ERROR_CODE,
    },
  );
}

export function isRemoteOptimisticDataOwnerBoundaryError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === REMOTE_OPTIMISTIC_DATA_OWNER_BOUNDARY_ERROR_CODE
  );
}

export function isRemoteOptimisticSessionPurgedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === REMOTE_OPTIMISTIC_SESSION_PURGED_ERROR_CODE
  );
}

function remoteOptimisticSendRecords(
  sessionId: string,
  create = false,
): Map<string, RemoteOptimisticSendRecord> | undefined {
  const current = remoteOptimisticSends.get(sessionId);
  if (current || !create) return current;
  const next = new Map<string, RemoteOptimisticSendRecord>();
  remoteOptimisticSends.set(sessionId, next);
  return next;
}

function collectRemoteOptimisticAttachmentUrls(
  files: readonly { url?: string; annotationSourceUrl?: string }[] | undefined,
): string[] {
  const urls = new Set<string>();
  for (const file of files ?? []) {
    if (file.url) urls.add(file.url);
    if (file.annotationSourceUrl) urls.add(file.annotationSourceUrl);
  }
  return [...urls];
}

function collectAskUserDraftAttachmentUrls(): string[] {
  const urls: string[] = [];
  const collectDraft = (draft: AskUserDraft | null | undefined) => {
    for (const att of draft?.attachments ?? []) {
      if (att.url) urls.push(att.url);
      if (att.annotationSourceUrl) urls.push(att.annotationSourceUrl);
    }
  };
  for (const state of sessions.values()) {
    collectDraft(state.askUserDraft);
    collectDraft(state.protectedAskUser?.draft);
    for (const draft of Object.values(state.askUserDrafts ?? {})) collectDraft(draft);
    for (const parked of state.parkedProtectedAsks ?? []) collectDraft(parked.draft);
  }
  return urls;
}

let lastAskUserDraftAttachmentKey = '';

function syncRemoteOptimisticAttachmentUrls(): void {
  const urls = new Set<string>();
  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    for (const url of recovery.attachmentUrls) urls.add(url);
  }
  for (const records of remoteOptimisticSends.values()) {
    for (const record of records.values()) {
      for (const url of record.attachmentUrls) urls.add(url);
    }
  }
  for (const url of collectAskUserDraftAttachmentUrls()) urls.add(url);
  setRemoteOptimisticAttachmentUrls([...urls]);
}

function findRemoteOptimisticComposerTransition(
  sessionId: string,
  callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']> | undefined,
): RemoteOptimisticMaterializationRecovery | undefined {
  if (!callback) return undefined;
  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    if (
      recovery.kind === 'composer-transition' &&
      recovery.sessionId === sessionId &&
      recovery.callback === callback
    ) {
      return recovery;
    }
  }
  return undefined;
}

function isRemoteOptimisticMaterializationRecoveryActive(
  recovery: RemoteOptimisticMaterializationRecovery,
): boolean {
  return (
    !recovery.invalidatedByPurge &&
    isDataOwnerGenerationCurrent(recovery.dataOwner) &&
    (rendererClearGenerationBySession.get(recovery.sessionId) ?? 0) === recovery.clearGeneration
  );
}

export function isRemoteOptimisticComposerTransitionActive(
  sessionId: string,
  callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>,
): boolean {
  const transition = findRemoteOptimisticComposerTransition(sessionId, callback);
  return Boolean(transition && isRemoteOptimisticMaterializationRecoveryActive(transition));
}

function isRemoteOptimisticSendScopeActive(
  sessionId: string,
  scope: RemoteOptimisticSendScope,
): boolean {
  return (
    scope.dataOwner.dataOwnerId !== null &&
    isDataOwnerGenerationCurrent(scope.dataOwner) &&
    (rendererClearGenerationBySession.get(sessionId) ?? 0) === scope.clearGeneration
  );
}

function registerRemoteOptimisticSend(
  sessionId: string,
  queued: QueuedMessage,
  deviceId: string,
  deliveryMode: MessageDeliveryMode,
  dataOwner: DataOwnerGeneration,
  recoverySequence: number,
  expectedClearBoundaryMs: number | null | undefined,
  opts?: SendMessageOpts,
  recoveryFiles?: readonly AttachedFile[],
  materializationPending = false,
): RemoteOptimisticSendRecord {
  const record: RemoteOptimisticSendRecord = {
    queued,
    recoverySequence,
    dataOwner,
    deviceId,
    expectedClearBoundaryMs,
    clearGeneration: rendererClearGenerationBySession.get(sessionId) ?? 0,
    clearBoundaryProbeInFlight: false,
    clearBoundaryProbeCompleted: false,
    clearBoundaryRecoveryAttempted: false,
    forceClearBoundaryProbe: false,
    deliveryMode,
    accepted: false,
    currentlyQueued: false,
    phase: 'preflight',
    dispatching: false,
    attempt: 0,
    beforeEnqueue: opts?.beforeEnqueue,
    preflightCompleted: opts?.beforeEnqueue === undefined,
    materializationPending,
    steerDispatchUncertain: false,
    authRetryPersistOnProjectionError: opts?.authRetryPersistOnProjectionError,
    onRemoteOptimisticFailure: opts?.onRemoteOptimisticFailure,
    attachmentUrls: [
      ...new Set([
        ...collectRemoteOptimisticAttachmentUrls(queued.files),
        ...collectRemoteOptimisticAttachmentUrls(recoveryFiles),
      ]),
    ],
    composerResolvedOptimistically: false,
  };
  remoteOptimisticSendRecords(sessionId, true)!.set(queued.clientId, record);
  traceRemoteSendRegistered(queued.clientId);
  const composerTransition = findRemoteOptimisticComposerTransition(
    sessionId,
    opts?.onRemoteOptimisticFailure,
  );
  if (
    composerTransition?.recoverySequence === recoverySequence &&
    composerTransition.deviceId === deviceId
  ) {
    // The outbox record is now the live recovery/media owner. Remove the
    // click-time bridge only after installing it, then publish one atomic URL
    // projection so another window can never observe a zero-reference gap.
    remoteOptimisticMaterializationRecoveries.delete(composerTransition.clientId);
  }
  syncRemoteOptimisticAttachmentUrls();
  return record;
}

function registerRemoteOptimisticMaterializationRecovery(
  scope: RemoteOptimisticSendScope,
  sessionId: string,
  recoveryFiles?: readonly AttachedFile[],
  callback?: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>,
  kind: RemoteOptimisticMaterializationRecovery['kind'] = 'materialization',
): string {
  if (kind === 'materialization') {
    const transition = findRemoteOptimisticComposerTransition(sessionId, callback);
    if (
      transition?.recoverySequence === scope.recoverySequence &&
      transition.deviceId === scope.deviceId
    ) {
      transition.attachmentUrls = [
        ...new Set([
          ...transition.attachmentUrls,
          ...collectRemoteOptimisticAttachmentUrls(recoveryFiles),
        ]),
      ];
      syncRemoteOptimisticAttachmentUrls();
      return transition.clientId;
    }
  }
  const clientId = `materializing:${crypto.randomUUID()}`;
  remoteOptimisticMaterializationRecoveries.set(clientId, {
    clientId,
    sessionId,
    deviceId: scope.deviceId,
    dataOwner: scope.dataOwner,
    recoverySequence: scope.recoverySequence,
    clearGeneration: scope.clearGeneration,
    expectedClearBoundaryMs: scope.expectedClearBoundaryMs,
    attachmentUrls: collectRemoteOptimisticAttachmentUrls(recoveryFiles),
    kind,
    invalidatedByPurge: false,
    ...(callback ? { callback } : {}),
  });
  syncRemoteOptimisticAttachmentUrls();
  return clientId;
}

/**
 * Bridge the click-time composer clear to the store's synchronous outbox
 * registration. This closes the only interval where the draft has already
 * disappeared but neither recovery ownership nor media live refs existed.
 */
export function beginRemoteOptimisticComposerTransition(
  sessionId: string,
  recoveryFiles: readonly AttachedFile[] | undefined,
  callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>,
): () => void {
  if (isRemoteDeletedSessionSendBlocked(sessionId)) return () => {};
  const scope = captureRemoteOptimisticSendScope(sessionId);
  if (!scope || scope.dataOwner.dataOwnerId === null) return () => {};
  const recoveryId = registerRemoteOptimisticMaterializationRecovery(
    scope,
    sessionId,
    recoveryFiles,
    callback,
    'composer-transition',
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearRemoteOptimisticMaterializationRecovery(recoveryId);
  };
}

function clearRemoteOptimisticMaterializationRecovery(clientId: string | null): void {
  if (!clientId) return;
  const recovery = remoteOptimisticMaterializationRecoveries.get(clientId);
  if (!recovery || !remoteOptimisticMaterializationRecoveries.delete(clientId)) return;
  syncRemoteOptimisticAttachmentUrls();
  // A later FIFO item may have been waiting behind this click-time bridge.
  pumpRemoteOptimisticSendsAfterCurrent(recovery.sessionId);
}

function clearRemoteOptimisticMaterializationRecoveriesForSession(
  sessionId: string,
  opts: {
    preserveComposerTransitions?: boolean;
    markComposerTransitionsPurged?: boolean;
  } = {},
): void {
  let changed = false;
  for (const [clientId, recovery] of remoteOptimisticMaterializationRecoveries) {
    if (recovery.sessionId !== sessionId) continue;
    if (opts.preserveComposerTransitions && recovery.kind === 'composer-transition') {
      // 保留旧 clear generation 的零引用 tombstone，直到 ChatInput 的迟到 onSend
      // continuation 自己 release。否则删掉后它会重新捕获当前 generation，把已删除 /
      // 已清空任务复活。
      if (recovery.attachmentUrls.length > 0) {
        recovery.attachmentUrls = [];
        changed = true;
      }
      if (opts.markComposerTransitionsPurged) {
        recovery.invalidatedByPurge = true;
      }
      continue;
    }
    remoteOptimisticMaterializationRecoveries.delete(clientId);
    changed = true;
  }
  if (changed) syncRemoteOptimisticAttachmentUrls();
}

function restoreRemoteOptimisticMaterializationRecovery(
  clientId: string | null,
  error?: unknown,
): void {
  const recovery = clientId ? remoteOptimisticMaterializationRecoveries.get(clientId) : undefined;
  if (!recovery?.callback || !isRemoteOptimisticMaterializationRecoveryActive(recovery)) {
    return;
  }
  try {
    recovery.callback(recovery.clientId, error);
  } catch (restoreError) {
    log.warn('remote optimistic materialization restore failed:', restoreError);
  }
}

async function runRemoteOptimisticMaterialization(
  recoveryId: string | null,
  materialize: Promise<AttachedFile[] | undefined>,
  dispatch: (prepared: AttachedFile[] | undefined) => Promise<boolean>,
): Promise<boolean> {
  try {
    const prepared = await materialize;
    const accepted = await dispatch(prepared);
    if (!accepted) restoreRemoteOptimisticMaterializationRecovery(recoveryId);
    return accepted;
  } catch (error) {
    restoreRemoteOptimisticMaterializationRecovery(recoveryId, error);
    throw error;
  } finally {
    // On success dispatch has synchronously registered the outbox record before
    // its Promise resolves. On failure the callback has synchronously restored
    // the draft. Either way another live-ref domain is in place before release.
    clearRemoteOptimisticMaterializationRecovery(recoveryId);
  }
}

function markRemoteOptimisticSendAccepted(
  sessionId: string,
  clientId: string,
  queued?: QueuedMessage,
): void {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record) return;
  traceRemoteSendAccepted(clientId);
  record.accepted = true;
  record.currentlyQueued = true;
  record.phase = 'accepted';
  record.preflightCompleted = true;
  if (queued) record.queued = queued;
}

function markRemoteOptimisticSendWaiting(sessionId: string, clientId: string): void {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || record.accepted) return;
  record.phase = 'waiting-for-connection';
  record.dispatching = false;
  scheduleRemoteOptimisticRetry(sessionId);
}

function isDeferredRemoteSendError(error: unknown): boolean {
  // DEVICE_UNRESPONSIVE is intentionally permanent for bounded retry helpers,
  // but an input message is different: keeping it locally is safer than
  // presenting a false failure while the circuit is open.
  return (
    isTransientRemoteError(error) ||
    isDeviceUnresponsiveRemoteError(error) ||
    isRemoteInputStateUnavailableError(error)
  );
}

function isRemoteInputStateUnavailableError(error: unknown): boolean {
  return formatRemoteError(error).includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE');
}

function isRemoteInputPreparationSupersededError(error: unknown): boolean {
  return formatRemoteError(error).includes('REMOTE_OPTIMISTIC_INPUT_SUPERSEDED');
}

function isRemoteInputClearBoundaryError(error: unknown): boolean {
  return formatRemoteError(error).includes('REMOTE_OPTIMISTIC_INPUT_CLEARED');
}

/**
 * Steer is not idempotent on older controlled desktops. Retry only failures
 * that the renderer-facing IPC contract can prove happened before dispatch.
 * DEVICE_LINK_NOT_CONNECTED intentionally does not qualify: main folds both
 * local NOT_CONNECTED/LINK_NOT_OPEN/BACKPRESSURE and an in-flight disconnect
 * into that one code, so retrying it could duplicate a steer that already ran.
 */
function isDefinitelyUndeliveredRemoteMutationError(error: unknown): boolean {
  const formatted = formatRemoteError(error);
  return DEFINITELY_UNDELIVERED_REMOTE_STEER_MARKERS.some((marker) => formatted.includes(marker));
}

function isDefinitelyUndeliveredRemoteSteerError(error: unknown): boolean {
  return isDefinitelyUndeliveredRemoteMutationError(error);
}

function isAmbiguousRemoteSteerError(error: unknown): boolean {
  return (
    isDeferredRemoteSendError(error) &&
    !isDefinitelyUndeliveredRemoteSteerError(error) &&
    !isRemoteInputStateUnavailableError(error)
  );
}

function isRemoteAroundClientIdMiss(error: unknown): boolean {
  return formatRemoteError(error).includes('NOT_FOUND');
}

/**
 * A terminal session-state rejection must never enter the ambiguous-delivery
 * reconciliation path. That path intentionally retries a steer as enqueue
 * when both authorities report no evidence; doing that for a deleted/missing
 * task would turn a definitive failure into a duplicate or a permanently
 * settling outbox record.
 */
function isTerminalRemoteInputError(error: unknown): boolean {
  // Local attachment preparation failed before dispatch. A disconnected target cannot
  // make that delivery ambiguous; restore the draft without a remote reconciliation probe.
  if (extractIpcError(error)?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED') return true;
  const formatted = formatRemoteError(error);
  return formatted.includes('NOT_FOUND') || formatted.includes('REMOTE_OPTIMISTIC_SESSION_PURGED');
}

function clearRemoteOptimisticRetryTimer(sessionId: string): void {
  const timer = remoteOptimisticRetryTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  remoteOptimisticRetryTimers.delete(sessionId);
}

function scheduleRemoteOptimisticRetry(sessionId: string): void {
  if (remoteOptimisticRetryTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    remoteOptimisticRetryTimers.delete(sessionId);
    void pumpRemoteOptimisticSends(sessionId);
  }, REMOTE_OUTBOX_RETRY_DELAY_MS);
  remoteOptimisticRetryTimers.set(sessionId, timer);
}

function firstUnacceptedRemoteOptimisticSend(
  sessionId: string,
): RemoteOptimisticSendRecord | undefined {
  const records = remoteOptimisticSendRecords(sessionId);
  let first: RemoteOptimisticSendRecord | undefined;
  for (const record of records?.values() ?? []) {
    if (!isDataOwnerGenerationCurrent(record.dataOwner)) {
      clearRemoteOptimisticSend(sessionId, record.queued.clientId);
      continue;
    }
    if (
      !record.accepted &&
      (first === undefined || record.recoverySequence < first.recoverySequence)
    ) {
      first = record;
    }
  }
  // beginRemoteOptimisticComposerTransition 与 outbox 注册之间仍有一个同步桥。
  // 若更早点击还停在桥上，后发记录即使已就绪也不能越过它。
  let oldestBridgeSequence = Number.POSITIVE_INFINITY;
  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    if (
      recovery.sessionId === sessionId &&
      isRemoteOptimisticMaterializationRecoveryActive(recovery) &&
      recovery.recoverySequence < oldestBridgeSequence
    ) {
      oldestBridgeSequence = recovery.recoverySequence;
    }
  }
  if (first && oldestBridgeSequence < first.recoverySequence) return undefined;
  return first;
}

function scheduleRemoteOptimisticSettlingRetirement(sessionId: string, clientId: string): void {
  let timers = remoteOptimisticSettlingTimers.get(sessionId);
  if (!timers) {
    timers = new Map();
    remoteOptimisticSettlingTimers.set(sessionId, timers);
  }
  if (timers.has(clientId)) return;
  const timer = setTimeout(() => {
    timers!.delete(clientId);
    if (timers!.size === 0) remoteOptimisticSettlingTimers.delete(sessionId);
    const checkKey = `${sessionId}\u0000${clientId}`;
    if (remoteOptimisticSettlingChecks.has(checkKey)) return;
    remoteOptimisticSettlingChecks.add(checkKey);
    void reconcileRemoteOptimisticSettling(sessionId, clientId).finally(() => {
      remoteOptimisticSettlingChecks.delete(checkKey);
    });
  }, REMOTE_OPTIMISTIC_SETTLING_TIMEOUT_MS);
  timers.set(clientId, timer);
}

/**
 * A projected queue item can disappear before the durable `messages:created`
 * push reaches the controller.  The settling timer is therefore only a
 * reconciliation trigger. Retire a provisional row only if the restored host
 * no longer owns it and a subsequent history read confirms it is absent.
 */
async function reconcileRemoteOptimisticSettling(
  sessionId: string,
  clientId: string,
): Promise<void> {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || !record.accepted || !isDataOwnerGenerationCurrent(record.dataOwner)) return;

  const absentAtStart = record.absentFromHostQueue;
  let settled = false;
  try {
    const rows = await aroundMessagesByClientIdForDevice(record.deviceId, sessionId, clientId, {
      radius: 0,
    });
    if (!isRemoteOptimisticSendRegistered(sessionId, record)) return;
    const persisted = rows.find((message) => message.clientId === clientId);
    if (persisted) {
      settleRemoteOptimisticHistory(sessionId, clientId, persisted);
      settled = true;
      void reconcileRemoteMessages(sessionId);
    }
  } catch (error) {
    if (extractIpcError(error)?.code === 'NOT_FOUND') {
      if (absentAtStart && record.absentFromHostQueue === absentAtStart && isRemoteOptimisticSendRegistered(sessionId, record)) {
        clearRemoteOptimisticSend(sessionId, clientId);
        if (sessions.has(sessionId)) setState(sessionId, s => ({
          ...s, messages: s.messages.filter(m => m.clientId !== clientId || !m.isPendingPersist),
        }));
      }
    } else if (!isRemoteAroundClientIdMiss(error)) {
      log.warn('remote optimistic settling reconciliation failed:', error);
    }
  } finally {
    const current = remoteOptimisticSendRecords(sessionId)?.get(clientId);
    if (!settled && current === record && record.accepted) {
      scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId);
    }
  }
}

function settleRemoteOptimisticHistory(sessionId: string, clientId: string, persisted: Message): void {
  const [mapped] = mapServerMessages([persisted]);
  // Do not resurrect a purged/LRU session merely to settle a late ACK.
  if (mapped && sessions.has(sessionId)) {
    setState(sessionId, (s) => {
      const existing = s.messages.find((message) => message.clientId === clientId);
      const messages = existing
        ? s.messages.map((message) =>
            message.clientId === clientId
              ? hydratePersistedMessage(message, mapped, {
                  preserveExistingToolResultContent: true,
                  preserveExistingCodexPlanContent: true,
                })
              : message,
          )
        : mergeMessages([mapped], s.messages, {
            preserveExistingToolResultContent: true,
            preserveExistingCodexPlanContent: true,
          });
      const pendingQueue = s.pendingQueue.filter((item) => item.clientId !== clientId);
      if (messages === s.messages && pendingQueue.length === s.pendingQueue.length) return s;
      return {
        ...s,
        messages,
        pendingQueue,
        isFirstMessage: mapped.role === 'user' ? false : s.isFirstMessage,
      };
    });
  }
  clearRemoteOptimisticSend(sessionId, clientId);
  markSessionHasUserMessage(sessionId);
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

function cancelRemoteOptimisticSettlingRetirement(sessionId: string, clientId: string): void {
  const timers = remoteOptimisticSettlingTimers.get(sessionId);
  const timer = timers?.get(clientId);
  if (timer) clearTimeout(timer);
  timers?.delete(clientId);
  if (timers?.size === 0) remoteOptimisticSettlingTimers.delete(sessionId);
}

function retainOrClearRemoteOptimisticSendAfterProjection(
  sessionId: string,
  clientId: string,
): void {
  const hasPendingMessage = getOrCreateState(sessionId).messages.some(
    (message) => message.clientId === clientId && message.isPendingPersist,
  );
  if (hasPendingMessage) {
    scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId);
  } else {
    clearRemoteOptimisticSend(sessionId, clientId);
  }
}

function clearRemoteOptimisticSend(sessionId: string, clientId: string): void {
  const records = remoteOptimisticSends.get(sessionId);
  const deleted = records?.delete(clientId) === true;
  if (records?.size === 0) remoteOptimisticSends.delete(sessionId);
  cancelRemoteOptimisticSettlingRetirement(sessionId, clientId);
  const removed = remoteOptimisticLocallyRemoved.get(sessionId);
  removed?.delete(clientId);
  if (removed?.size === 0) remoteOptimisticLocallyRemoved.delete(sessionId);
  remoteOptimisticSettlingChecks.delete(`${sessionId}\u0000${clientId}`);
  if (deleted) syncRemoteOptimisticAttachmentUrls();
}

function clearRemoteOptimisticSendsForSession(sessionId: string): void {
  const deleted = remoteOptimisticSends.delete(sessionId);
  remoteInputProjectionRequests.delete(sessionId);
  remoteInputProjectionProbeStateBySession.delete(sessionId);
  clearRemoteOptimisticRetryTimer(sessionId);
  remoteOptimisticPumps.delete(sessionId);
  const timers = remoteOptimisticSettlingTimers.get(sessionId);
  if (timers) {
    for (const timer of timers.values()) clearTimeout(timer);
    remoteOptimisticSettlingTimers.delete(sessionId);
  }
  for (const key of remoteOptimisticSettlingChecks) {
    if (key.startsWith(`${sessionId}\u0000`)) remoteOptimisticSettlingChecks.delete(key);
  }
  remoteOptimisticLocallyRemoved.delete(sessionId);
  if (deleted) syncRemoteOptimisticAttachmentUrls();
}

/**
 * AuthContext 在发布新 data owner 之前同步调用。先在旧 owner 的 composer 命名空间
 * 恢复尚未确认受理的正文/附件，再清账本与 UI；之后任何迟到 invoke / projection
 * 都会同时被 Map identity 与 data-owner generation 挡住，不能跨账号继续投递或恢复。
 */
export function cancelRemoteOptimisticSendsForDataOwnerBoundary(
  options: { finalizeSessions?: boolean } = {},
): void {
  invalidateLiveIngressForDataOwnerBoundary();
  // A committed account teardown intentionally stops the outgoing runtime. Its
  // closed status push carries the old owner stamp and is therefore dropped by
  // the owner fence; apply the same finalization used by the Stop/closed path.
  // AuthContext passes finalizeSessions=false for the pre-commit invalidation
  // so a failed switch can restore the still-running current owner.
  if (options.finalizeSessions !== false) finalizeSessionsForDataOwnerBoundary();
  // Invalidate standalone projection reads/operations before restoring drafts
  // or publishing the next owner. Their promises may settle independently of
  // the optimistic outbox and must not write old-owner state into the new slice.
  invalidateInputProjectionRequestsForDataOwnerBoundary();
  for (const sessionId of remoteClearFences.keys()) {
    clearRemoteClearFence(sessionId, { pump: false });
  }

  const recoveries: Array<{
    clientId: string;
    recoverySequence: number;
    callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>;
  }> = [];

  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    if (
      recovery.invalidatedByPurge ||
      !isDataOwnerGenerationCurrent(recovery.dataOwner) ||
      !recovery.callback
    ) {
      continue;
    }
    recoveries.push({
      clientId: recovery.clientId,
      recoverySequence: recovery.recoverySequence,
      callback: recovery.callback,
    });
  }

  const clientIdsBySession = new Map<string, Set<string>>();
  for (const [sessionId, records] of remoteOptimisticSends) {
    clientIdsBySession.set(sessionId, new Set(records.keys()));
    for (const record of records.values()) {
      if (
        !record.accepted &&
        record.composerResolvedOptimistically &&
        record.onRemoteOptimisticFailure &&
        isDataOwnerGenerationCurrent(record.dataOwner)
      ) {
        recoveries.push({
          clientId: record.queued.clientId,
          recoverySequence: record.recoverySequence,
          callback: record.onRemoteOptimisticFailure,
        });
      }
    }
  }

  const error = Object.assign(
    new Error('Remote optimistic send cancelled at data-owner boundary'),
    { code: REMOTE_OPTIMISTIC_DATA_OWNER_BOUNDARY_ERROR_CODE },
  );
  recoveries.sort((left, right) => left.recoverySequence - right.recoverySequence);
  for (const recovery of recoveries) {
    try {
      recovery.callback(recovery.clientId, error);
    } catch (restoreError) {
      log.warn('remote optimistic composer restore failed at data-owner boundary:', restoreError);
    }
  }

  // Restore callbacks synchronously publish their draft attachment URLs while
  // the outbox/materialization refs are still live. Only then retire the old
  // owner records, so main never observes a cleanup-eligible gap between the
  // two ownership domains.
  for (const [clientId, recovery] of remoteOptimisticMaterializationRecoveries) {
    if (
      recovery.kind === 'composer-transition' &&
      isDataOwnerGenerationCurrent(recovery.dataOwner)
    ) {
      // Keep a zero-ref tombstone until ChatInput's pending onSend settles.
      // A late continuation then reuses the original owner generation and is
      // rejected instead of capturing the newly signed-in owner.
      recovery.attachmentUrls = [];
      continue;
    }
    remoteOptimisticMaterializationRecoveries.delete(clientId);
  }
  syncRemoteOptimisticAttachmentUrls();
  for (const [sessionId, clientIds] of clientIdsBySession) {
    clearRemoteOptimisticSendsForSession(sessionId);
    if (sessions.has(sessionId)) {
      setState(sessionId, (state) => ({
        ...state,
        pendingQueue: state.pendingQueue.filter((item) => !clientIds.has(item.clientId)),
        messages: state.messages.filter(
          (message) => !(clientIds.has(message.clientId) && message.isPendingPersist),
        ),
      }));
    }
  }
}

/**
 * Finalize every cached session when its data owner is being torn down.
 * This is the owner-boundary equivalent of accepting `status=closed`: keep
 * the session history in memory, but stop the turn clock, streaming flags,
 * interactions, and running background tasks so a later owner re-entry
 * cannot revive the outgoing task snapshot.
 */
function finalizeSessionsForDataOwnerBoundary(): void {
  for (const sessionId of sessions.keys()) {
    // The local Maker teardown cannot stop a device-link session; its runtime
    // remains authoritative on the controlled Desktop. Keep the cached remote
    // state intact until that device reports its own terminal event.
    if (isRemoteSessionSticky(sessionId)) continue;
    const state = sessions.get(sessionId);
    if (!state || !hasActiveTurnStateForOwnerBoundary(state)) continue;
    bumpInteractionReconcileEpoch(sessionId);
    supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    flushPendingTextDelta(sessionId);
    setState(sessionId, forceFinalizeOnSessionClosed);
  }
}

function hasActiveTurnStateForOwnerBoundary(state: SessionChatState): boolean {
  return (
    state.agentStatus.isRunning ||
    state.agentStatus.startedAt !== null ||
    state.streamingClientId !== null ||
    state.isStreaming ||
    state.messages.some((message) => message.isStreaming) ||
    state.pendingPermission !== null ||
    state.pendingAskUser !== null ||
    state.pendingPluginSetup !== null ||
    state.pendingPluginSetupQueue.length > 0 ||
    state.pendingPlanReview !== null ||
    state.pendingIssueConfirm !== null ||
    state.pendingRenameSessionsConfirm !== null ||
    state.pendingGhostGrantConfirm !== null ||
    state.pendingGhostGrantConfirmQueue.length > 0 ||
    state.pendingRemoteDesktopConfirmation !== null ||
    state.pendingRemoteDesktopConfirmationQueue.length > 0 ||
    state.queueAbortPending ||
    state.steeringQueueClientIds.length > 0 ||
    state.continuationInFlightClientId !== null ||
    state.continuationTurnClientId !== null ||
    state.pendingTaskWake > 0 ||
    state.messages.some(
      (message) =>
        message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID ||
        message.clientId === AUTO_RESUME_PENDING_CLIENT_ID,
    ) ||
    [...(state.taskUpdates?.values() ?? [])].some((task) => task.status === 'running')
    || state.inputRecovery !== null
    || hasSessionRecoveryPendingState(state)
  );
}

/** Clear deferred live ingress work before AuthContext publishes a new owner. */
export function invalidateLiveIngressForDataOwnerBoundary(): void {
  clearTextDeltaFlushTimer();
  pendingTextDeltaBatches.clear();
  pendingThinkingDeltaBatches.clear();
  clearAllRemoteMessageRepairTimers();
  remoteHistoryPrefetchedAt.clear();
  clearDeferredStateNotificationTimer();
  pendingDeferredStateNotifications.clear();
  remotePresenceOnlineByDevice.clear();
  resetRemoteDataOwnerPushFence();
}

function cancelRemoteOptimisticSendsForSessionPurge(sessionId: string): void {
  bumpInteractionReconcileEpoch(sessionId);
  clearRemoteClearFence(sessionId, { pump: false });
  const recoveries: Array<{
    clientId: string;
    recoverySequence: number;
    callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>;
  }> = [];

  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    if (
      recovery.sessionId === sessionId &&
      recovery.callback &&
      isDataOwnerGenerationCurrent(recovery.dataOwner)
    ) {
      recoveries.push({
        clientId: recovery.clientId,
        recoverySequence: recovery.recoverySequence,
        callback: recovery.callback,
      });
    }
  }
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (
      !record.accepted &&
      record.composerResolvedOptimistically &&
      record.onRemoteOptimisticFailure &&
      isDataOwnerGenerationCurrent(record.dataOwner)
    ) {
      recoveries.push({
        clientId: record.queued.clientId,
        recoverySequence: record.recoverySequence,
        callback: record.onRemoteOptimisticFailure,
      });
    }
  }

  clearRemoteOptimisticMaterializationRecoveriesForSession(sessionId, {
    preserveComposerTransitions: true,
    markComposerTransitionsPurged: true,
  });
  const error = createRemoteOptimisticSessionPurgedError();
  recoveries.sort((left, right) => left.recoverySequence - right.recoverySequence);
  for (const recovery of recoveries) {
    try {
      recovery.callback(recovery.clientId, error);
    } catch (callbackError) {
      log.warn('remote optimistic composer purge callback failed:', callbackError);
    }
  }

  clearRemoteOptimisticSendsForSession(sessionId);
}

/**
 * A remote `/clear` is a non-terminal owner boundary. Drop only the optimistic
 * state that predates the new token, restore drafts with the ordinary failure
 * callback, and leave a composer-transition tombstone for late ChatInput
 * continuations. Unlike purge/delete this must not surface a purge error.
 */
function cancelRemoteOptimisticSendsForRemoteClear(
  sessionId: string,
  clearBoundaryMs: number,
  opts: { historicalHydration?: boolean } = {},
): void {
  // 历史 hydration 也会走到这里,但它只清理旧 optimistic 状态,并没有替换当前消息窗口;
  // 因此只作废在途请求,不能把已经完成的自动补载误判成新窗口。
  bumpMessagesEpoch(sessionId);
  bumpInteractionReconcileEpoch(sessionId);
  invalidateInputProjectionRequests(sessionId);
  const pinnedDeviceId = getStickySessionDeviceId(sessionId);
  invalidateRemoteMessageCache(sessionId, pinnedDeviceId);

  const recoveries: Array<{
    clientId: string;
    recoverySequence: number;
    callback: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>;
  }> = [];
  const recordClientIds = new Set<string>();
  const currentClearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
  const isRecordSupersededByClear = (record: RemoteOptimisticSendRecord): boolean => {
    if (opts.historicalHydration) {
      // This is the first numeric token observed after a controller restart.
      // The token and click timestamps may come from different devices, so no
      // wall-clock comparison can prove that an existing optimistic record was
      // created after the clear. Retire every pre-hydration record; sends made
      // after this observation capture the known token synchronously.
      return true;
    }
    // A generation change is the authoritative click-time ordering signal. It
    // handles unknown-token records without misclassifying a send created after
    // a historical clear was first observed.
    if (record.clearGeneration < currentClearGeneration) return true;
    // The record was created after this clear was observed but the controller
    // still has no token (legacy host or a pending probe). Let its own probe /
    // main-side precondition decide; it belongs to the new generation.
    if (record.expectedClearBoundaryMs === undefined) return false;
    if (record.expectedClearBoundaryMs === null) return true;
    return (
      typeof record.expectedClearBoundaryMs === 'number' &&
      record.expectedClearBoundaryMs < clearBoundaryMs
    );
  };
  const isRecoverySupersededByClear = (
    recovery: RemoteOptimisticMaterializationRecovery,
  ): boolean => {
    if (opts.historicalHydration) {
      // Materialisation has no authoritative remote token until dispatch. For
      // the same clock-independent first-hydration rule as queue records,
      // retire every recovery that predates this observation; new recoveries
      // capture the known token in their scope.
      return true;
    }
    if (recovery.clearGeneration < currentClearGeneration) return true;
    if (recovery.expectedClearBoundaryMs === undefined) return false;
    if (recovery.expectedClearBoundaryMs === null) return true;
    return (
      typeof recovery.expectedClearBoundaryMs === 'number' &&
      recovery.expectedClearBoundaryMs < clearBoundaryMs
    );
  };
  for (const recovery of remoteOptimisticMaterializationRecoveries.values()) {
    if (recovery.sessionId !== sessionId || !recovery.callback) continue;
    if (!isDataOwnerGenerationCurrent(recovery.dataOwner)) continue;
    if (!isRecoverySupersededByClear(recovery)) continue;
    recoveries.push({
      clientId: recovery.clientId,
      recoverySequence: recovery.recoverySequence,
      callback: recovery.callback,
    });
  }
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (!isRecordSupersededByClear(record)) continue;
    recordClientIds.add(record.queued.clientId);
    if (
      !record.accepted &&
      record.composerResolvedOptimistically &&
      record.onRemoteOptimisticFailure &&
      isDataOwnerGenerationCurrent(record.dataOwner)
    ) {
      recoveries.push({
        clientId: record.queued.clientId,
        recoverySequence: record.recoverySequence,
        callback: record.onRemoteOptimisticFailure,
      });
    }
  }

  for (const [clientId, recovery] of remoteOptimisticMaterializationRecoveries) {
    if (recovery.sessionId !== sessionId || !isRecoverySupersededByClear(recovery)) continue;
    if (recovery.kind === 'composer-transition') {
      // Keep a tombstone until the late ChatInput continuation releases it; it
      // must not capture the post-clear generation and recreate the send.
      recovery.attachmentUrls = [];
      recovery.invalidatedByPurge = true;
    } else {
      remoteOptimisticMaterializationRecoveries.delete(clientId);
    }
  }
  syncRemoteOptimisticAttachmentUrls();
  recoveries.sort((left, right) => left.recoverySequence - right.recoverySequence);
  const restored = new Set<string>();
  for (const recovery of recoveries) {
    if (restored.has(recovery.clientId)) continue;
    restored.add(recovery.clientId);
    try {
      recovery.callback(recovery.clientId, undefined);
    } catch (error) {
      log.warn('remote optimistic composer restore failed at clear boundary:', error);
    }
  }
  for (const clientId of recordClientIds) {
    clearRemoteOptimisticSend(sessionId, clientId);
  }

  if (sessions.has(sessionId)) {
    setState(sessionId, (state) => {
      const pendingQueue = state.pendingQueue.filter((item) => !recordClientIds.has(item.clientId));
      const messages = state.messages.filter(
        (message) => !(recordClientIds.has(message.clientId) && message.isPendingPersist),
      );
      const steeringQueueClientIds = state.steeringQueueClientIds.filter(
        (clientId) => !recordClientIds.has(clientId),
      );
      if (
        pendingQueue === state.pendingQueue &&
        messages === state.messages &&
        steeringQueueClientIds === state.steeringQueueClientIds
      ) {
        return state;
      }
      return {
        ...state,
        pendingQueue,
        messages,
        steeringQueueClientIds,
        queueAbortPending: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        protectedAskUser: opts.historicalHydration ? state.protectedAskUser : undefined,
        parkedProtectedAsks: opts.historicalHydration ? state.parkedProtectedAsks : undefined,
      };
    });
  }
}

function markRemoteOptimisticLocallyRemoved(sessionId: string, clientId: string): void {
  let removed = remoteOptimisticLocallyRemoved.get(sessionId);
  if (!removed) {
    removed = new Set<string>();
    remoteOptimisticLocallyRemoved.set(sessionId, removed);
  }
  removed.add(clientId);
}

function unmarkRemoteOptimisticLocallyRemoved(sessionId: string, clientId: string): void {
  const removed = remoteOptimisticLocallyRemoved.get(sessionId);
  removed?.delete(clientId);
  if (removed?.size === 0) remoteOptimisticLocallyRemoved.delete(sessionId);
}

export type MessageDeliveryMode = 'queue' | 'steer';

/** 仅影响 selector/chip 的乐观展示；agentKind 始终保留真实 reducer 路由。 */
export interface AgentSwitchIntentRecord {
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  /**
   * 'acp' = 切到插件引擎(docs/plans/acp-plugin-bridge.md)，providerId 是 acp-plugin:<插件>:<引擎>。
   * 内置引擎的展示与切换链路只读 builtinAgentSwitchIntent()，插件引擎由选择器单独呈现。
   */
  target: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  /**
   * 远程 Agent:这次选择同时换 Agent 所在电脑(null = 任务所在电脑)。缺省 = 位置不变。
   * 意图期内模型目录、选中态与 trigger 都按这台电脑显示。
   */
  agentDeviceId?: string | null;
}

/** 切到内置引擎的意图。 */
export type BuiltinAgentSwitchIntentRecord = AgentSwitchIntentRecord & { target: 'claude-code' | 'codex' | 'pi' };

/** 内置引擎那一套展示与切换只看内置意图；待切到插件引擎时按「没有内置意图」处理。 */
export function builtinAgentSwitchIntent(
  intent: AgentSwitchIntentRecord | null | undefined,
): BuiltinAgentSwitchIntentRecord | null {
  return intent && intent.target !== 'acp' ? (intent as BuiltinAgentSwitchIntentRecord) : null;
}

/** Same-engine Claude/Codex previews are applied only by the task's host. */
export function isSameEngineNonPiModelIntent(
  intent: BuiltinAgentSwitchIntentRecord | null,
  agentKind: AgentSwitchIntentRecord['target'],
): boolean {
  return !!intent && (agentKind === 'claude-code' || agentKind === 'codex') &&
    intent.target === agentKind && intent.agentDeviceId === undefined;
}

/** 待切到插件引擎的意图(下一条消息发送时生效)。 */
export function pluginEngineAgentSwitchIntent(
  intent: AgentSwitchIntentRecord | null | undefined,
): AgentSwitchIntentRecord | null {
  return intent?.target === 'acp' ? intent : null;
}

export type ContinuationInFlightProjectionCapability = 'unknown' | 'supported' | 'legacy';

export interface SessionChatState {
  remoteQueueSnapshot?: AgentInputProjection['queueSnapshot'];
  /**
   * 该 session 用哪个 agent (Claude / Codex)。 sendMessage 据此走 maker.send 时
   * 透传 agentKind, maker:event 收到事件时按 agentKind 决定走 Claude reducer 还是
   * Codex reducer。ensureInitialMessages 从 DB sessions.agent_kind 读出来灌进。
   * 默认 'claude-code' 兼容老路径(老 session row 没有此字段时按 Claude 处理)。
   */
  agentKind: 'claude-code' | 'codex' | 'pi';
  /** 下一条消息发送时才由 main 应用的跨引擎切换意图。 */
  agentSwitchIntent: AgentSwitchIntentRecord | null;
  /**
   * 意图的单调修订号:**任何来源**(本端登记/撤销、被控端 push 回流、另一窗口)真正改变
   * 意图时 +1,只增不减。异步读回的新鲜度判定必须用它,不能比较意图值本身——外部把意图
   * 从 null 改成非空又清回 null 时,值与引用都会回到相等,过期响应会被误判为新鲜而复活
   * 已取消的意图(ABA)。
   */
  agentSwitchIntentRev: number;
  /**
   * Remote codex target (P2): SSH host alias from `@cindy/maker-remote-ssh`
   * pool。null/undefined = 本地 session。ensureInitialMessages 从 DB
   * sessions.remote_host_id 灌进, lazy-create 时透传给 maker.send.createOpts,
   * agent 据此选 transport (stdio vs SSH-bridged daemon)。
   */
  remoteHostId: string | null;
  /**
   * 当前会话显式选定的供应商。undefined = 尚未从 session 行水合；
   * null = 隐式 Cindy 网关默认来源。只用于给新排队项打 createOpts.providerId 快照，
   * 不能拿来给历史 error 行重新分类。
   */
  sessionProviderId?: string | null;
  /** Internal: prevents infinite auth-retry loops for remote sessions. */
  _authRetryInFlight?: boolean;
  /** Internal: clientId of the last user message that triggered auth-retry (prevents re-retrying same message). */
  _authRetryAttemptedClientId?: string;
  /** Original remote auth error to persist if an accepted retry later fails through an input projection. */
  _authRetryPersistOnProjectionError?: {
    clientId: string;
    data: Record<string, unknown> | null;
    agentMeta: Record<string, unknown> | null;
  };
  /** Internal: root user input whose rejected Cindy gateway credential was already retried. */
  _gatewayProxyTokenRetriedRootClientId?: string;
  /**
   * Internal: consecutive auto-retry count for this session. Hard cap against
   * the rare loop where the key refreshes successfully every time but the
   * remote daemon keeps returning 401 (per-message guard alone can't stop it —
   * each retry creates a new user message with a fresh clientId). Reset to 0 on
   * a successful `done` event.
   */
  _authRetryCount?: number;
  messages: ChatMessage[];
  /** Live subagent / task status keyed by parent tool_use id and task id. */
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
  agentStatus: AgentStatus;
  /** A task with an explicit product title must not be auto-renamed from its first message. */
  autoTitleDisabled?: boolean;
  error: string | null;
  /** Renderer-only acknowledgement survives route unmounts with this task slice. */
  sharedTaskRecoveryAcknowledged?: string;
  /** 当前 terminal error 是否为可恢复的账号用量限制，以及可识别的重置时刻。 */
  usageLimitRecovery?: UsageLimitRecoveryHint | null;
  /**
   * 当前 terminal error 的稳定 reason key(maker-core/main 下发,如
   * 'silent-stop-exhausted')。ErrorBanner 据此渲染专用 action(「继续」按钮);
   * 仅在 error 非空时有意义,error 被清/被无 reason 的错误覆盖时同步清。
   */
  errorReason?: string | null;
  reconnectHandoff?: ReconnectHandoff;
  /** Structured details for a tool-loop terminal error; null when no such error is active. */
  toolLoop?: ToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  recoverableError: string | null;
  /**
   * 输入投影自带的 recovery 镜像（main 的 retry 权威状态）。renderer 侧人工
   * Retry 登记本端意图时用它区分 queue-head（原样重发既有队首项）与
   * active-turn（克隆 / 续跑指令）——projection 线上本就有该字段，仅镜像，
   * 不改协议。
   */
  inputRecovery: AgentInputRecovery;
  /**
   * 当前已派发 turn 的 retry 候选文本。
   *
   * 这个字段在 dispatchToSdk 那一刻从 QueuedMessage snapshot 写入，done/error/stop
   * 时清掉。errorRetryText 只能从这里取，不能从 messages[] 反推；否则 UI-trigger
   * 这类没有 user bubble 的 turn 报错时，会误拿更早的历史 user 消息出来重试。
   */
  activeTurnRetryText: string | null;
  /**
   * ErrorBanner 的 Retry 目标，由出错路径显式写入。
   *
   * 不能在 UI 里从 messages[] 倒找最后一条 user：排队语义下，messages[] 只代表
   * 已经发给 agent 的内容，pendingQueue 才是还没派发的内容。旧逻辑在有队列时
   * 会把已经发出去的话当成“待重试消息”再次走 sendMessage，结果重新出现在队列里。
   *
   * 字段名沿用“Text”是历史包袱；pre-accept 失败时这里存的是队首 retry token。
   * 纯附件消息没有 text，但仍然有完整 QueuedMessage snapshot，所以不能因为
   * text 为空就隐藏 Retry。ErrorBanner 只把 token 原样带回 store，真正重试时
   * 只 drain 现有 pendingQueue[0]，不会把 token 当用户输入发给 agent。
   * 这里把“能不能重试、重试哪条”收口到 store，避免展示层猜错。
   */
  errorRetryText: string | null;
  errorCanContinue?: boolean;
  /**
   * 当前 live 终态错误预留的持久化 error 行 clientId。广播 payload.persistId
   * 写入;无可靠恢复依据(计划内升级关闭 / 自愈压住)时为 null。同一 turn 的重复
   * 终态 error 往往因 main dedup 不再带 persistId,缺失时必须保留已有绑定,
   * 否则点关闭/重试无法 dismiss 即将落库的那一行。
   */
  errorPersistId: string | null;
  /**
   * 本视图已对这次 live 错误点过重试或关闭。尾部横幅跳过该 id,避免同一错误再弹。
   * 离开视图不清这个字段——点过才算处置;未点就离开,回来仍应看到持久化卡。
   */
  disposedErrorPersistId: string | null;
  /**
   * 凭证切换等待态(main projection 透传):发送需重启共享 codex 进程,被列出的
   * 会话挡住;队首保留、结束后 main 自动重发。渲染为等待横幅(非错误)。
   */
  credentialSwitchWait: { clientId?: string; blockedBySessionIds: string[] } | null;
  /**
   * 账号限额等待(main projection 透传):错误照常显示,横幅附「将于 X 自动继续 · 取消」。
   * 只在 error 仍在时有值;老被控端缺省 = null。
   */
  usageLimitWait: { resumeAt: number } | null;
  networkRecoveryWait: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
  /**
   * Main coordinator 中已经离开 pendingQueue、但仍占有 dispatch/turn 边界的
   * Continue clientId。用于让中断横幅在「离队 → running/session patch」窗口
   * 保持熄灭，同时不影响用户取消仍在队列中的 Continue 后恢复横幅。
   */
  continuationInFlightClientId: string | null;
  /**
   * 当前 vendor turn 的续跑发起项 clientId。它由 main 绑定在 ActiveTurn 上，steer 顶替
   * activeTurn 后仍保持原值，因此 Renderer 重载 / 新窗口也能恢复归属。
   */
  continuationTurnClientId: string | null;
  /**
   * 当前 projection 是否支持 `continuationTurnClientId`：
   * unknown = 尚未收到投影；supported = 字段显式存在（值可以是 null）；
   * legacy = 旧被控端完全缺省字段，只能回落到 running + 最后一条输入的兼容判据。
   * 不能用 `?? null` 推断：新版显式 null 需要挡住无关 Goal turn，旧版缺省需要兼容。
   */
  continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability;
  isLoadingMore: boolean;
  hasMoreMessages: boolean;
  /**
   * 窗口里掺进过的孤岛区间(显式建模的"已加载窗口")—— 跳转补齐失败时 merge 的 around
   * 窗口,每座孤岛与已加载的尾部窗口(主连续段)之间都隔着没加载的历史。
   *
   * 为什么不是 boolean:单个标记无法回答"目标落在哪一段"。补齐快速通道与搜索落点判定都
   * 需要"目标是否在主连续段里"(最新 → 目标的整段历史已确认连续)—— 那要求把已加载区间
   * 显式建模(见 searchJumpTargeting 的 TODO 与 MessageStream 锚定窗口双向有界的 TODO,
   * 同一条后续改动)。孤岛按时间升序(最老在前),主段就是最后一个孤岛最新边界行之后的
   * 全部行;孤岛被向上翻页跨过(接回主段)时从本数组移除,于是"孤岛 + 已翻到历史起点"的
   * 会话在窗口真正完整后不再每次搜索都白打一轮 around + list。
   *
   * 只由**把窗口清空、从最新重新拉起**的路径清回空:reloadMessages(rewind / origin
   * 漂移重载)、clearSessionAfterGuard(/clear)、_softEvictIdleSessions(超预算软淘汰)、
   * _purgeSession(整条移除,重建后回到默认空)。
   *
   * 反过来,这几处**刻意不清**(都在 #676 review 里逐条确认过):
   *  - `covered`:到达本次目标只证明"尾部 → 本目标"连续,不证明更早的孤岛都被跨过;
   *  - `_trimMessagesIfNeeded`:`slice(-TRIM_TARGET)` 只保证"最新 200 行",不保证连续;
   *  - 首拉落地:它只是把最新一页 merge 进来,孤岛与尾段之间的洞还在(游标交还给最新页
   *    下沿,好让往上翻能穿过去)。
   *
   * 边界行 clientId 恒在 messages 里:孤岛行全部来自 merge,不会被改名;裁剪、删除等
   * 会动窗口形状的路径必须同步收口本模型(见 pruneIslandsForTrimmedWindow /
   * conservativeIslandsFor 与各处调用)。
   */
  historyWindowIslands: readonly LoadedWindowIsland[];
  isFirstMessage: boolean;
  streamingClientId: string | null;
  streamingText: string;
  oldestMessageId: string | null;
  /** Guard so we only do the initial history fetch once per session slice. */
  historyLoaded: boolean;
  /** Which source last provided history. An outline mirror is not a successful raw read. */
  historyReadSource?: HistoryReadSource;
  /** SDK-internal session id; null until the first `init` message of a turn lands. */
  sdkSessionId: string | null;
  /** F-PERM-2: Currently pending permission request; null when none. */
  pendingPermission: PendingPermission | null;
  pendingAppPermissions?: PendingAppPermission[];
  /** F7.2: Currently pending ask-user-question; null when none. */
  pendingAskUser: PendingAskUser | null;
  /** All live questions, including the selected one, in arrival order. */
  pendingAskUserQueue?: PendingAskUser[];
  askUserDrafts?: Record<string, AskUserDraft>;
  /** Host-owned plugin setup snapshot; updates replace by monotonic revision. */
  pendingPluginSetup: PendingPluginSetup | null;
  /**
   * Additional setup requests for this session, in first-seen order.
   *
   * Only the head prompt is interactive. Snapshot updates replace the matching
   * request in place, and dismissal promotes the next request without losing it.
   */
  pendingPluginSetupQueue: PendingPluginSetup[];
  /** UI-only fold state for the current plugin setup prompt. */
  pluginSetupViewerState: PluginSetupViewerState;
  /** Prevents duplicate commands until Main publishes a newer snapshot/dismissal. */
  pluginSetupCommandInFlight: PluginSetupCommandInFlight | null;
  pluginSetupCommandError: PluginSetupCommandError | null;
  /**
   * F-AUQ-MIN-1: AskUserQuestion viewer display state. Only meaningful while
   * pendingAskUser != null. Reset to 'expanded' every time a new
   * pendingAskUser is created OR cleared (so a new question never inherits
   * the previous one's collapsed preference).
   */
  askUserViewerState: AskUserViewerState;
  /**
   * F-AUQ-DRAFT: In-progress wizard answers for the current pendingAskUser.
   * Survives session-switch remount of `AskUserQuestionPrompt`. Set to null
   * when no question is pending or when the question is resolved/aborted.
   * See AskUserDraft typedef for the staleness contract.
   */
  askUserDraft: AskUserDraft | null;
  /** Local editing survives provider dismissal; it is not a pending Host interaction. */
  protectedAskUser?: { pending: PendingAskUser; draft: AskUserDraft };
  /** Withdrawn questions whose unsent supplement was displaced; restored when no other question is shown. */
  parkedProtectedAsks?: Array<{ pending: PendingAskUser; draft: AskUserDraft }>;
  /** FP-3: Currently pending plan-review; null when none. */
  pendingPlanReview: PendingPlanReview | null;
  /** issue_confirm: 提交 GitHub issue 前的确认卡片; null when none. */
  pendingIssueConfirm: PendingIssueConfirm | null;
  /**
   * 代输入: Host-owned step card. Unlike turn-scoped prompts it survives the
   * turn ending; only a Host dismissal or authoritative snapshot retires it.
   */
  pendingInputHandoff: InputHandoffSnapshot | null;
  /** rename_sessions_confirm: 批量改名写入前的确认卡片; null when none. */
  pendingRenameSessionsConfirm: PendingRenameSessionsConfirm | null;
  /** ghost_grant_confirm: ghost_call 过户 workdir 外文件的确认卡片; null when none. */
  pendingGhostGrantConfirm: PendingGhostGrantConfirm | null;
  /** 同一会话内其余待确认的 ghost_grant_confirm，按首次收到顺序等待展示。 */
  pendingGhostGrantConfirmQueue: PendingGhostGrantConfirm[];
  /** Device Link 控制端上的 Desktop-only 只读确认提示; null when none. */
  pendingRemoteDesktopConfirmation: PendingRemoteDesktopConfirmation | null;
  /** 同一会话内其余 Desktop-only 只读确认，按首次收到顺序等待展示。 */
  pendingRemoteDesktopConfirmationQueue: PendingRemoteDesktopConfirmation[];
  /** FP-3: Plan Viewer Card display state (only meaningful when pendingPlanReview != null). */
  planViewerState: PlanViewerState;
  /** FP-3: Last non-minimized state — used to restore from minimized via the "+" button. */
  lastExpandedPlanViewerState: 'expanded' | 'half' | 'edit';
  /**
   * F-QUEUE-1 / F-QUEUE-2 / F-QUEUE-DEFER: FIFO queue of user messages
   * submitted while the agent was busy (running, awaiting permission,
   * awaiting ask_user, awaiting plan review).
   *
   * F-QUEUE-DEFER (2026-05): Entries are NOT yet rendered in the message
   * stream — only `PendingQueuePanel` shows them. The main input coordinator
   * owns the transaction that accepts a queued row into the active turn.
   *
   * Drained head-first on `done` unless the queue is explicitly paused, a
   * global row interaction lock is active, or the current head is being edited.
   * NOT drained on `error`
   * (anti-cascade). User Stop preserves and pauses the queue; Clear still wipes
   * it.
   */
  pendingQueue: QueuedMessage[];
  unsentInputs?: AgentInputProjection['unsentInputs'];
  /**
   * Messages currently being delivered as same-turn 插话.
   *
   * This includes both queued-row 插话 and Cmd/Ctrl+Enter composer 插话. The
   * marker is intentionally separate from `pendingQueue`: composer 插话 may not
   * have a queued row at all, but it still has to block `drainQueueHead`.
   * Otherwise a just-finished turn can dispatch the next queued message while
   * `maker:steer` is still crossing renderer → main → maker-core, and the
   * 插话 can land on the wrong newly-started turn. Failed steers remove the
   * optimistic user bubble and preserve the original queued snapshot.
   */
  steeringQueueClientIds: string[];
  /**
   * The host reports this task's engine cannot take input into its running turn
   * (projection `steerUnsupported`): no steer action, input waits for the next turn.
   */
  steerUnsupported: boolean;
  /** Queue is paused by an explicit Stop and resumes only via the queue Continue button. */
  queuePaused: boolean;
  /**
   * Short-lived global locks for mutating queued row order.
   *
   * This deliberately replaces the old "expanded panel freezes drain" model:
   * looking at the queue is now passive, but drag-sort mutates the meaning of
   * every position, so a just-finished turn must not dispatch while the list is
   * reordering.
   */
  queueInteractionLocks: string[];
  /**
   * ClientIds currently being edited. Unlike drag-sort, text editing should not
   * freeze unrelated rows ahead of it: if the user edits the third queued message
   * while the current task finishes, the second message may still dispatch. Drain
   * waits only when the queue head is one of these ids, then resumes on unlock.
   */
  queueEditLocks: string[];
  /**
   * Stop has asked main/maker-core to abort the active turn, but that abort has
   * not reached a safe boundary yet.
   *
   * Renderer marks the UI idle immediately after Stop so the button recovers.
   * Queue drain still has to wait: Claude's streaming input can otherwise accept
   * the next queued message into the very turn the user tried to stop. Continue
   * may clear `queuePaused` first; `drainQueueHead` remains the single guard that
   * decides when dispatch is actually safe.
   */
  queueAbortPending: boolean;
  /**
   * Pure visual state for queues longer than the inline limit. It only decides
   * whether the tail after the first three rows is visible; it must never gate
   * `drainQueueHead`.
   */
  queueExpanded: boolean;
  /** Fast Mode toggle state — session-level, OFF by default, only meaningful for supported models. */
  fastMode: boolean | 'ultrafast';
  /**
   * 计划模式一级开关(与 permissionMode 正交)。开关入口在 composer「+」菜单;
   * 计划批准后 agent 自动退出, 经 plan_mode_changed → sessions:patched →
   * mirrorSessionFields 回流为 false。
   */
  planModeEnabled: boolean;
  /**
   * planModeEnabled 的本地写入单调计数(setPlanMode / 一次性消耗 / 镜像 / seed)。
   * ensureInitialMessages 的行水合是并行异步读:fetch 期间发生过本地写入时,
   * 读回的行值已陈旧,按此计数丢弃,防止刚被消耗的勾选被复燃(bot review P2)。
   */
  planModeRev: number;
  /**
   * 最近一次 running→stopped 是否来自 skipTurnReset side-task(mivo 图片按钮等
   * 不走 LLM 的后台任务)。side-task 刻意保留 state.error(上一轮真实失败的
   * banner 不该被侧任务清掉),但它的结束**不是** turn 终态——running-status
   * 通知判定读到保留的旧 error 会把成功的侧任务误报成「执行失败」(PR #485
   * review)。transition snapshot 与 hasSessionTerminalError 都按此豁免。
   */
  lastStopWasSideTask: boolean;
  /** Successful automatic private replies remain in history without completion alerts. */
  lastStopWasPrivateReply?: boolean;
  /** IM owns this turn's successful reply; do not duplicate its unread indicator. */
  lastStopWasIm?: boolean;
  /** The last turn ran in a hidden Bot group lane; the group chat owns its alerts. */
  lastStopWasGroupLane?: boolean;
  /** The last turn completed under unified turn silence (no alerts, no unread dot, no inbox bump). */
  lastStopWasSilentCompletion?: boolean;
  incompleteGroupInput?: string;
  lastGroupTaskReply?: { clientId: string; content: string; answerId: string };
  /**
   * 后台 subagent「唤醒桥接」标记(claude-code 专用)。
   *
   * 背景:新版 claude 二进制里 Agent(Task)工具默认后台运行——主 turn 先结束
   * (isRunning=false),subagent 完成后 SDK 经 task_notification 自动开新 turn
   * (wake turn)。task 终态 → wake turn 首个 isRunning:true status 之间有一段
   * 毫秒~秒级空窗,若不桥接,running 快照会在此空窗闪出一次 running→stopped
   * 转换,误发「会话已完成」通知 + 侧栏 spinner 抖动。
   *
   * 置位:agent_task_update 里 wake 型任务(local_agent / local_workflow)到达
   *   completed / failed 终态即置位——无论当时主 turn 是否还在跑。wake 任务若在
   *   主 turn 仍 running 时终态,桥接仍需在主 turn Done 之后继续存活,直到 wake
   *   turn 启动,避免 ChatInput 用不完整上下文发起预测。
   *   stopped(killed)不置位——interrupt 杀掉的任务不会有 wake turn 跟进。
   * 清除:真实 turn 的任意 status update(wake turn 的 message_start 必发
   *   isRunning:true)/ stopSession / session closed 兜底 / clearSession /
   *   reloadMessages。
   */
  pendingTaskWake: number;
  /**
   * 唤醒桥接的「跨主 turn」标记:记录 pendingTaskWake 是否是在主 turn 仍 running
   * (agentStatus.isRunning === true)时置位的。
   *
   * 背景(见 pendingTaskWake):桥接在「wake 任务终态 → wake turn 启动」的空窗撑住
   * running 快照。但「主 turn 的 Done」与「wake turn 失败的 Done」从 renderer 视角
   * 都是 status='Done' + isRunning=false,只能靠置位时主 turn 是否还在跑来区分:
   * - 主 turn 还在跑时置位 → 紧接着的 Done 是主 turn 自己的 Done,桥接必须跨过它
   *   继续存活,直到 wake turn 真正启动(isRunning:true)才清除;标记自身则在主轮
   *   Done 越过时立即退休(只清标记、不清桥接),好让后续 wake turn 失败的 Done
   *   能正常清除桥接;
   * - 主 turn 已结束(!isRunning)才置位 → 下一个 Done 只能是 wake turn 失败的 Done
   *   (wake turn 从未启动),此时应清除桥接,否则 running 快照永久转圈。
   *
   * 为什么需要这个标记:主轮结束前,SDK 可能先推一个 isRunning=false 且
   * status !== 'Done' 的中间 status 事件(把 agentStatus.isRunning 提前翻 false),
   * 此时若只用「Done 时 agentStatus.isRunning 是否为 false」来判断是否清除桥接,
   * 会把主轮自己的 Done 误判成 wake 失败、提前撤销桥接,导致 ChatInput 在 wake 最终
   * 回复到达前就用不完整上下文发起一次付费预测。
   */
  pendingTaskWakeDuringTurn: number;
  /**
   * 唤醒桥接的「isTurnStart 已消费」标记:记录当前 wake turn 是否已通过 isTurnStart
   * 消费了一个桥接计数。当 SDK 在 Done 之前推送中间 isRunning=false 时，
   * Done 分支会因 !agentStatus.isRunning 为 true 而误判为 wake turn 失败，
   * 重复消费下一个任务的桥接计数。本标记阻断此路径:
   * - isTurnStart 且 pendingTaskWake > 0 → 置 true（已消费）
   * - isTurnComplete → 置 false（清理）
   * - Done 分支消费桥接前检查本标记:若为 true 则跳过（本轮已消费过）
   *
   * 仅运行时使用，不持久化。
   */
  pendingTaskWakeStarted: boolean;
  /**
   * 唤醒桥接最近一次置位时刻(ms)。仅 wakesAfterTerminal 置位时刷新,清零路径
   * 顺带置 null(残留旧值无害:所有读取方都以 pendingTaskWake > 0 为前置)。
   * 用途:桥接对账收口的最小年龄闸 —— 距最近置位不足
   * WAKE_BRIDGE_RECONCILE_MIN_AGE_MS 时不收口,防止把「合法但启动慢于对账
   * 延迟的 wake 空窗」误判为泄漏(bot review:旧快照不得清新桥接)。
   */
  pendingTaskWakeArmedAt: number | null;
  /**
   * 唤醒桥接置位代次:仅 wakesAfterTerminal 置位时自增,消费 / 清零不动。
   * 用途:桥接对账的代际标识 —— 收口要求「计数与代际捕获值一致 **且** 代次未变」。
   * 只比计数会被 ABA 碰撞骗过(快照响应在飞超长时,旧桥接被消费、新终态又把
   * 计数恢复到捕获值),代次单调递增使「期间有过新置位」必然可见(bot review P1)。
   */
  pendingTaskWakeGen: number;
  /**
   * 用户主动 Stop 标记:会话级(非组件级),确保同一 session 在多窗口打开时
   * 任一窗口的 Stop 都能阻止其他窗口触发预测等后续行为。
   * 置位:stopSession(用户主动 Stop 时)。
   * 清除:新 turn 启动(isRunning false→true)时复位。
   */
  turnStoppedByUser: boolean;
  /**
   * agent-meta: 上一条 SDK assistant message 的 cc 元信息——mid-turn 抢救
   * assistant 累积流（tool_use / ask_user / plan_review 切流时把累积文本落
   * assistant）能拿到对应的 SDK 元信息。
   * 每收到带 agentMeta 的 stream event 时刷新；done/error 时清掉。
   */
  lastAgentMeta: import('@/lib/ccAgent.types').AgentMeta | null;
}

export type SessionChatLightState = Pick<
  SessionChatState,
  | 'agentStatus'
  | 'isStreaming'
  | 'error'
  | 'usageLimitRecovery'
  | 'errorReason'
  | 'reconnectHandoff'
  | 'toolLoop'
  | 'outputLimit'
  | 'recoverableError'
  | 'errorRetryText'
  | 'errorCanContinue'
  | 'errorPersistId'
  | 'disposedErrorPersistId'
  | 'credentialSwitchWait'
  | 'usageLimitWait'
  | 'networkRecoveryWait'
  | 'continuationInFlightClientId'
  | 'continuationTurnClientId'
  | 'continuationInFlightProjectionCapability'
  | 'isLoadingMore'
  | 'hasMoreMessages'
  | 'isFirstMessage'
  | 'historyLoaded'
  | 'pendingPermission'
  | 'pendingAskUser'
  | 'pendingAskUserQueue'
  | 'pendingPluginSetup'
  | 'pluginSetupViewerState'
  | 'pluginSetupCommandInFlight'
  | 'pluginSetupCommandError'
  | 'askUserViewerState'
  | 'askUserDraft'
  | 'pendingPlanReview'
  | 'pendingIssueConfirm'
  | 'pendingInputHandoff'
  | 'pendingRenameSessionsConfirm'
  | 'pendingGhostGrantConfirm'
  | 'pendingRemoteDesktopConfirmation'
  | 'planViewerState'
  | 'lastExpandedPlanViewerState'
  | 'pendingQueue'
  | 'unsentInputs'
  | 'steeringQueueClientIds'
  | 'steerUnsupported'
  | 'queuePaused'
  | 'queueEditLocks'
  | 'queueInteractionLocks'
  | 'queueAbortPending'
  | 'queueExpanded'
  | 'fastMode'
  | 'planModeEnabled'
  | 'agentSwitchIntent'
  | 'pendingTaskWake'
  | 'pendingTaskWakeStarted'
  | 'turnStoppedByUser'
> & {
  /** 窗口是否掺进过孤岛(由 historyWindowIslands 派生,给 UI / 判定用)。 */
  historyWindowHasIsland: boolean;
  queueHeadRetry: boolean;
};

/** 没有孤岛的空模型(共享只读实例,避免无谓分配)。 */
const EMPTY_WINDOW_ISLANDS: readonly LoadedWindowIsland[] = [];

function createInitialState(): SessionChatState {
  return {
    agentKind: 'claude-code',
    agentSwitchIntent: null,
    agentSwitchIntentRev: 0,
    remoteHostId: null,
    messages: [],
    taskUpdates: EMPTY_TASK_UPDATES,
    isStreaming: false,
    agentStatus: {
      status: '',
      tokenUsage: 0,
      costUsd: 0,
      contextTokens: 0,
      contextWindow: 0,
      isRunning: false,
      startedAt: null,
      lastStartedAt: null,
    },
    error: null,
    usageLimitRecovery: null,
    errorReason: null,
    reconnectHandoff: undefined,
    toolLoop: null,
    outputLimit: null,
    recoverableError: null,
    inputRecovery: null,
    activeTurnRetryText: null,
    errorRetryText: null,
    errorPersistId: null,
    disposedErrorPersistId: null,
    credentialSwitchWait: null,
    usageLimitWait: null,
    networkRecoveryWait: null,
    continuationInFlightClientId: null,
    continuationTurnClientId: null,
    continuationInFlightProjectionCapability: 'unknown',
    isLoadingMore: false,
    hasMoreMessages: true,
    historyWindowIslands: EMPTY_WINDOW_ISLANDS,
    isFirstMessage: true,
    streamingClientId: null,
    streamingText: '',
    pendingPermission: null,
    pendingAskUser: null,
    pendingAskUserQueue: [],
    askUserDrafts: {},
    pendingPluginSetup: null,
    pendingPluginSetupQueue: [],
    pluginSetupViewerState: 'expanded',
    pluginSetupCommandInFlight: null,
    pluginSetupCommandError: null,
    askUserViewerState: 'expanded',
    askUserDraft: null,
    pendingPlanReview: null,
    pendingIssueConfirm: null,
    pendingInputHandoff: null,
    pendingRenameSessionsConfirm: null,
    pendingGhostGrantConfirm: null,
    pendingGhostGrantConfirmQueue: [],
    pendingRemoteDesktopConfirmation: null,
    pendingRemoteDesktopConfirmationQueue: [],
    planViewerState: 'expanded',
    lastExpandedPlanViewerState: 'expanded',
    oldestMessageId: null,
    historyLoaded: false,
    sdkSessionId: null,
    pendingQueue: [],
    steeringQueueClientIds: [],
    steerUnsupported: false,
    queuePaused: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    queueExpanded: false,
    fastMode: false,
    planModeEnabled: false,
    planModeRev: 0,
    lastStopWasSideTask: false,
    lastStopWasPrivateReply: false,
    lastStopWasGroupLane: false,
    lastStopWasSilentCompletion: false,
    pendingTaskWake: 0,
    pendingTaskWakeDuringTurn: 0,
    pendingTaskWakeStarted: false,
    pendingTaskWakeArmedAt: null,
    pendingTaskWakeGen: 0,
    turnStoppedByUser: false,
    lastAgentMeta: null,
  };
}

/** Stable empty snapshot for callers without a sessionId. */
export const EMPTY_SESSION_STATE: SessionChatState = Object.freeze({
  agentKind: 'claude-code',
  agentSwitchIntent: null,
  agentSwitchIntentRev: 0,
  remoteHostId: null,
  messages: [],
  taskUpdates: EMPTY_TASK_UPDATES,
  isStreaming: false,
  agentStatus: {
    status: '',
    tokenUsage: 0,
    costUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    isRunning: false,
    startedAt: null,
    lastStartedAt: null,
  },
  error: null,
  usageLimitRecovery: null,
  errorReason: null,
  reconnectHandoff: undefined,
  toolLoop: null,
  outputLimit: null,
  recoverableError: null,
  inputRecovery: null,
  activeTurnRetryText: null,
  errorRetryText: null,
  errorPersistId: null,
  disposedErrorPersistId: null,
  credentialSwitchWait: null,
  usageLimitWait: null,
  networkRecoveryWait: null,
  continuationInFlightClientId: null,
  continuationTurnClientId: null,
  continuationInFlightProjectionCapability: 'unknown',
  isLoadingMore: false,
  hasMoreMessages: false,
  historyWindowIslands: EMPTY_WINDOW_ISLANDS,
  isFirstMessage: true,
  streamingClientId: null,
  streamingText: '',
  oldestMessageId: null,
  historyLoaded: true,
  sdkSessionId: null,
  pendingPermission: null,
  pendingAskUser: null,
  pendingAskUserQueue: [],
  askUserDrafts: {},
  pendingPluginSetup: null,
  pendingPluginSetupQueue: [],
  pluginSetupViewerState: 'expanded',
  pluginSetupCommandInFlight: null,
  pluginSetupCommandError: null,
  askUserViewerState: 'expanded',
  askUserDraft: null,
  pendingPlanReview: null,
  pendingIssueConfirm: null,
  pendingInputHandoff: null,
  pendingRenameSessionsConfirm: null,
  pendingGhostGrantConfirm: null,
  pendingGhostGrantConfirmQueue: [],
  pendingRemoteDesktopConfirmation: null,
  pendingRemoteDesktopConfirmationQueue: [],
  planViewerState: 'expanded',
  lastExpandedPlanViewerState: 'expanded',
  pendingQueue: [],
  steeringQueueClientIds: [],
  steerUnsupported: false,
  queuePaused: false,
  queueInteractionLocks: [],
  queueEditLocks: [],
  queueAbortPending: false,
  queueExpanded: false,
  fastMode: false,
  planModeEnabled: false,
  planModeRev: 0,
  lastStopWasSideTask: false,
  pendingTaskWake: 0,
  pendingTaskWakeDuringTurn: 0,
  pendingTaskWakeStarted: false,
  pendingTaskWakeArmedAt: null,
  pendingTaskWakeGen: 0,
  turnStoppedByUser: false,
  lastAgentMeta: null,
}) as SessionChatState;

/** Stable empty light snapshot (sessionless callers; derived boolean off). */
export const EMPTY_LIGHT_STATE: SessionChatLightState = Object.freeze({
  ...EMPTY_SESSION_STATE,
  historyWindowHasIsland: false,
  queueHeadRetry: false,
});

// ---------------------------------------------------------------------------
// Store internals
// ---------------------------------------------------------------------------

const sessions = new Map<string, SessionChatState>();
// Keep a stable token for each cached session incarnation. A rollback query
// may outlive a purge/recreate of the same session id; comparing this token
// prevents an old query from finalizing the replacement while still allowing
// ordinary state updates to proceed.
let nextSessionIncarnation = 1;
const sessionIncarnations = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
type MessageRemovalListener = (clientIds: Iterable<string>) => void;
const messageRemovalListeners = new Map<string, Set<MessageRemovalListener>>();
const lightSnapshotCache = new Map<string, SessionChatLightState>();

/**
 * #2194: clientIds of user messages sent from THIS renderer's composer.
 * sendMessageCore / steerMessageCore are the choke points every local send
 * (composer send, edit-resend, steer, device-link send initiated on this
 * desktop) passes through, so those local user messages are recorded there.
 * Further paths register separately: local UI triggers (silent-stop Continue /
 * app-exit Continue / Mivo) in sendUiTriggerCore; a manual Retry in
 * retryLastError (clone via the receipt's supersedesUserClientId, hidden
 * continue via originalSyntheticTrigger, queue-head redispatch via the
 * mirrored inputRecovery captured at click time); and queue actions that
 * dispatch a restored/externally-queued row (resumeQueue, steerQueuedMessage)
 * at click time.
 * MessageStream uses this to tell an explicit local send — which force-pins
 * the viewport to the tail — apart from user messages injected by other
 * entries (IM channels, a mobile client driving the session remotely,
 * scheduler runs), which must not steal the reading position. Memory-only
 * by design: the force-pin only matters at send time; after a renderer
 * restart the restore path owns the viewport anchor.
 */
const localSentUserMessageIds = new Map<string, Set<string>>();
/** Generous per-session cap — the lookup only matters right after sending. */
const LOCAL_SENT_IDS_CAP = 200;

function markLocalSentUserMessage(sessionId: string, clientId: string): void {
  let ids = localSentUserMessageIds.get(sessionId);
  if (!ids) {
    ids = new Set();
    localSentUserMessageIds.set(sessionId, ids);
  }
  // 已存在时直接返回：重复登记不该无谓逐出最旧 id（容量会掉到 CAP-1，
  //  Copilot review nit）。
  if (ids.has(clientId)) return;
  if (ids.size >= LOCAL_SENT_IDS_CAP) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.add(clientId);
}

/**
 * Roll back a speculative mark (e.g. queued steer marked before the IPC when
 * main persists before resolving). Never recreates a purged session's entry.
 */
function unmarkLocalSentUserMessage(sessionId: string, clientId: string): void {
  localSentUserMessageIds.get(sessionId)?.delete(clientId);
}

/** Whether the given user message was sent from this renderer's composer. */
function isLocalSentUserMessage(sessionId: string, clientId: string): boolean {
  return localSentUserMessageIds.get(sessionId)?.has(clientId) ?? false;
}

/**
 * #2194: 人工 Retry（active-turn）的一次性本端意图。main 的
 * performRetryLastError 在返回 projection 前就 emit 并 scheduleDrain
 * （queueMicrotask），续跑 / 克隆行可能抢在 retry 的 IPC 回执前经
 * localDb.messages.onCreated 落库、被 MessageStream 基线化为外部
 * （Codex review P1）。但 main 的 emit 先于 scheduleDrain，投影事件必然
 * 先于落库广播携带本次产物——点击时记下意图（含点击时刻的队列快照），
 * applyInputProjection 时凭意图同步认领新 clientId，不等回执。
 * 回执 settle 时无条件清意图（兜底清理）。
 */
const pendingLocalRetryIntents = new Map<string, { queueIds: Set<string> }>();

/**
 * 与 retryLastError 回执扫描同口径：retry 生效（resumed）时 main 在 unshift
 * 前同步清掉 error / recovery，投影必然双空，且 unshift → emit 同步、队首
 * 必然是本次产物；未生效的投影（含 superseded）里没有本次产物，意图继续
 * pending 等生效投影或回执清理。点击后首个 error/recovery 双空的投影就是
 * 本次生效投影（其它路径并发清 error 本身就让本次 retry superseded），
 * 无论是否认领到产物都消费意图——一次性语义。
 */
function claimLocalRetryProductFromProjection(projection: AgentInputProjection): void {
  const intent = pendingLocalRetryIntents.get(projection.sessionId);
  if (!intent) return;
  if (projection.error !== null || projection.recovery !== null) return;
  pendingLocalRetryIntents.delete(projection.sessionId);
  if (!sessions.has(projection.sessionId)) return;
  const headClientId = projection.pendingQueue[0]?.clientId;
  for (const item of projection.pendingQueue) {
    if (intent.queueIds.has(item.clientId)) continue;
    if (item.supersedesUserClientId) {
      markLocalSentUserMessage(projection.sessionId, item.clientId);
    } else if (
      item.originalSyntheticTrigger === 'continue' &&
      item.autoResume !== true &&
      headClientId === item.clientId
    ) {
      markLocalSentUserMessage(projection.sessionId, item.clientId);
    }
  }
}

/**
 * F-SB-7: Global listeners — notified whenever ANY session's state changes.
 * Used by Sidebar to track running status across all sessions without needing
 * to subscribe to each session individually.
 */
const globalListeners = new Set<() => void>();

// 工具事件风暴时仍同步写入权威 state，但把 React/sidebar 订阅通知压成每会话每帧一次。
// Stop、terminal、interaction 等控制路径会取消该会话的待发通知并立即广播最新快照。
const HIGH_FREQUENCY_NOTIFY_INTERVAL_MS = 32;
// 用户正在 composer 打字时把通知节奏拉稀：多会话同时流式输出时，32ms 批会让
// React 在按键间隙反复重渲染重子树，打字延迟被渲染吃掉。打字优先拿主线程。
// 注意：恢复不是瞬时的——最后一次按键后续窗，已排队的 tick 仍按 250ms 走完
// 当前窗口（尾部最多滞后 ~1s）才回 32ms；嫌慢可调小
// composerTypingActivity 的 TYPING_ACTIVITY_WINDOW_MS。控制路径不走这里，
// 交互卡/权限卡不受影响。
const TYPING_PRIORITY_NOTIFY_INTERVAL_MS = 250;
const HIGH_FREQUENCY_NOTIFY_MAX_SESSIONS_PER_TICK = 8;
const pendingDeferredStateNotifications = new Set<string>();
const pendingDeferredGlobalSessions = new Set<string>();
let deferredStateNotificationTimer: ReturnType<typeof setTimeout> | null = null;

function didGlobalStatusFieldsChange(prev: SessionChatState, next: SessionChatState): boolean {
  return (
    prev.agentStatus !== next.agentStatus ||
    prev.isStreaming !== next.isStreaming ||
    prev.error !== next.error ||
    prev.recoverableError !== next.recoverableError ||
    prev.lastStopWasSideTask !== next.lastStopWasSideTask ||
    prev.turnStoppedByUser !== next.turnStoppedByUser ||
    prev.pendingAskUser !== next.pendingAskUser ||
    prev.protectedAskUser !== next.protectedAskUser ||
    prev.parkedProtectedAsks !== next.parkedProtectedAsks ||
    prev.pendingPermission !== next.pendingPermission ||
    prev.pendingPlanReview !== next.pendingPlanReview ||
    prev.pendingPluginSetup !== next.pendingPluginSetup ||
    prev.pendingPluginSetupQueue !== next.pendingPluginSetupQueue ||
    prev.pendingInputHandoff !== next.pendingInputHandoff ||
    prev.pendingIssueConfirm !== next.pendingIssueConfirm ||
    prev.pendingRenameSessionsConfirm !== next.pendingRenameSessionsConfirm ||
    prev.pendingGhostGrantConfirm !== next.pendingGhostGrantConfirm ||
    prev.pendingGhostGrantConfirmQueue !== next.pendingGhostGrantConfirmQueue ||
    prev.pendingRemoteDesktopConfirmation !== next.pendingRemoteDesktopConfirmation ||
    prev.pendingRemoteDesktopConfirmationQueue !== next.pendingRemoteDesktopConfirmationQueue ||
    prev.pendingAppPermissions !== next.pendingAppPermissions ||
    prev.pendingQueue !== next.pendingQueue ||
    prev.steeringQueueClientIds !== next.steeringQueueClientIds ||
    prev.queuePaused !== next.queuePaused ||
    prev.queueInteractionLocks !== next.queueInteractionLocks ||
    prev.queueAbortPending !== next.queueAbortPending ||
    prev.credentialSwitchWait !== next.credentialSwitchWait ||
    prev._authRetryInFlight !== next._authRetryInFlight ||
    prev.pendingTaskWake !== next.pendingTaskWake ||
    prev.taskUpdates !== next.taskUpdates ||
    prev.remoteHostId !== next.remoteHostId
  );
}

function hasDeferredStateWork(): boolean {
  return pendingDeferredStateNotifications.size > 0;
}

function clearDeferredStateNotificationTimer(): void {
  if (!deferredStateNotificationTimer) return;
  clearTimeout(deferredStateNotificationTimer);
  deferredStateNotificationTimer = null;
}

function scheduleDeferredStateNotifications(): void {
  if (deferredStateNotificationTimer) return;
  deferredStateNotificationTimer = setTimeout(
    flushDeferredStateNotifications,
    isComposerTypingRecently()
      ? TYPING_PRIORITY_NOTIFY_INTERVAL_MS
      : HIGH_FREQUENCY_NOTIFY_INTERVAL_MS,
  );
}

function emitStateNotifications(sessionId: string): void {
  listeners.get(sessionId)?.forEach((cb) => {
    cb();
  });
}

function flushDeferredStateNotifications(): void {
  deferredStateNotificationTimer = null;
  const sessionIds = [...pendingDeferredStateNotifications].slice(
    0,
    HIGH_FREQUENCY_NOTIFY_MAX_SESSIONS_PER_TICK,
  );
  let shouldNotifyGlobal = false;
  for (const sessionId of sessionIds) {
    if (pendingDeferredStateNotifications.delete(sessionId)) {
      if (pendingDeferredGlobalSessions.delete(sessionId)) {
        shouldNotifyGlobal = true;
      }
      // 把同一 session 已攒批的 text / thinking delta 先合入 state，避免同拍
      // textDeltaFlushTimer 再触发第二次订阅通知。
      flushPendingTextDelta(sessionId, true);
      pendingDeferredStateNotifications.delete(sessionId);
      if (pendingDeferredGlobalSessions.delete(sessionId)) {
        shouldNotifyGlobal = true;
      }
      emitStateNotifications(sessionId);
    }
  }
  if (shouldNotifyGlobal) {
    globalListeners.forEach((cb) => {
      cb();
    });
  }
  if (hasDeferredStateWork()) scheduleDeferredStateNotifications();
}

function queueDeferredStateNotification(sessionId: string, globalStatusChanged = true): void {
  pendingDeferredStateNotifications.add(sessionId);
  if (globalStatusChanged) pendingDeferredGlobalSessions.add(sessionId);
  scheduleDeferredStateNotifications();
}

function discardDeferredStateWork(sessionId: string): void {
  pendingDeferredStateNotifications.delete(sessionId);
  pendingDeferredGlobalSessions.delete(sessionId);
  if (!hasDeferredStateWork()) {
    clearDeferredStateNotificationTimer();
  }
}

/**
 * Per-session onTitleUpdate callback. Registered lazily by `useCCAgentChat`
 * and invoked on `done` / sendMessage (auto-naming, sidebar refresh). We keep
 * only the most recent callback per session — the consumer is always the
 * single mounted `CCAgentSessionView`.
 */
const titleUpdateCallbacks = new Map<string, () => void>();

// 当前用户的展示名 — AuthContext mount / user 变化时通过 setCurrentUserName
// 同步, 由 main input coordinator 透传给 maker.send 让 turn-start status 文案带上
// "<userName> Just Wait ..."。模块级 cache 避免污染 sendMessage 整条调用链。
let currentUserName: string | undefined;
export function setCurrentUserName(name: string | null | undefined): void {
  currentUserName = name?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// LRU session cache — caps memory to MAX_CACHED_SESSIONS active slices.
// Oldest idle sessions are evicted first; streaming/running sessions are
// never evicted mid-flight.
// ---------------------------------------------------------------------------

const MAX_CACHED_SESSIONS = 20;

/**
 * LRU access order — oldest (least-recently-used) at index 0, newest at end.
 * Maintained in sync with `sessions`; an id in `_accessOrder` always has a
 * corresponding entry in `sessions` and vice-versa.
 */
const _accessOrder: string[] = [];

/** Move `sessionId` to the MRU end of the access list. */
function _touchSession(sessionId: string): void {
  const idx = _accessOrder.indexOf(sessionId);
  if (idx !== -1) _accessOrder.splice(idx, 1);
  _accessOrder.push(sessionId);
}

/**
 * stall 看门狗信号:最近一次为该 session 收到入站事件(本机 / 被控端 push 转发)的时刻(ms)。
 * 刻意放模块级 Map、**不进 SessionChatState** —— ingest 是 per-token/per-frame 热路径,
 * 写它绝不能触发 setState / emitPatch / 重渲染。控制端 stall 看门狗定时读它判「静默多久」。
 */
const _lastInboundEventAt = new Map<string, number>();
const rendererClearBoundaryBySession = new Map<string, number>();
const rendererClearGenerationBySession = new Map<string, number>();

type RemoteInputClearBoundary = number | null | undefined;

function observeRemoteInputClearBoundary(
  sessionId: string,
  rawBoundary: unknown,
  opts: { acknowledgePendingFence?: boolean } = {},
): RemoteInputClearBoundary {
  const normalized = normalizeAgentInputClearBoundaryMs(rawBoundary);
  if (normalized === undefined) {
    return remoteInputClearBoundaryBySession.has(sessionId)
      ? remoteInputClearBoundaryBySession.get(sessionId)
      : undefined;
  }

  const hadPrevious = remoteInputClearBoundaryBySession.has(sessionId);
  const previous = remoteInputClearBoundaryBySession.get(sessionId);
  const pendingFence = remoteClearFences.get(sessionId);
  const pendingFenceIsCurrent = Boolean(
    pendingFence && isRemoteClearFenceCurrent(sessionId, pendingFence),
  );
  const acknowledgesPendingFence = Boolean(
    pendingFenceIsCurrent &&
    typeof normalized === 'number' &&
    (opts.acknowledgePendingFence === true ||
      pendingFence!.clearBoundaryBeforeRequest === null ||
      (typeof pendingFence!.clearBoundaryBeforeRequest === 'number' &&
        normalized > pendingFence!.clearBoundaryBeforeRequest)),
  );
  let advanced = false;
  if (!hadPrevious) {
    remoteInputClearBoundaryBySession.set(sessionId, normalized);
    // The first numeric token may describe a historical clear that happened
    // before this controller received its first snapshot. The controller and
    // the controlled host do not share a clock, so timestamps cannot establish
    // ordering here. Retire every record/recovery that has not already captured
    // an authoritative token; a record created after hydration captures the
    // known token synchronously and is therefore preserved.
    if (typeof normalized === 'number' && !acknowledgesPendingFence && !pendingFenceIsCurrent) {
      cancelRemoteOptimisticSendsForRemoteClear(sessionId, normalized, {
        historicalHydration: true,
      });
    }
    advanced = false;
  } else if (
    typeof normalized === 'number' &&
    (previous === null || (typeof previous === 'number' && normalized > previous))
  ) {
    // Clear boundaries are an append-only log. A delayed /clear patch or an
    // older reseed must never move the controller back to an earlier epoch.
    remoteInputClearBoundaryBySession.set(sessionId, normalized);
    advanced = true;
  }

  if (typeof normalized === 'number') {
    const rendererBoundary = rendererClearBoundaryBySession.get(sessionId);
    if (rendererBoundary === undefined || normalized > rendererBoundary) {
      rendererClearBoundaryBySession.set(sessionId, normalized);
    }
  }

  // A generic projection/session patch only acknowledges the pending clear
  // when it strictly advances the host boundary captured before dispatch. A
  // direct clear response passes the explicit option above because the response
  // itself proves execution even if two host events share one millisecond.
  if (acknowledgesPendingFence) {
    clearRemoteClearFence(sessionId, { pump: false });
  }

  if (advanced && typeof normalized === 'number' && !acknowledgesPendingFence) {
    remoteInputProjectionProbeStateBySession.delete(sessionId);
    remoteInputProjectionRequests.delete(sessionId);
    bumpRendererClearGeneration(sessionId);
    // A clear received from another controller invalidates the local outbox at
    // the same boundary. This is deliberately scoped to the session; it must
    // not tear down the device-link/relay shared connection.
    cancelRemoteOptimisticSendsForRemoteClear(sessionId, normalized);
  }
  return remoteInputClearBoundaryBySession.get(sessionId);
}

function isRemoteInputProjectionProbeStateCurrent(
  sessionId: string,
  state: RemoteInputProjectionProbeState,
  deviceId: string,
): boolean {
  return (
    state.deviceId === deviceId &&
    isDataOwnerGenerationCurrent(state.dataOwner) &&
    getStickySessionDeviceId(sessionId) === deviceId &&
    (rendererClearGenerationBySession.get(sessionId) ?? 0) === state.clearGeneration
  );
}

function isAcceptedRemoteProjectionBoundary(
  sessionId: string,
  projection: AgentInputProjection,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')) return true;
  const incoming = normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs);
  if (incoming === undefined) return false;
  const known = remoteInputClearBoundaryBySession.get(sessionId);
  return !(
    typeof known === 'number' &&
    (incoming === null || (typeof incoming === 'number' && incoming < known))
  );
}

function noteRemoteInputProjectionSuccess(
  sessionId: string,
  deviceId: string,
  dataOwner: DataOwnerGeneration,
  clearGeneration: number,
  projection: AgentInputProjection,
): void {
  if (
    !isDataOwnerGenerationCurrent(dataOwner) ||
    getStickySessionDeviceId(sessionId) !== deviceId ||
    (rendererClearGenerationBySession.get(sessionId) ?? 0) !== clearGeneration ||
    !isAcceptedRemoteProjectionBoundary(sessionId, projection)
  ) {
    return;
  }
  const boundary = Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')
    ? normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs)
    : undefined;
  remoteInputProjectionProbeStateBySession.set(sessionId, {
    deviceId,
    dataOwner,
    clearGeneration,
    status: 'ready',
    boundary,
    inputDeliveryVersion: projection.inputDeliveryVersion,
  });
}

function noteRemoteInputProjectionFailure(
  sessionId: string,
  deviceId: string,
  dataOwner: DataOwnerGeneration,
  clearGeneration: number,
  error: unknown,
): void {
  if (
    !isDataOwnerGenerationCurrent(dataOwner) ||
    getStickySessionDeviceId(sessionId) !== deviceId ||
    (rendererClearGenerationBySession.get(sessionId) ?? 0) !== clearGeneration
  ) {
    return;
  }
  remoteInputProjectionProbeStateBySession.set(sessionId, {
    deviceId,
    dataOwner,
    clearGeneration,
    status: 'blocked',
    boundary: undefined,
    error,
  });
}

function clearRemoteInputProjectionProbeFailure(sessionId: string, deviceId?: string): void {
  const state = remoteInputProjectionProbeStateBySession.get(sessionId);
  if (!state || state.status !== 'blocked' || (deviceId && state.deviceId !== deviceId)) return;
  remoteInputProjectionProbeStateBySession.delete(sessionId);
}

function getKnownRemoteInputClearBoundary(sessionId: string): RemoteInputClearBoundary {
  if (remoteInputClearBoundaryBySession.has(sessionId)) {
    return remoteInputClearBoundaryBySession.get(sessionId);
  }
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return undefined;
  const session = remoteProjectsStore
    .getDeviceSessions(deviceId)
    .find((candidate) => candidate.id === sessionId);
  if (!session || !Object.prototype.hasOwnProperty.call(session, 'clearedAt')) return undefined;
  return observeRemoteInputClearBoundary(sessionId, session.clearedAt);
}

function getRemoteInputClearBoundaryOpts(
  sessionId: string,
): { expectedClearBoundaryMs: number | null } | undefined {
  if (!getStickySessionDeviceId(sessionId)) return undefined;
  const boundary = getKnownRemoteInputClearBoundary(sessionId);
  return boundary === undefined ? undefined : { expectedClearBoundaryMs: boundary };
}

function observeRemoteInputClearBoundariesFromSnapshot(): void {
  for (const session of remoteProjectsStore.getMergedRemoteSessions()) {
    if (!Object.prototype.hasOwnProperty.call(session, 'clearedAt')) continue;
    observeRemoteInputClearBoundary(session.id, session.clearedAt);
  }
}

/** 标记该 session 刚收到一帧入站事件(O(1) 原始数写入,无分配、无 notify)。 */
function _markInboundEvent(sessionId: string): void {
  _lastInboundEventAt.set(sessionId, Date.now());
}

function isRemoteHeavyInboundChannel(channel: string): boolean {
  return REMOTE_HEAVY_INBOUND_CHANNELS.has(channel);
}

/** 读最近入站事件时刻;无记录返回 undefined(看门狗以 mount 时刻兜底)。 */
function getLastInboundEventAt(sessionId: string): number | undefined {
  return _lastInboundEventAt.get(sessionId);
}

function bumpRendererClearGeneration(sessionId: string): void {
  // /clear、删除、归档、LRU 驱逐都经过这里:关闭错误的待认领意图随旧上下文一起作废。
  _disposedLiveErrorIntents.delete(sessionId);
  rendererClearGenerationBySession.set(
    sessionId,
    (rendererClearGenerationBySession.get(sessionId) ?? 0) + 1,
  );
}

function noteRendererClearBoundary(sessionId: string, clearedAt: string): void {
  const parsed = normalizeAgentInputClearBoundaryMs(clearedAt);
  if (typeof parsed !== 'number') return;
  const current = rendererClearBoundaryBySession.get(sessionId);
  if (current === undefined || parsed > current) {
    rendererClearBoundaryBySession.set(sessionId, parsed);
    bumpRendererClearGeneration(sessionId);
  }
}

function isBeforeOrAtRendererClearBoundary(sessionId: string, createdAt: string): boolean {
  const boundary = rendererClearBoundaryBySession.get(sessionId);
  if (boundary === undefined) return false;
  const parsed = new Date(createdAt).getTime();
  return Number.isFinite(parsed) && parsed <= boundary;
}

/**
 * Remove a session's slice from every in-memory structure.
 * Safe to call for sessions that may not be in the Map (no-op for unknowns).
 * Also exported as `purgeSession` so callers (delete/archive handlers) can
 * explicitly free a specific session.
 */
function _purgeSession(sessionId: string): void {
  discardPendingTextDelta(sessionId);
  discardDeferredStateWork(sessionId);
  clearIssueConfirmDraftsForSession(sessionId);
  // Invalidate background-task snapshots too: an in-flight response must not
  // recreate a purged session or schedule a retry for its old lifecycle.
  invalidateBackgroundTaskReconcile(sessionId);
  cancelBackgroundTaskReconcile(sessionId);
  backgroundTaskStaleRetrySessions.delete(sessionId);
  // 同一 id 之后可能重新建出来(新建页的未发送任务)，预热提醒要重新开始计时。
  lastPrewarmRequest.delete(sessionId);
  // 代际递增(bump 而非 delete,原因见 _messagesEpoch 注释):作废 in-flight 翻页,
  // 避免其提交把旧窗口 merge 进 purge 后重建的空 slice。
  releaseRemoteHistoryView(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  invalidateInputProjectionRequests(sessionId);
  // 删除 / 归档 / LRU 都是 renderer owner 边界。作废仍在附件物化或 composer
  // 交接中的迟到 continuation，且不写入 /clear 的历史时间边界。
  bumpRendererClearGeneration(sessionId);
  cancelRemoteOptimisticSendsForSessionPurge(sessionId);
  clearWakeBridgeReconcileTimer(sessionId);
  cancelIdlePlanDiscovery(sessionId);
  cancelRemoteMessageRepair(sessionId);
  sessions.delete(sessionId);
  syncAskUserDraftAttachmentUrls();
  _locallyEngagedSessions.delete(sessionId);
  localSentUserMessageIds.delete(sessionId);
  pendingLocalRetryIntents.delete(sessionId);
  // 状态快照同步失效:该会话若有 running / pending / 待投递 transition 条目,
  // 不能在缓存里残留(purge 不走 setState,需单独置位)。
  _stopTransitions.delete(sessionId);
  markStatusSnapshotDirty();
  listeners.delete(sessionId);
  lightSnapshotCache.delete(sessionId);
  titleUpdateCallbacks.delete(sessionId);
  _historyFetchInFlight.delete(sessionId);
  // 会话已被永久移出缓存:在途请求由 sessions.has(sessionId) 守卫作废,token 条目无需
  // 留作墓碑;新建同 id 会用全局递增 token,不会重新放行旧响应。
  _historyFetchToken.delete(sessionId);
  _historyLoadOrigin.delete(sessionId);
  // 冷缓存 hydrate 的两个守卫随会话一起收掉(会话都没了,守卫留着只是无用条目)。
  _cacheHydrateStarted.delete(sessionId);
  _cacheHydrateSuppressed.delete(sessionId);
  _viewedSessions.delete(sessionId);
  _lastViewedAt.delete(sessionId);
  _lastInboundEventAt.delete(sessionId);
  _pendingErrorClearOnLeave.delete(sessionId);
  _deferredTurnErrorPersist.delete(sessionId);
  _liveErrorEpoch.delete(sessionId);
  _staleDeferredErrorPersistIds.delete(sessionId);
  const i = _accessOrder.indexOf(sessionId);
  if (i !== -1) _accessOrder.splice(i, 1);
}

/**
 * Evict the oldest idle session(s) until the cache is within MAX_CACHED_SESSIONS.
 * Sessions that are currently streaming or running are skipped — we never evict
 * an in-flight session.
 */
function _evictLruIfNeeded(protectSessionId?: string): void {
  while (sessions.size > MAX_CACHED_SESSIONS) {
    const candidate = _accessOrder.find((id) => {
      if (id === protectSessionId) return false;
      const s = sessions.get(id);
      // 与 _trimMessagesIfNeeded / _softEvictIdleSessions 对齐:绝不回收仍被 mounted view
      // 看着的 session(多窗/分屏副屏钉的 idle 会话),否则 _purgeSession 删 listeners
      // 会把活 view 打成 stale/blank。
      // 后台 subagent 空窗(hasBackgroundAgentWork)同样算 in-flight,
      // 驱逐会丢 taskUpdates 让 sidebar spinner 熄灭。远程会话豁免(同折算口径)。
      return (
        s &&
        !_isSessionBusy(id, s) &&
        !_activeViewSessions.has(id)
      );
    });
    if (!candidate) break; // all sessions are active — can't evict safely
    _purgeSession(candidate);
  }
}

// ---------------------------------------------------------------------------
// MEM-OPT-1: Per-session message trimming — cap the in-memory messages array
// so streaming O(n) copies and buildRenderItems scans stay bounded.
// ---------------------------------------------------------------------------

const TRIM_THRESHOLD = 300;
const TRIM_TARGET = 200;

function _isSessionBusy(sessionId: string, s: SessionChatState): boolean {
  return !!(
    s.isStreaming ||
    s.agentStatus.isRunning ||
    // A device-link optimistic send is still an in-flight user action even if
    // the remote projection has not materialized it into pendingQueue yet.
    // Keep trim/demote from dropping its local bubble while the relay recovers.
    remoteOptimisticSends.has(sessionId) ||
    [...remoteOptimisticMaterializationRecoveries.values()].some(
      (recovery) =>
        recovery.sessionId === sessionId &&
        isRemoteOptimisticMaterializationRecoveryActive(recovery),
    ) ||
    // wake 型后台任务在跑 / 唤醒桥接中 — turn 间空窗但会话仍在工作,demote /
    // trim 掉会把 taskUpdates 清空,running 快照当场熄灭(等于把 bug 换个姿势复现)。
    // 远程会话豁免(与折算口径一致,保留 demote 这条自愈路径)。
    hasBackgroundAgentWork(sessionId, s) ||
    s.pendingPermission ||
    s.pendingAskUser ||
    s.protectedAskUser ||
    s.parkedProtectedAsks?.length ||
    hasPendingPluginSetupInteraction(s.pendingPluginSetup, s.pendingPluginSetupQueue) ||
    s.pendingPlanReview ||
    s.pendingIssueConfirm ||
    s.pendingInputHandoff ||
    s.pendingRenameSessionsConfirm ||
    s.pendingGhostGrantConfirm ||
    s.pendingGhostGrantConfirmQueue.length > 0 ||
    s.pendingRemoteDesktopConfirmation ||
    s.pendingRemoteDesktopConfirmationQueue.length > 0
  );
}

/**
 * 在 messages 里按 clientId 定位一行;找不到返回 -1。
 *
 * 孤岛边界行恒在窗口里(模型不变量),找不到只可能是模型被破坏 —— 调用方一律按
 * 保守方向处理(返回原集合或整窗不连续),绝不让快速通道把孤岛行当成主段。
 */
function messageIndexByClientId(
  messages: readonly { clientId: string }[],
  clientId: string,
): number {
  return messages.findIndex((message) => message.clientId === clientId);
}

/**
 * 主连续段(最新尾段)最老一行的位置,用于向上翻页的 beforeTs 游标。
 *
 * `messages` 是 oldest-first。窗口可能是「更老的孤岛 + 缺口 + 最新连续尾段」,
 * 此时 `messages[0]` 是孤岛边缘,不是向上翻页该用的游标。主段由显式孤岛模型推导
 * (最后一个孤岛最新边界行之后的全部行),不再用时间阈值近似 —— 见 searchJumpTargeting
 * 的 mainContiguousRunStartIndex 与 canFocusWithoutJumpLoad 的说明。
 */
function oldestMessageOfMainContiguousRun(
  messages: ChatMessage[],
  islands: readonly LoadedWindowIsland[],
): ChatMessage | null {
  return messages[mainContiguousRunStartIndex(messages, islands)] ?? null;
}

/**
 * 分页把窗口从游标向更老一侧推进后,按"孤岛是否真的被翻页跨过"逐座收口孤岛集合。
 *
 * 翻页从主段游标一路取更老的行,凡是整座落在 [新边界, 游标] 区间里的孤岛都被接回主段
 * (它的行本来就在库里,list 会原样带回、由 mergeMessages 去重)→ 从模型移除;只被跨过
 * 最新一侧的孤岛存活部分的最老边界不变、最新边界换成新边界前一行(B-1 是存活部分的
 * 最新一行,必然在窗口里);完全没被碰到的保持原样。
 *
 * 这就是「孤岛 + 已翻到历史起点」的会话恢复零成本跳转的通道:翻页把洞填上之后,
 * 窗口内搜索不再需要每次白打一轮 around + list。
 */
function absorbIslandsCrossedByPaging(
  islands: readonly LoadedWindowIsland[],
  messages: ChatMessage[],
  newOldestBoundaryId: string | null,
): readonly LoadedWindowIsland[] {
  if (islands.length === 0 || !newOldestBoundaryId) return islands;
  // 游标可能是 DB row id(调用方传 oldestId / cursorId 等分页游标)也可能是
  // clientId,统一按"clientId 或 server id 命中"匹配,与 retainedWindowKeepsGapCursor
  // 同一口径 —— 只按 clientId 找会让生产里的边界永远落空、孤岛收口失效。
  const boundaryIdx = messages.findIndex((message) =>
    messageMatchesHistoryCursor(message, newOldestBoundaryId),
  );
  if (boundaryIdx < 0) return islands;
  const next: LoadedWindowIsland[] = [];
  for (const island of islands) {
    const oldestIdx = messageIndexByClientId(messages, island.oldestClientId);
    const newestIdx = messageIndexByClientId(messages, island.newestClientId);
    if (oldestIdx >= boundaryIdx) continue; // 整座孤岛被翻页覆盖 → 接回主段
    if (newestIdx >= boundaryIdx) {
      // 只跨过最新一侧:存活部分 = [oldest, B-1],B-1 就在窗口里(孤岛连续块的一部分)。
      next.push({
        oldestClientId: island.oldestClientId,
        newestClientId: messages[boundaryIdx - 1].clientId,
      });
      continue;
    }
    next.push(island);
  }
  return next;
}

/**
 * around 行 merge 进窗口后,按"around 块与窗口里既有行 / 既有孤岛的重叠关系"重算孤岛集合。
 *
 * around 块是库里的一段连续行。它与窗口里某段已加载区间**重叠**(哪怕重叠一行)就说明它
 * 和那段连成一片:重叠落在主段 → 主段向更老/更新延伸、不产生新洞;重叠落在既有孤岛 →
 * 孤岛延伸(两座孤岛经 around 块连通后合并成一座)。完全不重叠才是新孤岛,边界取 around
 * 块在窗口里的最老/最新行。
 *
 * 块与主段重叠时的保守口径:返回原集合 —— 即使块顺带接住了更深处的一座孤岛,多留一座
 * 标记只是多做补齐尝试,方向安全(#676 的既有口径,见 commitAroundWindow 的 covered 注)。
 *
 * "块是否连上主段"必须在**合并前**的窗口(prevMessages)上判定:合并后主段起点会被新插入
 * 的行顶到块自己身上,「无孤岛窗口 + 首座失败跳转孤岛」会退化成主段吸收,孤岛永远记不上
 * (T / Y3 回归)。判据是"块里至少有一行本来就躺在 prevMessages 的主段里" —— 块是库里
 * 一段连续行,它跨过主段边界时,边界两侧都必须已经在窗口里才算连上。
 */
function updateIslandsAfterAroundMerge(
  islands: readonly LoadedWindowIsland[],
  prevMessages: ChatMessage[],
  messages: ChatMessage[],
  aroundRows: readonly Message[],
): readonly LoadedWindowIsland[] {
  if (aroundRows.length === 0) return islands;
  // around 块在窗口里的下标范围:只统计真的进了窗口的行(hidden thinking 行会被
  // mapServerMessages 过滤掉,不进窗口,但不影响块的连通范围判定)。
  let blockStart = -1;
  let blockEnd = -1;
  // 主段起点在合并前的窗口上算(见函数注释):无孤岛时整窗都算主段,合并后算会把
  // 刚插进来的孤岛行也圈进主段。
  const prevMainStart = mainContiguousRunStartIndex(prevMessages, islands);
  let touchesPrevMainRun = false;
  for (const row of aroundRows) {
    const idx = messageIndexByClientId(messages, row.clientId);
    if (idx < 0) continue;
    if (blockStart < 0 || idx < blockStart) blockStart = idx;
    if (idx > blockEnd) blockEnd = idx;
    if (messageIndexByClientId(prevMessages, row.clientId) >= prevMainStart) {
      touchesPrevMainRun = true;
    }
  }
  if (blockStart < 0) return islands;
  // 块里任何一行本来就躺在主段里 → 块经它连上主段,主段向更老/更新延伸,孤岛集合不动。
  if (touchesPrevMainRun) return islands;

  // 块完全落在主段更老一侧:与既有孤岛合并(经块连通的孤岛合并成一座)或新建一座。
  let mergedOldestClientId: string | null = null;
  let mergedNewestClientId: string | null = null;
  const next: LoadedWindowIsland[] = [];
  for (const island of islands) {
    const oldestIdx = messageIndexByClientId(messages, island.oldestClientId);
    const newestIdx = messageIndexByClientId(messages, island.newestClientId);
    const overlaps =
      oldestIdx >= 0 && newestIdx >= 0 && oldestIdx <= blockEnd && newestIdx >= blockStart;
    if (!overlaps) {
      next.push(island);
      continue;
    }
    if (mergedOldestClientId === null || oldestIdx < blockStart) {
      mergedOldestClientId = island.oldestClientId;
    }
    if (mergedNewestClientId === null || newestIdx > blockEnd) {
      mergedNewestClientId = island.newestClientId;
    }
  }
  next.push({
    oldestClientId: mergedOldestClientId ?? messages[blockStart].clientId,
    newestClientId: mergedNewestClientId ?? messages[blockEnd].clientId,
  });
  // 块可能插在两座孤岛之间 → 按窗口位置重排(孤岛很少,排序开销可忽略)。
  next.sort(
    (a, b) =>
      messageIndexByClientId(messages, a.oldestClientId) -
      messageIndexByClientId(messages, b.oldestClientId),
  );
  return next;
}

/**
 * 裁剪后按保留窗口收口孤岛集合。
 *
 * `slice(-TRIM_TARGET)` 从最老一侧裁。整座被裁掉的孤岛随洞一起消失;被拦腰裁断的那座
 * 存活部分的最老边界换成本窗口最老行 —— 孤岛按时间升序、裁剪只会先切最老的孤岛,所以
 * 窗口最老行就是那座被裁孤岛存活部分的最老一行,精确而非近似。
 */
function pruneIslandsForTrimmedWindow(
  islands: readonly LoadedWindowIsland[],
  retained: ChatMessage[],
): readonly LoadedWindowIsland[] {
  if (islands.length === 0) return islands;
  const retainedIds = new Set(retained.map((message) => message.clientId));
  const fallbackOldest = retained[0]?.clientId ?? null;
  const next: LoadedWindowIsland[] = [];
  for (const island of islands) {
    if (!retainedIds.has(island.newestClientId)) continue;
    next.push({
      oldestClientId:
        retainedIds.has(island.oldestClientId) || fallbackOldest === null
          ? island.oldestClientId
          : fallbackOldest,
      newestClientId: island.newestClientId,
    });
  }
  return next;
}

/**
 * 保守的"整窗不连续"建模:主段置空(孤岛边界行取窗口最新行),任何目标都不会命中
 * 主段快速通道,一律走补齐尝试 —— 与旧 boolean=true 同语义。
 */
function conservativeIslandsFor(messages: ChatMessage[]): readonly LoadedWindowIsland[] {
  const newest = messages[messages.length - 1];
  if (!newest) return EMPTY_WINDOW_ISLANDS;
  return [{ oldestClientId: newest.clientId, newestClientId: newest.clientId }];
}

/**
 * 删除行后重算孤岛集合:删除落在某座孤岛的区间内会把它拦腰截断,剩余部分的连通性
 * 不再可判 → 保守按整窗不连续建模。删在主段里与旧 boolean 同口径(不另记孤岛)。
 */
function conservativeIfIslandRowRemoved(
  islands: readonly LoadedWindowIsland[],
  prevMessages: ChatMessage[],
  removedIds: ReadonlySet<string>,
  nextMessages: ChatMessage[],
): readonly LoadedWindowIsland[] {
  if (islands.length === 0) return islands;
  for (const island of islands) {
    const oldestIdx = messageIndexByClientId(prevMessages, island.oldestClientId);
    const newestIdx = messageIndexByClientId(prevMessages, island.newestClientId);
    if (oldestIdx < 0 || newestIdx < 0) return conservativeIslandsFor(nextMessages);
    for (const message of prevMessages) {
      if (!removedIds.has(message.clientId)) continue;
      const idx = messageIndexByClientId(prevMessages, message.clientId);
      if (idx >= oldestIdx && idx <= newestIdx) return conservativeIslandsFor(nextMessages);
    }
  }
  return islands;
}

/**
 * 从最新一侧截断(edit-last)后重算孤岛集合:整座落在截断区里的孤岛随洞消失;被拦腰
 * 截断的那座存活部分的最老边界仍在、最新边界未知 → 保守按整窗不连续建模。
 */
function pruneIslandsAfterNewestTruncation(
  islands: readonly LoadedWindowIsland[],
  prevMessages: ChatMessage[],
  truncateFromIdx: number,
): readonly LoadedWindowIsland[] {
  if (islands.length === 0) return islands;
  const next: LoadedWindowIsland[] = [];
  for (const island of islands) {
    const oldestIdx = messageIndexByClientId(prevMessages, island.oldestClientId);
    const newestIdx = messageIndexByClientId(prevMessages, island.newestClientId);
    if (oldestIdx >= truncateFromIdx) continue;
    if (newestIdx >= truncateFromIdx) {
      return conservativeIslandsFor(prevMessages.slice(0, truncateFromIdx));
    }
    next.push(island);
  }
  return next;
}

function messageMatchesHistoryCursor(message: ChatMessage, cursorId: string): boolean {
  return message.clientId === cursorId || message.id === cursorId;
}

function retainedWindowKeepsGapCursor(
  retained: ChatMessage[],
  oldestMessageId: string | null,
): boolean {
  if (typeof oldestMessageId !== 'string' || oldestMessageId.length === 0) return false;
  const cursorIndex = retained.findIndex((message) =>
    messageMatchesHistoryCursor(message, oldestMessageId),
  );
  return cursorIndex > 0;
}

// A just-closed reading window is still a warm navigation target. Trimming it
// to the tail forces an around-message IPC/backfill before restoring the reader.
// Reuse existing session storage, with bounded reservations derived from current
// state so clear/purge/epoch changes cannot resurrect a separate stale copy.
const WARM_READING_WINDOWS = 2;
const WARM_READING_MAX_MESSAGES = 1000;
const WARM_READING_MAX_CHARACTERS = 32 * 1024 * 1024;

function _trimMessagesIfNeeded(): void {
  const retained = new Set<string>();
  let characters = 0;
  // Reverse before sorting so equal timestamps also prefer the latest leave.
  const recent = [..._lastViewedAt.entries()].reverse().sort((a, b) => b[1] - a[1]);
  for (const [id] of recent) {
    if (retained.size >= WARM_READING_WINDOWS) break;
    const state = sessions.get(id);
    const scroll = readSessionScroll(sessionScrollKey(id, getStickySessionDeviceId(id)));
    if (!state?.historyLoaded || _activeViewSessions.has(id) || _isSessionBusy(id, state) ||
      scroll?.isNearBottom !== false ||
      state.messages.length <= TRIM_THRESHOLD || state.messages.length > WARM_READING_MAX_MESSAGES) continue;
    const anchor = scroll.messageClientId ?? scroll.restoreClientId;
    if (!anchor || !state.messages.some((message) => message.clientId === anchor)) continue;
    const size = state.messages.reduce((sum, message) => sum + message.content.length, 0);
    if (characters + size > WARM_READING_MAX_CHARACTERS) continue;
    characters += size;
    retained.add(id);
  }
  // Admission or a background update can displace another window. Apply the
  // original guarded/epoch-aware trim to it immediately, not on its next visit.
  for (const id of sessions.keys()) {
    if (!retained.has(id)) _trimSessionMessages(id);
  }
}

const LONG_TURN_RECENT_WINDOW = 60;
const LONG_TURN_COMPACT_PAYLOAD_CHARS = 4 * 1024;
const LONG_TURN_COMPACT_SESSION_CHARACTERS = 4 * 1024 * 1024;
const LONG_TURN_COMPACT_RESULT_PREFIX_CHARS = 512;
const LONG_TURN_COMPACT_COMMAND_PREVIEW_CHARS = 256;
const LONG_TURN_COMPACT_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'update_plan',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'Task',
  'Agent',
  'Subagent',
  'AskUserQuestion',
  'ExitPlanMode',
  'request_input_handoff',
  'spawn_agent',
  'wait_agent',
  'send_input',
  'close_agent',
  'resume_agent',
]);

function isLongTurnCompactExemptTool(toolName: string): boolean {
  return LONG_TURN_COMPACT_EXEMPT_TOOLS.has(toolName) || toolName.startsWith('collab:');
}

/**
 * Slim a persisted historical tool_use input to lightweight display metadata so the collapsed
 * row keeps its verb, file chip, and summary without retaining multi-MB file/diff strings in
 * V8 heap during hours-long single turns. Full input is rehydrated from SQLite on expand/click.
 */
function compactToolInputForMemory(input: unknown, toolName: string, acp?: AcpToolPresentation): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  const slim: Record<string, unknown> = acp ? compactAcpToolInput(toolName, input, acp) : {};
  // ACP target selection (including omission beyond the budget) belongs to compactAcpToolInput.
  const acpTarget = acp?.kind === 'read' || acp?.kind === 'edit' || acp?.kind === 'search';
  for (const key of [
    ...(acpTarget ? [] : ['file_path', 'path']),
    'filePath',
    'pattern',
    'url',
    'description',
    'ghost_id',
    'namespace',
    'tool',
    'name',
    'action',
    'subagent_type',
  ] as const) {
    const value = obj[key];
    if (typeof value === 'string' && value.length <= 512) {
      slim[key] = value;
    } else if (value === null && key === 'namespace') {
      slim[key] = null;
    }
  }
  if (!acp && typeof obj.command === 'string') {
    slim.command =
      obj.command.length > LONG_TURN_COMPACT_COMMAND_PREVIEW_CHARS
        ? obj.command.slice(0, LONG_TURN_COMPACT_COMMAND_PREVIEW_CHARS)
        : obj.command;
  }
  if (Array.isArray(obj.changes)) {
    slim.changes = obj.changes.slice(0, 32).map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const change = entry as Record<string, unknown>;
      return {
        ...(typeof change.path === 'string' ? { path: change.path } : {}),
        ...(typeof change.movePath === 'string' ? { movePath: change.movePath } : {}),
        ...(typeof change.kind === 'string' ? { kind: change.kind } : {}),
      };
    });
  }
  return Object.keys(slim).length > 0 ? slim : undefined;
}

function canCompactToolResultContent(content: string): boolean {
  if (content.length <= LONG_TURN_COMPACT_PAYLOAD_CHARS) return false;
  // SQLite persists tool_result capped at TOOL_RESULT_PERSIST_CONTENT_LIMIT (8KB).
  // Only compact rows whose full text can be losslessly rehydrated from SQLite so
  // expanding an older live >8KB output during the active turn never silently truncates it.
  if (content.length > TOOL_RESULT_PERSIST_CONTENT_LIMIT) return false;
  if (hasVisibleHistoryResult(content)) return false;
  if (
    content.includes('cindy-media://') ||
    content.includes('xdt_image_urls') ||
    content.includes('cindy-process-media')
  ) {
    return false;
  }
  return true;
}

/**
 * During a long single autonomous turn, `_trimSessionMessages` cannot drop messages before
 * `turnStart` without breaking turn-level UI state. Slim heavy payloads (`toolInput` / large
 * `tool_result` text) on completed, persisted rows far older than the recent window so V8
 * heap stays bounded; clicking/expanding rehydrates the full row on demand from SQLite.
 */
function _compactLongTurnToolPayloads(sessionId: string, maxCompactEnd?: number): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  const recentLimit = state.messages.length - LONG_TURN_RECENT_WINDOW;
  const compactableEnd =
    maxCompactEnd === undefined ? recentLimit : Math.min(recentLimit, maxCompactEnd);
  if (compactableEnd <= 0) return;
  if (state.messages.length <= TRIM_THRESHOLD) {
    let prefixCharacters = 0;
    for (let i = 0; i < compactableEnd; i += 1) {
      prefixCharacters += _messageCharacters(state.messages[i]);
      if (prefixCharacters >= LONG_TURN_COMPACT_SESSION_CHARACTERS) break;
    }
    if (prefixCharacters < LONG_TURN_COMPACT_SESSION_CHARACTERS) return;
  }
  if (!_rowsAreReloadable(sessionId, { allowUnopenedRemote: true })) return;

  const completedToolUseIds = new Set<string>();
  for (const row of state.messages) {
    if (row.role === 'tool_result' && row.toolUseId) {
      completedToolUseIds.add(row.toolUseId);
    }
  }

  let changed = false;
  const nextMessages = state.messages.slice();
  for (let i = 0; i < compactableEnd; i += 1) {
    const row = state.messages[i];
    if (!row || row.payloadCompacted === true) continue;
    if (
      row.isStreaming === true ||
      row.isPendingPersist === true ||
      row.clientId === state.streamingClientId ||
      row.systemCardType !== undefined
    ) {
      continue;
    }
    const persisted = durableToolRows.has(row) || Boolean(row.id);
    if (!persisted) continue;

    if (row.role === 'tool_use') {
      const toolName = row.toolName ?? '';
      if (!row.toolUseId || !completedToolUseIds.has(row.toolUseId)) continue;
      if (isLongTurnCompactExemptTool(toolName)) continue;
      if (_valueCharacters(row.toolInput) <= LONG_TURN_COMPACT_PAYLOAD_CHARS) continue;
      const compacted: ChatMessage = {
        ...row,
        toolInput: compactToolInputForMemory(row.toolInput, toolName, row.acp),
        payloadCompacted: true,
      };
      nextMessages[i] = compacted;
      changed = true;
    } else if (row.role === 'tool_result') {
      if (typeof row.content !== 'string' || !canCompactToolResultContent(row.content)) continue;
      const compacted: ChatMessage = {
        ...row,
        content: row.content.slice(0, LONG_TURN_COMPACT_RESULT_PREFIX_CHARS),
        payloadCompacted: true,
      };
      nextMessages[i] = compacted;
      changed = true;
    }
  }
  if (!changed) return;
  setState(
    sessionId,
    (s) => (s === state ? { ...s, messages: nextMessages } : s),
    { deferNotification: true },
  );
}

function hasCompactedToolPayload(
  sessionId: string,
  clientId: string,
  toolUseId?: string,
): boolean {
  const state = sessions.get(sessionId);
  if (!state) return false;
  for (const row of state.messages) {
    if (row.payloadCompacted !== true) continue;
    if (row.clientId === clientId) return true;
    if (toolUseId && row.role === 'tool_result' && row.toolUseId === toolUseId) return true;
  }
  return false;
}

/**
 * Rehydrate a compacted tool_use / tool_result pair on demand from SQLite when the user
 * expands or opens its details. Returns the freshly hydrated rows (if available).
 */
async function hydrateCompactedMessage(
  sessionId: string,
  clientId: string,
  toolUseId?: string,
): Promise<{ toolUse?: ChatMessage; toolResult?: ChatMessage }> {
  const state = sessions.get(sessionId);
  if (!state) return {};
  const existingToolUse = state.messages.find((m) => m.clientId === clientId);
  const existingToolResult = toolUseId
    ? state.messages.find((m) => m.role === 'tool_result' && m.toolUseId === toolUseId)
    : undefined;
  const needsToolUse = existingToolUse?.payloadCompacted === true;
  const needsToolResult = existingToolResult?.payloadCompacted === true;
  if (!needsToolUse && !needsToolResult) {
    return { toolUse: existingToolUse, toolResult: existingToolResult };
  }
  const incarnation = sessionIncarnations.get(sessionId);
  try {
    const fetchedRows: Message[] = [];
    if (needsToolUse) {
      const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 2 });
      if (sessionIncarnations.get(sessionId) !== incarnation || !sessions.has(sessionId)) {
        return {};
      }
      fetchedRows.push(...rows);
    }
    // Parallel tool calls can place more than radius=2 rows between tool_use and its
    // tool_result. Fetch the compacted tool_result by its own clientId whenever the first
    // window missed it (or when only tool_result was compacted).
    if (
      needsToolResult &&
      existingToolResult &&
      existingToolResult.clientId !== clientId &&
      !fetchedRows.some((r) => r.clientId === existingToolResult.clientId)
    ) {
      const resultRows = await aroundMessagesByClientIdFor(
        sessionId,
        existingToolResult.clientId,
        { radius: 0 },
      );
      if (sessionIncarnations.get(sessionId) !== incarnation || !sessions.has(sessionId)) {
        return {};
      }
      fetchedRows.push(...resultRows);
    }
    const mapped = mapServerMessages(fetchedRows);
    const mappedByClientId = new Map(mapped.map((m) => [m.clientId, m]));
    const mappedResultByToolUseId = new Map(
      mapped
        .filter((m) => m.role === 'tool_result' && m.toolUseId)
        .map((m) => [m.toolUseId!, m]),
    );

    let hydratedToolUse: ChatMessage | undefined;
    let hydratedToolResult: ChatMessage | undefined;
    setState(sessionId, (s) => {
      let updated = false;
      const next = s.messages.map((row) => {
        const isRequested = row.clientId === clientId;
        if (!isRequested && !(toolUseId && row.role === 'tool_result' && row.toolUseId === toolUseId)) return row;
        const fresh = mappedByClientId.get(row.clientId)
          ?? (!isRequested && toolUseId ? mappedResultByToolUseId.get(toolUseId) : undefined);
        let merged = row;
        if (fresh && row.payloadCompacted) {
          merged = hydratePersistedMessage(row, fresh, { explicitDetail: true, preserveExistingCodexPlanContent: true });
          durableToolRows.add(merged);
          updated = true;
        }
        if (isRequested) hydratedToolUse = merged;
        else hydratedToolResult = merged;
        return merged;
      });
      return updated ? { ...s, messages: next } : s;
    });
    return { toolUse: hydratedToolUse, toolResult: hydratedToolResult };
  } catch (err) {
    log.warn('hydrateCompactedMessage failed', {
      sessionId,
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

function _trimSessionMessages(sessionId: string): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  if (state.messages.length <= TRIM_THRESHOLD) {
    if (state.messages.length > LONG_TURN_RECENT_WINDOW) {
      const activeViewCount = _activeViewSessions.get(sessionId) ?? 0;
      if (activeViewCount === 0) {
        _compactLongTurnToolPayloads(sessionId);
      } else {
        const scroll = readSessionScroll(sessionId);
        // Only compact rows provably outside EVERY mounted view's rendered window.
        // Consulting per-view render floors (renderFloorsByView) instead of
        // session-global isNearBottom prevents a tail view saving true from
        // compacting an older row still visible in another mounted view.
        const floorIds = scroll?.renderFloorsByView
          ? Object.values(scroll.renderFloorsByView)
          : activeViewCount === 1 && scroll?.windowFloorClientId
            ? [scroll.windowFloorClientId]
            : [];
        if (floorIds.length >= activeViewCount) {
          const floorIdxs = floorIds
            .map((id) => messageIndexByClientId(state.messages, id))
            .filter((idx) => idx >= 0);
          if (floorIdxs.length === floorIds.length && floorIdxs.length > 0) {
            const deepestFloorIdx = Math.min(...floorIdxs);
            if (deepestFloorIdx > 0) {
              _compactLongTurnToolPayloads(sessionId, deepestFloorIdx);
            }
          }
        }
      }
    }
    return;
  }
  // 裁剪地板集合:所有约束解析成功才允许裁,start 取 min(len - TRIM_TARGET, 各地板)。
  const floors: number[] = [];
  // 正在被看：读者视口必须在窗口尾部（贴底）。但渲染窗口会折叠工具过程、隐藏子代理
  // 内部行 —— 贴底不代表原始前缀已离屏（一轮提问+300 条折叠工具行+回答可以同屏），
  // 所以还必须按「渲染窗口覆盖地板」裁：窗口外的原始行没有 DOM，裁掉才可证不可见；
  // 上翻阅读中不裁；快照缺地板（旧快照/窗口未建立）时无法证明前缀不可见，同样不裁。
  if (_activeViewSessions.has(sessionId)) {
    const scroll = readSessionScroll(sessionScrollKey(sessionId, getStickySessionDeviceId(sessionId)));
    // 聚合所有挂载视图的地板：同会话双面板（如 Orca worker 面板 + 侧栏）各自记录，
    // 旧快照/未带 viewId 的写入回退到单槽 windowFloorClientId。
    const floorIds = scroll?.renderFloorsByView
      ? Object.values(scroll.renderFloorsByView)
      : scroll?.windowFloorClientId
        ? [scroll.windowFloorClientId]
        : [];
    const floorIdxs = floorIds
      .map((id) => messageIndexByClientId(state.messages, id))
      .filter((idx) => idx >= 0);
    // 没有任何可解析地板（旧快照/窗口未建立）时无法证明前缀不可见，不裁。
    if (floorIdxs.length === 0) {
      if (_isSessionBusy(sessionId, state)) _compactLongTurnToolPayloads(sessionId);
      return;
    }
    const deepestFloorIdx = Math.min(...floorIdxs);
    // isNearBottom 只在手动滚动时刷新：程序化钉底与窗口推进地板同步都不改它。
    // 读过历史的挂载面板会留下残留 false，再叠加窗口推进同步进来的尾部地板，
    // 豁免就变成永久 —— live push 无界堆积成刻度墙。豁免只保护「真的在看历史」：
    // 任一视图的渲染窗口地板距尾超过暖读上限才算深读；所有地板都在尾部附近时，
    // 各视图的读者窗口就是各自地板到结尾，裁掉更老的前缀不动任何视图。
    if (
      scroll?.isNearBottom === false &&
      state.messages.length - deepestFloorIdx > WARM_READING_MAX_MESSAGES
    ) {
      return;
    }
    floors.push(...floorIdxs);
  }
  // 正在忙：不再整窗豁免，改为以「在途轮起始行」为地板 —— 完成轮照裁，运行轮整体
  // 保留（pending 交互、running 快照、远端乐观气泡都住在当前轮里）。轮起点是最后
  // 一条非插话 user 行（delivery: 'steer' 的插话不打断轮，与 MessageStream 的轮
  // 边界判定同源）；找不到时无法定位轮边界，维持原豁免。此前 busy + 挂载双豁免
  // 叠加时窗口只增不减：长协作（Orca worker 连续派活）攒出几千行，切任务迟滞、
  // 提问导航条堆成刻度墙。
  if (_isSessionBusy(sessionId, state)) {
    let turnStart = -1;
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const m = state.messages[i];
      if (m.role === 'user' && m.delivery !== 'steer') {
        turnStart = i;
        break;
      }
    }
    if (turnStart < 0) {
      _compactLongTurnToolPayloads(sessionId);
      return;
    }
    floors.push(turnStart);
  }
  const start = Math.min(
    state.messages.length - TRIM_TARGET,
    ...floors,
  );
  if (start <= 0) {
    _compactLongTurnToolPayloads(sessionId);
    return;
  }

  // 裁剪等于一次代际重置:它砍掉窗口中段。in-flight 的翻页 / 跳转补齐若仍按 pre-trim
  // 游标提交,就会把更老的一页直接接到保留的尾部上 —— 中间被裁掉的区间成了新的空洞,
  // 而补齐还可能据此判 covered 并清掉孤岛标记(#676 review)。所以照 reloadMessages /
  // clear / edit-last 同一规矩:bump epoch 作废 in-flight,并由本次重置自己释放分页锁。
  bumpMessagesEpoch(sessionId);
  setState(sessionId, (s) => {
    // 兜底早返(当前不可达:上面三道守卫都在 bump 之前,而 setState 是同步的、拿到的就是
    // 同一份 state)。仍然要放锁:epoch 已经 bump 掉,in-flight 的翻页 / 补齐已被作废且
    // 刻意不自清,漏这一处就会让行首守卫把该会话的翻页永久卡住(#676 review greptile)。
    if (s.messages.length <= TRIM_THRESHOLD) {
      return s.isLoadingMore ? { ...s, isLoadingMore: false } : s;
    }
    // 各地板与外层守卫同源（setState 同步拿到同一份 state，见上）。任一地板下
    // 保留行数可以超过 TRIM_TARGET —— 那是还在跑的整轮/仍被渲染窗口覆盖的行，
    // 砍它才出问题。
    const windowStart = Math.min(
      s.messages.length - TRIM_TARGET,
      ...floors,
    );
    const retained = windowStart > 0 ? s.messages.slice(windowStart) : s.messages;
    // 连续尾段被裁短、孤岛已不在保留窗口里:游标清成 null,loadOlderMessages 走
    // beforeTs(messages[0]),从新的窗口下沿接着往更早翻。
    // 保留窗口里还夹着孤岛(最新连续尾段不足 200 行):必须留下「最新连续段最老一行」
    // 的精确游标。清成 null 后空闲恢复会拿 messages[0](孤岛)当 beforeTs,向更老处
    // 翻页,填不了孤岛与尾段之间的缺口,未解析计划会一直缺席到整窗重载。
    const keepGapCursor =
      s.historyWindowIslands.length > 0 &&
      retainedWindowKeepsGapCursor(retained, s.oldestMessageId);
    return {
      ...s,
      messages: retained,
      hasMoreMessages: true,
      oldestMessageId: keepGapCursor ? s.oldestMessageId : null,
      isLoadingMore: false,
      // 孤岛集合按保留窗口收口:`slice(-TRIM_TARGET)` 只保证"取最新的 200 行",不保证这 200 行
      // 连续 —— 若先前几次深跳留下多个孤岛、而真正连续的尾段不足 200 行,裁剪结果里就还夹着
      // 孤岛。整座被裁掉的孤岛随洞一起消失;被拦腰裁断的那座只保留存活部分(最老边界换成本
      // 窗口最老行,见 pruneIslandsForTrimmedWindow)。漏收口会让 canFocusWithoutJumpLoad
      // 把命中孤岛当成已覆盖直接 focus,而从孤岛边界往上翻又取不到那段更新的缺失区间 →
      // 洞永久固化,直到整会话重载(#676 review)。
      historyWindowIslands: pruneIslandsForTrimmedWindow(s.historyWindowIslands, retained),
    };
  });
}

// ---------------------------------------------------------------------------
// MEM-OPT-2: Soft eviction by total size. A left session keeps its window until
// the combined cached messages exceed the budget; then the least recently left
// idle windows are cleared whole. Re-entering one reloads it through
// ensureInitialMessages. Time alone no longer clears a window: users usually
// return after several minutes, often after the task has finished.
// ---------------------------------------------------------------------------

// About 20 trimmed windows; real windows are far below the text budget, so the
// LRU cap (MAX_CACHED_SESSIONS) normally binds first.
const SOFT_EVICTION_DEFAULT_BUDGET = { messages: 4000, characters: 32 * 1024 * 1024 };
let softEvictionBudget = SOFT_EVICTION_DEFAULT_BUDGET;
const SOFT_EVICTION_CHECK_INTERVAL_MS = 30_000;
// Remote wake-task updates are outside reconcile; clearing an idle window is
// their only self-heal for a lost terminal event (see hasBackgroundAgentWork).
const REMOTE_TASK_SELF_HEAL_IDLE_MS = 5 * 60_000;

const _lastViewedAt = new Map<string, number>();
// MEM-OPT-3：记录本窗口真正打开过（enterView）的会话，与 _lastViewedAt 解耦。
// listMessage / prefetch 也会写入 _lastViewedAt 以便超预算软淘汰，但这些会话从未在
// 本窗口打开过，仍应受 MEM-OPT-3 后台裁剪与 canRetireUnopenedRemote 约束。
const _viewedSessions = new Set<string>();

/** Retained raw rows can render but cannot confirm a new visit. */
export type HistoryReadSource = 'outline' | 'raw' | { readonly kind: 'retained' };

function captureRawHistoryConfirmation(sessionId: string) {
  const atStart = sessions.get(sessionId)?.historyReadSource;
  const inView = !isRemoteSession(sessionId) || _activeViewSessions.has(sessionId);
  return (current: HistoryReadSource | undefined): HistoryReadSource => {
    // The retained marker belongs to one visit boundary. A late read from
    // before that boundary may update rows, but cannot certify their freshness.
    if (typeof current === 'object') return inView && current === atStart ? 'raw' : current;
    return inView ? 'raw' : { kind: 'retained' };
  };
}
let _softEvictionTimerHandle: ReturnType<typeof setInterval> | null = null;

// MEM-OPT-3：用户在本窗口亲手碰过的会话（发过消息 / 主动 Stop）。
// 这类会话即使没挂 view，也留着完整消息 —— 用户还在盯着它的 tool 行，
// 压掉会直接改变他看到的界面。纯后台会话不在这里。
const _locallyEngagedSessions = new Set<string>();

// MEM-OPT-2 active-view set: 哪些 session 当前被 mounted view 看着。
// 软淘汰 / trim 跳过 set 内的 session。Set 取代了原 _activeViewSessionId 单例，
// 因为 Orca 双栏会同时挂 lead + worker 两个 view，单例下后挂的会把先挂的
// 误判成 idle 触发 demote 清空 messages。
//
// 当前不支持"同一 sessionId 多 view 同时挂载"（leave 会立即从 set 删除）。
// 如未来出现 popup/preview 等场景，再升级为引用计数 Map。
// Ref-counted: a session may be open in multiple views (e.g. two side-by-side panels).
// Only the last leaveView() call (count → 0) should apply pending error clears.
const _activeViewSessions = new Map<string, number>();

// Sessions that had a terminal error persisted while actively viewed.
// On leave, history is invalidated and live error banner is cleared so the
// reloaded history shows only the persisted ErrorMessageCard.
const _pendingErrorClearOnLeave = new Set<string>();
/** Deferred persist IPC in flight: live 横幅点关闭/重试时还没有 persistId,等它回来再 dismiss。 */
const _deferredTurnErrorPersist = new Map<string, {
  epoch: number;
  promise: Promise<string | undefined>;
}>();
/**
 * 当前 live 终态错误的代次。error 从有到无、从无到有、或换成另一条文案时 +1。
 * 迟到的 deferred IPC / 脏信号必须对上这一代,才能绑 persistId 或清 live 横幅。
 */
const _liveErrorEpoch = new Map<string, number>();
/**
 * 本窗口 deferred IPC 带回、但已对不上当前代次的 persistId。
 * 脏信号不带 renderer epoch(跨窗口对不上),用这份名单拒绝把 A 绑到 B。
 */
const _staleDeferredErrorPersistIds = new Map<string, Set<string>>();
/**
 * 关闭/重试时没有绑定落库行的 live 错误:记下当时的横幅文案与队列快照,等同文案的
 * error 行落库信号到达后补标 dismissed。时序与作废规则见 claimDisposedLiveErrorRow。
 */
interface DisposedLiveErrorIntent {
  text: string;
  queueIds: Set<string>;
}
const _disposedLiveErrorIntents = new Map<string, DisposedLiveErrorIntent>();

/** Terminal error 后、配对 done 到达前，凭据刷新必须等 host 空闲。 */
const GATEWAY_PROXY_TOKEN_TURN_SETTLE_MS = 5_000;
const gatewayProxyTokenTurnSettledWaiters = new Map<string, Array<() => void>>();

function notifyGatewayProxyTokenTurnSettled(sessionId: string): void {
  const waiters = gatewayProxyTokenTurnSettledWaiters.get(sessionId);
  if (!waiters || waiters.length === 0) return;
  gatewayProxyTokenTurnSettledWaiters.delete(sessionId);
  for (const waiter of waiters) waiter();
}

function waitForGatewayProxyTokenTurnSettled(
  sessionId: string,
  dataOwnerAtIngress: DataOwnerGeneration,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const remaining = gatewayProxyTokenTurnSettledWaiters.get(sessionId);
      if (remaining) {
        const next = remaining.filter((waiter) => waiter !== finish);
        if (next.length === 0) gatewayProxyTokenTurnSettledWaiters.delete(sessionId);
        else gatewayProxyTokenTurnSettledWaiters.set(sessionId, next);
      }
      resolve();
    };
    const timer = setTimeout(finish, GATEWAY_PROXY_TOKEN_TURN_SETTLE_MS);
    const waiters = gatewayProxyTokenTurnSettledWaiters.get(sessionId) ?? [];
    waiters.push(finish);
    gatewayProxyTokenTurnSettledWaiters.set(sessionId, waiters);
    if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) finish();
  });
}

function resolveGatewayRecoveryProviderId(
  createOpts: { providerId?: string | null } | undefined,
  session: Pick<SessionChatState, 'agentSwitchIntent' | 'sessionProviderId'>,
): string | null | undefined {
  if (createOpts && Object.prototype.hasOwnProperty.call(createOpts, 'providerId')) {
    return createOpts.providerId ?? null;
  }
  const builtinIntent = builtinAgentSwitchIntent(session.agentSwitchIntent);
  if (builtinIntent) return builtinIntent.providerId;
  return session.sessionProviderId;
}

function enterView(sessionId: string): () => void {
  const entry = remoteHistoryViews.get(sessionId);
  if (entry) entry.mirrorPaused = false;
  const view = getRemoteHistoryView(sessionId);
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId) view?.setNetworkAvailable(!isRemoteDeviceMarkedDisconnected(deviceId));
  const resumingHistory = view && !view.isActive();
  view?.setActive(true);
  _viewedSessions.add(sessionId);
  _activeViewSessions.set(sessionId, (_activeViewSessions.get(sessionId) ?? 0) + 1);
  _lastViewedAt.delete(sessionId);
  _ensureSoftEvictionTimer();
  if (resumingHistory) {
    // A repair push may have arrived after leaveView, when refresh is inactive.
    // Reuse the normal resume read to hand off unchanged streaming rows too.
    void reconcileRemoteMessages(sessionId, {
      force: true,
      repair: true,
      freshHistory: false,
      activationRead: true,
    }).then(() => {
      if (!view.getSnapshot().error) scheduleIdlePlanDiscoveryIfNeeded(sessionId);
    }).catch(() => undefined);
  } else scheduleIdlePlanDiscoveryIfNeeded(sessionId);
  return () => leaveView(sessionId);
}

function persistTurnErrorDeferredTracked(
  sessionId: string,
  errData: Record<string, unknown> | null,
  agentMeta: AgentMeta | null = null,
): void {
  // 必须在 live error 已经 setState 之后调用,这样抓到的是这一代横幅的 epoch。
  const epoch = _liveErrorEpoch.get(sessionId) ?? 0;
  const pending: Promise<string | undefined> = makerApiFor(sessionId)
    .input.persistTurnErrorDeferred(sessionId, errData, agentMeta)
    .then((persistId) => {
      const id = typeof persistId === 'string' && persistId ? persistId : undefined;
      // IPC 回执只表示已入队并登记了 persistId,不是 createMessage 成功。
      // 先绑定身份再摘掉 pending,点关闭/重试才能 dismiss 同一行;
      // 历史失效与后台清 live 仍等 local-db:session:error-persisted。
      // 代次已变(用户已进入下一轮横幅)则丢弃,避免把 A 的 id 绑到 B。
      if (id) {
        if ((_liveErrorEpoch.get(sessionId) ?? 0) !== epoch) {
          const stale = _staleDeferredErrorPersistIds.get(sessionId) ?? new Set();
          stale.add(id);
          _staleDeferredErrorPersistIds.set(sessionId, stale);
        }
        bindLiveErrorPersistId(sessionId, id, epoch);
      }
      if (_deferredTurnErrorPersist.get(sessionId)?.promise === pending) {
        _deferredTurnErrorPersist.delete(sessionId);
      }
      return id;
    })
    .catch((err: unknown) => {
      if (_deferredTurnErrorPersist.get(sessionId)?.promise === pending) {
        _deferredTurnErrorPersist.delete(sessionId);
      }
      log.warn('deferred turn error persist failed', err);
      return undefined;
    });
  _deferredTurnErrorPersist.set(sessionId, { epoch, promise: pending });
}

function bindLiveErrorPersistId(sessionId: string, persistId: string, epoch?: number): void {
  const state = sessions.get(sessionId);
  if (!state?.error || state.errorPersistId) return;
  if (epoch !== undefined && (_liveErrorEpoch.get(sessionId) ?? 0) !== epoch) return;
  setState(sessionId, (s) => ({
    ...s,
    errorPersistId: s.error && !s.errorPersistId ? persistId : s.errorPersistId,
  }));
}

function applyErrorPersistedDirtySignal(sessionId: string, persistId?: string): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  if (
    persistId &&
    !state.errorPersistId &&
    state.error &&
    !_deferredTurnErrorPersist.has(sessionId) &&
    !_staleDeferredErrorPersistIds.get(sessionId)?.has(persistId) &&
    !disposedIntentCoversLiveError(sessionId, state)
  ) {
    // 本窗口没有 in-flight deferred(设备互联控制端只收到脏信号):绑到当前未绑定横幅。
    // 本窗口刚拒绝过的迟到 persistId 不算控制端信号,不能绑到下一轮错误。
    // 横幅是刚被关掉那次错误的重亮时不绑,交给下面的补标(见 disposedIntentCoversLiveError)。
    bindLiveErrorPersistId(sessionId, persistId);
  }
  const latest = sessions.get(sessionId) ?? state;
  if (persistId && latest.errorPersistId !== persistId) {
    // 上一轮错误的写成功:不能绑到或清掉当前横幅。历史仍可能因那一行落库而脏。
    if (!_activeViewSessions.has(sessionId) && latest.historyLoaded) {
      setState(sessionId, (s) => (s.historyLoaded ? { ...s, historyLoaded: false } : s));
    }
    // 这一行也可能是用户刚关掉、当时还没落库的那次错误。
    if (!_staleDeferredErrorPersistIds.get(sessionId)?.has(persistId)) {
      claimDisposedLiveErrorRow(sessionId, persistId);
    }
    return;
  }
  if (_activeViewSessions.has(sessionId)) {
    // Keep live banner during active view; invalidate + clear on leave so the
    // persisted card can appear the next time the user enters without having
    // clicked. Click (retry/close) is what disposes — leave does not.
    _pendingErrorClearOnLeave.add(sessionId);
    return;
  }
  setState(sessionId, (s) => ({
    ...s,
    ...(s.historyLoaded ? { historyLoaded: false } : {}),
    ...(s.error
      ? { error: null, usageLimitRecovery: null, errorRetryText: null, errorPersistId: null }
      : {}),
  }));
}

function leaveView(sessionId: string): void {
  const count = _activeViewSessions.get(sessionId);
  if (!count) return;
  if (count > 1) {
    // Other views still showing this session; just decrement, don't apply pending clear yet.
    _activeViewSessions.set(sessionId, count - 1);
    return;
  }
  _activeViewSessions.delete(sessionId);
  const entry = remoteHistoryViews.get(sessionId);
  if (entry) entry.mirrorPaused = true;
  const view = getRemoteHistoryView(sessionId);
  view?.setActive(false);
  cancelIdlePlanDiscovery(sessionId);
  cancelRemoteMessageRepair(sessionId);
  _lastViewedAt.set(sessionId, Date.now());
  if (isRemoteSession(sessionId)) {
    setState(sessionId, (s) => s.historyReadSource === 'outline' && view?.getSnapshot().ready ? s
      : { ...s, historyReadSource: { kind: 'retained' } });
  }
  if (_pendingErrorClearOnLeave.has(sessionId)) {
    _pendingErrorClearOnLeave.delete(sessionId);
    setState(sessionId, (s) => ({
      ...s,
      ...(s.historyLoaded ? { historyLoaded: false } : {}),
      ...(s.error
        ? { error: null, usageLimitRecovery: null, errorRetryText: null, errorPersistId: null }
        : {}),
    }));
  }
  _trimMessagesIfNeeded();
  _softEvictIdleSessions();
}

// ---------------------------------------------------------------------------
// MEM-OPT-3: Cap the messages of sessions this window never opened.
// ---------------------------------------------------------------------------

/**
 * 主进程把**每个**会话的消息行都广播给所有窗口（`local-db:messages:created`），
 * 渲染器对没打开过的会话也会把行 materialize 进 chat state —— 而 tool 行带着完整的
 * toolInput（Write 可能是一整个文件）。长跑 + 几十个后台任务时，这些从不显示的行会
 * 把渲染器堆顶到几个 GiB（见 upstream #7569 / #7384）。
 *
 * 现有的两道闸都管不到它们：软淘汰（MEM-OPT-2）只回收「用户打开过」的会话，
 * 逐会话裁剪（MEM-OPT-1）在 turn 结束才跑，而后台会话的 turn 可以很长 ——
 * 峰值期间行数与字符数都不设上限。
 *
 * 打开过的会话走既有口径（分页游标、孤岛、翻页补齐都要保护）；从没打开过的会话没有
 * 分页状态，它的行随时能从库里取回（打开时由 ensureInitialMessages 负责），所以只保留
 * 最近的一小段。taskUpdates 等状态不动 —— 侧栏的运行中指示依赖它。
 */
const UNOPENED_SESSION_MESSAGE_CAP = 10;
const UNOPENED_SESSION_CHARACTER_BUDGET = 128 * 1024;

/**
 * 有别的可见界面正在消费这个会话的行（例如群专线面板的 BotGroupProcessNotes
 * 直接读某个隐藏 group-lane 会话的 messages）。这样的行不能被后台裁剪丢掉：
 * 丢掉的是用户正在看的界面内容，而不是「打开时能重读」的历史。
 */
const _visibleSurfaceSessions = new Set<string>();

/**
 * 登记「有可见界面正在消费这个会话的行」。返回一个注销函数，组件卸载时调用。
 */
function pinVisibleSurfaceSession(sessionId: string): () => void {
  _visibleSurfaceSessions.add(sessionId);
  return () => {
    _visibleSurfaceSessions.delete(sessionId);
  };
}

/** 这个窗口从没打开、也没亲手碰过的会话：纯后台，可以只留一小段。 */
function _isBackgroundOnlySession(sessionId: string): boolean {
  if (_activeViewSessions.has(sessionId)) return false;
  if (_viewedSessions.has(sessionId)) return false;
  if (_visibleSurfaceSessions.has(sessionId)) return false;
  if (_locallyEngagedSessions.has(sessionId)) return false;
  return true;
}

/**
 * 这个会话的行还能不能从别处取回？取不回的行不能丢。
 *
 * - 本地会话：行在本地库里，打开会话时能重读 → 可取回；
 * - 远端会话：行在远端主机上。设备已断开、或远端视图不能再拉详情时取不回来，
 *   此时裁掉的行就永远丢了（device-link 路径下远端任务可以在首次打开前就断连）。
 */
function isRemoteDeviceOnline(deviceId: string): boolean {
  if (isRemoteDeviceMarkedDisconnected(deviceId)) return false;
  return (
    typeof remoteProjectsStore.getDeviceIds === 'function' &&
    remoteProjectsStore.getDeviceIds().includes(deviceId)
  );
}

function _rowsAreReloadable(
  sessionId: string,
  opts?: { allowUnopenedRemote?: boolean },
): boolean {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (!deviceId) return true;
  if (isRemoteDeviceMarkedDisconnected(deviceId)) return false;
  const view = getRemoteHistoryView(sessionId);
  if (view) return view.canReloadDetails();
  // 未在本窗口打开过的远端会话尚未创建 remoteHistoryView；只有远端设备明确处于
  // connected 态时，首次打开才可经 ensureInitialMessages 从远端主库拉取完整历史。
  return opts?.allowUnopenedRemote === true && isRemoteDeviceOnline(deviceId);
}

function _capUnopenedSessionMessages(sessionId: string, state: SessionChatState): void {
  if (!_isBackgroundOnlySession(sessionId)) return;
  // 历史已经取回过的会话走既有口径。
  if (state.historyLoaded) return;
  // 本地乐观行还没落库：库里取不回来，不能丢（与软淘汰同一条口径）。
  if (state.messages.some((message) => message.isPendingPersist === true)) return;
  // 远端行取不回来（设备断开 / 远端视图不能再拉详情）：不能丢。
  if (!_rowsAreReloadable(sessionId, { allowUnopenedRemote: true })) return;
  const hasStreamingRows =
    state.streamingClientId !== null ||
    state.messages.some((message) => message.isStreaming === true);
  let characters = 0;
  let nonStreamingKept = 0;
  let nonStreamingBudgetFull = false;
  const kept: ChatMessage[] = [];
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message = state.messages[index];
    if (!message) continue;
    // 正在流式生成的行还没落库：文本块落库前库里没有它，后续增量也会去替换那条行，
    // 必须原样保留；但同会话里更早的已完成/落库行仍须受预算约束，防止长流式 turn
    // 把几十个后台会话的 tool 行积压成 GiB 级 V8 堆。
    const isLiveStreamingRow =
      message.isStreaming === true ||
      (state.streamingClientId !== null && message.clientId === state.streamingClientId);
    if (isLiveStreamingRow) {
      kept.push(message);
      continue;
    }
    if (nonStreamingBudgetFull) {
      if (!hasStreamingRows) break;
      continue;
    }
    const size = _messageCharacters(message);
    // 单行就超过预算：这一行正是内存大户（tool 行带完整 toolInput，Write 可能是一整个
    // 文件），而内容随时能从库里取回 —— 跳过它。
    if (size > UNOPENED_SESSION_CHARACTER_BUDGET) continue;
    if (characters + size > UNOPENED_SESSION_CHARACTER_BUDGET) {
      nonStreamingBudgetFull = true;
      if (!hasStreamingRows) break;
      continue;
    }
    characters += size;
    nonStreamingKept += 1;
    kept.push(message);
    if (nonStreamingKept >= UNOPENED_SESSION_MESSAGE_CAP) {
      nonStreamingBudgetFull = true;
      if (!hasStreamingRows) break;
    }
  }
  if (kept.length >= state.messages.length) return;
  cancelIdlePlanDiscovery(sessionId);
  // 与逐会话裁剪（MEM-OPT-1）同一规矩：裁剪等于代际重置，必须 bump epoch
  // 作废 in-flight 的翻页 / 跳转补齐。
  bumpMessagesEpoch(sessionId);
  const retained = kept.reverse();
  const inputIndex = state.messages.findLastIndex(row => row.role === 'user');
  const inputId = state.messages[inputIndex]?.clientId;
  const groupInput = isBotGroupInTaskClientId(inputId);
  const retainedRows = groupInput ? new Set(retained) : undefined;
  const omittedOutput = retainedRows && state.messages.slice(inputIndex + 1).some(row =>
    row.role !== 'thinking' && !retainedRows.has(row));
  setState(
    sessionId,
    (s) => (s === state ? {
      ...s,
      messages: retained,
      incompleteGroupInput: omittedOutput ? inputId : s.incompleteGroupInput,
      hasMoreMessages: true,
      oldestMessageId: null,
      isLoadingMore: false,
      historyWindowIslands: EMPTY_WINDOW_ISLANDS,
    } : s),
    // 后台会话的行每来一条就裁一次：通知必须跟着批走，否则退化成逐行 React fan-out
    // （这正是 #7384 事故现场要防的东西）。
    { deferNotification: true },
  );
}

function _isSoftEvictionCandidate(sessionId: string, state: SessionChatState): boolean {
  return (
    _lastViewedAt.has(sessionId) &&
    !_activeViewSessions.has(sessionId) &&
    !_isSessionBusy(sessionId, state) &&
    state.pendingQueue.length === 0 &&
    state.messages.length > 0 &&
    // Unconfirmed local rows have no persisted copy to reload.
    !state.messages.some((message) => message.isPendingPersist === true)
  );
}

function _needsRemoteTaskSelfHeal(sessionId: string, state: SessionChatState, now: number): boolean {
  // Same gate order as hasBackgroundAgentWork, which exempts exactly these sessions.
  if (state.pendingTaskWake === 0 && !hasRunningWakeTask(state)) return false;
  if (!isRemoteSessionSticky(sessionId) && !state.remoteHostId) return false;
  return now - (_lastViewedAt.get(sessionId) ?? now) >= REMOTE_TASK_SELF_HEAL_IDLE_MS;
}

// Message objects are immutable (every update replaces the row), so each size
// is computed once. Count every string field, not just `content`: tool_use rows
// keep the full input (a whole file for Write) in toolInput, plan_review rows
// keep the plan in planReviewPlan, and new payload fields must not escape.
const _messageCharacterEstimates = new WeakMap<ChatMessage, number>();
// Exact immutable DB echoes only; a subsequent live replacement loses this proof.
const durableToolRows = new WeakSet<ChatMessage>();

// Walk with an explicit stack and a visited set: tool inputs are arbitrary
// nested objects, so neither a depth cut-off nor recursion is safe here.
function _valueCharacters(root: unknown): number {
  let size = 0;
  const seen = new Set<object>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') size += value.length;
    else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const item of Array.isArray(value) ? value : Object.values(value)) pending.push(item);
    }
  }
  return size;
}

function _messageCharacters(message: ChatMessage): number {
  let size = _messageCharacterEstimates.get(message);
  if (size === undefined) {
    size = _valueCharacters(message);
    _messageCharacterEstimates.set(message, size);
  }
  return size;
}

function isRetirableHistoryTool(name: string): boolean {
  // Folding is not proof that other consumers no longer need a tool record.
  // Only known read/search bodies are reclaimable. Commands, edits and unknown
  // tools retain both call and result for task lists, review and other consumers.
  return isHistoryDetailTool(name) && ['Read', 'read', 'Grep', 'grep', 'Glob', 'glob'].includes(name);
}

function retiredDurableToolPairs(messages: ChatMessage[], eligible: (row: ChatMessage, index: number) => boolean) {
  const candidates = messages.filter((row, index) => eligible(row, index) && durableToolRows.has(row)
    && !row.isStreaming && !row.isPendingPersist && !row.parentToolUseId && !row.systemCardType);
  const calls = new Map(candidates.filter(row => row.role === 'tool_use' && row.toolUseId
    && isRetirableHistoryTool(row.toolName ?? '')).map(row => [row.toolUseId, row]));
  const retired = new Set<ChatMessage>();
  for (const row of candidates) {
    const call = row.toolUseId && calls.get(row.toolUseId);
    if (row.role !== 'tool_result' || !call || hasVisibleHistoryResult(row.content)) continue;
    retired.add(call); retired.add(row);
  }
  return retired;
}

function _softEvictIdleSessions(): void {
  // 从没在这个窗口打开过的会话：先按 MEM-OPT-3 的口径把消息压到一小段，再走既有
  // 的超预算软淘汰（它只认用户打开过的会话，没打开过的会话原来根本不在候选里，
  // 于是这些行只进不出）。
  for (const [sessionId, state] of [...sessions]) {
    _capUnopenedSessionMessages(sessionId, state);
  }
  for (const [sessionId, state] of sessions) {
    // Legacy raw-only readers require their contiguous window. A history view
    // refreshes on return; never-opened sessions will read history on first open.
    const view = getRemoteHistoryView(sessionId);
    const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
    const canRetireUnopenedRemote =
      deviceId !== undefined && _isBackgroundOnlySession(sessionId) && isRemoteDeviceOnline(deviceId);
    if (_activeViewSessions.has(sessionId)
      || (deviceId && isRemoteDeviceMarkedDisconnected(deviceId))
      || (view
        ? !view.canReloadDetails()
        : state.historyLoaded || (Boolean(deviceId) && !canRetireUnopenedRemote))) continue;
    const retired = retiredDurableToolPairs(state.messages, () => true);
    if (retired.size) setState(sessionId, current => ({ ...current,
      messages: current.messages.filter(row => !retired.has(row)),
    }));
  }
  const now = Date.now();
  let messageCount = 0;
  let characters = 0;
  type Candidate = { sessionId: string; lastViewed: number; messages: number; characters: number };
  const candidates: Candidate[] = [];
  const selfHeal: Candidate[] = [];
  for (const [sessionId, state] of sessions) {
    let size = 0;
    for (const message of state.messages) size += _messageCharacters(message);
    messageCount += state.messages.length;
    characters += size;
    if (!_isSoftEvictionCandidate(sessionId, state)) continue;
    const candidate = {
      sessionId,
      lastViewed: _lastViewedAt.get(sessionId) ?? now,
      messages: state.messages.length,
      characters: size,
    };
    if (_needsRemoteTaskSelfHeal(sessionId, state, now)) selfHeal.push(candidate);
    else candidates.push(candidate);
  }
  for (const candidate of selfHeal) {
    _softEvictSession(candidate.sessionId);
    messageCount -= candidate.messages;
    characters -= candidate.characters;
  }
  const withinBudget = () =>
    messageCount <= softEvictionBudget.messages && characters <= softEvictionBudget.characters;
  if (withinBudget()) return;
  candidates.sort((a, b) => a.lastViewed - b.lastViewed);
  for (const candidate of candidates) {
    if (withinBudget()) break;
    _softEvictSession(candidate.sessionId);
    messageCount -= candidate.messages;
    characters -= candidate.characters;
  }
}

function _softEvictSession(sessionId: string): void {
  // 与 reloadMessages / clear / edit-last / grouped-delete / trim 同一规矩:清空窗口
  // 等于代际重置,必须 bump epoch 作废 in-flight 的翻页 / 跳转补齐,并由本次重置释放
  // 分页锁。漏 bump 的后果是 in-flight 那一页按清空前的游标提交,把一段脱离上下文
  // 的旧历史 merge 进空切片(或重开后的新切片),最近的消息反而缺席(#676 review)。
  cancelIdlePlanDiscovery(sessionId);
  // Discard the view with its message slice. Resetting an active prefetch would
  // start another read and immediately repopulate the cache being evicted.
  releaseRemoteHistoryView(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  setState(sessionId, (s) => ({
    ...s,
    messages: [],
    taskUpdates: new Map(),
    historyLoaded: false,
    oldestMessageId: null,
    hasMoreMessages: true,
    isLoadingMore: false,
    historyWindowIslands: EMPTY_WINDOW_ISLANDS,
  }));
}

function _ensureSoftEvictionTimer(): void {
  if (_softEvictionTimerHandle) return;
  // 30s 维护拍：软淘汰之外顺带跑一次窗口裁剪。trim 原本只有 leaveView 一个触发
  // 点，持续挂载的 view（Orca worker 面板）和常驻 busy 的会话没有离开时机，窗口
  // 只增不减 —— 在这里补上；贴底/地板规则见 _trimSessionMessages。
  _softEvictionTimerHandle = setInterval(() => {
    _trimMessagesIfNeeded();
    _softEvictIdleSessions();
  }, SOFT_EVICTION_CHECK_INTERVAL_MS);
}

function _stopSoftEvictionTimer(): void {
  if (_softEvictionTimerHandle) {
    clearInterval(_softEvictionTimerHandle);
    _softEvictionTimerHandle = null;
  }
}

function getOrCreateState(sessionId: string): SessionChatState {
  let state = sessions.get(sessionId);
  if (!state) {
    state = createInitialState();
    sessionIncarnations.set(sessionId, nextSessionIncarnation++);
    sessions.set(sessionId, state);
    _touchSession(sessionId);
    _evictLruIfNeeded(sessionId);
  } else {
    _touchSession(sessionId);
  }
  return state;
}

function setState(
  sessionId: string,
  updater: (prev: SessionChatState) => SessionChatState,
  opts: { deferNotification?: boolean; fromInputProjection?: boolean } = {},
): void {
  const existing = sessions.get(sessionId);
  const prev = existing ?? createInitialState();
  let next = updater(prev);
  if (next === prev) return;
  // Only an input projection can confirm eligibility. Every other transition
  // may retain it solely for an unchanged live error (e.g. its paired done).
  // Clearing/replacing the error therefore revokes it at one shared boundary,
  // including direct turns and deferred persistence without another projection.
  if (next.errorCanContinue && (!next.error || (!opts.fromInputProjection
    && (!prev.errorCanContinue || !prev.error
      || !liveErrorTextMatchesRow(next.error, prev.error, next.errorReason ?? undefined))))) {
    next = { ...next, errorCanContinue: false };
  }
  if (prev.error !== next.error) {
    // Live -> persisted tail remains the same episode; a new terminal error
    // after retry must be offered again, including when its text is identical.
    if (next.error) next = { ...next, sharedTaskRecoveryAcknowledged: undefined };
    _liveErrorEpoch.set(sessionId, (_liveErrorEpoch.get(sessionId) ?? 0) + 1);
  }
  let disposedTailOnHistoryLoad: string | null = null;
  if (_disposedLiveErrorIntents.size > 0) {
    invalidateDisposedLiveErrorIntentOnTransition(sessionId, prev, next);
    if (!prev.historyLoaded && next.historyLoaded && !next.error) {
      const intent = _disposedLiveErrorIntents.get(sessionId);
      if (intent) {
        const tail = findErrorTailMessage(next.messages, next.disposedErrorPersistId);
        if (tail && isUndisposedErrorRowFor(tail, intent.text, next.disposedErrorPersistId)) {
          _disposedLiveErrorIntents.delete(sessionId);
          disposedTailOnHistoryLoad = tail.clientId;
          next = {
            ...next,
            disposedErrorPersistId: tail.clientId,
            messages: next.messages.map((m) =>
              m.clientId === tail.clientId && m.role === 'error' ? { ...m, errorDismissed: true } : m,
            ),
          };
        }
      }
    }
  }
  const previousIssueRequestId = prev.pendingIssueConfirm?.requestId;
  if (previousIssueRequestId && next.pendingIssueConfirm?.requestId !== previousIssueRequestId) {
    clearIssueConfirmDraft(sessionId, previousIssueRequestId);
  }
  if (!existing) {
    sessionIncarnations.set(sessionId, nextSessionIncarnation++);
  }
  sessions.set(sessionId, next);
  if (disposedTailOnHistoryLoad) {
    void markLiveErrorRowDisposed(sessionId, disposedTailOnHistoryLoad);
  }
  _touchSession(sessionId);
  if (!existing) {
    _evictLruIfNeeded(sessionId);
  }
  if (
    prev.askUserDraft !== next.askUserDraft ||
    prev.askUserDrafts !== next.askUserDrafts ||
    prev.protectedAskUser !== next.protectedAskUser ||
    prev.parkedProtectedAsks !== next.parkedProtectedAsks
  ) {
    syncAskUserDraftAttachmentUrls();
  }
  // running-status 快照缓存失效(getRunningSnapshot 纯 getter 契约:只有
  // 全局状态相关字段 mutation 才允许让下一次读重算)。纯文本/思考增量不会改
  // 变任何全局运行/待处理状态，跳过置脏与 globalListeners 广播，避免每帧唤醒
  // 侧栏上百个 subscribeAll 订阅者。必须在 notify 之前置位。
  const globalStatusChanged = !existing || didGlobalStatusFieldsChange(prev, next);
  if (globalStatusChanged) {
    markStatusSnapshotDirty();
  }
  if (opts.deferNotification) {
    queueDeferredStateNotification(sessionId, globalStatusChanged);
    return;
  }
  // 控制事件优先：当前通知已经包含此前同步写入的所有高频状态，撤掉迟到批次。
  pendingDeferredStateNotifications.delete(sessionId);
  const hadDeferredGlobalForSession = pendingDeferredGlobalSessions.delete(sessionId);
  if (!hasDeferredStateWork()) {
    clearDeferredStateNotificationTimer();
  }
  emitStateNotifications(sessionId);
  // F-SB-7: notify global listeners only when global/sidebar-visible status changed.
  if (globalStatusChanged || hadDeferredGlobalForSession) {
    globalListeners.forEach((cb) => {
      cb();
    });
  }
}

/**
 * 唤醒桥接对账(见 pendingTaskWake 字段注释):桥接在「wake 任务终态 → wake turn
 * 启动」的窗口里撑住 running 快照,但上游 CLI 在「后台子 agent 于主 turn 运行中完成」
 * 的时机会把 task-notification 当 mid-turn 附件消费掉,续跑 turn 永远不会来 —— 桥接
 * 便在主 turn Done 之后无限期等待,sidebar 永久转圈。桥接挂起(计数 > 0 且会话非
 * running)时起表:宽限期内 isTurnStart 照常消费计数(isRunning 翻 true 即解除);
 * 超时仍未启动则清空桥接,让 running 快照收敛为事实 —— 任务卡早已显示终态,不丢信息。
 */
export const WAKE_BRIDGE_RECONCILE_MS = 60_000;
const wakeBridgeReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearWakeBridgeReconcileTimer(sessionId: string): void {
  const timer = wakeBridgeReconcileTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  wakeBridgeReconcileTimers.delete(sessionId);
}

function scheduleWakeBridgeReconciliation(sessionId: string): void {
  const state = sessions.get(sessionId);
  if (!state || state.pendingTaskWake <= 0 || state.agentStatus.isRunning) {
    clearWakeBridgeReconcileTimer(sessionId);
    return;
  }
  // 已在计时:保持首次挂起时刻的截止线,后续无关事件不刷新窗口。
  if (wakeBridgeReconcileTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    wakeBridgeReconcileTimers.delete(sessionId);
    // slice 可能已被 clearSession / LRU 逐出;setState 会重建 slice,先探测再动。
    if (!sessions.has(sessionId)) return;
    setState(sessionId, (s) => {
      if (s.pendingTaskWake <= 0 || s.agentStatus.isRunning) return s;
      return {
        ...s,
        pendingTaskWake: 0,
        pendingTaskWakeDuringTurn: 0,
        pendingTaskWakeStarted: false,
      };
    });
  }, WAKE_BRIDGE_RECONCILE_MS);
  wakeBridgeReconcileTimers.set(sessionId, timer);
}

/**
 * 「正在自动继续」ephemeral 卡的固定 clientId。每个会话一份 state，所以固定串足够；
 * 用固定值而不是随机 id，是为了让插入幂等（同一接管窗口内 projection 会 emit 多次）。
 */
/** 浅比较两份 systemCardData（只有原始值字段），用来避免无变化时替换消息引用。 */
function shallowEqualRecord(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown>,
): boolean {
  if (!a) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

const AUTO_RESUME_PENDING_CLIENT_ID = '__auto_resume_pending__';
/** Stable ID for engine retry progress, including older Codex reconnect rows. */
const CODEX_RECONNECT_PENDING_CLIENT_ID = '__codex_reconnect_pending__';

function removeCodexReconnectPendingCard(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some((message) => message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID)) {
    return messages;
  }
  return messages.filter((message) => message.clientId !== CODEX_RECONNECT_PENDING_CLIENT_ID);
}

function removeResumePendingCards(messages: ChatMessage[]): ChatMessage[] {
  if (
    !messages.some(
      (message) =>
        message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID ||
        message.clientId === AUTO_RESUME_PENDING_CLIENT_ID,
    )
  ) {
    return messages;
  }
  return messages.filter(
    (message) =>
      message.clientId !== CODEX_RECONNECT_PENDING_CLIENT_ID &&
      message.clientId !== AUTO_RESUME_PENDING_CLIENT_ID,
  );
}

function upsertCodexReconnectPendingCard(
  messages: ChatMessage[],
  data: Record<string, unknown>,
): ChatMessage[] {
  const existingIndex = messages.findIndex(
    (message) => message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
  );
  const card: ChatMessage = {
    clientId: CODEX_RECONNECT_PENDING_CLIENT_ID,
    role: 'assistant',
    content: '',
    isStreaming: false,
    systemCardType: 'auto-resume-pending',
    systemCardData: data,
    createdAt: new Date().toISOString(),
  };
  if (existingIndex >= 0) {
    const existing = messages[existingIndex];
    if (existing && shallowEqualRecord(existing.systemCardData, data)) return messages;
    return messages.map((message, index) =>
      index === existingIndex
        ? { ...existing, ...card, createdAt: existing.createdAt ?? card.createdAt }
        : message,
    );
  }
  return collapseConsecutiveAutoResumeRows([...messages, card]);
}

function isCodexUserActionableRetryError(data: unknown): boolean {
  const root = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const message = typeof root.message === 'string' ? root.message : '';
  const sdkError = typeof root.sdkError === 'string' ? root.sdkError : '';
  const rawStatus = root.errorStatus ?? root.status;
  const status =
    typeof rawStatus === 'number'
      ? rawStatus
      : typeof rawStatus === 'string' && rawStatus.trim() !== ''
        ? Number(rawStatus)
        : null;
  const authError =
    sdkError === 'authentication_failed' ||
    sdkError === 'authentication_error' ||
    status === 401 ||
    /\b401\b|Missing bearer|authentication_(?:error|failed)|invalid[\s_-]*api[\s_-]*key|api key not valid/i.test(
      message,
    );
  return authError || extractUsageLimitRecoveryHint(data) !== null;
}

/**
 * 清除可操作的临时错误仍需真正的 turn 进展或明确收尾。
 *
 * `maker:event` 里还混着后台任务更新、tool_result、thinking 等旁路事件；它们
 * 可能属于同一会话但不代表重连已经恢复。Codex 子代理的 descendant 状态通知不会走这条
 * 主事件流，而是专用的 `agent_task_update`；但协作控制调用本身仍可能以 `tool_use` 进入流。
 * `collab:*` 是这类控制调用的稳定命名空间，不代表根 turn 已经恢复，因此不能让它提前
 * 清掉原生行。其它 `tool_use` 仍作为根 turn 的实质进展边界，并与 main 的
 * `isSubstantiveProgressEvent` 对齐。文本仍共用可见文本判据，避免空白 delta 误报恢复。
 */
function isCodexReconnectRecoveryOutput(event: CCAgentStreamEvent): boolean {
  if (event.turnScope === 'background') return false;
  if (event.type === 'text') {
    const text = (event.data as { text?: unknown } | null | undefined)?.text;
    return hasUserVisibleText(text);
  }
  if (event.type === 'tool_use') {
    const toolName = (event.data as { toolName?: unknown } | null | undefined)?.toolName;
    return typeof toolName !== 'string' || !toolName.startsWith('collab:');
  }
  return event.type === 'done' && !isTurnContinuationBoundaryEvent(event);
}

/**
 * Fresh, visible root thinking ends the native reconnect presentation, just
 * as it ends Codex's reconnect-stall wait. This is independent of recovery
 * success: Main still requires substantive text/tools to settle its retry
 * episode. A final snapshot repeating already rendered text is not progress.
 */
function isCodexReconnectVisibleThinkingProgress(
  messages: readonly ChatMessage[],
  event: CCAgentStreamEvent,
): boolean {
  if (
    event.type !== 'thinking' || event.turnScope === 'background'
  ) {
    return false;
  }
  const data = event.data as
    { stage?: unknown; blockId?: unknown; text?: unknown } | null | undefined;
  if (
    (data?.stage !== 'delta' && data?.stage !== 'final') ||
    typeof data.blockId !== 'string' ||
    typeof data.text !== 'string' ||
    !hasUserVisibleText(data.text) ||
    !messages.some((message) => message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID)
  )
    return false;

  const block = messages.find((message) => message.clientId === data.blockId);
  if (data.stage === 'delta') {
    return block?.role === 'thinking' && block.isStreaming === true;
  }
  if (!block) return true; // final-only delivery is rendered by the reducer below.
  if (block.role !== 'thinking' || block.thinkingRedacted) return false;
  const newText = data.text.startsWith(block.content)
    ? data.text.slice(block.content.length)
    : data.text;
  return hasUserVisibleText(newText);
}

/** Main 的接管 projection 与随后 maker:event 来自两个 channel。只有活动行里保存的
 * 原始错误与终态 event 完全一致，才把 event 视为同一次接管的广播回声；不能仅凭存在
 * 一张 pending 卡就吞掉后来其它 turn 的错误。 */
function hasMatchingAutoResumePendingError(messages: ChatMessage[], data: unknown): boolean {
  const root = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const message = typeof root.message === 'string' ? root.message : '';
  if (!message) return false;
  return messages.some(
    (item) =>
      item.clientId === AUTO_RESUME_PENDING_CLIENT_ID &&
      typeof item.systemCardData?.error === 'string' &&
      item.systemCardData.error === message,
  );
}

/** The host owns this failure while a computer group or smart route is recovering it. */
function hasRoutedRecoveryPendingCard(messages: ChatMessage[]): boolean {
  return messages.some(
    (item) =>
      item.clientId === AUTO_RESUME_PENDING_CLIENT_ID &&
      Boolean(item.systemCardData?.groupSwitchPending || readModelRecoveryAction(item.systemCardData?.recoveryAction)),
  );
}

function applyInputProjection(
  projection: AgentInputProjection,
  opts: { supersedeQueries?: boolean } = {},
): void {
  if (!projection.sessionId) return;
  const snapshot = isRemoteSessionSticky(projection.sessionId) ? projection.queueSnapshot : undefined;
  const previous = sessions.get(projection.sessionId)?.remoteQueueSnapshot;
  if (snapshot && previous?.host === snapshot.host && previous.sequence >= snapshot.sequence) return;
  if (snapshot && previous && previous.host !== snapshot.host && opts.supersedeQueries !== false) {
    // A buffered push can come from either side of a restart. Only a fresh
    // read from the pinned device may install a different coordinator lifetime.
    void requestInputProjection(projection.sessionId, undefined, undefined, snapshot.host).catch(() => undefined);
    return;
  }
  const knownClearBoundary = remoteInputClearBoundaryBySession.get(projection.sessionId);
  if (typeof knownClearBoundary === 'number') {
    const hasBoundary = Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs');
    const incomingBoundary = hasBoundary
      ? normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs)
      : undefined;
    // Once a numeric clear token is known, a modern projection carrying an
    // older/null token is not authoritative for *any* field. Even an empty
    // stale projection could otherwise overwrite the new epoch's error or
    // lock state. An omitted field is the legacy-client compatibility path.
    if (
      hasBoundary &&
      (typeof incomingBoundary !== 'number' || incomingBoundary < knownClearBoundary)
    ) {
      return;
    }
  }
  // A clear projection is emitted before the sessions row patch. Observe it
  // before applying queue state or pumping the optimistic outbox, otherwise an
  // old local item can be re-enqueued into the freshly cleared context.
  if (Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')) {
    observeRemoteInputClearBoundary(projection.sessionId, projection.clearBoundaryMs);
  }
  if (opts.supersedeQueries !== false) {
    supersedeInputProjectionRequests(projection.sessionId);
  }
  // #2194: 人工 Retry 的一次性意图认领——必须在落库广播（onCreated）可能
  // 到达之前完成登记，main 的 emit 先于 scheduleDrain，这里一定更早。
  claimLocalRetryProductFromProjection(projection);
  // 投影带来文案不同的新错误:用户关掉的那次错误已被顶替,之后落库的行不再代它补标。
  const disposedIntent = _disposedLiveErrorIntents.get(projection.sessionId);
  if (
    disposedIntent &&
    projection.error &&
    !liveErrorTextMatchesRow(
      disposedIntent.text,
      projection.error,
      projection.errorReason ?? undefined,
    )
  ) {
    _disposedLiveErrorIntents.delete(projection.sessionId);
  }
  // wire 上「字段缺省」就是旧被控端的能力信号；新版没有续跑项时也会显式发 null。
  // 必须在 `?? null` 归一化前按 own property 读取，不能让 undefined/null 混淆版本。
  const continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability =
    Object.prototype.hasOwnProperty.call(projection, 'continuationTurnClientId')
      ? 'supported'
      : 'legacy';
  const projectedContinuationTurnClientId = projection.continuationTurnClientId ?? null;
  // A reconnect can briefly clear remoteProjectsStore. The projection still
  // belongs to the remote task during that window, so use the sticky origin
  // for optimistic settling/rollback semantics.
  const remoteProjection = isRemoteSessionSticky(projection.sessionId);
  const optimisticRecords = remoteOptimisticSendRecords(projection.sessionId);
  const withdrawnIds = new Set(remoteProjection ? projection.withdrawnQueueClientIds : undefined);
  const unsentClientIds = new Set(projection.unsentInputs?.map(({ item }) => item.clientId));
  for (const clientId of unsentClientIds) {
    if (optimisticRecords?.has(clientId)) clearRemoteOptimisticSend(projection.sessionId, clientId);
  }
  for (const clientId of withdrawnIds) {
    if (optimisticRecords?.has(clientId)) clearRemoteOptimisticSend(projection.sessionId, clientId);
  }
  const projectedQueue = projection.pendingQueue as QueuedMessage[];
  const projectedIds = new Set(projectedQueue.map((item) => item.clientId));
  for (const queued of projectedQueue) {
    markRemoteOptimisticSendAccepted(projection.sessionId, queued.clientId, queued);
    cancelRemoteOptimisticSettlingRetirement(projection.sessionId, queued.clientId);
  }
  if (optimisticRecords) {
    for (const record of optimisticRecords.values()) {
      record.currentlyQueued = projectedIds.has(record.queued.clientId);
      const id = record.queued.clientId;
      if (record.accepted && !record.currentlyQueued && snapshot?.dispatchClientId !== undefined
        && snapshot.dispatchClientId !== id && !projection.steeringQueueClientIds.includes(id)
        && !snapshot.pendingSteerClientIds?.includes(id)) {
        record.absentFromHostQueue ??= Symbol();
      } else {
        record.absentFromHostQueue = undefined;
      }
    }
  }
  let settlingClientIds: string[] = [];
  let externalQueueDeparted = false;
  let locallyDispatchedQueueItems: QueuedMessage[] = [];
  const deferredPersistFromProjection: {
    payload: {
      data: Record<string, unknown> | null;
      agentMeta: Record<string, unknown> | null;
    } | null;
  } = { payload: null };
  setState(projection.sessionId, (s) => {
    // DB created 可能先于 projection 回来；正式消息已经占据 transcript 的同一
    // clientId 位置时，不要让稍晚的旧 pendingQueue 再造一行重复队列项。
    const persistedMessageIds = new Set(
      s.messages.filter((message) => !message.isPendingPersist).map((message) => message.clientId),
    );
    const authoritativeQueue = projectedQueue.filter(
      (item) => item.pendingBatchDispatch || !persistedMessageIds.has(item.clientId),
    );
    // 旧 projection 先到时保留仍在 enqueue RPC 在途中的本地 sending 行；
    // 一旦权威队列出现同 clientId，就由权威条目接管并移除本地标记。
    const authoritativeIds = new Set(authoritativeQueue.map((item) => item.clientId));
    const pendingQueue = [...authoritativeQueue];
    if (optimisticRecords) {
      const head = firstUnacceptedRemoteOptimisticSend(projection.sessionId);
      for (const record of optimisticRecords.values()) {
        const clientId = record.queued.clientId;
        if (record.accepted || authoritativeIds.has(clientId) || persistedMessageIds.has(clientId)) continue;
        const waiting = record.deliveryMode === 'queue' && head !== record;
        if (!waiting && !record.localDelivery && s.messages.some((message) => message.clientId === clientId)) continue;
        pendingQueue.push(remoteQueueEntry(record, waiting));
      }
    }

    // 队首连续出队 / steer 标记才进入 settling；中段删除不制造幽灵气泡。
    const currentQueueIds = new Set(pendingQueue.map((item) => item.clientId));
    externalQueueDeparted = remoteProjection && s.pendingQueue.some(
      (item) => !optimisticRecords?.has(item.clientId)
        && !withdrawnIds.has(item.clientId)
        && !unsentClientIds.has(item.clientId)
        && !currentQueueIds.has(item.clientId)
        && !persistedMessageIds.has(item.clientId),
    );
    let vanishedPrefixEnd = 0;
    while (
      vanishedPrefixEnd < s.pendingQueue.length &&
      !currentQueueIds.has(s.pendingQueue[vanishedPrefixEnd].clientId)
    ) {
      vanishedPrefixEnd += 1;
    }
    const locallyRemoved = remoteOptimisticLocallyRemoved.get(projection.sessionId);
    const previousSteeringIds = new Set(s.steeringQueueClientIds);
    const currentSteeringIds = new Set(projection.steeringQueueClientIds);
    const settlingQueueItems = s.pendingQueue.filter((item, index) => {
      if (!remoteProjection) return false;
      // Only this controller's sends have an outbox record that can reconcile a
      // missing DB echo. Scheduler/IM/other-device queue entries may disappear
      // through cancellation too; let durable history introduce those messages.
      if (!optimisticRecords?.has(item.clientId)) return false;
      if (persistedMessageIds.has(item.clientId)) return false;
      if (currentQueueIds.has(item.clientId)) return false;
      if (locallyRemoved?.has(item.clientId)) return false;
      return (
        index < vanishedPrefixEnd ||
        previousSteeringIds.has(item.clientId) ||
        currentSteeringIds.has(item.clientId)
      );
    });
    settlingClientIds = settlingQueueItems.map((item) => item.clientId);
    // A local send can race with the main coordinator becoming idle between
    // the renderer's busy check and `input.enqueue()`. In that case the
    // coordinator starts the turn immediately and the returned projection has
    // an empty pendingQueue. Keep the optimistic row visible as a pending
    // transcript message until the durable messages:created echo arrives (or
    // a later authoritative projection puts it back in the queue after a
    // pre-accept failure).
    locallyDispatchedQueueItems = s.pendingQueue.filter(
      (item) =>
        item.isPendingEnqueue === true &&
        !withdrawnIds.has(item.clientId) &&
        !unsentClientIds.has(item.clientId) &&
        !currentQueueIds.has(item.clientId) &&
        !persistedMessageIds.has(item.clientId),
    );
    // Only trigger if the retried message is still stuck in the pending queue:
    // projection.error is queue-level (string | null, no clientId), so we correlate
    // via pendingQueue. If the retry message was already dispatched and the agent
    // failed again, a new maker:event error will handle persistence instead.
    const authRetryProjectionError =
      s._authRetryPersistOnProjectionError &&
      projection.error &&
      // A cold queue snapshot can describe a previous refusal without a new send.
      !(projection.queuePaused && projection.error === '[REMOTE_COMPAT_MODE_UNSUPPORTED]') &&
      projection.pendingQueue.some(
        (q) => q.clientId === s._authRetryPersistOnProjectionError!.clientId,
      )
        ? s._authRetryPersistOnProjectionError
        : null;
    if (authRetryProjectionError) {
      // 等这次 setState 把 live error 装上并 bump epoch 后再 persist,否则抓到的是上一代。
      deferredPersistFromProjection.payload = {
        data: authRetryProjectionError.data,
        agentMeta: authRetryProjectionError.agentMeta,
      };
    }
    // 视觉连续性兜底: sendMessage 在"agent 空闲假设"下会乐观把 user 气泡
    // (isPendingPersist) 提前 push 进 messages。如果某条乐观气泡的 clientId 仍停在
    // main 回投的 pendingQueue 里, 说明它实际被排了队(renderer/main busy 判定 race)
    // 或派发失败回退 —— 这条不该同时以消息流气泡 + 队列灰字两种形态出现。撤回乐观
    // 气泡, 回落到队列态。真正被立即派发的那条 clientId 不在 pendingQueue 里, 气泡
    // 保留, 之后 localDb.messages.onCreated 广播按 clientId dedupe 不会重复。
    const queuedIds = new Set(pendingQueue.map((q) => q.clientId));
    for (const clientId of withdrawnIds) queuedIds.add(clientId);
    for (const clientId of unsentClientIds) queuedIds.add(clientId);
    const dedupedMessages =
      queuedIds.size > 0 && s.messages.some((m) => m.isPendingPersist && queuedIds.has(m.clientId))
        ? s.messages.filter((m) => !(m.isPendingPersist && queuedIds.has(m.clientId)))
        : s.messages;
    const withSettlingMessages = [
      ...settlingQueueItems,
      ...locallyDispatchedQueueItems,
    ].reduce<ChatMessage[]>((messages, item) => {
      if (messages.some((message) => message.clientId === item.clientId)) return messages;
      const row = { ...item.chatMessage, isPendingPersist: true };
      return [...messages, remoteProjection ? reserveRemoteUser(row, messages) : row];
    }, dedupedMessages);
    // Codex 原生重连已经被 host 接管、进入凭证切换等待或明确回落时，原生进行态行
    // 必须让位给 Cindy 的接管行、凭证切换状态或终态错误。没有这些字段的普通
    // projection 不触碰它，以免无关队列投影把正在更新的 N/M 进度提前擦掉。
    const projectionSettledCodexReconnect = Boolean(
      projection.autoResumePending || projection.error || projection.credentialSwitchWait,
    );
    const messagesBeforeAutoResume = projectionSettledCodexReconnect
      ? removeCodexReconnectPendingCard(withSettlingMessages)
      : withSettlingMessages;
    // 中断自愈接管中 → 在流末尾挂一条 ephemeral 的「正在自动继续」分隔条(不落库);
    // 接管结束(补发已发出 / 放弃 / 用户自己接手)由同一处撤掉。红横幅只留给最终失败,
    // 所以这几秒里 projection.error 是 null,用户看到的就只有这条低调提示。
    const autoResumePending = !!projection.autoResumePending;
    const nativeRetryTakenOver = !!s.recoverableError
      && ((readModelRecoveryAction(projection.autoResumePending?.recoveryAction)
          && (isOverloadErrorMessage(s.recoverableError, undefined, s.errorReason)
            || parseTerminalRateLimitRetryProgress(s.recoverableError, s.errorReason)))
        || matchesOverloadRetryError(s.recoverableError, s.errorReason, projection.autoResumePending?.error));
    const recoverableError = projection.error || projection.credentialSwitchWait || nativeRetryTakenOver
      ? null : s.recoverableError;
    const hasPendingCard = messagesBeforeAutoResume.some(
      (m) => m.clientId === AUTO_RESUME_PENDING_CLIENT_ID,
    );
    const pendingCardData = projection.autoResumePending
      ? ({ ...projection.autoResumePending } as Record<string, unknown>)
      : null;
    const withPendingCard = autoResumePending
      ? hasPendingCard
        ? // 卡已在:必须把最新展示信息写回去 —— 同一次中断的进度会连续更新
          // (1/5 → 2/5 …),原样保留旧卡的话进度永远停在第一次(copilot review)。
          // 只在内容真的变了时才换引用,避免每次 projection 都触发无谓重渲染。
          messagesBeforeAutoResume.map((m) =>
            m.clientId === AUTO_RESUME_PENDING_CLIENT_ID &&
            pendingCardData &&
            !shallowEqualRecord(m.systemCardData, pendingCardData)
              ? { ...m, systemCardData: pendingCardData }
              : m,
          )
        : [
            ...messagesBeforeAutoResume,
            {
              clientId: AUTO_RESUME_PENDING_CLIENT_ID,
              role: 'assistant' as const,
              content: '',
              isStreaming: false,
              systemCardType: 'auto-resume-pending' as const,
              ...(pendingCardData ? { systemCardData: pendingCardData } : {}),
              createdAt: new Date().toISOString(),
            },
          ]
      : hasPendingCard
        ? messagesBeforeAutoResume.filter((m) => m.clientId !== AUTO_RESUME_PENDING_CLIENT_ID)
        : messagesBeforeAutoResume;
    // 折叠:同一次中断事件里,ephemeral 进行中行与它前面那些已落库的重连行只显示最新
    // 一条(否则第 2 次重连时会看到「未成功」+「重新连接中 2/5」两行并存)。
    const messages = collapseConsecutiveAutoResumeRows(withPendingCard);
    const projectionErrorReason =
      projection.error && typeof projection.errorReason === 'string' && projection.errorReason.length > 0
        ? projection.errorReason
        : null;
    // main 可能重复投影同一条 error。相对时间（如 "Try again in 1h"）只能在错误首次出现
    // 时锚定；每次都按新的 Date.now() 重算会让恢复时间持续后移，也会制造无意义的新对象。
    const usageLimitRecovery = !projection.error
      ? null
      : projection.error === s.error && projectionErrorReason === s.errorReason
        ? s.usageLimitRecovery
        : extractUsageLimitRecoveryHint({
            message: projection.error,
            ...(projectionErrorReason ? { reason: projectionErrorReason } : {}),
          });
    const projectionToolLoop = parseToolLoopErrorDetails(projection.toolLoop) ?? null;
    const projectionOutputLimit = parseOutputLimitDetails(projection.outputLimit) ?? null;
    return {
      ...s,
      remoteQueueSnapshot: snapshot,
      messages,
      pendingQueue,
      unsentInputs: projection.unsentInputs,
      steeringQueueClientIds: projection.steeringQueueClientIds,
      // Older hosts omit it: steer stays available, as before.
      steerUnsupported: projection.steerUnsupported === true,
      queuePaused: projection.queuePaused,
      queueExpanded: projection.queueExpanded,
      queueInteractionLocks: projection.queueInteractionLocks,
      queueEditLocks: projection.queueEditLocks,
      queueAbortPending: projection.queueAbortPending,
      error: projection.error,
      usageLimitRecovery,
      // projection 覆盖 error(dispatch 失败等,无 reason 语义)→ reason 一并清,
      // 避免 silent-stop 的「继续」按钮挂在一条不相干的错误上。结构化字段同样
      // 只在 error 仍存在时保留，并经过 parser 进行远端边界校验。
      errorReason: recoverableError ? s.errorReason : projectionErrorReason,
      reconnectHandoff: parseReconnectHandoff(projectionErrorReason, projection.reconnectHandoff),
      toolLoop: projectionToolLoop,
      outputLimit: projectionOutputLimit,
      // 进入凭证切换等待态时同步清 stale recoverableError:等待中的消息永不 dispatch,
      // 没有 stream/turn-done 事件替它清 —— 残留会让视图的 error(=recoverableError
      // 回落)遮住等待横幅,复现"静默排队"(review P2 2026-07-04)。
      recoverableError,
      errorRetryText: projection.errorRetryText,
      errorCanContinue: projection.errorCanContinue === true,
      // Snapshot-only restore does not replay the terminal event that originally
      // supplied persistId. Prefer the Host identity; an old Host may omit it.
      // The fallback only belongs to the same error, never a replacement error.
      errorPersistId: !projection.error
        ? null
        : projection.errorPersistId !== undefined
          ? (typeof projection.errorPersistId === 'string' && projection.errorPersistId.length > 0
            ? projection.errorPersistId : null)
          : s.error && liveErrorTextMatchesRow(s.error, projection.error, projectionErrorReason ?? undefined)
            ? s.errorPersistId : null,
      credentialSwitchWait: projection.credentialSwitchWait ?? null,
      usageLimitWait:
        projection.error && projection.usageLimitWait
          ? s.usageLimitWait?.resumeAt === projection.usageLimitWait.resumeAt
            ? s.usageLimitWait
            : { resumeAt: projection.usageLimitWait.resumeAt }
          : null,
      networkRecoveryWait:
        projection.error && projection.networkRecoveryWait
          ? s.networkRecoveryWait?.expiresAt === projection.networkRecoveryWait.expiresAt &&
            s.networkRecoveryWait?.reason === projection.networkRecoveryWait.reason
            ? s.networkRecoveryWait
            : {
                expiresAt: projection.networkRecoveryWait.expiresAt,
                ...(projection.networkRecoveryWait.reason
                  ? { reason: projection.networkRecoveryWait.reason }
                  : {}),
              }
          : null,
      continuationInFlightClientId: projection.continuationInFlightClientId ?? null,
      continuationTurnClientId: projectedContinuationTurnClientId,
      continuationInFlightProjectionCapability,
      // 线上字段镜像（旧被控端缺省回落 null），供人工 Retry 区分 queue-head /
      // active-turn 归属（#2194 本端意图登记）。
      inputRecovery: projection.recovery ?? null,
      ...(authRetryProjectionError ? { _authRetryPersistOnProjectionError: undefined } : {}),
    };
  }, { fromInputProjection: true });
  if (deferredPersistFromProjection.payload) {
    persistTurnErrorDeferredTracked(
      projection.sessionId,
      deferredPersistFromProjection.payload.data,
      (deferredPersistFromProjection.payload.agentMeta as AgentMeta | null) ?? null,
    );
  }
  for (const clientId of settlingClientIds) {
    scheduleRemoteOptimisticSettlingRetirement(projection.sessionId, clientId);
  }
  if (externalQueueDeparted) {
    // A departure may be cancellation or a dispatch whose DB push was lost.
    // Reuse history reconciliation without inventing a local pending row.
    void reconcileRemoteMessages(projection.sessionId).catch((error) => {
      log.warn('remote queue departure reconciliation failed:', error);
    });
  }
  if (optimisticRecords) {
    const current = getOrCreateState(projection.sessionId);
    for (const [clientId, record] of optimisticRecords) {
      record.currentlyQueued = current.pendingQueue.some(
        (item) => item.clientId === clientId && item.isPendingEnqueue !== true,
      );
      if (!record.accepted || record.currentlyQueued) continue;
      const hasPendingMessage = current.messages.some(
        (message) => message.clientId === clientId && message.isPendingPersist,
      );
      if (hasPendingMessage) {
        scheduleRemoteOptimisticSettlingRetirement(projection.sessionId, clientId);
      } else {
        clearRemoteOptimisticSend(projection.sessionId, clientId);
      }
    }
  }
  if (remoteProjection) void pumpRemoteOptimisticSends(projection.sessionId);
}

function markSessionHasUserMessage(sessionId: string): void {
  // A late DB acknowledgement must not recreate a session slice that was
  // already purged by delete/archive/LRU cleanup.
  if (!sessions.has(sessionId)) return;
  setState(sessionId, (s) => {
    if (!s.isFirstMessage) return s;
    return { ...s, isFirstMessage: false };
  });
}

function requestInputProjection(
  sessionId: string,
  pinnedDeviceId?: string,
  hostRecovery?: { isCurrent: () => boolean },
  restartHost?: string,
): Promise<InputProjectionRequestResult | undefined> {
  if (!sessionId) return Promise.resolve(undefined);
  const origin = pinnedDeviceId ?? getStickySessionDeviceId(sessionId);
  if (origin) {
    const existing = remoteInputProjectionRequests.get(sessionId);
    if (
      existing &&
      !existing.settled &&
      existing.deviceId === origin &&
      (!restartHost || (existing.restartHost === restartHost && existing.epoch === _inputProjectionEpoch.get(sessionId))) &&
      isDataOwnerGenerationCurrent(existing.dataOwner) &&
      (rendererClearGenerationBySession.get(sessionId) ?? 0) === existing.clearGeneration
    ) {
      return existing.promise;
    }
  } else if (typeof window === 'undefined' || !window.electronAPI?.maker?.input?.getProjection) {
    return Promise.resolve(undefined);
  }

  const dataOwner = getDataOwnerGeneration();
  const epoch = beginInputProjectionRequest(sessionId, origin);
  const clearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
  const api = origin ? makerApiForDevice(origin) : makerApiFor(sessionId);
  let request!: RemoteInputProjectionRequest;
  let promise: Promise<InputProjectionRequestResult>;
  try {
    promise = api.input.getProjection(sessionId).then(
      (projection) => {
        request.settled = true;
        const current = isCurrentInputProjectionRequest(sessionId, origin, epoch, dataOwner)
          && (!hostRecovery || hostRecovery.isCurrent());
        if (origin && current) {
          noteRemoteInputProjectionSuccess(
            sessionId,
            origin,
            dataOwner,
            clearGeneration,
            projection,
          );
        }
        if (current) {
          // Only an explicit Host recovery may settle a missed terminal event.
          // Apply this in the same synchronous commit as the guarded projection:
          // a newer live projection must win over a slow recovery read.
          if (hostRecovery && projection.turnInProgress === false) {
            flushPendingTextDelta(sessionId);
            setState(sessionId, forceFinalizeOnSessionClosed);
          } else if (hostRecovery && projection.turnInProgress === true) {
            setState(sessionId, s => ({
              ...s, isStreaming: true,
              agentStatus: {
                ...s.agentStatus,
                isRunning: true,
                // 断连期间新起的一轮：这个窗口从没见过它开始，必须铸一个新时钟。
                // 沿用上一轮的残留会让这一轮的失败看起来是重复告警，主进程按 id 直接吞掉。
                ...turnClockForRunning(s.agentStatus),
              },
            }));
          }
          applyInputProjection(projection, { supersedeQueries: false });
        }
        return { projection, current };
      },
      (error) => {
        request.settled = true;
        if (origin && isCurrentInputProjectionRequest(sessionId, origin, epoch, dataOwner)) {
          noteRemoteInputProjectionFailure(sessionId, origin, dataOwner, clearGeneration, error);
        }
        throw error;
      },
    );
  } catch (error) {
    const rejected = Promise.reject<InputProjectionRequestResult>(error);
    request = {
      restartHost, epoch,
      deviceId: origin ?? '',
      dataOwner,
      clearGeneration,
      settled: true,
      promise: rejected,
    };
    if (origin && isCurrentInputProjectionRequest(sessionId, origin, epoch, dataOwner)) {
      noteRemoteInputProjectionFailure(sessionId, origin, dataOwner, clearGeneration, error);
    }
    void rejected.catch((err) => log.warn('get input projection failed:', err));
    return rejected;
  }
  request = {
    restartHost, epoch,
    deviceId: origin ?? '',
    dataOwner,
    clearGeneration,
    settled: false,
    promise,
  };
  if (origin) remoteInputProjectionRequests.set(sessionId, request);
  // Keep cleanup/logging detached from the returned chain. The outbox awaits
  // the one-hop result above, so a fast projection still reaches dispatch in
  // the same microtask budget as the former direct probe.
  void promise.then(
    () => {
      if (origin && remoteInputProjectionRequests.get(sessionId) === request) {
        remoteInputProjectionRequests.delete(sessionId);
      }
    },
    (err) => {
      if (origin && remoteInputProjectionRequests.get(sessionId) === request) {
        remoteInputProjectionRequests.delete(sessionId);
      }
      log.warn('get input projection failed:', err);
    },
  );
  return promise;
}

// ---------------------------------------------------------------------------
// Stream event handling
// ---------------------------------------------------------------------------

/**
 * Replace a single message that matches `predicate` with `updater(message)`.
 *
 * Streaming hot path optimization: text/thinking deltas land on a freshly
 * appended message that is almost always at (or near) the tail of the
 * array. A reverse scan turns the common case from O(n) to O(1); the
 * shallow array copy is still O(n) but the per-element callback overhead
 * of the previous `.map(...)` implementation is gone.
 *
 * Returns the original array if no match is found, so callers can compare
 * by identity to detect a no-op.
 */
function replaceMessage(
  messages: ChatMessage[],
  predicate: (m: ChatMessage) => boolean,
  updater: (m: ChatMessage) => ChatMessage,
): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (predicate(messages[i])) {
      const next = messages.slice();
      next[i] = updater(messages[i]);
      return next;
    }
  }
  return messages;
}

type HydratePersistedMessageOptions = {
  explicitDetail?: boolean;
  preserveExistingToolResultContent?: boolean;
  preserveExistingCodexPlanContent?: boolean;
};

function hydratePersistedMessage(
  existing: ChatMessage,
  persisted: ChatMessage,
  options: HydratePersistedMessageOptions = {},
): ChatMessage {
  const hydrated = {
    ...existing,
    ...persisted,
    ...(existing.retryFiles ? { retryFiles: existing.retryFiles } : {}),
    ...(existing.retryMentions ? { retryMentions: existing.retryMentions } : {}),
  };
  // Sender metadata is an authoritative snapshot, not an additive patch.
  // Absence means ordinary user input (or no source on an assistant row).
  // Keeping a cached field here can falsely label a user message as a teammate,
  // even after the host has delivered a source-free row.
  for (const field of [
    'automationOrigin', 'sourceDevice', 'sourcePlugin', 'sourceGroup', 'dispatchRoute',
    'hookSource', 'sharedAuthorName', 'sharedAuthorMemberId',
  ] as const) {
    if (persisted[field] === undefined) delete hydrated[field];
  }
  if (
    options.preserveExistingCodexPlanContent === true &&
    existing.role === 'tool_use' &&
    persisted.role === 'tool_use' &&
    existing.toolName === 'update_plan' &&
    persisted.toolName === 'update_plan' &&
    existing.toolUseId === persisted.toolUseId &&
    typeof existing.toolInput === 'object' &&
    existing.toolInput !== null &&
    typeof persisted.toolInput === 'object' &&
    persisted.toolInput !== null &&
    Array.isArray((existing.toolInput as { plan?: unknown }).plan) &&
    Array.isArray((persisted.toolInput as { plan?: unknown }).plan) &&
    // Ordinary DB echoes can lag behind the live Codex event, including rows
    // whose old payload happens to be fully completed or empty. Only Main's
    // explicit done-boundary stamp may close a newer in-memory plan.
    persisted.terminalPlanSnapshot !== true
  ) {
    hydrated.toolInput = existing.toolInput;
    hydrated.content = existing.content;
  }
  if (
    existing.role === 'ask_user' &&
    persisted.role === 'ask_user' &&
    shouldPreserveLiveAskUserState(existing.askUserStatus, persisted.askUserStatus)
  ) {
    hydrated.askUserStatus = existing.askUserStatus;
    hydrated.askUserReply = existing.askUserReply;
    hydrated.askUserAnswers = existing.askUserAnswers;
    hydrated.askUserSkippedKeys = existing.askUserSkippedKeys;
    hydrated.askUserAnsweredBy = existing.askUserAnsweredBy;
    hydrated.askUserWithdrawalReason = existing.askUserWithdrawalReason;
    hydrated.askUserImages = existing.askUserImages;
  }
  if (
    existing.role === 'plan_review' &&
    persisted.role === 'plan_review' &&
    shouldPreserveLivePlanReview(existing, persisted)
  ) {
    hydrated.planReviewStatus = existing.planReviewStatus;
    hydrated.planReviewFeedback = existing.planReviewFeedback;
    hydrated.planReviewPlan = existing.planReviewPlan;
    hydrated.planReviewFilePath = existing.planReviewFilePath;
  }
  const preservedExistingContent = shouldPreserveExistingContent(existing, persisted, options);
  if (preservedExistingContent) hydrated.content = existing.content;
  if (existing.role === 'tool_use' && persisted.role === 'tool_use') {
    if (persisted.remoteContentTruncated) {
      const keepCachedHints = preservedExistingContent || !existing.remoteContentTruncated;
      const presentation = keepCachedHints ? mergeTruncatedToolPresentation(existing, persisted)
        : mergeTruncatedToolPresentation(persisted, existing);
      hydrated.acp = presentation.acp;
      hydrated.mcpToolName = presentation.mcpToolName;
      if (preservedExistingContent) {
        hydrated.toolInput = existing.toolInput;
        hydrated.toolName = existing.toolName;
        hydrated.toolUseId = existing.toolUseId;
      }
    } else {
      hydrated.acp = persisted.acp;
      if (persisted.mcpToolName === undefined) delete hydrated.mcpToolName;
    }
  }
  if (
    persisted.remoteContentTruncated !== true ||
    (preservedExistingContent && existing.remoteContentTruncated !== true)
  ) {
    delete hydrated.remoteContentTruncated;
  }
  if (persisted.remoteRowsTrimmed !== true) delete hydrated.remoteRowsTrimmed;
  delete hydrated.isPendingPersist;
  if (persisted.payloadCompacted !== true && !preservedExistingContent) delete hydrated.payloadCompacted;
  return shallowEqualChatMessage(existing, hydrated) ? existing : hydrated;
}

function shouldPreserveExistingContent(
  existing: ChatMessage,
  persisted: ChatMessage,
  options: HydratePersistedMessageOptions,
): boolean {
  if (existing.payloadCompacted === true) {
    // A locally compacted ACP row still owns its location and on-demand full input.
    return existing.role === 'tool_use' && persisted.role === 'tool_use' &&
      !!(existing.acp || existing.mcpToolName) && existing.remoteContentTruncated !== true &&
      persisted.remoteContentTruncated === true &&
      !(options.explicitDetail && valueReadableSize(persisted.toolInput) > valueReadableSize(existing.toolInput));
  }
  if (existing.content === null || existing.content === undefined) return false;
  if (existing.role !== persisted.role) return false;
  if (persisted.remoteContentTruncated === true)
    return shouldPreserveExistingForRemoteTruncated(existing, persisted);
  return (
    existing.role === 'tool_result' &&
    persisted.role === 'tool_result' &&
    options.preserveExistingToolResultContent === true
  );
}

function shouldPreserveExistingForRemoteTruncated(
  existing: ChatMessage,
  persisted: ChatMessage,
): boolean {
  if (hasOnlyRemoteContentPlaceholder(existing)) return false;
  if (hasOnlyRemoteContentPlaceholder(persisted)) return true;
  if (existing.remoteContentTruncated !== true) return true;
  return (
    remoteTruncatedMessageReadableSize(existing) >= remoteTruncatedMessageReadableSize(persisted)
  );
}

function remoteTruncatedMessageReadableSize(message: ChatMessage): number {
  return (
    valueReadableSize(message.content) +
    valueReadableSize(message.toolInput) +
    valueReadableSize(message.toolName) +
    valueReadableSize(message.toolUseId)
  );
}

function valueReadableSize(value: unknown): number {
  if (value == null) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function hasOnlyRemoteContentPlaceholder(message: ChatMessage): boolean {
  return (
    message.remoteContentTruncated === true &&
    message.content === REMOTE_CONTENT_TRUNCATED_PLACEHOLDER
  );
}

function shouldPreserveLiveAskUserState(
  existing: ChatMessage['askUserStatus'],
  persisted: ChatMessage['askUserStatus'],
): boolean {
  if (!existing) return false;
  if (persisted === 'expired') return existing !== 'expired';
  if (persisted === 'pending') return existing !== 'pending';
  return false;
}

function shouldPreserveLivePlanReviewState(
  existing: ChatMessage['planReviewStatus'],
  persisted: ChatMessage['planReviewStatus'],
): boolean {
  if (!existing) return false;
  if (persisted === 'expired') return existing !== 'expired';
  if (persisted === 'pending') return existing !== 'pending';
  return false;
}

function shouldPreserveLivePlanReview(existing: ChatMessage, persisted: ChatMessage): boolean {
  if (shouldPreserveLivePlanReviewState(existing.planReviewStatus, persisted.planReviewStatus)) {
    return true;
  }
  return (
    existing.planReviewStatus === 'pending' &&
    persisted.planReviewStatus === 'pending' &&
    existing.planReviewRequestId === persisted.planReviewRequestId
  );
}

function shallowEqualChatMessage(a: ChatMessage, b: ChatMessage): boolean {
  const aKeys = Object.keys(a) as Array<keyof ChatMessage>;
  const bKeys = Object.keys(b) as Array<keyof ChatMessage>;
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.is(a[key], b[key]));
}

function isoFromEpochMs(value: unknown, fallbackMs = Date.now()): string {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : fallbackMs;
  return new Date(ms).toISOString();
}

/**
 * F1-a Option C 纯展示原语:按 main 下发的 persistId 找 tool_result 气泡,有则用权威
 * content 整体替换(content 没变则 no-op 避免无谓 re-render),无则新建。内容重排/落库
 * 都在 main(messagePersistBroadcaster),这里不做任何 summary↔全文判断、不持有 Map。
 */
function upsertToolResultMessage(
  state: SessionChatState,
  persistId: string,
  content: string,
  toolUseId: string | undefined,
): SessionChatState {
  const idx = state.messages.findIndex((m) => m.clientId === persistId && m.role === 'tool_result');
  if (idx >= 0) {
    if (state.messages[idx].content === content) return state;
    const next = state.messages.slice();
    next[idx] = { ...next[idx], content };
    return { ...state, messages: next };
  }
  return {
    ...state,
    messages: [
      ...state.messages,
      {
        clientId: persistId,
        role: 'tool_result',
        content,
        toolUseId,
        isStreaming: false,
        createdAt: new Date().toISOString(),
      },
    ],
  };
}

function isTerminalErrorData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return true;
  const errorData = data as { isTerminal?: unknown; willRetry?: unknown };
  if (typeof errorData.isTerminal === 'boolean') return errorData.isTerminal;
  if (typeof errorData.willRetry === 'boolean') return !errorData.willRetry;
  return true;
}

function normalizeAgentTaskUpdate(
  data: unknown,
  source?: string,
): AgentTaskUpdate | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const taskId = typeof raw.taskId === 'string' && raw.taskId.length > 0 ? raw.taskId : undefined;
  const parentToolUseId =
    typeof raw.parentToolUseId === 'string' && raw.parentToolUseId.length > 0
      ? raw.parentToolUseId
      : undefined;
  if (!taskId && !parentToolUseId) return null;
  const rawStatus = raw.status;
  const status: AgentTaskStatus =
    rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
      ? rawStatus
      : 'running';
  const provider =
    raw.provider === 'codex' || raw.provider === 'claude-code' || raw.provider === 'pi' || raw.provider === 'acp'
      ? raw.provider
      : source === 'codex'
        ? 'codex'
        : source === 'pi'
          ? 'pi'
          : 'claude-code';
  const usageRaw =
    raw.usage && typeof raw.usage === 'object' ? (raw.usage as Record<string, unknown>) : null;
  const usage = usageRaw
    ? {
        ...(typeof usageRaw.totalTokens === 'number' ? { totalTokens: usageRaw.totalTokens } : {}),
        ...(typeof usageRaw.toolUses === 'number' ? { toolUses: usageRaw.toolUses } : {}),
        ...(typeof usageRaw.durationMs === 'number' ? { durationMs: usageRaw.durationMs } : {}),
      }
    : undefined;
  const workflowProgress = normalizeWorkflowProgressEntries(raw.workflowProgress);
  const lastToolSummary = normalizeSubagentLastToolSummary(raw.lastToolSummary);
  const recentActivities = normalizeSubagentRecentActivities(raw.recentActivities);
  return {
    provider,
    ...(provider === 'acp' ? { reportedActivity: reportedSubagentActivity(raw.reportedActivity) } : {}),
    taskId: taskId ?? parentToolUseId!,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' && raw.description
      ? { description: raw.description }
      : {}),
    ...(typeof raw.summary === 'string' && raw.summary ? { summary: raw.summary } : {}),
    ...(typeof raw.outputFile === 'string' && raw.outputFile ? { outputFile: raw.outputFile } : {}),
    ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
    ...(typeof raw.lastToolName === 'string' && raw.lastToolName
      ? { lastToolName: raw.lastToolName }
      : {}),
    ...(lastToolSummary ? { lastToolSummary } : {}),
    ...(recentActivities ? { recentActivities } : {}),
    ...(typeof raw.taskType === 'string' && raw.taskType ? { taskType: raw.taskType } : {}),
    ...(raw.backgroundCommandKind === 'work' || raw.backgroundCommandKind === 'service'
      ? { backgroundCommandKind: raw.backgroundCommandKind }
      : {}),
    ...(typeof raw.workflowName === 'string' && raw.workflowName
      ? { workflowName: raw.workflowName }
      : {}),
    ...(raw.model === null
      ? { model: null }
      : typeof raw.model === 'string' && raw.model
        ? { model: raw.model }
        : {}),
    ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort
      ? { reasoningEffort: raw.reasoningEffort }
      : {}),
    ...(Array.isArray(raw.receiverThreadIds)
      ? {
          receiverThreadIds: raw.receiverThreadIds.filter(
            (id): id is string => typeof id === 'string',
          ),
        }
      : {}),
    ...(workflowProgress ? { workflowProgress } : {}),
    ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

function mergeAgentTaskUpdate(
  prev: AgentTaskUpdate | undefined,
  next: AgentTaskUpdate,
): AgentTaskUpdate {
  if (!prev) return next;
  const hasNewToolActivity = next.lastToolName !== undefined || next.recentActivities !== undefined;
  const lastToolSummary = next.lastToolSummary !== undefined
    ? next.lastToolSummary
    : hasNewToolActivity
      ? undefined
      : prev.lastToolSummary;
  return {
    ...prev,
    ...next,
    usage: next.usage ?? prev.usage,
    title: next.title ?? prev.title,
    description: next.description ?? prev.description,
    summary: next.summary ?? prev.summary,
    outputFile: next.outputFile ?? prev.outputFile,
    lastToolName: next.lastToolName ?? prev.lastToolName,
    lastToolSummary,
    recentActivities: next.recentActivities ?? prev.recentActivities,
    // CLI 节流帧不带 workflowProgress(undefined = 沿用旧树),必须保留上一帧。
    workflowProgress: next.workflowProgress ?? prev.workflowProgress,
    createdAt: prev.createdAt ?? next.createdAt,
    model: next.model === null ? null : (next.model ?? prev.model),
    updatedAt: next.updatedAt ?? prev.updatedAt,
  };
}

/**
 * 会「唤醒」主 agent 的后台任务类型(SDK task_started.task_type)。这类任务
 * 完成后 SDK 必定自动开新 turn(task_notification 注入),所以任务在跑 =
 * 会话仍在工作,sidebar running 快照要把它折算进 running。
 *
 * 刻意排除:
 *  - local_bash  — 后台 shell 可能是长驻进程(dev server 等),折进去会永久转圈;
 *  - remote_agent — 云端任务生命周期不受本地控制,保守不折;
 *  - 未知/缺失 task_type — 白名单外一律不折,宁可少转不可多转。
 */
const WAKE_AGENT_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'local_workflow']);

function isWakeAgentTask(task: AgentTaskUpdate): boolean {
  return (
    task.provider === 'claude-code' &&
    typeof task.taskType === 'string' &&
    WAKE_AGENT_TASK_TYPES.has(task.taskType)
  );
}

/**
 * 会话是否有仍在运行的 wake 型后台任务(subagent / workflow)。
 * getRunningSnapshot / LRU 驱逐守卫共用:这类任务在跑时会话视为 busy。
 * taskUpdates 里 taskId / parentToolUseId 别名指向同一 merged 对象,boolean
 * 判定重复遍历无碍。
 */
function hasRunningWakeTask(state: SessionChatState): boolean {
  const tasks = state.taskUpdates;
  if (!tasks || tasks.size === 0) return false;
  for (const task of tasks.values()) {
    if (task.status === 'running' && isWakeAgentTask(task)) return true;
  }
  return false;
}

/**
 * 折算总入口:该会话是否有「本地」后台 agent 工作(wake 任务在跑 / 唤醒桥接中)。
 * getRunningSnapshot / _isSessionBusy / _evictLruIfNeeded 统一走这里。
 *
 * 远程(device-link 控制端 / SSH)会话豁免(review P1):mirror 事件有设计内的丢失
 * 窗口(断连/重连),而 taskUpdates 不在 reconcile 对账覆盖内、stall 看门狗只认
 * agentStatus.isRunning——终态事件掉在窗口里的话 spinner 会永久转且无自愈路径,
 * demote 兜底还会被 busy 守卫自己挡掉。远程侧宁可保持修复前行为(空窗期不转),
 * 换确定性;被控端本机的 sidebar 折算不受影响。
 */
function hasBackgroundAgentWork(sessionId: string, state: SessionChatState): boolean {
  if (state.pendingTaskWake === 0 && !hasRunningWakeTask(state)) return false;
  return !isRemoteSessionSticky(sessionId) && !state.remoteHostId;
}

/**
 * Any task that is still live while Main retains the session handle must
 * survive a rejected owner transition. This is deliberately broader than
 * hasBackgroundAgentWork: local_bash and other non-wake tasks do not keep the
 * foreground turn running, but stopping their renderer projection during a
 * rollback would still hide work that Main never stopped.
 */
function hasRunningBackgroundTask(state: SessionChatState): boolean {
  return [...(state.taskUpdates?.values() ?? [])].some((task) => task.status === 'running');
}

/**
 * 把 taskUpdates 里 running 任务标为 stopped。
 *  - scope='all'(session closed 兜底):事件流已断,所有 provider / 类型的
 *    running 残留都只会让 spinner / tasks 面板永久卡住,全部收口。
 *  - scope='wake'(用户 Stop):只收 wake 型(local_agent / local_workflow)。
 *    后台 bash(dev server)/ codex / remote 任务不因 interrupt 而死,标 stopped
 *    是错误显示——静默型任务只在状态变化时推事件,窗口期没有 task_progress
 *    帮它翻回 running(review P2)。
 * 别名键共享同一对象——用旧→新映射保持共享关系,维持 isSameAgentTaskAlias 语义。
 * 若之后 SDK 仍推送该任务的 task_progress(任务实际存活),条目会被翻回 running,
 * 状态自愈,不会误杀。
 */
function stopRunningAgentTasks(
  tasks: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  scope: 'all' | 'wake',
): ReadonlyMap<string, AgentTaskUpdate> | undefined {
  if (!tasks || tasks.size === 0) return tasks;
  let changed = false;
  const replaced = new Map<AgentTaskUpdate, AgentTaskUpdate>();
  const next = new Map<string, AgentTaskUpdate>();
  for (const [key, task] of tasks) {
    if (task.status !== 'running' || (scope === 'wake' && !isWakeAgentTask(task))) {
      next.set(key, task);
      continue;
    }
    let stopped = replaced.get(task);
    if (!stopped) {
      stopped = { ...task, status: 'stopped' };
      replaced.set(task, stopped);
    }
    next.set(key, stopped);
    changed = true;
  }
  return changed ? next : tasks;
}

/**
 * 快照对账收口:把「早于快照请求就已 running、但 main 权威表里已不存在」的
 * claude-code 条目标 stopped —— 终态 agent_task_update 丢失时的自愈路径
 * (此前 taskUpdates 不在任何 reconcile 覆盖内,终态掉帧 = spinner 永久转)。
 *
 * 时序安全性(为何不会误杀在跑任务):main 的 runningBackgroundTasks 在
 * translator push 事件时旁路更新,严格先于事件抵达 renderer——store 里能看到
 * running 的任务,main 表在更早时刻必然有它。candidates 限定为**发起快照请求
 * 之前**就已 running 的 taskId:请求在飞窗口内新启动的任务不在候选集,不收;
 * 候选任务若不在其后拉到的快照里,说明 main 侧已出表(终态/被停/会话不活跃),
 * 收口正确。即便极端竞态下收错,后续真实事件(task_progress → running /
 * task_notification → 终态)仍会覆盖回来,非终局性错误。
 *
 * 仅 provider==='claude-code'(快照通道只覆盖 claude-code 的任务表;codex /
 * pi 条目对空快照没有任何含义)。别名键(taskId / parentToolUseId)共享同一
 * 新对象,口径 = stopRunningAgentTasks。
 */
function reconcileStaleRunningTasks(
  state: SessionChatState,
  snapshot: ReadonlyArray<{ taskId: string; toolUseId?: string }>,
  candidates: ReadonlySet<string>,
): SessionChatState {
  const tasks = state.taskUpdates;
  if (!tasks || tasks.size === 0) return state;
  const alive = new Set<string>();
  for (const t of snapshot) {
    if (t && typeof t.taskId === 'string' && t.taskId) alive.add(t.taskId);
    if (t && typeof t.toolUseId === 'string' && t.toolUseId) alive.add(t.toolUseId);
  }
  let changed = false;
  const replaced = new Map<AgentTaskUpdate, AgentTaskUpdate>();
  const next = new Map<string, AgentTaskUpdate>();
  for (const [key, task] of tasks) {
    const stale =
      task.status === 'running' &&
      task.provider === 'claude-code' &&
      candidates.has(task.taskId) &&
      !alive.has(task.taskId) &&
      !(task.parentToolUseId && alive.has(task.parentToolUseId));
    if (!stale) {
      next.set(key, task);
      continue;
    }
    let stopped = replaced.get(task);
    if (!stopped) {
      stopped = { ...task, status: 'stopped' as const };
      replaced.set(task, stopped);
    }
    next.set(key, stopped);
    changed = true;
  }
  return changed ? { ...state, taskUpdates: next } : state;
}

function isSameAgentTaskAlias(left: AgentTaskUpdate, right: AgentTaskUpdate): boolean {
  if (left.taskId === right.taskId) return true;
  if (left.parentToolUseId && left.parentToolUseId === right.taskId) return true;
  if (right.parentToolUseId && right.parentToolUseId === left.taskId) return true;
  return Boolean(
    left.parentToolUseId && right.parentToolUseId && left.parentToolUseId === right.parentToolUseId,
  );
}

/**
 * ask_user 答案 → answered 气泡的人类可读 reply 摘要。三处复用(答题端 answerUserQuestion、
 * 对端 resolve 收敛的 permission_dismissed、历史重建 mapServerMessages)必须逐字一致,
 * 否则同一问题在不同路径下渲染出不同 reply。单点收口防漂。
 */
function formatAskUserReply(answers: Record<string, string>): string {
  return Object.entries(answers)
    .map(([q, a]) => `${q}: ${a || '(skipped)'}`)
    .join('\n');
}

/**
 * Opus 4.8+ / Fable 5 默认 thinking display='omitted':API 只回加密 signature,
 * thinking 明文是空串、也没有任何 thinking_delta(所以 translator 的 durationMs
 * 恒为 0)。这种块渲染出来就是一行既无内容、时长又是假的("Thought for 1s",
 * formatDuration 把 0 钳成 1s)的噪音卡片 —— 直接不建卡。
 * 判定收紧到 text 空 && durationMs===0:真实流过 delta 的块 durationMs>0,
 * 即使最终文本为空也保留(时长本身是真实信息);redacted 块走独立 stage,不经此判定。
 * 上游恢复 summarized 明文下发后(delta / text 回来),此判定自动不再命中。
 */
export function isOmittedThinkingPlaceholder(text: string, durationMs: number): boolean {
  return text === '' && durationMs === 0;
}

/** pi 旧版 translator 把结构化 redacted 块误存成了这条可见占位文本。 */
function isLegacyRedactedThinkingPlaceholder(m: Message, text: string): boolean {
  return m.agentKind === 'pi' && text.trim() === '[Reasoning redacted]';
}

// F1-a: 所有 agent 消息(assistant/tool_use/tool_result/thinking/ask_user/plan_review)
// 的落库已收口 main(messagePersistBroadcaster),handleStreamEvent 退化为纯 UI reducer、
// 不再写库 → 不再需要 sessionId 形参(已从签名移除,各调用点同步去掉第三个实参)。
/** Old execution hosts may still emit retired feature notices. Ignore them at
 * ingress and in the reducer so a late notice cannot resurrect an idle turn.
 * Remove once mixed-version hosts no longer send this source. */
function isRetiredVisionNotice(event: { type: string; source?: unknown; data?: unknown }): boolean {
  return event.type === 'error' && event.source === 'vision-bridge' &&
    (event.data as { isTerminal?: unknown } | null)?.isTerminal === false;
}

function isBackgroundErrorNotice(event: { type: string; turnScope?: string; data?: unknown }): boolean {
  return event.type === 'error' && event.turnScope === 'background' && !isTerminalErrorData(event.data);
}

export function handleStreamEvent(
  inputState: SessionChatState,
  event: CCAgentStreamEvent,
): SessionChatState {
  if (isRetiredVisionNotice(event) || isBackgroundErrorNotice(event)) return inputState;
  const errorData = event.type === 'error' ? event.data as Record<string, unknown> | null : null;
  const retryMessage = typeof errorData?.message === 'string' ? errorData.message : '';
  const retryReason = typeof errorData?.reason === 'string' ? errorData.reason : undefined;
  const nativeRetry = readModelRequestRetry(errorData);
  const legacyReconnect = errorData && !isTerminalErrorData(errorData) ? parseReconnectAttemptMessage(retryMessage) : null;
  const actionableReconnect = !!legacyReconnect && isCodexUserActionableRetryError(errorData);
  const reconnectAttempt = legacyReconnect
    && (nativeRetry || event.source === 'codex' || event.source === 'pi')
    && !actionableReconnect ? legacyReconnect : null;
  // Capacity and bounded rate-limit retries have their own localized provider status banner.
  const status = typeof errorData?.errorStatus === 'number' ? errorData.errorStatus : undefined;
  const counts = modelRetryCounts(nativeRetry?.attempt, nativeRetry?.maxAttempts);
  const legacyRateLimit = parseTerminalRateLimitRetryProgress(retryMessage, retryReason);
  const rateLimitRetry = nativeRetry && (legacyRateLimit || (retryReason === TERMINAL_RATE_LIMIT_RETRY_REASON && counts));
  const overloadRetry = nativeRetry && isOverloadErrorMessage(retryMessage, status, retryReason);
  const genericRetry = nativeRetry && !overloadRetry && !rateLimitRetry && !actionableReconnect;
  const nativeRetryCard = reconnectAttempt ?? (genericRetry ? { recoveryAction: 'retry', ...nativeRetry } : null);
  const hasCodexReconnectRecoveryOutput = isCodexReconnectRecoveryOutput(event);
  const hasCodexReconnectVisibleProgress =
    hasCodexReconnectRecoveryOutput ||
    isCodexReconnectVisibleThinkingProgress(inputState.messages, event);
  const shouldClearCodexReconnectPendingCard =
    event.type === 'error' ? !nativeRetryCard : hasCodexReconnectVisibleProgress;
  const stateBeforeReconnectCleanup =
    !hasCodexReconnectRecoveryOutput || inputState.recoverableError == null
      ? inputState
      : { ...inputState, recoverableError: null };
  const messagesAfterReconnectCleanup = shouldClearCodexReconnectPendingCard
    ? removeCodexReconnectPendingCard(stateBeforeReconnectCleanup.messages)
    : stateBeforeReconnectCleanup.messages;
  const state =
    messagesAfterReconnectCleanup === stateBeforeReconnectCleanup.messages
      ? stateBeforeReconnectCleanup
      : { ...stateBeforeReconnectCleanup, messages: messagesAfterReconnectCleanup };
  // agent-meta: 任何带 agentMeta 的事件都刷新 lastAgentMeta——mid-turn 抢救
  // assistant 累积流时拿这份当 fallback。直接 mutate state 不行，下面各 case
  // 在 return 时把它合并进去；如果 case 没主动处理 lastAgentMeta，由下面统一兜底。
  const incomingMeta = event.agentMeta ?? null;
  // assistant 展示元数据投影:
  // - model / parentUuid 让纯文本子代理在 streaming 阶段也能反查模型 chip;
  // - turnCompleted 由 main 在 done 边界盖到该 SDK turn 的最后一条 assistant 上,
  //   让后台任务自动续跑时前一轮正式总结不会被后续补充回复顶掉。
  const phaseData = event.data as { phase?: unknown; runtimeRecovery?: boolean } | undefined;
  const assistantPhase = phaseData?.runtimeRecovery === true
    ? 'commentary'
    : typeof phaseData?.phase === 'string' ? phaseData.phase : incomingMeta?.assistantPhase;
  const assistantMetaFields: {
    botPrivateReply?: boolean;
    replyToClientId?: string;
    assistantPhase?: string;
    model?: string;
    parentToolUseId?: string;
    turnCompleted?: boolean;
  } = {
    ...(typeof assistantPhase === 'string' ? { assistantPhase } : {}),
    ...(typeof incomingMeta?.model === 'string' && incomingMeta.model
      ? { model: incomingMeta.model }
      : {}),
    ...(typeof incomingMeta?.parentUuid === 'string' && incomingMeta.parentUuid
      ? { parentToolUseId: incomingMeta.parentUuid }
      : {}),
    ...(incomingMeta?.turnCompleted === true ? { turnCompleted: true } : {}),
    ...(typeof incomingMeta?.botPrivateReply === 'boolean' ? { botPrivateReply: incomingMeta.botPrivateReply } : {}),
    ...(typeof incomingMeta?.replyToClientId === 'string' && incomingMeta.replyToClientId
      ? { replyToClientId: incomingMeta.replyToClientId } : {}),
  };
  switch (event.type) {
    case 'text': {
      const { text, isFinal, isFullText } = event.data as {
        text: string;
        isFinal: boolean;
        isFullText?: boolean;
      };
      const snapshot = readRemoteTextSnapshot(event);
      if (snapshot?.truncated) return state;
      // Persistence can finish the row before the turn clears streamingClientId.
      // The row, rather than that assembly pointer, owns durable precedence.
      if (snapshot && event.persistId && state.messages.some((message) =>
        message.clientId === event.persistId && message.role === 'assistant' && !message.isStreaming)) return state;

      // A full-text snapshot can be non-final while the item is still streaming.
      // It is authoritative for the current block and must replace the delta
      // prefix rather than being appended as another delta.
      if (
        !isFinal &&
        isFullText === true &&
        event.persistId &&
        event.persistId === state.streamingClientId &&
        typeof text === 'string'
      ) {
        const id = state.streamingClientId;
        return {
          ...state,
          streamingText: text,
          lastAgentMeta: incomingMeta ?? state.lastAgentMeta,
          messages: replaceMessage(
            state.messages,
            (message) => message.clientId === id,
            (message) => ({ ...message, content: text, ...assistantMetaFields,
              ...(snapshot?.createdAt ? { createdAt: snapshot.createdAt } : {}) }),
          ),
        };
      }

      // A DB/history snapshot can beat the first batched delta, or an old item's
      // final event can arrive after a newer item starts. Identity, not tail
      // position/content equality, decides whether this is a new bubble.
      if (event.persistId && event.persistId !== state.streamingClientId) {
        const existing = state.messages.find(
          (message) => message.clientId === event.persistId && message.role === 'assistant',
        );
        if (existing) {
          // Persisted/finalized text already includes these late deltas. Only an
          // explicitly authoritative full-text event may calibrate it again.
          if (!isFinal) {
            if (isFullText !== true || typeof text !== 'string') return state;
            const updated = {
              ...existing,
              content: text,
              ...assistantMetaFields,
            };
            const isCurrentStream = state.streamingClientId === event.persistId;
            const lastAgentMeta = state.streamingClientId
              ? state.lastAgentMeta
              : incomingMeta ?? state.lastAgentMeta;
            const unchanged = shallowEqualChatMessage(existing, updated);
            if (unchanged && !isCurrentStream && lastAgentMeta === state.lastAgentMeta) return state;
            return {
              ...state,
              ...(isCurrentStream ? { streamingText: text } : {}),
              lastAgentMeta,
              messages: unchanged
                ? state.messages
                : replaceMessage(state.messages, (message) => message === existing, () => updated),
            };
          }
          const updated = {
            ...existing,
            ...(isFullText === true && text ? { content: text } : {}),
            ...assistantMetaFields,
          };
          // A late item may update its own chip, not the newer stream's metadata.
          const lastAgentMeta = state.streamingClientId
            ? state.lastAgentMeta
            : incomingMeta ?? state.lastAgentMeta;
          const unchanged = shallowEqualChatMessage(existing, updated);
          if (unchanged && lastAgentMeta === state.lastAgentMeta) return state;
          return {
            ...state,
            lastAgentMeta,
            messages: unchanged
              ? state.messages
              : replaceMessage(state.messages, (message) => message === existing, () => updated),
          };
        }
      }

      // Main assigns a fresh persistId when the provider starts a distinct assistant item.
      // Seal the preceding bubble before applying the new item's deltas/full-text calibration.
      const itemBoundary = Boolean(
        event.persistId &&
        state.streamingClientId &&
        event.persistId !== state.streamingClientId,
      );
      const textState = itemBoundary ? finalizeStreamingInState(state) : state;

      if (isFinal) {
        // Confirmation of streamed text, or a non-streaming final burst.
        if (!textState.streamingClientId && text) {
          // Guard: if the last message is an assistant with identical content,
          // this is a duplicate isFinal event from the SDK — skip it.
          const last = textState.messages[textState.messages.length - 1];
          if (
            last &&
            last.role === 'assistant' &&
            last.content === text &&
            !last.isStreaming &&
            (!event.persistId || last.clientId === event.persistId)
          ) {
            return textState;
          }

          // F1-a: clientId 用 main 下发的 persistId(落库由 main 单点做,见
          // messagePersistBroadcaster);main onCreated 回来时同 id 命中 dedup,不新增。
          // persistId 缺失(异常)时退回随机 id,只保证渲染、不保证 dedup。
          const clientId = event.persistId ?? crypto.randomUUID();

          return {
            ...textState,
            lastAgentMeta: incomingMeta ?? textState.lastAgentMeta,
            messages: [
              ...textState.messages,
              {
                clientId,
                role: 'assistant',
                content: text,
                isStreaming: false,
                createdAt: new Date().toISOString(),
                ...assistantMetaFields,
              },
            ],
          };
        }
        // 流式中的 isFinal 不重复落库。只有显式 isFullText 是 SDK 权威全文，
        // 可校准在途气泡；Claude Code 的局部 text block / 截断尾段不能覆盖整条消息。
        // subagent-model-chip: 流式起点的 delta 事件不带 agentMeta(见 CCAgentStreamEvent
        // 注释:delta 类无此字段),只有这条来自 SDK assistant message 的 isFinal 带 ——
        // 把 model/parentToolUseId 补写到在途流式 assistant 消息上,否则纯文本(零工具)
        // 子代理在流式渲染期间 buildSubagentModelMap 始终为空、chip 缺失(仅重载后才补上)。
        const hasAssistantFields =
          assistantMetaFields.assistantPhase !== undefined ||
          assistantMetaFields.model !== undefined ||
          assistantMetaFields.parentToolUseId !== undefined ||
          assistantMetaFields.turnCompleted === true ||
          assistantMetaFields.botPrivateReply !== undefined ||
          assistantMetaFields.replyToClientId !== undefined;
        const shouldCalibrateText = Boolean(
          isFullText === true &&
          text &&
          textState.streamingClientId &&
          text !== textState.streamingText,
        );
        if (!incomingMeta && !hasAssistantFields && !shouldCalibrateText) return textState;
        return {
          ...textState,
          ...(shouldCalibrateText ? { streamingText: text } : {}),
          ...(incomingMeta ? { lastAgentMeta: incomingMeta } : {}),
          ...((hasAssistantFields || shouldCalibrateText) && textState.streamingClientId
            ? {
                messages: replaceMessage(
                  textState.messages,
                  (m) => m.clientId === textState.streamingClientId,
                  (m) => ({
                    ...m,
                    ...(shouldCalibrateText ? { content: text } : {}),
                    ...assistantMetaFields,
                  }),
                ),
              }
            : {}),
        };
      }

      // Delta update
      if (!textState.streamingClientId) {
        // F1-a: 在途流式气泡用 main 下发的 persistId 当 clientId(贯穿本 block 所有 delta),
        // 让该 block 最终由 main 落库后的 onCreated 同 id 命中 dedup。
        const clientId = event.persistId ?? crypto.randomUUID();
        return {
          ...textState,
          streamingClientId: clientId,
          streamingText: text,
          messages: [
            ...textState.messages,
            {
              clientId,
              role: 'assistant',
              content: text,
              isStreaming: true,
              createdAt: snapshot?.createdAt ?? new Date().toISOString(),
              ...assistantMetaFields,
            },
          ],
        };
      }

      const nextText = reconcileRemoteText(textState.streamingText, text, {
        snapshot: snapshot !== undefined, durable: false,
        truncated: (event as unknown as Record<string, unknown>).__deviceLinkTruncated === true
          || (event.data as Record<string, unknown>).__deviceLinkTruncated === true,
      });
      const id = textState.streamingClientId;
      return {
        ...textState,
        streamingText: nextText,
        messages: replaceMessage(
          textState.messages,
          (m) => m.clientId === id,
          (m) => ({ ...m, content: nextText, ...(snapshot?.createdAt ? { createdAt: snapshot.createdAt } : {}) }),
        ),
      };
    }

    case 'thinking': {
      // Extended thinking from Anthropic API. Persisted on `final`/`redacted`
      // so reopening the session restores the cards (see mapServerMessages).
      // Live `start`/`delta` updates remain in-memory only — no per-token
      // network round-trip.
      // Stages mirror the Anthropic SDK's content-block lifecycle:
      //   start    → create new in-progress message
      //   delta    → append text to that message's content
      //   final    → freeze with duration; mark not streaming; persist
      //   redacted → standalone locked message (no plaintext); persist
      const data = event.data as
        | { stage: 'start'; blockId: string; startedAt: number }
        | { stage: 'delta'; blockId: string; text: string }
        | { stage: 'final'; blockId: string; text: string; durationMs: number }
        | { stage: 'redacted'; blockId: string };

      if (data.stage === 'start') {
        // Replayed starts and DB-before-live delivery must not add a second row
        // or reset content that this identity has already accumulated.
        if (state.messages.some((message) => message.clientId === data.blockId)) return state;
        // Thinking starts at the head of an API call, possibly before any
        // assistant text. Don't finalize streamingText here — text deltas
        // may resume on the *same* assistant message after the thinking
        // block closes (per Anthropic content-block ordering).
        return {
          ...state,
          messages: [
            ...state.messages,
            {
              clientId: data.blockId,
              role: 'thinking',
              content: '',
              isStreaming: true,
              thinkingStartedAt: data.startedAt,
              createdAt: isoFromEpochMs(data.startedAt),
              ...assistantMetaFields,
            },
          ],
        };
      }

      if (data.stage === 'delta') {
        return {
          ...state,
          messages: replaceMessage(
            state.messages,
            (m) => m.clientId === data.blockId && m.role === 'thinking' && m.isStreaming === true,
            (m) => ({ ...m, content: m.content + data.text }),
          ),
        };
      }

      if (data.stage === 'final') {
        // Known limitation: if `start` was somehow lost in flight (IPC order
        // is guaranteed by Electron, so this should never happen in practice),
        // the fallback below pushes the message at the END of the array — it
        // will visually render AFTER any tool_use cards that arrived between
        // start and final. Acceptable for a defensive fallback that should
        // never fire; making it position-aware would require sorting by
        // creation timestamp.
        //
        // F1-a Phase 6: thinking 落库已收口 main(messagePersistBroadcaster.onThinkingEvent
        // 在 thinking final 落 { kind, text, durationMs, isRedacted:false })。clientId 仍是
        // 稳定的 data.blockId(main/renderer 同源,本就跨窗幂等),renderer 只做 UI。
        // Defensive: if the start event was missed (e.g. very fast thinking
        // that arrived only as the final block), create the message now
        // rather than dropping the content.
        const exists = state.messages.some((m) => m.clientId === data.blockId);
        if (!exists) {
          // omitted-display 占位块(空文本 + 0 时长,无 start/delta 先行)不建卡,
          // 见 isOmittedThinkingPlaceholder 注释。落库仍由 main 照常进行,只是不渲染。
          if (isOmittedThinkingPlaceholder(data.text, data.durationMs)) {
            return state;
          }
          return {
            ...state,
            messages: [
              ...state.messages,
              {
                clientId: data.blockId,
                role: 'thinking',
                content: data.text,
                isStreaming: false,
                thinkingDurationMs: data.durationMs,
                thinkingStartedAt: Date.now() - data.durationMs,
                createdAt: new Date().toISOString(),
                ...assistantMetaFields,
              },
            ],
          };
        }
        return {
          ...state,
          messages: state.messages.map((m) =>
            m.clientId === data.blockId && m.role === 'thinking'
              ? {
                  ...m,
                  content: data.text, // overwrite with authoritative full text
                  isStreaming: false,
                  thinkingDurationMs: data.durationMs,
                  // subagent-model-chip: thinking 'start' 的 delta 常不带 agentMeta,
                  // 真正的 model/parentUuid 在这条 final(来自 SDK message)才到 —— 补写,
                  // 覆盖纯 thinking(无 text/tool)子代理被 stop/fail 的运行时场景。
                  ...assistantMetaFields,
                }
              : m,
          ),
        };
      }

      // stage === 'redacted' —— 加密推理不进渲染列表。部分 vendor（如 pi）会先发
      // thinking start、到 end 才能从 partial block 确认 redacted；因此还要删掉同
      // blockId 的瞬时占位，不能只阻止新增。
      //
      // 这类块没有任何明文可读,卡片只能显示"无法显示的思考过程";上游(如 Grok 开了
      // 服务端搜索)一轮能产出十几条,会把真实产出淹掉。落库仍由 main(onThinkingEvent)
      // 照旧收口、encrypted_content 也不受影响(回放走 agent 侧 transcript,不依赖这里),
      // 这里只是不展示。恢复展示 = 删掉这个提前 return,并同步 mapServerMessages 的同名过滤。
      //
      // 不展示 ≠ 丢事件:仍按本函数开头的不变量刷新 lastAgentMeta(带 agentMeta 的事件都要刷,
      // mid-turn 抢救 assistant 累积流时拿它当 fallback)。否则这条事件携带的 model /
      // parentUuid 会被静默吞掉。
      const hasLivePlaceholder = state.messages.some(
        (m) => m.clientId === data.blockId && m.role === 'thinking',
      );
      if (!hasLivePlaceholder) {
        return incomingMeta ? { ...state, lastAgentMeta: incomingMeta } : state;
      }
      return {
        ...state,
        messages: state.messages.filter(
          (m) => !(m.clientId === data.blockId && m.role === 'thinking'),
        ),
        ...(incomingMeta ? { lastAgentMeta: incomingMeta } : {}),
      };
    }

    case 'agent_task_update': {
      const update = normalizeAgentTaskUpdate(event.data, event.source);
      if (!update) return incomingMeta ? { ...state, lastAgentMeta: incomingMeta } : state;
      const nextMap = new Map(state.taskUpdates ?? []);
      const keys = new Set<string>([update.taskId]);
      if (update.parentToolUseId) keys.add(update.parentToolUseId);
      for (const [key, value] of nextMap) {
        if (!isSameAgentTaskAlias(value, update)) continue;
        keys.add(key);
        keys.add(value.taskId);
        if (value.parentToolUseId) keys.add(value.parentToolUseId);
      }
      const existing = [...keys]
        .map((key) => nextMap.get(key))
        .find((value): value is AgentTaskUpdate => Boolean(value));
      const now = new Date().toISOString();
      const timedUpdate: AgentTaskUpdate = {
        ...update,
        createdAt: update.createdAt ?? existing?.createdAt ?? now,
        updatedAt: update.updatedAt ?? now,
      };
      let merged: AgentTaskUpdate | undefined;
      for (const key of keys) {
        merged = mergeAgentTaskUpdate(nextMap.get(key), merged ?? timedUpdate);
      }
      if (!merged) merged = timedUpdate;
      for (const key of keys) nextMap.set(key, merged);
      // 唤醒桥接(见 pendingTaskWake 字段注释):wake 型任务在「无 turn 在跑」的
      // 空窗里到达 completed / failed 终态 → SDK 马上会自动开 wake turn,置位
      // 桥接标记撑住 running 快照,防止空窗里闪出假的 running→stopped 转换。
      // stopped(interrupt 杀掉)不置位——不会有 wake turn 跟进,置了就永久转圈。
      // 任务终态若在主 turn 仍 running 时到达,仍置桥接标记,让 Done 后的
      // hasBackgroundAgentWork 返回 true,阻止 ChatInput 用不完整上下文发起预测。
      // 后续 wake turn 启动(isRunning:true)时 handleStatusUpdate 通过
      // isTurnStart 分支清除 pendingTaskWake,桥接不会永久撑住 running 快照。
      // 终态重复帧(replay / 延迟到达)不得当成新的「终态转译」:任务此前已经
      // completed / failed 时,这一帧只是同一终态的重复投递。若在 wake turn 已启动
      // (isRunning:true)之后才重放,仍把 already-terminal 的任务当 fresh wakesAfterTerminal
      // 会误置 pendingTaskWakeDuringTurn,wake turn 的 Done 只退休了标记却留下
      // pendingTaskWake,会话永久卡 running/Stop。这里只在「非终态 → 终态」的真实转译
      // 时置桥接,重复的终态帧不重新标记。
      const wasAlreadyTerminal =
        existing?.status === 'completed' || existing?.status === 'failed';
      const wakesAfterTerminal =
        !wasAlreadyTerminal &&
        !state.turnStoppedByUser &&
        (merged.status === 'completed' || merged.status === 'failed') &&
        isWakeAgentTask(merged);
      const nextWake = state.pendingTaskWake + (wakesAfterTerminal ? 1 : 0);
      // 主 turn 的终态 Done 是否尚未越过:仍 running,或已进入「pre-Done 空闲」
      // (isRunning 已提前翻 false 但 status 还不是 'Done')。只有在这个窗口内到达
      // 的 wake 终态才算「跨主 turn」——紧接着的 Done 是主轮自己的 Done,桥接必须
      // 跨过它继续存活。主轮 Done 已经越过(!isRunning && status==='Done')之后才到
      // 的 wake 终态属于「wake turn 从未启动即失败」,不标记,好让后续 Done 能清除桥接。
      // status==='' 是初始态(本 renderer 从未观察到任何 turn):LRU 降级/重开后
      // seedBackgroundTaskSnapshots 重建 running 任务时 agentStatus 仍是初始值,若把
      // 它也当成「pre-Done 空闲」,会把重建的 wake 任务误标成跨主 turn,wake turn 失败
      // 后桥接无法清除、会话永久卡 running/Stop。初始态不算「主 turn 尚未越过」。
      const mainTurnDoneNotCrossed =
        !state.turnStoppedByUser &&
        (state.agentStatus.isRunning ||
          (state.agentStatus.status !== 'Done' && state.agentStatus.status !== ''));
      // 主轮 Done 已越过后才置位的桥接:设计上等「wake turn 启动(isTurnStart 消费)」
      // 或「wake turn 失败的 Done(终态分支消费)」收尾;但跨会话误投 / 重放的迟到
      // 终态不会有任何后续事件跟进(fork 会话收到父会话任务的终态等),两条清除路径
      // 都永远不来,桥接会永久撑住 running 快照(spinner 永转),且 pendingTaskWake
      // 不在 reconcileStaleRunningTasks 的对账覆盖内(它只收 taskUpdates 的 running
      // 残留,而迟到终态本身就是 completed)。这里按「活动熄灭延迟对账」同款机制补
      // 一次权威对账兜底:到点后若 wake turn 已启动(桥接被消费)对账自然空转;只有
      // 确认「无 turn 在跑 + main 权威表无 wake 任务」才收口(见
      // seedBackgroundTaskSnapshots 的 reconcileWakeBridge)。
      if (wakesAfterTerminal && !mainTurnDoneNotCrossed) {
        scheduleBackgroundTaskReconcile(event.sessionId);
      }
      return {
        ...state,
        lastAgentMeta: incomingMeta ?? state.lastAgentMeta,
        taskUpdates: nextMap,
        pendingTaskWake: nextWake,
        // 跨主 turn 标记:桥接一旦在主 turn 仍 running 或 pre-Done 空闲里被置位就保持,
        // 直到唤醒桥接整体被清除。
        pendingTaskWakeDuringTurn:
          nextWake > 0
          ? state.pendingTaskWakeDuringTurn + (wakesAfterTerminal && mainTurnDoneNotCrossed ? 1 : 0)
            : 0,
        // 最小年龄闸的时钟起点:每次真实置位都刷新(见字段注释)。
        pendingTaskWakeArmedAt: wakesAfterTerminal ? Date.now() : state.pendingTaskWakeArmedAt,
        // 置位代次:对账收口的 ABA 防护(见字段注释)。
        pendingTaskWakeGen: state.pendingTaskWakeGen + (wakesAfterTerminal ? 1 : 0),
      };
    }

    case 'tool_use': {
      const { toolUseId, toolName, input, acp } = parseMessageToolUse({
        role: 'tool_use', content: event.data,
      });

      const { mcpToolName } = (event.data ?? {}) as { mcpToolName?: unknown };
      // F1-a: 在飞 assistant 文本 + tool_use 的落库都已收口 main(messagePersistBroadcaster
      // 在 tool_use 边界先 flushAssistantBlock 再落 tool_use),renderer 这里只做 UI:
      // finalize 在飞气泡 + 用 main 下发的 persistId 建 tool_use 气泡(onCreated 同 id dedup)。
      // Finalize any in-flight assistant message first
      const finalized = finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

      const existingUpdatableToolIdx =
        toolName === 'update_plan' || toolName === 'web_search' || toolName === 'sleep'
          ? finalized.messages.findIndex(
              (m) => m.role === 'tool_use' && m.toolName === toolName && m.toolUseId === toolUseId,
            )
          : -1;
      if (existingUpdatableToolIdx >= 0) {
        const previous = finalized.messages[existingUpdatableToolIdx];
        if (toolName === 'update_plan' && !event.source &&
            (event.data as { runtimeActivity?: unknown })?.runtimeActivity === 'snapshot' &&
            (previous.terminalPlanSnapshot === true || previous.turnCompleted === false)) return finalized;
        const messages = finalized.messages.slice();
        messages[existingUpdatableToolIdx] = {
          ...messages[existingUpdatableToolIdx],
          content: formatToolUseSummary(toolName, input),
          toolInput: input,
          ...(assistantMetaFields.replyToClientId ? { replyToClientId: assistantMetaFields.replyToClientId } : {}),
          ...(toolName === 'update_plan'
            ? { planUpdatedAtMs: Date.now(), terminalPlanSnapshot: false }
            : {}),
        };
        return {
          ...finalized,
          messages,
        };
      }

      return {
        ...finalized,
        messages: [
          ...finalized.messages,
          {
            clientId,
            role: 'tool_use',
            content: formatToolUseSummary(toolName, input),
            toolUseId,
            toolName,
            ...(typeof mcpToolName === 'string' ? { mcpToolName } : {}),
            toolInput: input,
            acp,
            ...(assistantMetaFields.replyToClientId ? { replyToClientId: assistantMetaFields.replyToClientId } : {}),
            ...(toolName === 'update_plan' ? { planUpdatedAtMs: Date.now() } : {}),
            isStreaming: false,
            createdAt: new Date().toISOString(),
            // subagent-model-chip: 透传 SDK model / parent_tool_use_id,让
            // Agent/Task 行能反查出子代理跑的模型。仅 present 才写(主线程
            // tool_use 无 parentUuid)。
            ...(typeof incomingMeta?.model === 'string' && incomingMeta.model
              ? { model: incomingMeta.model }
              : {}),
            ...(typeof incomingMeta?.parentUuid === 'string' && incomingMeta.parentUuid
              ? { parentToolUseId: incomingMeta.parentUuid }
              : {}),
          },
        ],
      };
    }

    case 'tool_result': {
      // F1-a Option C: tool_result 的内容重排(summary↔全文、buffer 归并、多 toolUseId)
      // + 落库全在 main(messagePersistBroadcaster.onToolResultEvent)。renderer 纯展示:
      // 用 main 下发的 persistId + resolvedContent 建/更新气泡;无 persistId(main 仍在
      // buffer、暂无显示)→ no-op。气泡 clientId == persistId,onCreated 同 id dedup。
      if (!event.persistId) return state;
      const { toolUseIds } = event.data as { toolUseIds?: unknown };
      const primaryToolUseId = Array.isArray(toolUseIds)
        ? toolUseIds.find((id): id is string => typeof id === 'string' && id.length > 0)
        : undefined;
      return upsertToolResultMessage(
        state,
        event.persistId,
        typeof event.resolvedContent === 'string' ? event.resolvedContent : '',
        primaryToolUseId,
      );
    }

    case 'tool_result_full': {
      // F1-a Option C: 解析(覆盖更新 / eager-create / buffer)+ 落库都在 main
      // (onToolResultFullEvent)。renderer 纯展示:main 返回 persistId 才有显示变更
      // (整体替换内容 / 新建);buffer 或内容未变 → main 不下发 persistId → no-op。
      if (!event.persistId) return state;
      const { toolUseId } = event.data as { toolUseId?: unknown };
      return upsertToolResultMessage(
        state,
        event.persistId,
        typeof event.resolvedContent === 'string' ? event.resolvedContent : '',
        typeof toolUseId === 'string' ? toolUseId : undefined,
      );
    }

    case 'done': {
      // silent-stop:上游空内容消息静默收尾,main 守卫 1.5s 后会自动续跑(或弹耗尽横幅)。
      // 保持 isRunning=true,避免 renderer 的 500ms 完成去抖触发假完成通知。守卫非续跑
      // 决策通过 exhausted terminal error 广播到达 renderer,那时才正确设 isRunning=false。
      if ((event.data as { silentStop?: boolean } | null | undefined)?.silentStop === true) {
        return state;
      }
      if (isTurnContinuationBoundaryEvent(event)) {
        // A claimed done seals one SDK turn, while its provider-owned
        // continuation keeps the product turn alive. Finalize only the
        // current assistant segment and preserve all product-level state.
        const finalized = finalizeStreamingInState(state);
        return {
          ...finalized,
          streamingText: '',
          isStreaming: true,
          lastAgentMeta: incomingMeta ?? state.lastAgentMeta,
          agentStatus: {
            ...state.agentStatus,
            isRunning: true,
            ...turnClockForRunning(state.agentStatus),
          },
        };
      }
      // F1-a: assistant 文本落库已收口 main(messagePersistBroadcaster 在 done 边界
      // flushAssistantBlock),renderer 这里只做 UI 收尾(finalize 在飞气泡)。
      const finalized = finalizeStreamingInState(state);
      // A terminal tool-loop error may be followed by the SDK's done event.
      // Keep its structured details for the live banner while the terminal
      // error remains visible; a clean done must still clear stale details.
      const preservedToolLoop = finalized.error !== null ? state.toolLoop : null;
      const preservedOutputLimit = finalized.error !== null ? state.outputLimit : null;

      // Side-effect (titleUpdateCallbacks) is fired by the stream handler in
      // `initGlobalListeners`, not from inside this reducer — reducers stay pure.

      // F7.6 / FP-3: Mark any pending ask_user + plan_review messages as expired on session done.
      // image-local-cache: MEM-3 removed — `images` is now an ImageRef[]
      // (xdt-image:// URLs), not base64 buffers. There is nothing heavy to
      // strip; the URLs must persist so the message keeps rendering.
      //
      // 计划模式(issue #475)例外:Codex 的 plan_review 是 **turn 间**交互 —— agent 在
      // turn/completed 之后才 dispatch 审批,且交互经 resolver 直通通道先于队列里的
      // done 事件到达 renderer,done 清扫会把刚弹出的计划卡片瞬间标过期(一闪即逝 bug)。
      // Claude 的 plan_review 发生在 turn 内(ExitPlanMode 阻塞中),done 必然晚于决策,
      // 清扫语义不变。真正的放弃路径(abort/close)由 main 的 interaction dismissal
      // (permission_dismissed 事件)负责标 expired,不依赖这里。
      //
      // Codex ask_user 同款:code-mode 可能在提问 RPC 未决时就 turn/completed。
      // 卡片必须跨 done 存活,等用户回答后走 detached continuation。
      const keepPlanReviewAcrossDone = state.agentKind === 'codex';
      const keepAskUserAcrossDone = state.agentKind === 'codex' || state.pendingAskUser?.delivery === 'async';
      const cleanedMessages = finalized.messages.map((m) => {
        let next = m;
        if (m.isStreaming) next = { ...next, isStreaming: false };
        if (
          !keepAskUserAcrossDone &&
          !allPendingQuestions(state).some((q) => q.delivery === 'async' && q.requestId === m.askUserRequestId) &&
          m.role === 'ask_user' &&
          m.askUserStatus === 'pending'
        ) {
          next = { ...next, askUserStatus: 'expired' as const };
        }
        if (
          !keepPlanReviewAcrossDone &&
          m.role === 'plan_review' &&
          m.planReviewStatus === 'pending'
        ) {
          next = { ...next, planReviewStatus: 'expired' as const };
        }
        return next;
      });

      const terminalData = event.data as
        | { cancelled?: unknown; reason?: unknown; plan?: unknown; raw?: { id?: unknown; status?: unknown } }
        | null
        | undefined;
      const terminalTurnId = typeof terminalData?.raw?.id === 'string' ? terminalData.raw.id : null;
      const terminalTurnStatus =
        typeof terminalData?.raw?.status === 'string' ? terminalData.raw.status : null;
      const terminalCancelled =
        terminalData?.cancelled === true ||
        terminalData?.reason === 'turn_continuation_cancelled' ||
        terminalData?.reason === 'user_stop_unconfirmed_wake_tasks';
      const acpPlan = readAcpPlanTerminal(event);
      const doneMessages =
        event.source === 'codex' || acpPlan
          ? applyCodexPlanSnapshotOnDone(
              cleanedMessages,
              terminalData?.plan,
              acpPlan?.turnId ?? terminalTurnId,
              acpPlan?.status ?? terminalTurnStatus,
              Date.now(),
              terminalCancelled,
              Boolean(acpPlan),
            ).messages
          : cleanedMessages;

      // Only a whole, plain-text task result is covered by reading its group copy.
      const accepted = incomingMeta?.replyToClientId;
      const answer = doneMessages.at(-1);
      let groupReply: SessionChatState['lastGroupTaskReply'];
      if (!terminalCancelled && accepted !== state.incompleteGroupInput && typeof accepted === 'string' && isBotGroupInTaskClientId(accepted)
        && answer?.role === 'assistant' && answer.replyToClientId === accepted && answer.content
        && !answer.images?.length && !answer.files?.length && !answer.botStartedTasks?.length
        && !answer.botTaskResults?.length && !answer.botLearning?.length) {
        const input = doneMessages.findLastIndex(row => row.role === 'user');
        if (doneMessages[input]?.clientId === accepted
          && doneMessages.slice(input + 1, -1).every(row => row.role === 'thinking')) {
          groupReply = { clientId: accepted, content: answer.content, answerId: answer.clientId };
        }
      }

      // F1-a Option C: tool-result-image 孤儿 flush(turn 末残留 pendingFullText)已收口
      // main(messagePersistBroadcaster.flushOrphanToolResults),落库后经 onCreated append
      // 到 renderer。renderer done 不再自建 orphan、不再持有 toolUseId/pendingFullText 任何
      // Map(单一真相源在 main)。

      return {
        ...finalized,
        messages: [...doneMessages],
        lastGroupTaskReply: groupReply,
        streamingText: '',
        isStreaming: false,
        recoverableError: null,
        reconnectHandoff: finalized.error ? state.reconnectHandoff : undefined,
        toolLoop: preservedToolLoop,
        outputLimit: preservedOutputLimit,
        activeTurnRetryText: null,
        errorRetryText: finalized.error ? finalized.errorRetryText : null,
        pendingPermission: null,
        pendingAskUser: keepAskUserAcrossDone ? state.pendingAskUser : null,
        continuationTurnClientId: null,
        // F-AUQ-MIN-5: viewerState lives with pendingAskUser — when the
        // pending question is gone, reset so the next one starts expanded.
        askUserViewerState: keepAskUserAcrossDone ? state.askUserViewerState : 'expanded',
        // F-AUQ-DRAFT: pending question gone → in-progress wizard draft is
        // meaningless, drop it so the next question starts clean.
        askUserDraft: keepAskUserAcrossDone ? state.askUserDraft : null,
        ...(!keepAskUserAcrossDone ? retainAsyncQuestions(state) : {}),
        pendingPlanReview: keepPlanReviewAcrossDone ? state.pendingPlanReview : null,
        pendingIssueConfirm: null,
        pendingRenameSessionsConfirm: null,
        pendingGhostGrantConfirm: null,
        pendingGhostGrantConfirmQueue: [],
        pendingRemoteDesktopConfirmation: null,
        pendingRemoteDesktopConfirmationQueue: [],
        lastStopWasPrivateReply: (incomingMeta ?? state.lastAgentMeta)?.botPrivateReply === true,
        // An originless terminal tail must retain the provenance from status.
        // The next running transition resets this marker for a new App turn.
        lastStopWasIm: event.turnOrigin ? event.turnOrigin.surface === 'im' : state.lastStopWasIm,
        lastStopWasGroupLane: (incomingMeta ?? state.lastAgentMeta)?.botGroupLane === true,
        lastStopWasSilentCompletion: (incomingMeta ?? state.lastAgentMeta)?.silentCompletion === true,
        // agent-meta: turn 结束清空，下一 turn 重新累积。
        lastAgentMeta: null,
        queueAbortPending: false,
        // cancelled terminal 会广播到同一 session 的所有窗口；把它投影成 session 级
        // Stop 标记，避免非发起窗口把不完整回复误当正常完成并触发付费推荐。
        turnStoppedByUser: state.turnStoppedByUser || terminalCancelled,
        agentStatus: {
          ...state.agentStatus,
          isRunning: false,
          startedAt: null,
          ...stoppedTurnClock(state.agentStatus),
        },
      };
    }

    case 'error': {
      const {
        message: errMsgRaw,
        reason,
        errorStatus,
        reconnectHandoff,
        toolLoop: toolLoopRaw,
        outputLimit: outputLimitRaw,
      } = event.data as {
        message: string;
        reason?: string;
        errorStatus?: number | null;
        reconnectHandoff?: unknown;
        toolLoop?: unknown;
        outputLimit?: unknown;
      };
      const toolLoop = parseToolLoopErrorDetails(toolLoopRaw);
      const outputLimit = parseOutputLimitDetails(outputLimitRaw);
      const safeErrMsgRaw = redactSensitiveText(errMsgRaw);
      const safeErrMsg =
        typeof errorStatus === 'number' &&
        Number.isInteger(errorStatus) &&
        errorStatus >= 100 &&
        errorStatus <= 599 &&
        !new RegExp(`\\b${errorStatus}\\b`).test(safeErrMsgRaw)
          ? `${safeErrMsgRaw} (HTTP ${errorStatus})`
          : safeErrMsgRaw;
      const errMsg = liveErrorBannerText(safeErrMsg, reason);
      const isTerminalError = isTerminalErrorData(event.data);
      if (!isTerminalError) {
        // The host takes ownership during recovery and at final failure. A late native
        // retry must not replace either state, even when its diagnostic wording differs.
        const hostRecovering = state.messages.some(item => item.clientId === AUTO_RESUME_PENDING_CLIENT_ID);
        const settled = state.turnStoppedByUser || state.error !== null || state.errorRetryText !== null;
        if ((errorData?.willRetry === true || nativeRetryCard) && (hostRecovering || settled)) return state;
        if (nativeRetryCard) {
          return {
            ...state,
            messages: upsertCodexReconnectPendingCard(state.messages, { ...nativeRetryCard }),
            error: null,
            usageLimitRecovery: null,
            errorReason: null,
            reconnectHandoff: undefined,
            toolLoop: null,
            outputLimit: null,
            recoverableError: null,
            errorRetryText: null,
            errorPersistId: null,
            isStreaming: true,
            agentStatus: {
              ...state.agentStatus,
              isRunning: true,
              ...turnClockForRunning(state.agentStatus),
            },
          };
        }
        // Keep the specialized banners and their existing error identity matching.
        const marker = rateLimitRetry && !legacyRateLimit ? 'rate-limit-retry'
          : overloadRetry && !parseOverloadRetryProgress(errMsg) ? 'auto-retry' : null;
        return {
          ...state,
          error: null,
          usageLimitRecovery: null,
          // 非终止 error 此前恒清 reason(那时没有任何非终止 error 带 reason)。过载
          // 重投是第一个需要它的: renderer 靠 reason 判定"是否过载"来渲染本地化的
          // 重试进度, 而重投恰恰只在**非终止**态发生 —— 清掉就等于 UI 侧只能回退
          // 文案匹配。其它非终止 error 仍不带 reason, 行为不变。
          errorReason: reason ?? null,
          reconnectHandoff: undefined,
          toolLoop: null,
          outputLimit: null,
          recoverableError: marker && counts ? `${errMsg} (${marker} ${counts.attempt}/${counts.maxAttempts})` : errMsg,
          errorRetryText: null,
          errorPersistId: null,
          isStreaming: true,
          agentStatus: {
            ...state.agentStatus,
            isRunning: true,
            ...turnClockForRunning(state.agentStatus),
          },
        };
      }
      const finalized = finalizeStreamingInState(state);
      const derivedRetryText = deriveErrorRetryText(finalized);
      const suppressAutoResumeBroadcastError =
        ((event.source === 'codex' && !isCodexUserActionableRetryError(event.data)) ||
          hasRoutedRecoveryPendingCard(finalized.messages)) &&
        hasMatchingAutoResumePendingError(finalized.messages, event.data);
      // main coordinator 在终止型 error 时**先**同步 emit projection(errorRetryText
      // = projectionRetryText 的权威 retry token,active-turn 恢复恒非空)再 broadcast
      // 本事件,所以此刻 finalized.errorRetryText 可能已经持有 main 的 token。本地推导
      // 只覆盖 renderer 直发的 turn(activeTurnRetryText 仅由 markDispatchStarted 写入);
      // main drain 派发的 turn(排队消息、纯附件/语音等)推导恒为 null,若在此把 token
      // 盖掉,ErrorBanner 的 Retry 按钮会消失、只剩关闭(2026-07-13 "Request timed out"
      // 只有取消按钮实锤)。无条件保留,不做队首匹配校验:active-turn 恢复的 token
      // 本就不指向队首,而 errorRetryText 在 turn start / dispatch / clearError 时
      // 都会清空,能留到这里的非空值只可能属于本次错误。
      const preservedRetryText = finalized.errorRetryText || null;
      // Suppress spurious "remote daemon closed" banner during user-initiated
      // cc-mgr upgrade — force-upgrade IPC kills the daemon → U2 fallback pushes
      // an error event with reason='remote_daemon_closed'. Expected, not a real
      // failure. Daemon dying outside upgrade still surfaces a normal banner.
      const isPlannedUpgradeClose =
        reason === 'remote_daemon_closed' && isSessionUpgrading(event.sessionId);
      // 没有 done 的 codex 终态 error:该 turn 的计划行等不到章,也等不到
      // persistCodexPlanOnDone 的 turnCompleted:false。立即在内存里补失败印记
      // (main 的 persistCodexPlanOnTerminalError 落库版本随行广播稍后到达),
      // 否则钉住面板会把全勾完的失败计划当旧数据兜底退场。
      const acpPlan = readAcpPlanTerminal(event);
      const terminalErrorMessages = acpPlan
        ? applyCodexPlanSnapshotOnDone(finalized.messages, null, acpPlan.turnId, acpPlan.status, undefined, false, true).messages
        : event.source === 'codex'
          ? markCodexPlanTurnFailed(finalized.messages).messages
          : finalized.messages;
      return {
        ...finalized,
        messages: suppressAutoResumeBroadcastError
          ? [...terminalErrorMessages]
          : terminalErrorMessages.filter(
              (message) => message.clientId !== AUTO_RESUME_PENDING_CLIENT_ID,
            ),
        // coordinator 已经先发 autoResumePending projection 时，终态 maker:event
        // 只是同一次失败的广播回声，不能把接管态重新点成红色横幅。若接管失败，
        // projection 会先撤掉 pending 行并带 error 到达，此处仍正常落红。
        error: isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : errMsg,
        usageLimitRecovery:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError
            ? null
            : extractUsageLimitRecoveryHint(event.data),
        errorReason:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (reason ?? null),
        reconnectHandoff: suppressAutoResumeBroadcastError ? undefined : parseReconnectHandoff(reason, reconnectHandoff),
        toolLoop:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (toolLoop ?? null),
        outputLimit:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (outputLimit ?? null),
        recoverableError: null,
        errorRetryText: derivedRetryText ?? preservedRetryText,
        // persistId 只绑定即将落库的 error 行,不是重试依据。新事件带来非空 id
        // 时更新绑定;同一 turn 重复终态 error 常因 main dedup 不再带 persistId,
        // 缺失时保留已有绑定,避免关掉/重试后无法 dismiss 已预留的那一行。
        errorPersistId:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError
            ? null
            : typeof event.persistId === 'string' && event.persistId
                ? event.persistId
                : state.errorPersistId,
        isStreaming: false,
        activeTurnRetryText: null,
        continuationTurnClientId: null,
        queueAbortPending: false,
        streamingText: '', // MEM-4: finalizeStreamingInState intentionally keeps streamingText for
        // the 'done' path to consume — reset it explicitly on error so the
        // accumulated delta text doesn't linger in memory.
        pendingPermission: null,
        ...retainAsyncQuestions(state),
        pendingPlanReview: null,
        pendingIssueConfirm: null,
        pendingRenameSessionsConfirm: null,
        pendingGhostGrantConfirm: null,
        pendingGhostGrantConfirmQueue: [],
        pendingRemoteDesktopConfirmation: null,
        pendingRemoteDesktopConfirmationQueue: [],
        // 失败的群专线回合同样由群聊承接,终态 error 也要保留这份归属。
        lastStopWasGroupLane: (incomingMeta ?? state.lastAgentMeta)?.botGroupLane === true,
        // agent-meta: turn 异常结束也清空。
        lastAgentMeta: null,
        // 出错也是 turn 终结：清掉 isRunning，否则 RunningStatusBar 会一直停在
        // 初始 "Let's go" 文案上 shimmer 闪个不停（done 路径有同样的复位）。
        agentStatus: {
          ...state.agentStatus,
          isRunning: false,
          startedAt: null,
          ...stoppedTurnClock(state.agentStatus),
        },
      };
    }

    case 'permission_request': {
      const data = event.data as {
        sourceDescription?: string;
        requestId: string;
        toolName: string;
        input: Record<string, unknown>;
        title?: string;
        displayName?: string;
        description?: string;
        suggestions?: unknown[];
        autoReviewUnavailable?: boolean;
        autoReviewQuotaExhausted?: boolean;
        autoReviewReason?: string;
      };
      return {
        ...state,
        pendingPermission: {
          requestId: data.requestId,
          toolName: data.toolName,
          input: data.input,
          title: data.title,
          displayName: data.displayName,
          description: data.description,
          sourceDescription: data.sourceDescription,
          suggestions: data.suggestions,
          autoReviewUnavailable: data.autoReviewUnavailable === true,
          ...(data.autoReviewUnavailable === true && data.autoReviewQuotaExhausted === true ? { autoReviewQuotaExhausted: true } : {}),
          autoReviewReason: data.autoReviewReason,
          ...(state.pendingPermission?.requestId === data.requestId
            ? {
                submitting: state.pendingPermission.submitting,
                submissionFailed: state.pendingPermission.submissionFailed,
              }
            : {}),
        },
      };
    }

    case 'permission_dismissed': {
      // Main process auto-resolved the in-flight permission request (e.g. user
      // switched permissionMode mid-prompt, permission timed out, or session
      // closed). Drop the matching pending prompt so the input is no longer
      // gated and the UI cannot keep showing a stale interaction.
      const data = event.data as { requestId: string; reason?: string; decision?: unknown; withdrawalReason?: string };
      // reason==='resolved' 且带 decision:交互被某一端答了(本端乐观清 / 对端经此广播收敛)。
      // 据此把被点中的 ask/plan 卡片翻成「已回答」(与答题端、reload 后一致);其它 reason
      // (timeout / mode_changed / session_closed 等真·放弃)resolved 为 null,仍标 expired。
      const resolved =
        data.reason === 'resolved' && data.decision && typeof data.decision === 'object'
          ? (data.decision as Record<string, unknown>)
          : null;
      if (state.pendingAppPermissions?.some(p => p.requestId === data.requestId)) {
        return { ...state, pendingAppPermissions: state.pendingAppPermissions.filter(p => p.requestId !== data.requestId) };
      }
      if (state.pendingPermission?.requestId === data.requestId) {
        return { ...state, pendingPermission: null };
      }
      if (state.pendingInputHandoff?.requestId === data.requestId) {
        return { ...state, pendingInputHandoff: null };
      }
      if (state.pendingPluginSetup?.requestId === data.requestId) {
        const [nextSetup = null, ...remainingSetups] = state.pendingPluginSetupQueue;
        return {
          ...state,
          pendingPluginSetup: nextSetup,
          pendingPluginSetupQueue: remainingSetups,
          pluginSetupViewerState: 'expanded',
          pluginSetupCommandInFlight: null,
          pluginSetupCommandError: null,
        };
      }
      const queuedSetupIndex = state.pendingPluginSetupQueue.findIndex(
        (setup) => setup.requestId === data.requestId,
      );
      if (queuedSetupIndex >= 0) {
        return {
          ...state,
          pendingPluginSetupQueue: state.pendingPluginSetupQueue.filter(
            (_, index) => index !== queuedSetupIndex,
          ),
        };
      }
      if (state.pendingIssueConfirm?.requestId === data.requestId) {
        // issue 确认卡被 main 兜底关闭(超时/会话清理),ephemeral 无落库,直接清。
        return { ...state, pendingIssueConfirm: null };
      }
      if (state.pendingRenameSessionsConfirm?.requestId === data.requestId) {
        // 批量改名确认卡被 main 兜底关闭(超时/会话清理),ephemeral 无落库,直接清。
        return { ...state, pendingRenameSessionsConfirm: null };
      }
      if (state.pendingGhostGrantConfirm?.requestId === data.requestId) {
        // ghost 过户确认卡被 main 兜底关闭(超时/会话清理),ephemeral 无落库,按队列推进下一张。
        const [next = null, ...remaining] = state.pendingGhostGrantConfirmQueue;
        return {
          ...state,
          pendingGhostGrantConfirm: next,
          pendingGhostGrantConfirmQueue: remaining,
        };
      }
      if (state.pendingGhostGrantConfirmQueue.some((item) => item.requestId === data.requestId)) {
        return {
          ...state,
          pendingGhostGrantConfirmQueue: state.pendingGhostGrantConfirmQueue.filter(
            (item) => item.requestId !== data.requestId,
          ),
        };
      }
      if (state.pendingRemoteDesktopConfirmation?.requestId === data.requestId) {
        const [next = null, ...remaining] = state.pendingRemoteDesktopConfirmationQueue;
        return {
          ...state,
          pendingRemoteDesktopConfirmation: next,
          pendingRemoteDesktopConfirmationQueue: remaining,
        };
      }
      if (
        state.pendingRemoteDesktopConfirmationQueue.some(
          (confirmation) => confirmation.requestId === data.requestId,
        )
      ) {
        return {
          ...state,
          pendingRemoteDesktopConfirmationQueue:
            state.pendingRemoteDesktopConfirmationQueue.filter(
              (confirmation) => confirmation.requestId !== data.requestId,
            ),
        };
      }
      if (
        allPendingQuestions(state).some((q) => q.requestId === data.requestId) ||
        state.protectedAskUser?.pending.requestId === data.requestId ||
        state.messages.some((m) => m.role === 'ask_user' && m.askUserRequestId === data.requestId)
      ) {
        // resolved + answers → 翻成 answered 并填答案(与答题端 answerUserQuestion 同款 reply / answers,
        // 卡片据此渲染 ✓ 选项);无答案关闭只将 pending 标 expired，保留已回答记录。
        // 多窗口输家可能已经乐观写成 answered；仍要用赢家决策覆盖，不能只认 pending。
        const answers = resolved?.answers as Record<string, string> | undefined;
        const skippedKeys = normalizeAskSkippedKeys(resolved?.skippedKeys);
        const answeredBy = normalizeAskQuestionResponder(resolved?.answeredBy);
        const resolvedImages = parseAskUserImages(resolved?.images ?? resolved?.attachments);
        const dismissed = resolved?.dismissed === true;
        const hasSettledAnswerOrSkip = Boolean(
          answers &&
          !dismissed &&
          (Object.keys(answers).length > 0 || (skippedKeys?.length ?? 0) > 0 || (resolvedImages?.length ?? 0) > 0),
        );
        const withdrawalReason = data.reason === 'question_withdrawn' ? data.withdrawalReason : undefined;
        const askUserReply = hasSettledAnswerOrSkip && answers ? formatAskUserReply(answers) : '';
        const releasesProtectedAsk = data.reason === 'resolved' && !dismissed &&
          state.protectedAskUser?.pending.requestId === data.requestId;
        return {
          ...state,
          protectedAskUser: releasesProtectedAsk ? undefined : state.protectedAskUser,
          pendingAskUser:
            state.pendingAskUser?.requestId === data.requestId ? null : state.pendingAskUser,
          askUserViewerState:
            state.pendingAskUser?.requestId === data.requestId || releasesProtectedAsk ? 'expanded' : state.askUserViewerState,
          askUserDraft:
            state.pendingAskUser?.requestId === data.requestId ? null : state.askUserDraft,
          ...removePendingQuestion(state, data.requestId, data.reason === 'resolved' || data.reason === 'superseded' || data.reason === 'session_closed', withdrawalReason),
          ...(withdrawalReason && state.protectedAskUser?.pending.requestId === data.requestId ? {
            protectedAskUser: { ...state.protectedAskUser, pending: { ...state.protectedAskUser.pending, withdrawalReason } },
          } : {}),
          messages: state.messages.map((m) =>
            m.role === 'ask_user' && m.askUserRequestId === data.requestId
              ? hasSettledAnswerOrSkip && answers
                ? {
                    ...m,
                    askUserStatus: 'answered' as const,
                    askUserReply,
                    askUserAnswers: answers,
                    ...(skippedKeys?.length ? { askUserSkippedKeys: skippedKeys } : { askUserSkippedKeys: undefined }),
                    ...(answeredBy ? { askUserAnsweredBy: answeredBy } : {}),
                    ...(resolvedImages ? { askUserImages: resolvedImages } : {}),
                  }
                : m.askUserStatus === 'pending'
                  ? { ...m, askUserStatus: 'expired' as const, ...(withdrawalReason ? { askUserWithdrawalReason: withdrawalReason } : {}) }
                  : m
              : m,
          ),
        };
      }
      if (state.pendingPlanReview?.requestId === data.requestId) {
        // resolved → approve=approved / reject=revised(+ feedback,与答题端 respondToPlanReview 一致);
        // 否则(真·放弃)标 expired。
        const behavior = resolved ? (resolved.behavior === 'allow' ? 'allow' : 'deny') : null;
        // dismissed 标记 = 「取消本次审阅」(deny 但不是修订反馈), 镜像成 cancelled 而非 revised。
        const resolvedDismissed = behavior === 'deny' && resolved?.dismissed === true;
        const planReviewFeedback =
          behavior === 'deny' && !resolvedDismissed && typeof resolved?.reason === 'string'
            ? resolved.reason
            : undefined;
        return {
          ...state,
          pendingPlanReview: null,
          planViewerState: 'expanded',
          lastExpandedPlanViewerState: 'expanded',
          messages: state.messages.map((m) =>
            m.role === 'plan_review' &&
            m.planReviewRequestId === data.requestId &&
            m.planReviewStatus === 'pending'
              ? behavior
                ? {
                    ...m,
                    planReviewStatus:
                      behavior === 'allow'
                        ? ('approved' as const)
                        : resolvedDismissed
                          ? ('cancelled' as const)
                          : ('revised' as const),
                    planReviewFeedback,
                  }
                : { ...m, planReviewStatus: 'expired' as const }
              : m,
          ),
        };
      }
      return state;
    }

    case 'ask_user_question': {
      const data = event.data as {
        requestId: string;
        questions: AskUserQuestionItem[];
        delivery?: 'async';
        isBlocking?: boolean;
      };
      // Codex done reconciles pending interactions with fresh IPC objects. Keep
      // the same question's identity: AskUserQuestionPrompt restores selections
      // when questions changes, which would erase locally typed, unsubmitted text.
      // Compare fields rather than JSON object key order; changed questions must
      // still take the normal initialization path.
      const previousAsk = allPendingQuestions(state).find((q) => q.requestId === data.requestId);
      const keepAskIdentity = previousAsk?.requestId === data.requestId &&
        previousAsk.questions.length === data.questions.length &&
        previousAsk.questions.every((question, index) => {
          const next = data.questions[index];
          return question.id === next.id && question.question === next.question &&
            question.header === next.header &&
            question.multiSelect === next.multiSelect &&
            JSON.stringify(question.answerConstraints) === JSON.stringify(next.answerConstraints) &&
            (question.options?.length ?? 0) === (next.options?.length ?? 0) &&
            (question.options ?? []).every((option, optionIndex) =>
              option.label === next.options?.[optionIndex]?.label &&
              option.description === next.options?.[optionIndex]?.description &&
              option.preview === next.options?.[optionIndex]?.preview,
            );
        });
      const keepAskProgress = keepAskIdentity;
      // F1-a: ask_user 消息的落库(+ 在飞 assistant flush)已收口 main
      // (messagePersistBroadcaster.onInteractionMessage,在 setInteractionListener 里),
      // renderer 只做 UI:finalize 在飞气泡 + 用 main 下发的 persistId 建 ask_user 气泡
      // (onCreated 同 id dedup;answered 回写也命中这条 persistId 单行)。persistId 缺失
      // (异常)退回随机仅保渲染。
      const finalized = finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

      // Use first question text as display content
      const displayContent = data.questions.map((q) => q.question).join(' / ');

      // 去重:同 requestId 的 ask 气泡已存在(历史加载 / 快照重建 / live 与 onCreated 竞态)→
      // 就地翻回 pending,不 append。否则会出现重复气泡(真机实测的「多一条消息」)。
      const existingAskIdx = finalized.messages.findIndex(
        (m) => m.role === 'ask_user' && m.askUserRequestId === data.requestId,
      );
      const askMessages =
        existingAskIdx >= 0
          ? finalized.messages.map((m, i) =>
              i === existingAskIdx
                ? {
                    ...m,
                    content: displayContent,
                    isStreaming: false,
                    askUserStatus: 'pending' as const,
                    askUserReply: null,
                    askUserQuestions: data.questions,
                  }
                : m,
            )
          : [
              ...finalized.messages,
              {
                clientId,
                role: 'ask_user' as const,
                content: displayContent,
                isStreaming: false,
                askUserStatus: 'pending' as const,
                askUserRequestId: data.requestId,
                askUserReply: null,
                askUserQuestions: data.questions,
                createdAt: new Date().toISOString(),
              },
            ];

      return {
        ...finalized,
        ...upsertPendingQuestion(state, keepAskProgress ? previousAsk! : {
          requestId: data.requestId,
          questions: data.questions,
          delivery: data.delivery,
          isBlocking: data.isBlocking,
          persistId: event.persistId,
        }),
        messages: askMessages,
      };
    }

    case 'plan_review': {
      const data = event.data as {
        requestId: string;
        plan: string;
        planFilePath: string;
      };
      // Guard against malformed events (Minor #6): empty requestId or plan
      // would produce an un-resolvable pending review. Drop on the floor.
      if (!data.requestId || !data.plan) return state;
      // Host snapshots and duplicate pushes carry the original request, while
      // remote plan edits only live here. Replaying the same pending request
      // must preserve its draft and viewer state until a decision or dismissal.
      const keepPlanProgress = state.pendingPlanReview?.requestId === data.requestId;
      const pendingPlan = keepPlanProgress ? state.pendingPlanReview! : {
        requestId: data.requestId,
        plan: data.plan,
        planFilePath: data.planFilePath,
      };
      // F1-a: plan_review 消息的落库(+ 在飞 assistant flush)已收口 main
      // (onInteractionMessage),renderer 只做 UI:finalize + 用 main 下发的 persistId 建
      // plan_review 气泡(onCreated dedup;answered/feedback 回写命中这条 persistId 单行)。
      const finalized = finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

      // 去重(同 ask_user):同 requestId 的 plan_review 气泡已存在 → 就地翻回 pending,不 append。
      const existingPlanIdx = finalized.messages.findIndex(
        (m) => m.role === 'plan_review' && m.planReviewRequestId === data.requestId,
      );
      const planMessages =
        existingPlanIdx >= 0
          ? finalized.messages.map((m, i) =>
              i === existingPlanIdx
                ? {
                    ...m,
                    isStreaming: false,
                    planReviewStatus: 'pending' as const,
                    planReviewPlan: pendingPlan.plan,
                    planReviewFilePath: pendingPlan.planFilePath,
                    planReviewFeedback: undefined,
                  }
                : m,
            )
          : [
              ...finalized.messages,
              {
                clientId,
                role: 'plan_review' as const,
                // content is a display-only string (mirrors ask_user's pattern).
                // The Markdown source of truth lives in planReviewPlan — keep
                // content empty so we don't accidentally drift from it.
                content: '',
                isStreaming: false,
                planReviewStatus: 'pending' as const,
                planReviewRequestId: data.requestId,
                planReviewPlan: pendingPlan.plan,
                planReviewFilePath: pendingPlan.planFilePath,
                createdAt: new Date().toISOString(),
              },
            ];

      return {
        ...finalized,
        pendingPlanReview: pendingPlan,
        // Default to expanded + remember as the restore target for minimized
        planViewerState: keepPlanProgress ? state.planViewerState : 'expanded',
        lastExpandedPlanViewerState: keepPlanProgress ? state.lastExpandedPlanViewerState : 'expanded',
        messages: planMessages,
      };
    }

    case 'compact_boundary': {
      // F-COMPACT-1: SDK auto-compacted the conversation. Insert a local-only
      // divider message so the user understands why old context "vanished".
      // Not persisted — on session reload the SDK will replay history with
      // the boundary embedded in transcript-loaded messages, so we'd risk
      // double-rendering if we wrote this row to DB.
      const data = event.data as {
        boundaryId?: string;
        trigger: 'manual' | 'auto';
        preTokens: number;
        postTokens: number;
        durationMs: number;
      };
      const boundaryId =
        typeof data.boundaryId === 'string' && data.boundaryId ? data.boundaryId : undefined;
      const clientId = boundaryId ? `compact:${boundaryId}` : crypto.randomUUID();
      // History replay and the live stream can deliver the same SDK boundary.
      // Deduplicate before finalizing anything so a replay cannot end the new
      // work segment that started after the original boundary.
      if (boundaryId && state.messages.some((message) => message.clientId === clientId)) {
        return state;
      }
      // Background compact belongs to the previous idle cycle. Finalizing here
      // would seal a product turn that started after compaction_start.
      const nextState =
        event.turnScope === 'background' ? state : finalizeStreamingInState(state);
      return {
        ...nextState,
        messages: [
          ...nextState.messages,
          {
            clientId,
            role: 'assistant' as const,
            content: '',
            isStreaming: false,
            systemCardType: 'compact',
            systemCardData: data as unknown as Record<string, unknown>,
            createdAt: new Date().toISOString(),
          },
        ],
      };
    }

    default:
      return state;
  }
}

function finalizeStreamingInState(state: SessionChatState): SessionChatState {
  const id = state.streamingClientId;
  if (!id) return state;
  return {
    ...state,
    messages: state.messages.map((m) => (m.clientId === id ? { ...m, isStreaming: false } : m)),
    streamingClientId: null,
    // Keep streamingText until caller (e.g. 'done') has consumed it
  };
}

/**
 * Bug-B 兜底护栏:main 端 session 进入 status='closed' 时,renderer 强制清掉
 * isRunning / startedAt / streamingClientId 以及所有 isStreaming 标记,防止 UI
 * 永久卡 "Generating..."。
 *
 * 触发场景(一句话):**任何**让 main 端 session.close() 跑完 setStatus('closed')
 * 的路径 — 用户主动 close / rehydrate / disableOrca / Maker.shutdown / 未知隐藏
 * 路径 — 只要 `done` 事件因为时序 race 没在 close 之前送达 renderer, 之前
 * 的实现就会让 `agentStatus.isRunning=true` 永久留着。这条护栏不依赖 `done`,
 * 只依赖 status_changed: closed, 因此一定能把卡死的 UI 拉回来。
 *
 * 不动 messages 内容, 只翻状态 flag。pending interaction 一并标过期(session
 * 都关了, 这些回应永远不会再来, 留着就 ghost 锁 UI)。
 */
function forceFinalizeOnSessionClosed(state: SessionChatState): SessionChatState {
  // session closed = 事件流已断,running 后台任务全部收口(scope='all')。
  // 只算一次,guard 与下方 return 共用(finalizeStreamingInState 不动 taskUpdates)。
  const stoppedTasks = stopRunningAgentTasks(state.taskUpdates, 'all');
  // 已经不在跑 + 没有 pending 也没有 streaming → no-op, 不要无谓地新建对象触发订阅
  if (
    !state.pendingAppPermissions?.length &&
    !state.agentStatus.isRunning &&
    !state.agentStatus.startedAt &&
    !state.streamingClientId &&
    !state.isStreaming &&
    !state.pendingPermission &&
    !state.pendingAskUser &&
    !state.pendingPluginSetup &&
    state.pendingPluginSetupQueue.length === 0 &&
    !state.pendingPlanReview &&
    !state.pendingIssueConfirm &&
    !state.pendingRenameSessionsConfirm &&
    !state.pendingGhostGrantConfirm &&
    state.pendingGhostGrantConfirmQueue.length === 0 &&
    !state.pendingRemoteDesktopConfirmation &&
    state.pendingRemoteDesktopConfirmationQueue.length === 0 &&
    !state.messages.some((m) => m.isStreaming) &&
    !state.queueAbortPending &&
    state.steeringQueueClientIds.length === 0 &&
    state.continuationInFlightClientId === null &&
    state.continuationTurnClientId === null &&
    state.pendingTaskWake === 0 &&
    !state.messages.some(
      (message) =>
        message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID ||
        message.clientId === AUTO_RESUME_PENDING_CLIENT_ID,
    ) &&
    state.inputRecovery === null &&
    !state.pendingQueue.some((item) => item.autoResume === true) &&
    stoppedTasks === state.taskUpdates
  ) {
    return state;
  }
  const finalized = finalizeStreamingInState(state);
  // status=closed is also the cancellation signal for an in-flight steer that
  // lost the race with close/clear. If the late IPC reject is later classified
  // as NO_ACTIVE_TURN, the missing marker tells the catch path not to fallback
  // into a fresh normal turn.
  const steeringIds = new Set(finalized.steeringQueueClientIds);
  const cleared = removeResumePendingCards(
    finalized.messages.map((m) => {
      let next = m;
      if (m.isStreaming) next = { ...next, isStreaming: false };
      if (m.role === 'ask_user' && m.askUserStatus === 'pending') {
        next = { ...next, askUserStatus: 'expired' as const };
      }
      if (m.role === 'plan_review' && m.planReviewStatus === 'pending') {
        next = { ...next, planReviewStatus: 'expired' as const };
      }
      return next;
    }),
  ).filter((m) => !steeringIds.has(m.clientId));
  return {
    ...finalized,
    messages: cleared,
    streamingText: '',
    isStreaming: false,
    recoverableError: null,
    reconnectHandoff: undefined,
    toolLoop: null,
    outputLimit: null,
    activeTurnRetryText: null,
    errorRetryText: null,
    errorPersistId: null,
    inputRecovery: null,
    // A successful owner commit closes the outgoing session. Automatic
    // continuation entries belong to that owner and must not survive the
    // boundary; user queued input remains available for the next owner.
    pendingQueue: finalized.pendingQueue.filter((item) => item.autoResume !== true),
    pendingPermission: null,
    pendingAppPermissions: [],
    pendingAskUser: null,
    pendingAskUserQueue: [],
    askUserDrafts: {},
    pendingPluginSetup: null,
    pendingPluginSetupQueue: [],
    pluginSetupViewerState: 'expanded',
    pluginSetupCommandInFlight: null,
    pluginSetupCommandError: null,
    askUserViewerState: 'expanded',
    askUserDraft: null,
    pendingPlanReview: null,
    pendingIssueConfirm: null,
    pendingInputHandoff: null,
    pendingRenameSessionsConfirm: null,
    pendingGhostGrantConfirm: null,
    pendingGhostGrantConfirmQueue: [],
    pendingRemoteDesktopConfirmation: null,
    pendingRemoteDesktopConfirmationQueue: [],
    queueAbortPending: false,
    steeringQueueClientIds: [],
    continuationInFlightClientId: null,
    continuationTurnClientId: null,
    continuationInFlightProjectionCapability: 'unknown',
    // session 都关了,后台任务事件流已断:running 残留任务标 stopped、唤醒桥接
    // 清零,否则 running 快照(折算了后台任务)会让 spinner 永久转下去。
    taskUpdates: stoppedTasks,
    pendingTaskWake: 0,
    pendingTaskWakeDuringTurn: 0,
    pendingTaskWakeStarted: false,
    pendingTaskWakeArmedAt: null,
    pendingTaskWakeGen: state.pendingTaskWakeGen,
    turnStoppedByUser: false,
    agentStatus: {
      ...finalized.agentStatus,
      isRunning: false,
      startedAt: null,
      ...stoppedTurnClock(finalized.agentStatus),
    },
  };
}

/**
 * Start clock for a turn that is only now beginning.
 * `Date.now()` can land on the previous turn's stamp. Alert ids are built from
 * this number, so an equal stamp would make the next failure look like one that
 * was already notified.
 */
function freshTurnStartedAt(status: AgentStatus, now = Date.now()): number {
  return status.lastStartedAt != null && now <= status.lastStartedAt
    ? status.lastStartedAt + 1
    : now;
}

/**
 * `lastStartedAt` is the start clock of the turn that is current, not of the
 * turn that happened to run most recently. A turn that is already running keeps
 * its own clock (a late frame must not mint a second one). A turn that is only
 * now starting gets a fresh clock: carrying the previous turn's value forward
 * makes the next failure look like a repeat of the last one, and the desktop
 * alert ledger then swallows it.
 */
function turnClockForRunning(
  status: AgentStatus,
  now = Date.now(),
): { startedAt: number; lastStartedAt: number } {
  const startedAt = status.startedAt ?? freshTurnStartedAt(status, now);
  const lastStartedAt = status.startedAt != null
    ? (status.lastStartedAt ?? status.startedAt)
    : startedAt;
  return { startedAt, lastStartedAt };
}

/** The turn stopped. Keep its start clock so a following alert can still name it. */
function stoppedTurnClock(
  status: AgentStatus,
): { lastStartedAt: number | null | undefined } {
  return { lastStartedAt: status.startedAt ?? status.lastStartedAt ?? null };
}

function mergeLiveGenerationStatus(
  isTurnStart: boolean,
  update: CCAgentStatusUpdate,
  previous: AgentStatus,
): Pick<
  AgentStatus,
  'outputTokens' | 'generationDurationMs' | 'generationActive' | 'generationReliable' | 'tokenSpeed'
> {
  // Speed belongs to the turn that produced it: a new turn drops the old value,
  // frames without the field keep the latest one (including the final average).
  // An unreliable frame without it means the host withdrew the speed (suspend).
  const tokenSpeed = receiveTokenSpeedSnapshot(update.tokenSpeed, isTurnStart ? undefined : previous.tokenSpeed)
    ?? (isTurnStart || update.generationReliable === false ? undefined : previous.tokenSpeed);
  // Turn start drops leftover metrics from the previous turn, then keeps any
  // live fields carried by this same status. A reconnect-shaped first event
  // (isRunning false→true with output / duration already present) must not
  // zero the values that just arrived.
  const baseline = isTurnStart
    ? {
        outputTokens: 0,
        generationDurationMs: 0,
        generationActive: false,
        generationReliable: true,
      }
    : previous;
  const hasLiveFields =
    typeof update.outputTokens === 'number' ||
    typeof update.generationDurationMs === 'number' ||
    typeof update.generationActive === 'boolean' ||
    typeof update.generationReliable === 'boolean';
  if (!hasLiveFields) {
    return {
      outputTokens: baseline.outputTokens,
      generationDurationMs: baseline.generationDurationMs,
      generationActive: update.isRunning ? baseline.generationActive : false,
      generationReliable: baseline.generationReliable,
      tokenSpeed,
    };
  }
  const merged = {
    outputTokens:
      typeof update.outputTokens === 'number' ? update.outputTokens : baseline.outputTokens,
    generationDurationMs:
      typeof update.generationDurationMs === 'number'
        ? update.generationDurationMs
        : baseline.generationDurationMs,
    generationActive:
      typeof update.generationActive === 'boolean'
        ? update.generationActive
        : baseline.generationActive,
    generationReliable:
      typeof update.generationReliable === 'boolean'
        ? update.generationReliable
        : baseline.generationReliable,
    tokenSpeed,
  };
  if (!update.isRunning) {
    return { ...merged, generationActive: false };
  }
  return merged;
}

/** Idle compact / late background status may refresh copy and context tokens without flipping the product turn. */
function applyBackgroundStatus(
  state: SessionChatState,
  data: Record<string, unknown>,
): SessionChatState {
  const rawStatus = typeof data.status === 'string' ? data.status.trim() : '';
  // A late idle-compact Done must not paint the product turn as finished.
  const status =
    !rawStatus || (rawStatus === 'Done' && state.agentStatus.isRunning)
      ? state.agentStatus.status
      : rawStatus;
  let contextTokens = state.agentStatus.contextTokens;
  let contextWindow = state.agentStatus.contextWindow;
  let contextWindowFromRuntime = state.agentStatus.contextWindowFromRuntime;
  if (
    typeof data.contextWindow === 'number' &&
    data.contextWindow > 0 &&
    typeof data.contextTokens === 'number' &&
    data.contextTokens >= 0
  ) {
    contextTokens = data.contextTokens;
    contextWindow = data.contextWindow;
    contextWindowFromRuntime = true;
  }
  return {
    ...state,
    agentStatus: {
      ...state.agentStatus,
      status,
      contextTokens,
      contextWindow,
      contextWindowFromRuntime,
    },
  };
}

function handleStatusUpdate(
  state: SessionChatState,
  update: CCAgentStatusUpdate,
): SessionChatState {
  if (isTurnContinuationBoundaryEvent(update) && update.isRunning === false) {
    // The paired status(false) is only an SDK segment boundary. Keep the
    // product turn running until its unclaimed terminal tail arrives.
    return state;
  }
  const startedAt = update.isRunning
    ? (state.agentStatus.startedAt ?? freshTurnStartedAt(state.agentStatus))
    : null;
  // A new product turn (not running → running) gets its own start clock. Keeping
  // the previous turn's clock here made the next failure share that turn's alert
  // id, so the desktop ledger treated it as a duplicate and dropped it. Once this
  // turn is running, later frames reuse the clock already stamped on it; when it
  // stops, the clock stays so a following needs-reply or error can still name it.
  const lastStartedAt = update.isRunning
    ? (state.agentStatus.startedAt != null
      ? (state.agentStatus.lastStartedAt ?? state.agentStatus.startedAt)
      : startedAt)
    : (state.agentStatus.startedAt ?? state.agentStatus.lastStartedAt ?? null);

  // skipTurnReset: side-channel running 信号 (mivo MJ 按钮等不走 LLM 的后台任务)。
  // 只翻 isRunning + 接收新的 status 文案("Mivo …"), 不当 turn 起止处理 —
  // 不重置 tokenUsage / costUsd, 也不接受 update 里的 0 占位 token 值, 全部
  // 保留 state 现有值, 避免把上一轮真实的 cost / context 数字打回零。
  // sideTaskRunning 标记让 RunningStatusBar 把 token 计数行隐藏掉 (mivo 不
  // 消耗 token, 显示上一轮残留数字会误导用户)。
  if (update.skipTurnReset) {
    return {
      ...state,
      // side-task 结束标记: 见 lastStopWasSideTask 文档。启动时复位, 结束时置位。
      lastStopWasSideTask: update.isRunning ? state.lastStopWasSideTask : true,
      agentStatus: {
        ...state.agentStatus,
        status: update.status || state.agentStatus.status,
        isRunning: update.isRunning,
        startedAt,
        lastStartedAt,
        sideTaskRunning: update.isRunning,
      },
      isStreaming: update.isRunning
        ? true
        : !update.isRunning && state.isStreaming
          ? false
          : state.isStreaming,
    };
  }

  // Completion and mid-turn compaction carry authoritative context snapshots.
  // Startup and generation statuses can keep reporting unknown zero until
  // message_end; only a confirmed snapshot may clear the last known value.
  const isTurnComplete = !update.isRunning && update.status === 'Done';
  // Detect new turn start: isRunning flips from false → true.
  const isTurnStart = update.isRunning && !state.agentStatus.isRunning;

  // On turn start, reset per-turn metrics to 0 so the status bar
  // doesn't briefly flash the previous turn's values.
  const tu = isTurnStart
    ? 0
    : isTurnComplete || (update.tokenUsage && update.tokenUsage > 0)
      ? update.tokenUsage
      : state.agentStatus.tokenUsage;
  const hasContextSnapshot =
    typeof update.contextWindow === 'number' &&
    Number.isFinite(update.contextWindow) &&
    update.contextWindow > 0 &&
    typeof update.contextTokens === 'number' &&
    Number.isFinite(update.contextTokens) &&
    update.contextTokens >= 0;
  const ct =
    ((isTurnComplete || update.contextSnapshotAuthoritative === true) && hasContextSnapshot)
      || (update.contextTokens && update.contextTokens > 0)
      ? update.contextTokens
      : state.agentStatus.contextTokens;
  const cw =
    (isTurnComplete && hasContextSnapshot) || (update.contextWindow && update.contextWindow > 0)
      ? update.contextWindow
      : state.agentStatus.contextWindow;
  const cu = isTurnStart
    ? 0
    : update.costUsd != null && update.costUsd > 0
      ? update.costUsd
      : state.agentStatus.costUsd;

  // Runtime status carries context usage without waiting for the turn to finish.

  return {
    ...state,
    // 真实 turn 的起/止都把 side-task 标记复位(它只描述「最近一次 stop」)。
    lastStopWasSideTask: false,
    lastGroupTaskReply: update.isRunning ? undefined : state.lastGroupTaskReply,
    lastStopWasPrivateReply: update.isRunning ? false : state.lastStopWasPrivateReply,
    lastStopWasIm: update.isRunning ? false : state.lastStopWasIm,
    lastStopWasGroupLane: update.isRunning ? false : state.lastStopWasGroupLane,
    lastStopWasSilentCompletion: update.isRunning ? false : state.lastStopWasSilentCompletion,
    // 唤醒桥接:仅在 wake turn 真正启动(isRunning:true)时消费一个计数,或 wake turn
    // 失败时消费——后者表现为 Done + !isRunning 且主 turn 已经结束
    // (state.agentStatus.isRunning 已为 false),此时 isTurnStart 永远不会
    // 变 true,若不清除 pendingTaskWake 会永久撑住 running 快照。
    // 多任务并发时只消费一个计数(Math.max(0, count - 1)),剩余桥接留给后续 turn。
    // 主 turn Done(isTurnComplete)时若桥接是在主 turn 仍 running 时置位的
    // (pendingTaskWakeDuringTurn),不清除:桥接必须跨过主 turn 自己的 Done 继续
    // 存活,直到 wake turn 启动或失败。仅靠 agentStatus.isRunning 判断会把「主轮
    // Done 前 SDK 先推了 isRunning=false 的中间 status」误判成 wake 失败。
    // pendingTaskWakeStarted:isTurnStart 已消费桥接时置 true,防止 Done 分支
    // 因 SDK 中间 isRunning=false 而重复消费下一个任务的桥接计数。
    pendingTaskWake: isTurnStart ? Math.max(0, state.pendingTaskWake - 1) : isTurnComplete && state.pendingTaskWake > 0 && !state.agentStatus.isRunning && state.pendingTaskWakeDuringTurn === 0 && !state.pendingTaskWakeStarted
        ? Math.max(0, state.pendingTaskWake - 1) :
      state.pendingTaskWake,
    // 跨主 turn 标记:主 turn 自己的 Done 越过(标记仍为 true 时到达的首个 Done)后,
    // 标记使命已尽、立即退休。否则 wake turn 失败(从未 isRunning:true、无 isTurnStart)
    // 时,终态 Done 会因 !pendingTaskWakeDuringTurn 恒为 false 而永远无法清除
    // pendingTaskWake,会话永久卡在 running/Stop 态。退休只清标记、不清桥接:
    // 桥接(pendingTaskWake)仍存活,直到 wake turn 真正启动或失败。
    pendingTaskWakeDuringTurn: isTurnStart ? 0 : isTurnComplete && state.pendingTaskWakeDuringTurn > 0
        ? 0 :
      state.pendingTaskWakeDuringTurn,
    // isTurnStart 已消费标记:isTurnStart 且 pendingTaskWake > 0 时置 true(本轮
    // 桥接已消费),isTurnComplete 时复位。防止 SDK 中间推送 isRunning=false 后,
    // Done 分支再消费下一个任务的桥接(多任务并发场景)。
    pendingTaskWakeStarted: isTurnStart && state.pendingTaskWake > 0 ? true :
      isTurnComplete ? false :
      state.pendingTaskWakeStarted,
    turnStoppedByUser: isTurnStart ? false : state.turnStoppedByUser,
    agentStatus: {
      status: update.status,
      tokenUsage: tu,
      costUsd: cu,
      contextTokens: ct,
      contextWindow: cw,
      contextWindowFromRuntime: hasContextSnapshot || state.agentStatus.contextWindowFromRuntime,
      isRunning: update.isRunning,
      ...(update.isRunning && update.manualCompact === true ? { manualCompact: true } : {}),
      startedAt,
      lastStartedAt,
      ...mergeLiveGenerationStatus(isTurnStart, update, state.agentStatus),
    },
    activeTurnRetryText: isTurnComplete ? null : state.activeTurnRetryText,
    continuationTurnClientId: update.isRunning ? state.continuationTurnClientId : null,
    // 新 turn 真正启动(isRunning false→true)时清掉上一轮残留的终态 error:
    // coordinator 路径的 send 经 projection error:null 清横幅,但 direct send
    // (scheduler / send-to-session / goal 等不走 coordinator 的路径)不发
    // projection —— 残留 error 会让 useSessionRunningStatus 在本轮
    // running→stopped 时经 hasSessionTerminalError fallback 读到旧值,把成功
    // 的后台 turn 误报成「执行失败」通知(bot review P2)。skipTurnReset 的
    // side-channel running 信号已在上方早退,不会误清。
    error: isTurnStart ? null : state.error,
    usageLimitRecovery: isTurnStart ? null : state.usageLimitRecovery,
    errorReason: isTurnStart ? null : state.errorReason,
    reconnectHandoff: isTurnStart ? undefined : state.reconnectHandoff,
    toolLoop: isTurnStart ? null : state.toolLoop,
    outputLimit: isTurnStart ? null : state.outputLimit,
    errorRetryText: isTurnStart || (isTurnComplete && !state.error) ? null : state.errorRetryText,
    errorPersistId: isTurnStart ? null : state.errorPersistId,
    recoverableError: isTurnComplete ? null : state.recoverableError,
    isStreaming: update.isRunning
      ? true
      : !update.isRunning && state.isStreaming
        ? false
        : state.isStreaming,
  };
}

// ---------------------------------------------------------------------------
// Global IPC listener — installed exactly once (F-PSI-4)
// ---------------------------------------------------------------------------

let globalListenersInitialized = false;

/**
 * Collected unsubscribe functions — populated by initGlobalListeners,
 * drained by __teardownGlobalListeners (tests / HMR).
 */
const ipcUnsubscribers: Array<() => void> = [];

const TEXT_DELTA_BATCH_INTERVAL_MS = 16;
// 多个后台 session 同时流式补文本时，单 tick 限流避免同步 store 提交挤占前台交互。
const TEXT_DELTA_MAX_SESSIONS_PER_FLUSH_TICK = 8;

type MakerEventPayload = {
  sessionId?: string;
  event?: {
    type: string;
    data: unknown;
    source?: 'claude-code' | 'codex' | 'pi';
    agentMeta?: Record<string, unknown>;
    turnContinuationId?: number;
    turnScope?: 'turn' | 'background';
    turnOrigin?: CCAgentStreamEvent['turnOrigin'];
  };
  persistId?: string;
  resolvedContent?: string;
} | null;

/** Metadata carried beside a live main → renderer or device-link push. */
type LiveIngressContext = {
  ownerStamp?: unknown;
  remoteDeviceId?: string;
  ownerStampPresent?: boolean;
  sourceEpoch?: number;
};

function isCurrentLiveIngress(context?: LiveIngressContext): boolean {
  if (!context) return true;
  const hasStamp = context.ownerStampPresent ?? context.ownerStamp !== undefined;
  if (!context.remoteDeviceId) {
    // Older preload builds did not expose Electron's third IPC argument. Keep
    // their local event stream compatible; stamped frames are fail-closed.
    return !hasStamp || isDataOwnerPushStampCurrent(context.ownerStamp);
  }

  return isRemoteDataOwnerPushCurrent(context.remoteDeviceId, context.ownerStamp, hasStamp, context.sourceEpoch);
}

function isCurrentLocalLiveIngress(ownerStamp: unknown): boolean {
  return isCurrentLiveIngress({
    ownerStamp,
    ownerStampPresent: ownerStamp !== undefined,
  });
}

function sameLiveIngressScope(a: LiveIngressContext, b: LiveIngressContext): boolean {
  if (a.remoteDeviceId !== b.remoteDeviceId) return false;
  if (a.sourceEpoch !== b.sourceEpoch) return false;
  const aStamp = isDataOwnerPushStamp(a.ownerStamp) ? a.ownerStamp : null;
  const bStamp = isDataOwnerPushStamp(b.ownerStamp) ? b.ownerStamp : null;
  if (aStamp === null || bStamp === null) return aStamp === bStamp;
  return (
    aStamp.dataOwnerId === bStamp.dataOwnerId && aStamp.ownerGeneration === bStamp.ownerGeneration
  );
}

type PendingTextDeltaBatch = {
  text: string;
  dataOwner: DataOwnerGeneration;
  ingress: LiveIngressContext;
  source?: 'claude-code' | 'codex' | 'pi';
  persistId?: string;
  agentMeta?: Record<string, unknown>;
};

type PendingThinkingDeltaBatch = {
  blockId: string;
  text: string;
  dataOwner: DataOwnerGeneration;
  ingress: LiveIngressContext;
  source?: 'claude-code' | 'codex' | 'pi';
  persistId?: string;
  agentMeta?: Record<string, unknown>;
  turnContinuationId?: number;
  turnScope?: 'turn' | 'background';
  turnOrigin?: CCAgentStreamEvent['turnOrigin'];
};

const pendingTextDeltaBatches = new Map<string, PendingTextDeltaBatch>();
const pendingThinkingDeltaBatches = new Map<string, PendingThinkingDeltaBatch>();
let textDeltaFlushTimer: ReturnType<typeof setTimeout> | null = null;

// ── 后台任务对账定时器(活动熄灭触发的 stale running 自愈)────────────────
// 触发沿:onSessionBackgroundActivityChanged 的 active:false(CC 子进程停止调
// 模型 —— 正是终态事件若丢失、stale running 开始显形的时刻)。延迟给正常终态
// 事件 / wake turn 落地留窗口,到点后拉一次快照走 seed+对账;每会话至多一个
// 待执行定时器(防抖),active:true 到达即取消。只在翻转沿触发,不轮询。
const BACKGROUND_TASK_RECONCILE_DELAY_MS = 3000;

/**
 * 唤醒桥接对账收口的最小年龄:距最近一次桥接置位不足此时长时一律不收口
 * (改为重新调度下一轮对账)。正常 wake 空窗是毫秒~秒级,10s 给慢机 / 高负载
 * 下的合法 wake turn 留足启动余量;真泄漏(误投 / 重放,永远无 wake 跟进)
 * 只是晚 ~10s 熄灭,仍远好于修复前的永久转圈。
 */
const WAKE_BRIDGE_RECONCILE_MIN_AGE_MS = 10_000;
const backgroundTaskReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
const backgroundTaskReconcileEpoch = new Map<string, number>();

// A remote `messages:created` push can be lost while the controlled session
// keeps streaming.  Keep a small, per-session repair debounce so any later
// remote event can heal the missing durable row without turning the live
// stream into a polling loop.
//
// The same pushes also invalidate the history view, which re-reads the page
// ~500 ms later. The repair therefore records when the LAST push of its window
// arrived and only reads when no successful latest-page read started after that
// moment: a read issued after the notice already shows whatever the push
// announced, so a second page read 1 s later, plus its interaction snapshot, buys
// nothing. A turn that emits a notice every 500 ms previously cost two full page
// reads and one interaction read per notice on the host. A read that failed does
// not certify anything; the repair then reads again.
const REMOTE_MESSAGE_REPAIR_DELAY_MS = 1_500;
const remoteMessageRepairTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; noticedAt: number }>();

function cancelRemoteMessageRepair(sessionId: string): void {
  const pending = remoteMessageRepairTimers.get(sessionId);
  if (!pending) return;
  clearTimeout(pending.timer);
  remoteMessageRepairTimers.delete(sessionId);
}

function clearAllRemoteMessageRepairTimers(): void {
  for (const repair of remoteMessageRepairTimers.values()) clearTimeout(repair.timer);
  remoteMessageRepairTimers.clear();
}

function scheduleRemoteMessageRepair(sessionId: string): void {
  if (!sessionId) return;
  if (!_activeViewSessions.has(sessionId)) {
    const view = getRemoteHistoryView(sessionId);
    if (view && !view.isActive()) return;
    const state = sessions.get(sessionId);
    if (
      !view &&
      _isBackgroundOnlySession(sessionId) &&
      !state?.historyLoaded &&
      !_historyFetchInFlight.has(sessionId)
    ) {
      return;
    }
  }
  const pending = remoteMessageRepairTimers.get(sessionId);
  if (pending) {
    // Debounce stays anchored to the first push, but a later push in the window
    // must also be covered by the read that lets the repair skip.
    pending.noticedAt = Date.now();
    return;
  }
  const entry: { timer: ReturnType<typeof setTimeout>; noticedAt: number } = {
    noticedAt: Date.now(),
    timer: setTimeout(() => {
      remoteMessageRepairTimers.delete(sessionId);
      void reconcileRemoteMessages(sessionId, { repair: true, coveredSince: entry.noticedAt }).catch(() => undefined);
    }, REMOTE_MESSAGE_REPAIR_DELAY_MS),
  };
  remoteMessageRepairTimers.set(sessionId, entry);
}

function invalidateBackgroundTaskReconcile(sessionId: string): number {
  const next = (backgroundTaskReconcileEpoch.get(sessionId) ?? 0) + 1;
  backgroundTaskReconcileEpoch.set(sessionId, next);
  return next;
}

/**
 * A local_bash task may outlive the first active:false snapshot. Allow one
 * bounded follow-up snapshot so a later missing terminal event can still be
 * reconciled, without turning this lifecycle hook into polling.
 */
const backgroundTaskStaleRetrySessions = new Set<string>();

function cancelBackgroundTaskReconcile(sessionId: string): void {
  const timer = backgroundTaskReconcileTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    backgroundTaskReconcileTimers.delete(sessionId);
  }
}

function scheduleBackgroundTaskReconcile(sessionId: string): void {
  cancelBackgroundTaskReconcile(sessionId);
  const reconcileEpochAtSchedule = backgroundTaskReconcileEpoch.get(sessionId) ?? 0;
  backgroundTaskReconcileTimers.set(
    sessionId,
    setTimeout(() => {
      backgroundTaskReconcileTimers.delete(sessionId);
      if ((backgroundTaskReconcileEpoch.get(sessionId) ?? 0) !== reconcileEpochAtSchedule) return;
      // 触发沿复查远程归属(粘滞版):调度沿已筛过,但 3s 窗口内会话可能被识别
      // 为远程(启动期 registry 迟到水合等)。误放行的代价是拿本机空快照把镜像
      // 里真实在跑的任务错误收口,必须再拦一次。
      if (isRemoteSessionSticky(sessionId)) return;
      // 候选集在发起请求前捕获(时序论证见 reconcileStaleRunningTasks);此刻
      // 已无 running 条目则无账可对,不发无谓 IPC。定时器只在 store 对象初始化
      // 之后才可能到点,前向引用 makerChatStore 安全。
      const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(sessionId);
      // 桥接泄漏时 taskUpdates 里往往已无 running 条目(迟到终态本身就是 completed),
      // 只看 running 候选会把桥接对账挡在门外 —— pendingTaskWake > 0 时同样放行。
      // 桥接代际在请求发起前捕获(计数 + 置位代次):收口只在「响应落地时计数与
      // 代际完全一致且代次未变」时发生 —— 请求在飞窗口内新置位的桥接绝不被旧快照
      // 清除,代次单调另挡 ABA 碰撞(bot review:旧快照不得清新桥接 / P1 ABA)。
      const capturedWakeBridge = makerChatStore.capturePendingWakeBridge(sessionId);
      if (staleRunningCandidates.size === 0 && capturedWakeBridge.count === 0) return;
      const api = window.electronAPI?.maker;
      if (!api?.listSessionBackgroundTasks) return;
      void api
        .listSessionBackgroundTasks(sessionId)
        .then(({ tasks, pendingContinuations }) => {
          if (!Array.isArray(tasks)) return;
          // active:true / a new lifecycle edge / purge invalidates the request
          // even if the transport response itself arrives successfully.
          if (
            (backgroundTaskReconcileEpoch.get(sessionId) ?? 0) !== reconcileEpochAtSchedule
          ) {
            return;
          }
          // 响应落地前再复查一次:请求在飞期间远程注册表才完成会话水合的话,
          // 本机「查无此会话」的空表不可用于收口镜像任务。
          if (isRemoteSessionSticky(sessionId)) return;
          makerChatStore.seedBackgroundTaskSnapshots(sessionId, tasks, {
            staleRunningCandidates,
            reconcileWakeBridge: capturedWakeBridge,
            // main 权威的「任务已终态、wake turn 尚未启动或仍在跑」continuation
            // 计数。旧 main(字段缺失)按「信号不可用」处理 —— 不收口,只重试,
            // 绝不退化回「拿空任务表当无后续」的旧判据。
            authorityPendingContinuations:
              typeof pendingContinuations === 'number' ? pendingContinuations : null,
          });

          // A task that is still present in this first snapshot may finish
          // after the activity edge and lose its terminal event. Take exactly
          // one bounded follow-up snapshot; the next response either sees the
          // task again (and leaves it alone) or proves it stale and stops it.
          const candidateStillAlive = tasks.some(
            (task) =>
              (typeof task.taskId === 'string' && staleRunningCandidates.has(task.taskId)) ||
              (typeof task.toolUseId === 'string' && staleRunningCandidates.has(task.toolUseId)),
          );
          const hasRetriedStaleCandidates = backgroundTaskStaleRetrySessions.has(sessionId);
          if (candidateStillAlive && !hasRetriedStaleCandidates) {
            backgroundTaskStaleRetrySessions.add(sessionId);
            scheduleBackgroundTaskReconcile(sessionId);
          } else {
            // The bounded retry window is complete, whether the task was
            // stopped or remained alive. Do not retain session IDs forever.
            backgroundTaskStaleRetrySessions.delete(sessionId);
          }
        })
        .catch(() => {
          // 静默:与其余快照拉取失败同口径(失败不对账,下次翻转沿 / 挂载重试)。
        });
    }, BACKGROUND_TASK_RECONCILE_DELAY_MS),
  );
}

/**
 * Defensive wrapper: contextBridge proxies may not preserve the return type.
 * Ensures we always get a callable unsubscribe function and pushes it onto
 * the teardown list.
 */
function bindIpc(
  subscribe: unknown,
  handler: (data: unknown, ownerStamp?: unknown) => void,
  label: string,
): void {
  if (typeof subscribe !== 'function') {
    log.warn(`${label}: subscribe is not available; teardown will no-op`);
    ipcUnsubscribers.push(() => {});
    return;
  }
  const result = (subscribe as (cb: (data: unknown, ownerStamp?: unknown) => void) => unknown)(
    handler,
  );
  if (typeof result === 'function') {
    ipcUnsubscribers.push(result as () => void);
  } else {
    log.warn(`${label}: unsubscribe not returned; teardown will no-op`);
    ipcUnsubscribers.push(() => {});
  }
}

/** Optional window capabilities have nothing to subscribe or tear down when absent. */
function bindOptionalIpc(
  subscribe: unknown,
  receiver: unknown,
  handler: (data: unknown, ownerStamp?: unknown) => void,
  label: string,
): void {
  if (typeof subscribe !== 'function') return;
  // Keep the bridge method's receiver and let bindIpc diagnose broken returns.
  bindIpc((cb: typeof handler) => subscribe.call(receiver, cb), handler, label);
}

function isTextDeltaEvent(event: NonNullable<MakerEventPayload>['event']): boolean {
  return isRemoteTextDelta(event);
}

function isThinkingDeltaEvent(event: NonNullable<MakerEventPayload>['event']): boolean {
  if (!event || event.type !== 'thinking') return false;
  const data = event.data as { stage?: unknown; blockId?: unknown; text?: unknown } | null;
  return (
    !!data &&
    typeof data === 'object' &&
    data.stage === 'delta' &&
    typeof data.blockId === 'string' &&
    data.blockId.length > 0 &&
    typeof data.text === 'string'
  );
}

function isHighFrequencyStreamEvent(event: NonNullable<MakerEventPayload>['event']): boolean {
  return (
    !!event &&
    (event.type === 'tool_use' ||
      event.type === 'tool_result' ||
      event.type === 'tool_result_full' ||
      event.type === 'thinking')
  );
}

function dispatchStreamEventPayload(
  sessionId: string,
  event: NonNullable<MakerEventPayload>['event'],
  persistId?: string,
  resolvedContent?: string,
  deferNotification = false,
): void {
  if (!event) return;
  const streamEvent = {
    sessionId,
    type: event.type,
    data: event.data,
    source: event.source,
    agentMeta: event.agentMeta as import('./ccAgent.types').CcMeta | undefined,
    ...(event.turnContinuationId !== undefined
      ? { turnContinuationId: event.turnContinuationId }
      : {}),
    ...(event.turnScope !== undefined ? { turnScope: event.turnScope } : {}),
    ...(event.turnOrigin !== undefined ? { turnOrigin: event.turnOrigin } : {}),
    persistId,
    resolvedContent,
  } as CCAgentStreamEvent;
  supersedeInputProjectionOnTerminalEvent(sessionId, streamEvent);
  setState(sessionId, (s) => handleStreamEvent(s, streamEvent), { deferNotification });
  scheduleWakeBridgeReconciliation(sessionId);
}

function clearTextDeltaFlushTimer(): void {
  if (!textDeltaFlushTimer) return;
  clearTimeout(textDeltaFlushTimer);
  textDeltaFlushTimer = null;
}

function clearTextDeltaFlushTimerIfIdle(): void {
  if (pendingTextDeltaBatches.size === 0 && pendingThinkingDeltaBatches.size === 0) {
    clearTextDeltaFlushTimer();
  }
}

function discardPendingTextDeltaOnly(sessionId: string): void {
  pendingTextDeltaBatches.delete(sessionId);
  clearTextDeltaFlushTimerIfIdle();
}

function discardPendingThinkingDeltaOnly(sessionId: string): void {
  pendingThinkingDeltaBatches.delete(sessionId);
  clearTextDeltaFlushTimerIfIdle();
}

function discardPendingTextDelta(sessionId: string): void {
  pendingTextDeltaBatches.delete(sessionId);
  pendingThinkingDeltaBatches.delete(sessionId);
  clearTextDeltaFlushTimerIfIdle();
}

function flushPendingTextDeltaOnly(sessionId: string, deferNotification = false): void {
  const pending = pendingTextDeltaBatches.get(sessionId);
  if (!pending) return;
  pendingTextDeltaBatches.delete(sessionId);
  clearTextDeltaFlushTimerIfIdle();

  if (!isDataOwnerGenerationCurrent(pending.dataOwner) || !isCurrentLiveIngress(pending.ingress)) {
    return;
  }

  dispatchStreamEventPayload(
    sessionId,
    {
      type: 'text',
      source: pending.source,
      data: { text: pending.text, isFinal: false },
      ...(pending.agentMeta ? { agentMeta: pending.agentMeta } : {}),
    },
    pending.persistId,
    undefined,
    deferNotification,
  );
}

function flushPendingThinkingDeltaOnly(sessionId: string, deferNotification = false): void {
  const pending = pendingThinkingDeltaBatches.get(sessionId);
  if (!pending) return;
  pendingThinkingDeltaBatches.delete(sessionId);
  clearTextDeltaFlushTimerIfIdle();

  if (!isDataOwnerGenerationCurrent(pending.dataOwner) || !isCurrentLiveIngress(pending.ingress)) {
    return;
  }

  dispatchStreamEventPayload(
    sessionId,
    {
      type: 'thinking',
      source: pending.source,
      data: { stage: 'delta', blockId: pending.blockId, text: pending.text },
      ...(pending.agentMeta ? { agentMeta: pending.agentMeta } : {}),
      ...(pending.turnContinuationId !== undefined
        ? { turnContinuationId: pending.turnContinuationId }
        : {}),
      ...(pending.turnScope !== undefined ? { turnScope: pending.turnScope } : {}),
      ...(pending.turnOrigin !== undefined ? { turnOrigin: pending.turnOrigin } : {}),
    },
    pending.persistId,
    undefined,
    deferNotification,
  );
}

function flushPendingTextDelta(sessionId: string, deferNotification = false): void {
  // 任一时刻每会话至多存在 text 或 thinking 其中一种待刷批次（入队互斥前置 flush）。
  flushPendingThinkingDeltaOnly(sessionId, deferNotification);
  flushPendingTextDeltaOnly(sessionId, deferNotification);
}

function flushAllPendingTextDeltas(): void {
  textDeltaFlushTimer = null;
  let flushedCount = 0;
  const sessionIds = new Set<string>([
    ...pendingThinkingDeltaBatches.keys(),
    ...pendingTextDeltaBatches.keys(),
  ]);
  for (const sessionId of sessionIds) {
    flushPendingTextDelta(sessionId);
    flushedCount += 1;
    if (flushedCount >= TEXT_DELTA_MAX_SESSIONS_PER_FLUSH_TICK) break;
  }
  if (pendingTextDeltaBatches.size > 0 || pendingThinkingDeltaBatches.size > 0) {
    scheduleTextDeltaFlush();
  }
}

function scheduleTextDeltaFlush(): void {
  if (textDeltaFlushTimer) return;
  // 与 deferred state 通知同一口径：打字期间拉稀（见 TYPING_PRIORITY_NOTIFY_INTERVAL_MS）。
  textDeltaFlushTimer = setTimeout(
    flushAllPendingTextDeltas,
    isComposerTypingRecently()
      ? TYPING_PRIORITY_NOTIFY_INTERVAL_MS
      : TEXT_DELTA_BATCH_INTERVAL_MS,
  );
}

function enqueueTextDeltaPayload(
  sessionId: string,
  event: NonNullable<MakerEventPayload>['event'],
  persistId?: string,
  ingress: LiveIngressContext = {},
): void {
  if (!event) return;
  // 保序：若前序有尚未落定的 thinking delta，先刷入再累积 text delta。
  flushPendingThinkingDeltaOnly(sessionId, true);
  const data = event.data as { text?: unknown; phase?: unknown; runtimeRecovery?: boolean };
  const phase = data.runtimeRecovery === true ? 'commentary' : typeof data.phase === 'string' ? data.phase : undefined;
  const text = typeof data.text === 'string' ? data.text : '';
  const dataOwner = getDataOwnerGeneration();
  let existing = pendingTextDeltaBatches.get(sessionId);
  if (
    existing &&
    (!isDataOwnerGenerationCurrent(existing.dataOwner) ||
      !sameLiveIngressScope(existing.ingress, ingress))
  ) {
    discardPendingTextDeltaOnly(sessionId);
    existing = undefined;
  }
  if (existing?.persistId && persistId && existing.persistId !== persistId) {
    flushPendingTextDeltaOnly(sessionId);
    existing = undefined;
  }
  if (existing) {
    existing.text += text;
    if (!existing.persistId && persistId) existing.persistId = persistId;
    if (event.source) existing.source = event.source;
    if (event.agentMeta) existing.agentMeta = { ...existing.agentMeta, ...event.agentMeta };
    if (phase) existing.agentMeta = { ...existing.agentMeta, assistantPhase: phase };
  } else {
    pendingTextDeltaBatches.set(sessionId, {
      text,
      dataOwner,
      ingress,
      source: event.source,
      persistId,
      agentMeta: { ...event.agentMeta, ...(phase ? { assistantPhase: phase } : {}) },
    });
  }
  scheduleTextDeltaFlush();
}

function enqueueThinkingDeltaPayload(
  sessionId: string,
  event: NonNullable<MakerEventPayload>['event'],
  persistId?: string,
  ingress: LiveIngressContext = {},
): void {
  if (!event) return;
  // 保序：若前序有尚未落定的 text delta，先刷入再累积 thinking delta。
  flushPendingTextDeltaOnly(sessionId, true);
  const data = event.data as { blockId: string; text: string };
  const dataOwner = getDataOwnerGeneration();
  let existing = pendingThinkingDeltaBatches.get(sessionId);
  if (
    existing &&
    (!isDataOwnerGenerationCurrent(existing.dataOwner) ||
      !sameLiveIngressScope(existing.ingress, ingress))
  ) {
    discardPendingThinkingDeltaOnly(sessionId);
    existing = undefined;
  }
  if (
    existing &&
    (existing.blockId !== data.blockId ||
      (existing.persistId && persistId && existing.persistId !== persistId) ||
      existing.turnScope !== event.turnScope ||
      existing.turnContinuationId !== event.turnContinuationId)
  ) {
    flushPendingThinkingDeltaOnly(sessionId);
    existing = undefined;
  }
  if (existing) {
    existing.text += data.text;
    if (!existing.persistId && persistId) existing.persistId = persistId;
    if (event.source) existing.source = event.source;
    if (event.agentMeta) existing.agentMeta = { ...existing.agentMeta, ...event.agentMeta };
  } else {
    pendingThinkingDeltaBatches.set(sessionId, {
      blockId: data.blockId,
      text: data.text,
      dataOwner,
      ingress,
      source: event.source,
      persistId,
      ...(event.agentMeta ? { agentMeta: { ...event.agentMeta } } : {}),
      ...(event.turnContinuationId !== undefined
        ? { turnContinuationId: event.turnContinuationId }
        : {}),
      ...(event.turnScope !== undefined ? { turnScope: event.turnScope } : {}),
      ...(event.turnOrigin !== undefined ? { turnOrigin: event.turnOrigin } : {}),
    });
  }
  scheduleTextDeltaFlush();
}

const PLUGIN_SETUP_STEP_PHASES = new Set<GhostSetupStepPhase>([
  'pending',
  'action_running',
  'waiting_external',
  'verifying',
  'satisfied',
  'failed',
  'cancelled',
]);

const PLUGIN_SETUP_ACTION_KINDS = new Set<GhostSetupActionKind>([
  'oauth_connect',
  'open_plugin_settings',
  'manage_connection',
  'open_client_settings',
]);

function parsePluginSetupInlineFormAction(
  rawAction: Record<string, unknown>,
): PluginSetupInlineFormAction | null {
  const rawForm = rawAction.form;
  if (!rawForm || typeof rawForm !== 'object' || Array.isArray(rawForm)) return null;
  const rawFields = (rawForm as Record<string, unknown>).fields;
  if (!Array.isArray(rawFields) || rawFields.length !== 1) return null;

  const rawField = rawFields[0];
  if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return null;
  const field = rawField as Record<string, unknown>;
  let externalLink: { url: string } | undefined;
  if (field.externalLink !== undefined) {
    if (
      !field.externalLink ||
      typeof field.externalLink !== 'object' ||
      Array.isArray(field.externalLink)
    ) {
      return null;
    }
    const rawLink = field.externalLink as Record<string, unknown>;
    if (
      Object.keys(rawLink).length !== 1 ||
      typeof rawLink.url !== 'string' ||
      rawLink.url.length === 0 ||
      rawLink.url.length > 200
    ) {
      return null;
    }
    try {
      const parsed = new URL(rawLink.url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    } catch {
      return null;
    }
    externalLink = { url: rawLink.url };
  }
  if (
    field.id !== 'value' ||
    field.type !== 'secret' ||
    typeof field.label !== 'string' ||
    field.label.length === 0 ||
    field.label.length > 120 ||
    (field.description !== undefined &&
      (typeof field.description !== 'string' || field.description.length > 500)) ||
    (field.placeholder !== undefined &&
      (typeof field.placeholder !== 'string' || field.placeholder.length > 120)) ||
    field.required !== true ||
    typeof field.maxLength !== 'number' ||
    !Number.isSafeInteger(field.maxLength) ||
    field.maxLength < 1 ||
    field.maxLength > GHOST_SECRET_VALUE_MAX_CHARS
  ) {
    return null;
  }

  return {
    id: rawAction.id as string,
    kind: 'inline_form',
    form: {
      fields: [
        {
          id: field.id,
          type: 'secret',
          label: field.label,
          ...(typeof field.description === 'string' ? { description: field.description } : {}),
          ...(typeof field.placeholder === 'string' ? { placeholder: field.placeholder } : {}),
          ...(externalLink ? { externalLink } : {}),
          required: true,
          maxLength: field.maxLength,
        },
      ],
    },
  };
}

/** Strict renderer boundary parser: unknown push data never reaches the card. */
export function parsePendingPluginSetup(request: {
  remoteOauth?: unknown;
  remoteSecret?: unknown;
  remoteConnection?: unknown;
  requestId?: unknown;
  revision?: unknown;
  terminal?: unknown;
  ghost?: unknown;
  intro?: unknown;
  steps?: unknown;
}): PendingPluginSetup | null {
  if (
    typeof request.requestId !== 'string' ||
    request.requestId.length === 0 ||
    request.requestId.length > 256 ||
    typeof request.revision !== 'number' ||
    !Number.isSafeInteger(request.revision) ||
    request.revision < 0 ||
    !request.ghost ||
    typeof request.ghost !== 'object' ||
    !Array.isArray(request.steps) ||
    request.steps.length === 0 ||
    request.steps.length > GHOST_SETUP_MAX_INTERACTION_STEPS ||
    (request.terminal !== undefined && request.terminal !== true) ||
    (request.intro !== undefined &&
      (typeof request.intro !== 'string' || request.intro.length > 500))
  ) {
    return null;
  }

  const ghost = request.ghost as Record<string, unknown>;
  if (
    typeof ghost.id !== 'string' ||
    ghost.id.length === 0 ||
    ghost.id.length > 256 ||
    typeof ghost.name !== 'string' ||
    ghost.name.length === 0 ||
    ghost.name.length > 256
  ) {
    return null;
  }

  const steps: PendingPluginSetup['steps'] = [];
  for (const rawStep of request.steps) {
    if (!rawStep || typeof rawStep !== 'object') return null;
    const step = rawStep as Record<string, unknown>;
    if (
      typeof step.id !== 'string' ||
      step.id.length === 0 ||
      step.id.length > 256 ||
      (step.groupId !== undefined &&
        (typeof step.groupId !== 'string' ||
          step.groupId.length === 0 ||
          step.groupId.length > 256)) ||
      (step.groupMode !== undefined && step.groupMode !== 'any_of') ||
      typeof step.title !== 'string' ||
      step.title.length === 0 ||
      step.title.length > 120 ||
      typeof step.description !== 'string' ||
      step.description.length > 500 ||
      typeof step.phase !== 'string' ||
      !PLUGIN_SETUP_STEP_PHASES.has(step.phase as GhostSetupStepPhase) ||
      (step.errorCode !== undefined && !isGhostSetupErrorCode(step.errorCode)) ||
      (step.errorMessage !== undefined &&
        (typeof step.errorMessage !== 'string' || step.errorMessage.length > 500))
    ) {
      return null;
    }

    let action: PluginSetupAction | undefined;
    if (step.action !== undefined) {
      if (!step.action || typeof step.action !== 'object') return null;
      const rawAction = step.action as Record<string, unknown>;
      if (
        typeof rawAction.id !== 'string' ||
        rawAction.id.length === 0 ||
        rawAction.id.length > 256 ||
        typeof rawAction.kind !== 'string'
      ) {
        return null;
      }
      if (rawAction.kind === 'inline_form') {
        const parsedInline = parsePluginSetupInlineFormAction(rawAction);
        if (!parsedInline) return null;
        action = parsedInline;
      } else {
        if (!PLUGIN_SETUP_ACTION_KINDS.has(rawAction.kind as GhostSetupActionKind)) return null;
        action = {
          id: rawAction.id,
          kind: rawAction.kind as Exclude<GhostSetupActionKind, 'inline_form'>,
        };
      }
    }

    steps.push({
      id: step.id,
      // Older controlled Desktops did not project group identity. Treat each
      // legacy step as its own group while preserving strict validation when
      // the new fields are present.
      groupId: typeof step.groupId === 'string' ? step.groupId : step.id,
      groupMode: 'any_of',
      title: step.title,
      description: step.description,
      phase: step.phase as GhostSetupStepPhase,
      ...(action ? { action } : {}),
      ...(isGhostSetupErrorCode(step.errorCode) ? { errorCode: step.errorCode } : {}),
      ...(typeof step.errorMessage === 'string' ? { errorMessage: step.errorMessage } : {}),
    });
  }

  const iconDataUrl =
    typeof ghost.iconDataUrl === 'string' &&
    ghost.iconDataUrl.length <= 512_000 &&
    ghost.iconDataUrl.startsWith('data:image/')
      ? ghost.iconDataUrl
      : undefined;
  return {
    requestId: request.requestId,
    revision: request.revision,
    ...(request.remoteOauth === true ? { remoteOauth: true as const } : {}),
    ...(request.remoteSecret === true ? { remoteSecret: true as const } : {}),
    ...(request.remoteConnection === true ? { remoteConnection: true as const } : {}),
    ...(request.terminal === true ? { terminal: true as const } : {}),
    ghost: {
      id: ghost.id,
      name: ghost.name,
      ...(iconDataUrl ? { iconDataUrl } : {}),
    },
    ...(typeof request.intro === 'string' ? { intro: request.intro } : {}),
    steps,
  };
}

interface GlobalListenerOptions {
  /**
   * Only the primary renderer owns legacy remote-auth recovery. Auxiliary renderers still
   * consume the shared event stream, but must not read credentials, restart sessions, resend
   * messages, or persist a retry failure independently.
   */
  ownsRemoteAuthRetry?: boolean;
  /** The primary renderer owns list-cache receipts; auxiliary windows only display pushes. */
  ownsRemoteListCache?: boolean;
}

function initGlobalListeners(options: GlobalListenerOptions = {}): void {
  if (globalListenersInitialized) return; // idempotent for StrictMode / HMR
  globalListenersInitialized = true;
  const ownsRemoteAuthRetry = options.ownsRemoteAuthRetry !== false;

  // ── Maker 主事件流: 一根管子接所有 vendor → maker AgentEvent ──
  // 老链路是 8 个独立 IPC channel; 新链路一个 maker:event 通道,按 event.type 分发。
  // 数据 shape 由 maker-core/agents/claude-code/translator.ts 翻译, 形状对齐老 cc-agent 协议,
  // handleStreamEvent / handleStatusUpdate 不需改动。
  // device-link:同一个 handler 既接本机 maker:event,也接被控端经 onRemotePush
  // 转发回来的远程 maker:event(按 sessionId 命中同一 reducer,与来源无关)。
  const handleMakerEventRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const dataOwnerAtIngress = getDataOwnerGeneration();
    const payload = raw as MakerEventPayload;
    if (!payload?.sessionId || !payload.event) return;
    const { sessionId, event } = payload;
    if (isRetiredVisionNotice(event) || isBackgroundErrorNotice(event)) return;
    const persistId = payload.persistId;
    const resolvedContent = payload.resolvedContent;

    if (isTextDeltaEvent(event)) {
      enqueueTextDeltaPayload(sessionId, event, persistId, ingress);
      return;
    }
    if (isThinkingDeltaEvent(event)) {
      enqueueThinkingDeltaPayload(sessionId, event, persistId, ingress);
      return;
    }
    const deferNotification = isHighFrequencyStreamEvent(event);
    // status 纯刷新帧（见 status 分支的 isLiveStatusRefreshFrame）在打字窗口内也要拉稀，
    // 且它入口处的前置 flush 必须带 defer：否则 ~4Hz 的 status 帧会以立即通知把
    // 排队文本提前冲出去，绕过 text 层的 typing-first 节奏。turnOrigin 不参与判定：
    // 定时任务的整轮事件都带来源，而 isRunning=true 帧上 turnOrigin 只影响
    // handleStatusUpdate 内的 state 字段重置，与通知时机无关。
    const isLiveStatusRefreshFrame =
      event.type === 'status' &&
      (event.data as Record<string, unknown> | undefined)?.isRunning === true &&
      !isTurnContinuationBoundaryEvent(event) &&
      (event.data as Record<string, unknown> | undefined)?.skipTurnReset !== true &&
      getOrCreateState(sessionId).agentStatus.isRunning === true;
    flushPendingTextDelta(sessionId, deferNotification || isLiveStatusRefreshFrame);

    // session_id: 老链路是单独 IPC channel, 新链路融进 maker:event (Claude / Codex 同源)
    if (event.type === 'session_id') {
      const sdkSessionId = typeof event.data === 'string' ? event.data : undefined;
      // 轮 21-W1 HIGH:与 maker-core 侧同款 fail-closed —— 空串/超长/含控制字符
      // 的 sessionId 不得写入内存与持久化(resume 权威键被污染会跨会话误路由)。
      if (!sdkSessionId || sdkSessionId.length > 4096 || /[\r\n\0]/.test(sdkSessionId)) return;
      const current = getOrCreateState(sessionId);
      if (current.sdkSessionId === sdkSessionId) return;
      setState(sessionId, (s) => ({ ...s, sdkSessionId }));
      // The sidebar observes the same event through a read-only preload. The
      // primary window owns persistence; the observer only updates its mirror.
      if (isSidebarWindow()) return;
      if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
      sessionService
        .update(sessionId, { sdkSessionId })
        .catch((err) => log.warn('Failed to persist sdkSessionId:', err));
      return;
    }

    // status: 形状对齐 CCAgentStatusUpdate, Claude / Codex 共享。
    // 持久化 (totalCostUsd / contextTokens / contextWindow → sessions 表) 已搬到 main 端的
    // sessionSpendBroadcaster, renderer 只更新 in-memory agentStatus, 不再 IPC 写库 (避免多 window 竞写)。
    if (event.type === 'status') {
      const data = event.data as Record<string, unknown>;
      if (event.turnScope === 'background') {
        setState(sessionId, (s) => applyBackgroundStatus(s, data));
        return;
      }
      const update = {
        sessionId,
        ...data,
        ...(event.turnContinuationId !== undefined
          ? { turnContinuationId: event.turnContinuationId }
          : {}),
      } as CCAgentStatusUpdate;
      if (!isTurnContinuationBoundaryEvent(event) && !update.skipTurnReset && !update.isRunning) {
        supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
      }
      // typing-first：isLiveStatusRefreshFrame 在事件入口处已算好（前置 flush 与
      // 本分支共用同一判定）；turn 起止/边界帧保持立即广播。
      setState(
        sessionId,
        (s) => {
          const next = handleStatusUpdate(s, update);
          if (isTurnContinuationBoundaryEvent(event) || update.skipTurnReset || update.isRunning) return next;
          return event.turnOrigin
            ? { ...next, lastStopWasIm: event.turnOrigin.surface === 'im' }
            : next;
        },
        { deferNotification: isLiveStatusRefreshFrame },
      );
      scheduleWakeBridgeReconciliation(sessionId);
      // Status labels are not turn completion: Claude emits Done before a
      // silent-stop done, Pi after it. Only the stream done/error below settles
      // remote preparation, using the same rule for every agent source.
      return;
    }

    // 其他事件: 套成 CCAgentStreamEvent 交给 handleStreamEvent (text/thinking/tool_use/tool_result/...)
    // 协议归一化后 Claude 与 Codex 走同一条路径 — translator 各自把 SDK 事件翻成统一 AgentEvent
    // 形态, 此处不再按 source 分支。Codex 端 agentMeta 始终为 null (SDK 无 uuid 概念)。
    // Stage 2 C2: 透传 event.agentMeta — Claude translator handleAssistant 从 SDK uuid /
    // parent_tool_use_id / sdkSessionId / model / ... 提取并塞在 event 顶层, 这里把它转到
    // CCAgentStreamEvent.agentMeta 让 handleStreamEvent 落库 messages.agent_meta 行,
    // fork / rewind 反向找 prior assistant 锚点要靠这个字段。
    // Legacy CC/XD remote auth-retry: 在 reducer 写 error 之前拦截,避免 error banner 闪烁。
    let persistDeferredAfterDispatch = false;
    if (event.type === 'error') {
      const errData =
        (event.data as {
          sdkError?: string;
          message?: string;
          errorStatus?: number;
          reason?: string;
        }) ?? {};
      const isAuthError =
        errData.sdkError === 'authentication_failed' ||
        errData.errorStatus === 401 ||
        /authentication_error|invalid.*api.key|401/i.test(errData.message ?? '');
      const isGatewayProxyTokenInvalid =
        errData.reason === GATEWAY_PROXY_TOKEN_INVALID_REASON ||
        isGatewayProxyTokenInvalidError(errData.message ?? '');
      const preSnap = getOrCreateState(sessionId);
      const authRetryCount = preSnap._authRetryCount ?? 0;
      const ownsGatewayProxyTokenRecovery = ownsRemoteAuthRetry && !ingress.remoteDeviceId;
      const recoveryProviderId =
        preSnap.inputRecovery?.kind === 'active-turn'
          ? resolveGatewayRecoveryProviderId(preSnap.inputRecovery.item.createOpts, preSnap)
          : undefined;
      const translatorClassifiedGateway =
        errData.reason === GATEWAY_PROXY_TOKEN_INVALID_REASON;
      const explicitCustomGatewayProvider =
        recoveryProviderId !== undefined && !isCindyGatewayProviderId(recoveryProviderId);
      const gatewayRecovery =
        isGatewayProxyTokenInvalid &&
        preSnap.inputRecovery?.kind === 'active-turn' &&
        (translatorClassifiedGateway || !explicitCustomGatewayProvider)
          ? preSnap.inputRecovery
          : null;
      const isCindyGatewayProxyTokenInvalid =
        translatorClassifiedGateway || gatewayRecovery !== null;
      const gatewayRetryRootClientId = gatewayRecovery
        ? (gatewayRecovery.item.supersedesUserClientId ?? gatewayRecovery.item.clientId)
        : null;
      const canRecoverGatewayProxyToken =
        ownsGatewayProxyTokenRecovery &&
        gatewayRecovery !== null &&
        gatewayRetryRootClientId !== null &&
        !preSnap._authRetryInFlight &&
        preSnap._gatewayProxyTokenRetriedRootClientId !== gatewayRetryRootClientId;
      const canRecoverRemoteCcAuth =
        ownsRemoteAuthRetry &&
        isAuthError &&
        !isGatewayProxyTokenInvalid &&
        Boolean(preSnap.remoteHostId) &&
        preSnap.agentKind === 'claude-code' &&
        !preSnap._authRetryInFlight &&
        authRetryCount < MAX_REMOTE_AUTH_RETRIES;
      if (canRecoverGatewayProxyToken || canRecoverRemoteCcAuth) {
        const lastUser = [...preSnap.messages].reverse().find((m) => m.role === 'user');
        const retryOwnerClientId = gatewayRecovery?.item.clientId ?? lastUser?.clientId;
        // Per-message retry guard: same user message only auto-retried once.
        // Session-level count guard (_authRetryCount): hard cap on consecutive
        // retries — the per-message guard can't stop a chain because each retry
        // sends a fresh user message with a new clientId.
        if (retryOwnerClientId && preSnap._authRetryAttemptedClientId === retryOwnerClientId) {
          // Already retried this message — show error, don't loop.
        } else {
          setState(sessionId, (s) => ({
            ...s,
            _authRetryInFlight: true,
            _authRetryAttemptedClientId: retryOwnerClientId,
            ...(isGatewayProxyTokenInvalid
              ? { _gatewayProxyTokenRetriedRootClientId: gatewayRetryRootClientId ?? undefined }
              : { _authRetryCount: (s._authRetryCount ?? 0) + 1 }),
          }));
          const retryText =
            lastUser && typeof lastUser.content === 'string' && lastUser.content.length > 0
              ? lastUser.content
              : null;
          const retryFiles = (lastUser as { retryFiles?: unknown[] } | undefined)?.retryFiles as
            Parameters<typeof sendMessage>[6] | undefined;
          const retryMentions = (lastUser as { retryMentions?: unknown[] } | undefined)
            ?.retryMentions as Parameters<typeof sendMessage>[7] | undefined;
          const hasRetryPayload = !!(
            retryText ||
            (retryFiles && retryFiles.length > 0) ||
            (retryMentions && retryMentions.length > 0)
          );
          void (async () => {
            try {
              if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
              if (isGatewayProxyTokenInvalid) {
                await waitForGatewayProxyTokenTurnSettled(sessionId, dataOwnerAtIngress);
                if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                if (
                  !translatorClassifiedGateway &&
                  recoveryProviderId === undefined
                ) {
                  const row = await sessionService.get(sessionId);
                  if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                  if (!isCindyGatewayProviderId(row.providerId ?? null)) {
                    throw new Error('custom provider owns this LiteLLM token error');
                  }
                }
                const status = await window.electronAPI.modelAccess.retry();
                if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                if (status.state !== 'ok') {
                  throw new Error('model-access credentials retry failed');
                }
              }
              // 本机 Claude gateway-spawn 把 ANTHROPIC_API_KEY 冻在子进程里，
              // proxy 对隐式/默认 Cindy 网关是 x-api-key passthrough。只重拉凭据
              // 不重建会话的话，retryLastError 仍会带上已被拒的旧 token。
              const recreateLocalClaudeGatewaySession =
                isGatewayProxyTokenInvalid &&
                !preSnap.remoteHostId &&
                preSnap.agentKind === 'claude-code';
              if (preSnap.remoteHostId || recreateLocalClaudeGatewaySession) {
                if (preSnap.remoteHostId) {
                  const localKey = await window.electronAPI.safeStorageRead(
                    providerSecretStorageKey('xd'),
                  );
                  if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                  if (!localKey) {
                    throw new Error('no local api key available');
                  }
                }
                await makerApiFor(sessionId).closeSession(sessionId, { preserveWorkspace: true });
                if (preSnap.remoteHostId) {
                  await new Promise((r) => setTimeout(r, 1500));
                }
                if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
              }
              if (isGatewayProxyTokenInvalid) {
                await retryLastError(sessionId);
                if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                const postRetry = getOrCreateState(sessionId);
                if (postRetry.error !== null || postRetry.inputRecovery !== null) {
                  throw new Error('gateway credential retry did not take effect');
                }
              } else if (hasRetryPayload) {
                const row = await sessionService.get(sessionId);
                if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
                if (row.workingDir && row.model) {
                  const retryAccepted = await sendMessage(
                    sessionId,
                    retryText ?? '',
                    row.model,
                    row.effort ?? 'high',
                    row.permissionMode ?? 'default',
                    row.workingDir,
                    retryFiles,
                    retryMentions,
                    {
                      agentReferences: lastUser?.agentReferences,
                      pastedTextRanges: lastUser?.pastedTextRanges,
                      slashCommandRanges: lastUser?.slashCommandRanges,
                      authRetryPersistOnProjectionError: {
                        data: event.data as Record<string, unknown> | null,
                        agentMeta: event.agentMeta ?? null,
                      },
                    },
                  );
                  if (!retryAccepted) {
                    throw new Error('retry enqueue failed');
                  }
                } else {
                  throw new Error('session row missing workingDir/model');
                }
              } else {
                throw new Error('no retry payload');
              }
            } catch {
              if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
              const terminalErrorEvent = {
                sessionId,
                type: 'error',
                data: event.data,
              } as CCAgentStreamEvent;
              supersedeInputProjectionOnTerminalEvent(sessionId, terminalErrorEvent);
              setState(sessionId, (s) => handleStreamEvent(s, terminalErrorEvent));
              if (
                isCindyGatewayProxyTokenInvalid ||
                (preSnap.remoteHostId && preSnap.agentKind === 'claude-code')
              ) {
                persistTurnErrorDeferredTracked(
                  sessionId,
                  event.data as Record<string, unknown> | null,
                  event.agentMeta ?? null,
                );
              }
            } finally {
              if (isDataOwnerGenerationCurrent(dataOwnerAtIngress)) {
                setState(sessionId, (s) => ({ ...s, _authRetryInFlight: false }));
              }
            }
          })();
          return;
        }
      }
      // guard fall-through（cap 超限 / 已重试同消息）：重试不会发生。
      // 仅 legacy CC/XD 在此补落：main 侧只对 CC remote auth error 跳过持久化
      // （isRemoteAuthRetryErrorEvent 对 codex 直接返回 false），由这里的 deferred
      // IPC 兜底。Codex remote auth error 在 main 侧走正常 onTurnErrorEvent 热路径
      // 落库；这里再落会双写——Codex 事件无 agentMeta，main 又在广播后 reset turn
      // 身份，两次落库的 dedup key 对不上，重开会话会出现重复错误卡。
      // 限制仅当 preSnap.remoteHostId 已加载时才触发：
      //   - 对于已加载的远程会话，能确认无 retry 在途，可安全落库。
      //   - 对于从未打开的后台会话（remoteHostId 为 null），无法判断另一个窗口
      //     是否正在 retry；贸然落库若 retry 成功会留下虚假错误卡，不落库则
      //     等价于旧行为（重启后错误丢失）—— 保守起见不做 deferred。
      if (
        ownsRemoteAuthRetry &&
        ((ownsGatewayProxyTokenRecovery && isCindyGatewayProxyTokenInvalid) ||
          (isAuthError && preSnap.remoteHostId && preSnap.agentKind === 'claude-code')) &&
        !preSnap._authRetryInFlight
      ) {
        persistDeferredAfterDispatch = true;
      }
    }

    dispatchStreamEventPayload(sessionId, event, persistId, resolvedContent, deferNotification);
    if (
      _isBackgroundOnlySession(sessionId) &&
      (event.type === 'tool_use' ||
        event.type === 'tool_result' ||
        event.type === 'tool_result_full' ||
        isProductTurnDoneEvent(event))
    ) {
      const latestState = sessions.get(sessionId);
      if (latestState) {
        _ensureSoftEvictionTimer();
        _capUnopenedSessionMessages(sessionId, latestState);
      }
    }
    if (persistDeferredAfterDispatch) {
      persistTurnErrorDeferredTracked(
        sessionId,
        event.data as Record<string, unknown> | null,
        event.agentMeta ?? null,
      );
    }

    if ((isProductTurnDoneEvent(event) || event.type === 'error') && event.turnScope !== 'background') {
      if ((event.data as { silentStop?: boolean } | null)?.silentStop !== true
        && (event.type !== 'error' || isTerminalErrorData(event.data))) {
        noteStartingTerminal(sessionId, event.agentMeta?.replyToClientId);
      }
      const state = sessions.get(sessionId);
      const successful = isProductTurnDoneEvent(event) && event.turnOrigin?.kind === 'user'
        && event.turnOrigin.surface !== 'im' && state
        && !state.turnStoppedByUser && !state.lastStopWasSideTask
        && !state.lastStopWasPrivateReply && !state.lastStopWasGroupLane
        && !state.lastStopWasSilentCompletion
        && !hasGithubStarBlockingWork();
      if (isProductTurnDoneEvent(event) && event.agentMeta?.quietArchivePending === true) {
        markSilentTurnArchivePending(sessionId);
      } else if (event.type === 'error' && isTerminalErrorData(event.data)) {
        clearSilentTurnArchivePending(sessionId);
      }
      // Main stamps the accepted input before releasing the turn/draining the queue.
      // Never infer ownership from the last bubble: it may be a newer queued/steered input.
      const completedClientId = successful && typeof event.agentMeta?.replyToClientId === 'string'
        ? event.agentMeta.replyToClientId : null;
      recordGithubStarPromptCompletion(sessionId, completedClientId, dataOwnerAtIngress);
    }

    // done / error 副作用 (从老 stream listener 搬过来)
    if (isProductTurnDoneEvent(event)) {
      notifyGatewayProxyTokenTurnSettled(sessionId);
      if (
        event.source === 'codex' &&
        (event.data as { silentStop?: boolean } | null | undefined)?.silentStop !== true
      ) {
        // Codex 的 plan_review 跨 done 存活。done 会先作废旧快照，因此立即另起一代
        // Host 权威快照，补回 live push 丢失时的审批卡；fire-and-forget 不阻塞流 reducer。
        void reconcilePendingInteractions(sessionId).catch(() => undefined);
      }
      titleUpdateCallbacks.get(sessionId)?.();
      // A successful turn means auth recovered — reset the consecutive auth-retry
      // counter so a future 401 can auto-retry again.
      setState(sessionId, (s) =>
        s._authRetryCount || s._authRetryPersistOnProjectionError
          ? { ...s, _authRetryCount: 0, _authRetryPersistOnProjectionError: undefined }
          : s,
      );
      // MEM-OPT-1: trim non-active sessions after turn completes
      queueMicrotask(_trimMessagesIfNeeded);
    }

    if (event.type === 'error') {
      const errData = (event.data as { message?: string; sdkError?: string }) ?? {};
      const errMsg = redactSensitiveText(errData.message ?? '');
      // sdkError 是 cc-code SDKAssistantMessageError tag (invalid_request /
      // authentication_failed / rate_limit / ...), claude-code translator 在
      // 透传 API-error envelope 时塞过来。message 现在是 SDK 写好的人话解释
      // (PROMPT_TOO_LONG / "Run /rewind to recover" 等),tag 留作分类 + 兜底匹配。
      const sdkError = errData.sdkError ?? null;
      // 落一条结构化日志,方便从 agent 流 (agent-*.ndjson) 反查"是哪条 user message + 哪个
      // session/model 触发了这次 banner 报错"。state 取的是 reducer 跑完之后的快照
      // (上面 setState 已经写入),所以 messages / lastAgentMeta 都是最新的。
      const snap = getOrCreateState(sessionId);
      const lastUser = [...snap.messages].reverse().find((m) => m.role === 'user');
      const lastUserText = lastUser
        ? typeof lastUser.content === 'string'
          ? lastUser.content
          : '<non-text>'
        : null;
      bannerErrLog.error(
        'SDK error surfaced to user',
        JSON.stringify({
          sessionId,
          sdkError,
          message: errMsg,
          sdkSessionId: snap.sdkSessionId ?? null,
          model: snap.lastAgentMeta?.model ?? null,
          lastUserText: lastUserText ? lastUserText.slice(0, 500) : null,
          lastUserTruncated: !!(lastUserText && lastUserText.length > 500),
        }),
      );
      // 本地 only:网关 key 不再有服务器副本,401 不再触发"从服务器重拉 key"。
      // 远程会话的 401 自动重连重试在上面的 reducer-前拦截分支处理(校验本机 key);
      // 本地会话则直接让 error banner 浮现,提示用户在设置里重填 key。
    }
  };
  bindIpc(
    window.electronAPI.maker.onEvent,
    (raw, ownerStamp) =>
      handleMakerEventRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'maker-event',
  );

  // ── Maker session status: 兜底护栏, 防 "Generating..." 永久卡死 ────────────
  // main 端 session.close() 跑完会 broadcast status_changed: closed; renderer
  // 之前只把它当实验页用的状态展示, **主聊天 store 没有任何 listener**。结果是
  // 一旦 close 跟 turn end 的 done 事件 race(done 没在 close 之前送达 renderer),
  // agentStatus.isRunning 就永远停在 true, UI "Generating..." 永久转圈。
  //
  // 触发 close 的路径很多(rehydrate / disableOrca / shutdown / 隐藏的 IPC 调用),
  // 真正的"凶手"还在用 [DEBUG-TEMP] 日志追。这条护栏不依赖修好 close 路径,
  // 只要 main 端把 closed 状态广播出来, 就保证 UI 一定能解锁。
  const handleMakerStatusRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; status?: string } | null;
    if (payload?.sessionId) getRemoteHistoryView(payload.sessionId)?.invalidate();
    if (!payload?.sessionId || payload.status !== 'closed') return;
    bumpInteractionReconcileEpoch(payload.sessionId);
    supersedeInputProjectionRequests(payload.sessionId, { supersedeOperations: true });
    flushPendingTextDelta(payload.sessionId);
    setState(payload.sessionId, forceFinalizeOnSessionClosed);
  };
  bindIpc(
    window.electronAPI.maker.onStatusChanged,
    (raw, ownerStamp) =>
      handleMakerStatusRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'maker-status-changed',
  );

  const handleInputProjectionRaw = (
    raw: unknown,
    sourceDeviceId?: string,
    ingress: LiveIngressContext = {},
  ) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const projection = raw as AgentInputProjection | null;
    if (!projection?.sessionId) return;
    if (
      sourceDeviceId !== undefined &&
      remoteProjectsStore.getSessionDeviceId(projection.sessionId) !== sourceDeviceId
    ) {
      return;
    }
    applyInputProjection(projection);
  };
  bindIpc(
    window.electronAPI.maker.onInputProjection,
    (raw, ownerStamp) =>
      handleInputProjectionRaw(raw, undefined, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'maker-input-projection',
  );

  // ── Maker interaction request: permission/ask/plan 三合一,按 kind 分发 ──
  const handleInteractionRequestRaw = (
    raw: unknown,
    ingress: LiveIngressContext = {},
    remoteSnapshotDeviceId?: string,
  ) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as {
      sessionId?: string;
      request?: { kind: string; requestId: string; [k: string]: unknown };
      persistId?: string;
    } | null;
    if (!payload?.sessionId || !payload.request) return;
    const { sessionId, request } = payload;
    const kind = request.kind;
    if (
      (kind !== 'permission' &&
        kind !== 'ask_user_question' &&
        kind !== 'plugin_setup' &&
        kind !== 'plan_review' &&
        kind !== 'issue_confirm' &&
        kind !== 'rename_sessions_confirm' &&
        kind !== 'ghost_grant_confirm' &&
        kind !== 'input_handoff') ||
      typeof request.requestId !== 'string' ||
      request.requestId.length === 0
    ) {
      return;
    }
    // 先过滤未知 kind，避免未来 interaction 只触发文本 flush 却没有对应 UI 边界处理。
    flushPendingTextDelta(sessionId);
    // F1-a Phase 5: ask_user / plan_review 消息由 main 落库并下发 persistId,renderer
    // 用它当气泡 clientId(permission 无此字段)。
    const persistId = payload.persistId;

    if (
      (ingress.remoteDeviceId || remoteSnapshotDeviceId) &&
      (kind === 'issue_confirm' ||
        kind === 'rename_sessions_confirm' ||
        kind === 'ghost_grant_confirm') &&
      remoteInteractionHandling({ request }) === 'desktop-only'
    ) {
      setState(sessionId, (s) => {
        const confirmation: PendingRemoteDesktopConfirmation = {
          kind,
          requestId: request.requestId,
        };
        const current = s.pendingRemoteDesktopConfirmation;
        if (!current) {
          const withoutSameGrant = removePendingGhostGrantConfirm(s, request.requestId);
          return {
            ...withoutSameGrant,
            pendingIssueConfirm: s.pendingIssueConfirm?.requestId === request.requestId ? null : s.pendingIssueConfirm,
            pendingRenameSessionsConfirm: null,
            pendingRemoteDesktopConfirmation: confirmation,
          };
        }
        if (current.requestId === confirmation.requestId) {
          return { ...s, pendingRemoteDesktopConfirmation: confirmation };
        }
        const queuedIndex = s.pendingRemoteDesktopConfirmationQueue.findIndex(
          (queued) => queued.requestId === confirmation.requestId,
        );
        if (queuedIndex >= 0) {
          const nextQueue = s.pendingRemoteDesktopConfirmationQueue.slice();
          nextQueue[queuedIndex] = confirmation;
          return { ...s, pendingRemoteDesktopConfirmationQueue: nextQueue };
        }
        return {
          ...s,
          pendingRemoteDesktopConfirmationQueue: [
            ...s.pendingRemoteDesktopConfirmationQueue,
            confirmation,
          ],
        };
      });
      return;
    }

    if (request.kind === 'input_handoff') {
      applyInputHandoffInteractionRequest(sessionId, request);
      return;
    }

    if (request.kind === 'permission') {
      const metadata = request.metadata as Record<string, unknown> | undefined;
      const app = metadata?.mcpApp as Record<string, unknown> | undefined;
      if (app && typeof app.clientId === 'string' && typeof app.serverId === 'string' && typeof app.title === 'string') {
        const permission: PendingAppPermission = {
          requestId: request.requestId as string, toolName: request.toolName as string,
          input: (request.input as Record<string, unknown>) ?? {},
          title: typeof request.title === 'string' ? request.title : undefined,
          description: typeof request.description === 'string' ? request.description : undefined,
          autoReviewUnavailable: metadata?.autoReviewUnavailable === true,
          ...(metadata?.autoReviewUnavailable === true && metadata?.autoReviewUnavailableReason === 'quota_exhausted' ? { autoReviewQuotaExhausted: true } : {}),
          autoReviewReason: typeof metadata?.autoReviewReason === 'string' ? metadata.autoReviewReason : undefined,
          suggestions: Array.isArray(request.suggestions) ? request.suggestions : undefined,
          mcpApp: { clientId: app.clientId, serverId: app.serverId, title: app.title, scope: app.scope === 'session' ? 'session' : 'once' },
        };
        setState(sessionId, s => {
          const previous = s.pendingAppPermissions ?? [];
          // Snapshot reconciliation must not re-enable a submitted decision.
          if (previous.some(p => p.requestId === permission.requestId)) return s;
          return { ...s, pendingAppPermissions: [...previous, permission] };
        });
        return;
      }
      const data: CCAgentPermissionRequestPayload = {
        sessionId,
        requestId: request.requestId,
        toolName: (request.toolName as string) ?? '',
        input: (request.input as Record<string, unknown>) ?? {},
        title: typeof request.title === 'string' ? request.title : undefined,
        displayName: typeof request.displayName === 'string' ? request.displayName : undefined,
        description: typeof request.description === 'string' ? request.description : undefined,
        suggestions: Array.isArray(request.suggestions) ? request.suggestions : undefined,
        autoReviewUnavailable: metadata?.autoReviewUnavailable === true,
        ...(metadata?.autoReviewUnavailable === true && metadata?.autoReviewUnavailableReason === 'quota_exhausted' ? { autoReviewQuotaExhausted: true } : {}),
        autoReviewReason: typeof metadata?.autoReviewReason === 'string' && metadata.autoReviewReason.trim()
          ? metadata.autoReviewReason.trim() : undefined,
        sourceDescription: typeof metadata?.imSourceDescription === 'string' ? metadata.imSourceDescription : undefined,
      };
      setState(sessionId, (s) =>
        handleStreamEvent(s, { sessionId, type: 'permission_request', data }),
      );
      return;
    }

    if (request.kind === 'ask_user_question') {
      const data: CCAgentAskUserQuestionPayload & { delivery?: 'async'; isBlocking?: boolean } = {
        sessionId,
        requestId: request.requestId,
        questions: request.questions as CCAgentAskUserQuestionPayload['questions'],
        ...(request.delivery === 'async' ? { delivery: 'async' as const } : {}),
        ...(request.isBlocking === false ? { isBlocking: false } : {}),
      };
      setState(sessionId, (s) =>
        handleStreamEvent(s, { sessionId, type: 'ask_user_question', data, persistId }),
      );
      return;
    }

    if (request.kind === 'plugin_setup') {
      const parsed = parsePendingPluginSetup(request);
      if (!parsed) return;
      setState(sessionId, (s) => {
        const current = s.pendingPluginSetup;
        if (!current) {
          return {
            ...s,
            pendingPluginSetup: parsed,
            pluginSetupViewerState: 'expanded',
            pluginSetupCommandInFlight: null,
            pluginSetupCommandError: null,
          };
        }
        if (current.requestId === parsed.requestId) {
          if (parsed.revision < current.revision) return s;
          const advanced = parsed.revision > current.revision;
          return {
            ...s,
            pendingPluginSetup: parsed,
            pluginSetupCommandInFlight: advanced ? null : s.pluginSetupCommandInFlight,
            pluginSetupCommandError: advanced ? null : s.pluginSetupCommandError,
          };
        }

        const queuedIndex = s.pendingPluginSetupQueue.findIndex(
          (setup) => setup.requestId === parsed.requestId,
        );
        if (queuedIndex >= 0) {
          const queued = s.pendingPluginSetupQueue[queuedIndex];
          if (parsed.revision < queued.revision) return s;
          const nextQueue = s.pendingPluginSetupQueue.slice();
          nextQueue[queuedIndex] = parsed;
          return { ...s, pendingPluginSetupQueue: nextQueue };
        }

        return {
          ...s,
          pendingPluginSetupQueue: [...s.pendingPluginSetupQueue, parsed],
        };
      });
      return;
    }

    if (request.kind === 'plan_review') {
      const data: CCAgentPlanReviewPayload = {
        sessionId,
        requestId: request.requestId,
        plan: (request.plan as string) ?? '',
        planFilePath: (request.planFilePath as string) ?? '',
      };
      setState(sessionId, (s) =>
        handleStreamEvent(s, { sessionId, type: 'plan_review', data, persistId }),
      );
      return;
    }

    if (request.kind === 'issue_confirm') {
      // ephemeral 卡片(同 permission 语义,无 persistId 不落库),直接写 state,
      // 不走 handleStreamEvent —— 它不属于 agent 事件流。
      const draft = request.draft as PendingIssueConfirm['draft'] | undefined;
      // 公开 runtime metadata 必须先 Omit 掉再重建成 unknown:交叉类型做不到这件事
      // (`CindyRegion & unknown` 仍是 `CindyRegion`),那样写会让 TS 以为 IPC 传来的
      // region 已经是合法值,下面的白名单校验看着像在校验、实际没有类型层面的约束。
      const rawEnv = request.env as
        | (Omit<PendingIssueConfirm['env'], 'region' | 'harness' | 'modelId'> & {
            region?: unknown;
            harness?: unknown;
            modelId?: unknown;
          })
        | undefined;
      const submissionIdentity = parseIssueSubmissionIdentity(request.submissionIdentity);
      if (!draft || !rawEnv || !submissionIdentity) return;
      // 新版 Main:平台默认 + 可选 GitHub 身份。旧版 Main:只传已经固定的单一
      // 身份；若它固定为 GitHub，不能凭新版字段再虚构平台切换入口。
      const githubUserIdentity =
        submissionIdentity.kind === 'platform'
          ? parseOptionalGithubUserIdentity(request.githubUserIdentity)
          : undefined;
      const suggestedPublicName =
        submissionIdentity.kind === 'platform'
          ? parseIssueSuggestedPublicName(request.suggestedPublicName)
          : undefined;
      // IPC 值过白名单/单行化：非法值宁可不展示，也不能污染公开确认内容。
      const env = {
        ...rawEnv,
        region: parseIssueEnvRegion(rawEnv.region),
        harness: parseIssueEnvHarness(rawEnv.harness),
        modelId: parseIssueEnvModelId(rawEnv.modelId),
      };
      setState(sessionId, (s) => ({
        ...s,
        pendingIssueConfirm: {
          requestId: request.requestId,
          submitting: s.pendingIssueConfirm?.requestId === request.requestId && s.pendingIssueConfirm.submitting,
          draft,
          env,
          submissionIdentity,
          githubUserIdentity,
          suggestedPublicName,
        },
      }));
      return;
    }

    if (request.kind === 'rename_sessions_confirm') {
      // ephemeral 卡片(同 permission 语义,无 persistId 不落库),直接写 state。
      const rawChanges = Array.isArray(request.changes) ? request.changes : null;
      if (!rawChanges) return;
      const changes = rawChanges
        .map((item) => parseRenameSessionsConfirmItem(item))
        .filter((item): item is PendingRenameSessionsConfirm['changes'][number] => !!item);
      if (changes.length === 0) return;
      setState(sessionId, (s) => ({
        ...s,
        pendingRenameSessionsConfirm: { requestId: request.requestId, changes },
        pendingRemoteDesktopConfirmation: null,
        pendingRemoteDesktopConfirmationQueue: [],
      }));
      return;
    }

    if (request.kind === 'ghost_grant_confirm') {
      // ephemeral 卡片(同 permission 语义,无 persistId 不落库),按首次收到顺序排队,不冲掉并存确认。
      const parsed = parseGhostGrantConfirmRequest(request);
      if (!parsed) return;
      setState(sessionId, (s) => {
        // 如果离线补发曾把同一 requestId 先投影为只读占位，升级为可交互卡时清掉同 ID 占位，保留其它确认。
        const nextRemoteQueue = s.pendingRemoteDesktopConfirmationQueue.filter(
          (item) => item.requestId !== parsed.requestId,
        );
        const nextRemoteCurrent =
          s.pendingRemoteDesktopConfirmation?.requestId === parsed.requestId
            ? (nextRemoteQueue.shift() ?? null)
            : s.pendingRemoteDesktopConfirmation;
        const base =
          nextRemoteCurrent !== s.pendingRemoteDesktopConfirmation ||
          nextRemoteQueue.length !== s.pendingRemoteDesktopConfirmationQueue.length
            ? {
                ...s,
                pendingRemoteDesktopConfirmation: nextRemoteCurrent,
                pendingRemoteDesktopConfirmationQueue: nextRemoteQueue,
              }
            : s;
        const mergeGrant = (
          existing: PendingGhostGrantConfirm,
          incoming: PendingGhostGrantConfirm,
        ): PendingGhostGrantConfirm => {
          const previewByKey = new Map<string, string>();
          for (const item of existing.items) {
            if (item.previewDataUrl) {
              previewByKey.set(`${item.absPath}\0${item.name}\0${item.size}`, item.previewDataUrl);
            }
          }
          return {
            ...incoming,
            submitting: existing.submitting,
            items:
              previewByKey.size === 0
                ? incoming.items
                : incoming.items.map((item) => {
                    if (item.previewDataUrl) return item;
                    const preserved = previewByKey.get(`${item.absPath}\0${item.name}\0${item.size}`);
                    return preserved ? { ...item, previewDataUrl: preserved } : item;
                  }),
          };
        };
        const current = base.pendingGhostGrantConfirm;
        if (!current) {
          return { ...base, pendingGhostGrantConfirm: parsed };
        }
        if (current.requestId === parsed.requestId) {
          return {
            ...base,
            pendingGhostGrantConfirm: mergeGrant(current, parsed),
          };
        }
        const queuedIndex = base.pendingGhostGrantConfirmQueue.findIndex(
          (queued) => queued.requestId === parsed.requestId,
        );
        if (queuedIndex >= 0) {
          const nextQueue = base.pendingGhostGrantConfirmQueue.slice();
          nextQueue[queuedIndex] = mergeGrant(nextQueue[queuedIndex], parsed);
          return { ...base, pendingGhostGrantConfirmQueue: nextQueue };
        }
        return {
          ...base,
          pendingGhostGrantConfirmQueue: [...base.pendingGhostGrantConfirmQueue, parsed],
        };
      });
      return;
    }
  };

  const handleLiveInteractionRequestRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) {
      const payload = raw as { sessionId?: unknown; request?: { requestId?: unknown; kind?: unknown } } | null;
      log.warn('dropped stale live interaction request', {
        sessionId: typeof payload?.sessionId === 'string' ? payload.sessionId : undefined,
        requestId: typeof payload?.request?.requestId === 'string' ? payload.request.requestId : undefined,
        kind: typeof payload?.request?.kind === 'string' ? payload.request.kind : undefined,
      });
      return;
    }
    const sessionId = (raw as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      bumpInteractionReconcileEpoch(sessionId);
    }
    handleInteractionRequestRaw(raw, ingress);
  };
  bindIpc(
    window.electronAPI.maker.onInteractionRequest,
    (raw, ownerStamp) =>
      handleLiveInteractionRequestRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'maker-interaction-request',
  );
  // 模块级桥接:供 reconcilePendingInteractions(打开/重连会话时的快照重建)复用同一套
  // 按 kind 分发逻辑。handler 只依赖模块级 setState/handleStreamEvent,无闭包局部状态,引用安全。
  applyInteractionRequestRef = (raw, source) =>
    handleInteractionRequestRaw(raw, {}, source?.remoteDeviceId);

  // ── Maker interaction dismissed: setPermissionMode 切换 / close 时关掉对话框 ──
  const handleInteractionDismissedRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; requestId?: string; reason?: string } | null;
    if (!payload?.sessionId || !payload.requestId) return;
    // 老 CCAgentPermissionDismissedPayload 要 reason / resolvedAs union 字面值。
    // maker 端 reason 是字符串自由文本(如 'session_closed'/'mode_changed_to_xx'),
    // 落在 union 之外的就 cast 一下 —— renderer 只用它清 pending 状态, 不读 reason 字段。
    const dismissPayload = payload as {
      sessionId: string;
      requestId: string;
      reason?: string;
      resolvedAs?: 'allow' | 'deny';
      decision?: unknown;
      withdrawalReason?: string;
    };
    // reason==='resolved' 时 main 会带上决策内容(ask 的 answers / plan 的 behavior+reason);
    // 透传给 permission_dismissed 处理,让被点中的 ask/plan 卡片翻成「已回答」而非 expired。
    const data = {
      sessionId: dismissPayload.sessionId,
      requestId: dismissPayload.requestId,
      reason: dismissPayload.reason ?? 'mode_changed_to_bypassPermissions',
      resolvedAs: dismissPayload.resolvedAs ?? 'deny',
      decision: dismissPayload.decision,
      withdrawalReason: dismissPayload.withdrawalReason,
    };
    const sessionId = payload.sessionId;
    setState(sessionId, (s) =>
      handleStreamEvent(s, { sessionId, type: 'permission_dismissed', data }),
    );
  };
  const handleLiveInteractionDismissedRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const sessionId = (raw as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      bumpInteractionReconcileEpoch(sessionId);
    }
    handleInteractionDismissedRaw(raw, ingress);
  };
  bindIpc(
    window.electronAPI.maker.onInteractionDismissed,
    (raw, ownerStamp) =>
      handleLiveInteractionDismissedRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'maker-interaction-dismissed',
  );

  // Main 端写库的消息推送(接管路径 persistUserMessage / persistAssistantMessage),也复用给
  // device-link 远程会话(被控端 messages:created 经 onRemotePush 转发,注入同一套 in-memory state)。
  function handleMessageCreatedRaw(raw: unknown, ingress: LiveIngressContext = {}): void {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; message?: Message } | null;
    if (!payload?.sessionId || !payload.message) return;
    const { sessionId, message } = payload;
    getRemoteHistoryView(sessionId)?.invalidate();
    if (isBeforeOrAtRendererClearBoundary(sessionId, message.createdAt)) return;
    const [mapped] = mapServerMessages([message]);
    if (!mapped) return;
    if (mapped.role === 'tool_use' || mapped.role === 'tool_result') durableToolRows.add(mapped);
    traceRemoteSendEcho(mapped.clientId, mapped.role);
    const ownedQueueInput = mapped.role === 'user' &&
      remoteOptimisticSendRecords(sessionId)?.get(mapped.clientId)?.deliveryMode === 'queue';
    clearRemoteOptimisticSend(sessionId, mapped.clientId);
    if (ownedQueueInput) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
    const current = getOrCreateState(sessionId);
    const existing = current.messages.find((candidate) => candidate.clientId === mapped.clientId);
    if (existing?.cacheHydrated || existing?.cacheReceipt) {
      // This is a live body now; it must not inherit the replaced cache's order or provenance.
      mapped.cacheHydrated = false;
      mapped.cacheReceipt = message.cacheReceipt;
    }
    if (mapped.systemCardType?.startsWith('cindy-make')) {
      // A late update to an older preparation card must not replace the current result.
      const existingIndex = existing ? current.messages.indexOf(existing) : -1;
      const newerMessage = current.messages.some(
        (candidate, index) =>
          candidate.clientId !== mapped.clientId &&
          candidate.createdAt &&
          mapped.createdAt &&
          (candidate.createdAt > mapped.createdAt ||
            (candidate.createdAt === mapped.createdAt && existingIndex >= 0 && index > existingIndex)),
      );
      if (!newerMessage)
        applyCindyMakeCardAttention(sessionId, existing, mapped, _activeViewSessions.has(sessionId));
    }
    const isLiveToolEcho =
      existing?.role === mapped.role &&
      (mapped.role === 'tool_use' || mapped.role === 'tool_result');
    const userAwaitsHistoryView =
      mapped.role === 'user' && isAwaitingHistoryView(sessionId, mapped.clientId);
    // Stop 会乐观置 Idle，但真正的 interrupt 可能还在 IPC 队列里；此时旧 turn 继续喷出的
    // live tool + DB echo 仍必须走批通知，否则按钮一按下就退化回事故中的逐行 React fan-out。
    // 后台会话（这个窗口从没打开过）也走批通知：它的行随后还要过一遍 MEM-OPT-3 的裁剪，
    // 裁剪本身也是一次状态写入 —— 若这里同步通知，裁剪再排一次延迟通知，
    // 同一批落库广播就会让侧栏刷新两次（两次都在用户看不见的后台会话上）。
    const deferNotification =
      current.agentStatus.isRunning || current.isStreaming || isLiveToolEcho
      || _isBackgroundOnlySession(sessionId);
    setState(
      sessionId,
      (s) => {
        const hydrateOptions = {
          preserveExistingToolResultContent: true,
          preserveExistingCodexPlanContent: true,
        } as const;
        const existingIdx = s.messages.findIndex((m) => m.clientId === mapped.clientId);
        const existing = existingIdx >= 0 ? s.messages[existingIdx] : undefined;
        const canHydrateInPlace =
          existing !== undefined &&
          existing.role === mapped.role &&
          (mapped.role === 'tool_use' || mapped.role === 'tool_result');
        if (canHydrateInPlace) {
          // live tool 事件先建行、DB onCreated 随后回声是事故现场的绝大多数路径。
          // 位置已经确定，直接原位 hydrate；旧实现仍调用 mergeMessages，导致每一条
          // 回声都对不断增长的整段消息重新遍历并排序，1,500+ 行时拖死 Renderer。
          // 仅限 tool 行：thinking 的 persisted createdAt 会回填块开始时间，必须让
          // mergeMessages 重排；assistant 等其它角色也保留原有权威时间线语义。
          const hydrated = hydratePersistedMessage(existing, mapped, hydrateOptions);
          if (hydrated.content === mapped.content && hydrated.toolInput === mapped.toolInput) durableToolRows.add(hydrated);
          if (hydrated === existing) return s;
          const nextMessages = s.messages.slice();
          nextMessages[existingIdx] = hydrated;
          return {
            ...s,
            messages: nextMessages,
            isFirstMessage: mapped.role === 'user' ? false : s.isFirstMessage,
          };
        }
        const merged = mergeMessages([mapped], s.messages, hydrateOptions);
        const nextMessages = userAwaitsHistoryView
          ? reserveEchoedLocalUser(sessionId, s, merged, mapped.clientId)
          : merged;
        const pendingQueue = s.pendingQueue.filter(
          (item) => item.pendingBatchDispatch || item.clientId !== mapped.clientId,
        );
        if (nextMessages === s.messages && pendingQueue.length === s.pendingQueue.length) return s;
        return {
          ...s,
          messages: nextMessages,
          pendingQueue,
          isFirstMessage: mapped.role === 'user' ? false : s.isFirstMessage,
        };
      },
      { deferNotification },
    );
    // 这个窗口从没打开过的会话：只留最近一小段（MEM-OPT-3）。所有窗口都会收到
    // 每个会话的消息广播，不压住的话几十个后台任务的 tool 行会把渲染器堆顶到几个 GiB。
    // 放在合并之后：新行本身也要一起过预算（单行超预算的大 tool 行会被丢掉）。
    const mergedState = sessions.get(sessionId);
    if (mergedState) {
      if (_isBackgroundOnlySession(sessionId)) _ensureSoftEvictionTimer();
      _capUnopenedSessionMessages(sessionId, mergedState);
    }
  }

  // 消息本地删除推送:本机多窗口与 device-link 控制端共用同一 reducer。
  // 新 payload 一次带齐整轮 clientIds；旧 host 仍回退到单个 clientId。
  function handleMessageDeletedRaw(raw: unknown, ingress: LiveIngressContext = {}): void {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as {
      sessionId?: string;
      clientId?: string;
      clientIds?: unknown;
    } | null;
    if (!payload?.sessionId) return;
    const clientIds = Array.isArray(payload.clientIds)
      ? payload.clientIds.filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        )
      : typeof payload.clientId === 'string' && payload.clientId.length > 0
        ? [payload.clientId]
        : [];
    removeMessagesByClientIds(payload.sessionId, clientIds);
  }

  function handleUsageMessageTurnCostRaw(raw: unknown, ingress: LiveIngressContext = {}): void {
    if (!isCurrentLiveIngress(ingress)) return;
    const p = raw as {
      sessionId?: string;
      clientId?: string;
      turnMoney?: unknown;
      turnCostUsd?: number;
      turnCostIsEstimate?: boolean;
      userTurnMoney?: unknown;
      userTurnCostUsd?: number;
      userTurnCostIsEstimate?: boolean;
      turnUsageDetails?: unknown;
    } | null;
    if (!p?.sessionId || !p.clientId) return;
    getRemoteHistoryView(p.sessionId)?.invalidate();
    const turnCostIsEstimate = p.turnCostIsEstimate === true;
    const turnUsageDetails = normalizeTurnUsageDetails(p.turnUsageDetails);
    const normalizedTurnMoney = normalizeRegionalMoney(p.turnMoney);
    const legacyTurnCostUsd =
      typeof p.turnCostUsd === 'number' && p.turnCostUsd > 0
        ? resolveEstimatedTurnCostUsd(p.turnCostUsd, turnCostIsEstimate, turnUsageDetails)
        : undefined;
    const turnMoney =
      normalizedTurnMoney ??
      (legacyTurnCostUsd !== undefined ? legacyUsdMoney(legacyTurnCostUsd) : undefined);
    const { sessionId, clientId } = p;
    // 用户轮累计与当前 segment 金额是**两个独立事实**,必须各自判定 —— 一次用户请求
    // 含多个 SDK segment 时,前面的 segment 有真实费用、收尾 segment 缺报价,payload
    // 就只有 userTurnMoney + turnUsageDetails。把累计金额的解析放在 turnMoney 分支
    // 之内,这一轮已经花掉的钱会被 token 顶掉(不变量正本见 shared/turnCostPayload.ts)。
    const userTurnMoney =
      normalizeRegionalMoney(p.userTurnMoney) ??
      (typeof p.userTurnCostUsd === 'number' && p.userTurnCostUsd > 0
        ? legacyUsdMoney(p.userTurnCostUsd)
        : undefined);
    const userTurnCostUsd =
      typeof p.userTurnCostUsd === 'number' && p.userTurnCostUsd > 0
        ? p.userTurnCostUsd
        : undefined;
    const userTurnCostPatch = userTurnMoney
      ? {
          userTurnMoney,
          ...(userTurnCostUsd ? { userTurnCostUsd } : {}),
          userTurnCostIsEstimate: p.userTurnCostIsEstimate === true,
        }
      : {};
    // 无当前 segment 金额 = main 的 recordTurnUsageOnMessage(算不出报价的轮次):
    // 更新明细 + 可能存在的整轮累计,让 action bar 优先显示已花的钱、否则退回 token。
    // 三者都没有才是真的无事可做。
    if (!turnMoney || !(turnMoney.amount > 0)) {
      if (!turnUsageDetails && !userTurnMoney) return;
      setState(sessionId, (s) => {
        const idx = s.messages.findIndex((m) => m.clientId === clientId);
        if (idx < 0) return s;
        const msgs = s.messages.slice();
        msgs[idx] = {
          ...msgs[idx],
          ...userTurnCostPatch,
          ...(turnUsageDetails ? { turnUsageDetails } : {}),
        };
        return { ...s, messages: msgs };
      });
      return;
    }
    const resolvedTurnCostUsd = turnMoney.currency === 'USD' ? turnMoney.amount : undefined;
    setState(sessionId, (s) => {
      const idx = s.messages.findIndex((m) => m.clientId === clientId);
      if (idx < 0) return s;
      const msgs = s.messages.slice();
      msgs[idx] = {
        ...msgs[idx],
        turnMoney,
        ...(resolvedTurnCostUsd !== undefined ? { turnCostUsd: resolvedTurnCostUsd } : {}),
        turnCostIsEstimate,
        ...userTurnCostPatch,
        ...(turnUsageDetails ? { turnUsageDetails } : {}),
      };
      return { ...s, messages: msgs };
    });
  }

  // 模型降级标记实时推送(main 的 modelMismatchBroadcaster,与 turn-cost 同款
  // 「落库 agent_meta + 广播」两路;历史加载路径由 buildChatMessages 兜底)。
  function handleUsageMessageModelMismatchRaw(
    raw: unknown,
    ingress: LiveIngressContext = {},
  ): void {
    if (!isCurrentLiveIngress(ingress)) return;
    const p = raw as {
      sessionId?: string;
      clientId?: string;
      modelMismatch?: { selected?: unknown; actual?: unknown; providerName?: unknown } | null;
    } | null;
    if (!p?.sessionId || !p.clientId) return;
    const mm = p.modelMismatch;
    if (
      !mm ||
      typeof mm.selected !== 'string' ||
      !mm.selected ||
      typeof mm.actual !== 'string' ||
      !mm.actual
    )
      return;
    const { sessionId, clientId } = p;
    const providerName =
      typeof mm.providerName === 'string' && mm.providerName.trim()
        ? mm.providerName.trim()
        : undefined;
    const modelMismatch = {
      selected: mm.selected,
      actual: mm.actual,
      ...(providerName ? { providerName } : {}),
    };
    setState(sessionId, (s) => {
      const idx = s.messages.findIndex((m) => m.clientId === clientId);
      if (idx < 0) return s;
      const msgs = s.messages.slice();
      msgs[idx] = { ...msgs[idx], modelMismatch };
      return { ...s, messages: msgs };
    });
  }

  // ── device-link:被控端转发回来的 renderer 广播事件,喂进上面同一套 handler ──
  // payload = { deviceId, channel, payload };按原 channel 路由到对应 handler,
  // 按 sessionId 命中既有 reducer —— 远程会话因此和本地会话共用一套流式 / 审批 / 消息渲染。
  // 控制端是纯镜像:被控端的 sessions / messages 读模型变更也由这里驱动 remoteProjectsStore,
  // 不做任何乐观预测(被控端 = 单一真相源)。
  bindIpc(
    // 可选调用兜底:测试 / HMR 先于 main 重启时 window.electronAPI.deviceLink 可能尚未注入,
    // 直接取 .onRemotePush 会让 initGlobalListeners 整体崩掉(与下方 onUsageMessageTurnCost 同款防御)。
    (cb: (data: unknown, ownerStamp?: unknown) => void) =>
      window.electronAPI.deviceLink?.onRemotePush?.(cb),
    (raw, localOwnerStamp) => {
      if (!isCurrentLocalLiveIngress(localOwnerStamp)) return;
      const push = raw as {
        deviceId?: string;
        channel?: string;
        payload?: unknown;
        ownerStamp?: unknown;
        sourceEpoch?: number;
      } | null;
      if (!push?.channel) return;
      const remoteIngress: LiveIngressContext = push.deviceId
        ? {
            remoteDeviceId: push.deviceId,
            ownerStamp: push.ownerStamp,
            sourceEpoch: push.sourceEpoch,
            ownerStampPresent: Object.prototype.hasOwnProperty.call(push, 'ownerStamp'),
          }
        : {};
      if (!isCurrentLiveIngress(remoteIngress)) return;
      const inboundPayload = push.payload as {
        sessionId?: string;
        patch?: Record<string, unknown>;
      } | null;
      const inboundSid = inboundPayload?.sessionId;
      const terminalPatch =
        push.channel === 'local-db:sessions:patched' &&
        push.deviceId !== undefined &&
        typeof inboundSid === 'string' &&
        (inboundPayload?.patch?.status === 'deleted' ||
          inboundPayload?.patch?.status === 'archived');
      // A terminal patch itself establishes the tombstone.  Every later frame
      // for that device/session is ignored until an authoritative active
      // snapshot proves an archived task was explicitly restored.
      if (terminalPatch) {
        markRemoteTerminalSessionTombstone(
          push.deviceId!,
          inboundSid!,
          inboundPayload?.patch?.status as 'deleted' | 'archived',
        );
      } else if (
        push.deviceId &&
        inboundSid &&
        isRemoteTerminalSessionTombstoned(inboundSid, push.deviceId)
      ) {
        if (
          push.channel === 'local-db:sessions:patched' &&
          inboundPayload?.patch?.status === 'active'
        ) {
          requestRemoteReseed(push.deviceId);
        }
        return;
      }
      // stall 看门狗信号:只用重会话流刷新 lastInboundEventAt。列表级轻量 activity/patch
      // 可能仍在持续抵达,但 maker:event 重 topic 已经断流;若这里也刷新会掩盖卡死。
      if (push.channel === SESSION_SYNC_CHANNEL
        && (!inboundSid || remoteProjectsStore.getSessionDeviceId(inboundSid) !== push.deviceId)) return;
      const inboundHasPersistId =
        typeof (push.payload as { persistId?: unknown } | null)?.persistId === 'string';
      const isDurableMessagePush =
        push.channel === 'local-db:messages:created' ||
        (push.channel === 'maker:event' && inboundHasPersistId);
      const inboundEvent = (push.payload as { event?: unknown } | null)?.event as
        { type?: unknown; data?: { isFinal?: unknown; isFullText?: unknown } }
        | null
        | undefined;
      const isOrdinaryStreamingTextDelta =
        push.channel === 'maker:event' &&
        inboundEvent?.type === 'text' &&
        inboundEvent.data?.isFinal === false &&
        inboundEvent.data?.isFullText !== true;
      const listMessage = (push.payload as { listMessage?: unknown } | null)?.listMessage === true;
      if (listMessage && inboundSid && !_activeViewSessions.has(inboundSid)) {
        if (!_lastViewedAt.has(inboundSid)) _lastViewedAt.set(inboundSid, Date.now());
        _ensureSoftEvictionTimer();
      }
      if (push.deviceId && inboundSid && isDurableMessagePush && !isOrdinaryStreamingTextDelta && !listMessage) {
        scheduleRemoteMessageRepair(inboundSid);
      }
      if (inboundSid && isRemoteHeavyInboundChannel(push.channel)) _markInboundEvent(inboundSid);
      if (inboundSid) {
        const view = getRemoteHistoryView(inboundSid);
        if (view && push.channel === HISTORY_WORK_PATCH_CHANNEL) view.applyWorkPatch(push.payload as HistoryWorkPatch);
        else if (view && ['maker:history-view-changed', 'local-db:messages:created', 'maker:status-changed'].includes(push.channel)) view.invalidate();
      }
      switch (push.channel) {
        case SESSION_SYNC_CHANNEL: {
          let preserveClientIds: ReadonlySet<string> | undefined;
          consumeRemoteSessionSync(push.payload, {
            applyEvent: (event) => {
              handleMakerEventRaw(event, remoteIngress);
              const row = sessions.get(event.sessionId as string)?.messages.find(
                (message) => message.clientId === event.persistId && message.isStreaming,
              );
              if (row) preserveClientIds = new Set([row.clientId]);
            },
            invalidateHistory: (sessionId) => {
              const state = sessions.get(sessionId);
              if (!state) return;
              if (listMessage) {
                bumpMessagesEpoch(sessionId);
                setState(sessionId, current => ({ ...current, historyLoaded: false }));
                return;
              }
              if (getRemoteHistoryView(sessionId)) {
                // resyncRequired also repairs unrelated durable rows; a full
                // text snapshot only protects its own live block.
                void reconcileRemoteMessages(sessionId, {
                  force: true, repair: true, freshHistory: true, preserveClientIds,
                });
                return;
              }
              if (!state.historyLoaded) {
                // Purely background sessions never opened/prefetched in this window must
                // not be promoted into full remote history reads (which would also create
                // an active HistoryViewController that keeps refreshing on every push).
                if (
                  !_activeViewSessions.has(sessionId) &&
                  _isBackgroundOnlySession(sessionId) &&
                  !_historyFetchInFlight.has(sessionId) &&
                  !_historyLoadOrigin.has(sessionId)
                ) {
                  bumpMessagesEpoch(sessionId);
                  return;
                }
                // A first page captured before the repair must not clear its
                // meaning. Existing invalidated-load settlement starts one new read.
                bumpMessagesEpoch(sessionId);
                ensureInitialMessages(sessionId);
                return;
              }
              void reconcileRemoteMessages(sessionId, {
                force: true, repair: true, preserveClientIds,
              });
            },
          });
          break;
        }
        case 'maker:event':
          handleMakerEventRaw(push.payload, remoteIngress);
          break;
        case 'maker:status-changed':
          handleMakerStatusRaw(push.payload, remoteIngress);
          break;
        case 'maker:input:projection':
          if (!push.deviceId) break;
          handleInputProjectionRaw(push.payload, push.deviceId, remoteIngress);
          break;
        case 'maker:interaction-request':
          handleLiveInteractionRequestRaw(push.payload, remoteIngress);
          break;
        case 'maker:interaction-dismissed':
          handleLiveInteractionDismissedRaw(push.payload, remoteIngress);
          break;
        case 'local-db:messages:created': {
          // 远程会话的持久化消息(接管路径)→ 注入 in-memory state(同本机)。
          const payload = push.payload as { sessionId?: string; message?: Message };
          const row = payload?.message && listMessage
            ? { ...payload.message, cacheReceipt: nextHistoryCacheReceipt() } : payload?.message;
          handleMessageCreatedRaw({ ...payload, message: row }, remoteIngress);
          if (listMessage && options.ownsRemoteListCache !== false && push.deviceId && inboundSid) {
            if (row && !isBeforeOrAtRendererClearBoundary(inboundSid, row.createdAt)) persistListMessage(push.deviceId, inboundSid, row);
          }
          break;
        }
        case 'local-db:messages:deleted':
          handleMessageDeletedRaw(push.payload, remoteIngress);
          break;
        case 'usage:message-turn-cost':
          handleUsageMessageTurnCostRaw(push.payload, remoteIngress);
          break;
        case 'usage:message-model-mismatch':
          handleUsageMessageModelMismatchRaw(push.payload, remoteIngress);
          break;
        case 'usage:session-spend-changed': {
          // 被控端 session 终身累计 cost 落库推送(sessionSpendBroadcaster 走裸 UPDATE、
          // 不发 sessions:patched)→ 镜像进远程项目分片;打开中的远程会话底部 $ chip 经
          // session.totalCostUsd → useSessionSpend 初值重置显示最新值。
          const p = push.payload as {
            sessionId?: string;
            totalMoney?: unknown;
            totalCostUsd?: number;
            totalCostUsdIsApproximate?: boolean;
          } | null;
          const totalMoney =
            normalizeRegionalMoney(p?.totalMoney) ??
            (typeof p?.totalCostUsd === 'number' &&
            Number.isFinite(p.totalCostUsd) &&
            p.totalCostUsd >= 0
              ? legacyUsdMoney(p.totalCostUsd)
              : undefined);
          if (push.deviceId && p?.sessionId && totalMoney) {
            remoteProjectsStore.applyPatch(push.deviceId, p.sessionId, {
              totalMoney,
              ...(typeof p.totalCostUsd === 'number' ? { totalCostUsd: p.totalCostUsd } : {}),
              ...(p.totalCostUsdIsApproximate !== undefined && { totalCostUsdIsApproximate: p.totalCostUsdIsApproximate }),
            });
          }
          break;
        }
        case 'usage:session-tokens-changed': {
          // 同上:session 终身累计 token 镜像(chip tooltip 的 token 累计行)。
          const p = push.payload as { sessionId?: string; totalTokens?: number } | null;
          if (
            push.deviceId &&
            p?.sessionId &&
            typeof p.totalTokens === 'number' &&
            Number.isFinite(p.totalTokens) &&
            p.totalTokens >= 0
          ) {
            remoteProjectsStore.applyPatch(push.deviceId, p.sessionId, {
              totalTokenUsage: p.totalTokens,
            });
          }
          break;
        }
        case 'local-db:task-tags:changed': {
          if (!push.deviceId) break;
          const tags = normalizeTaskTags((push.payload as { tags?: unknown })?.tags, 256);
          remoteProjectsStore.applyTagCatalog(push.deviceId, tags);
          emitTaskTagCatalog(push.deviceId, tags);
          break;
        }
        case 'local-db:sessions:patched': {
          // 被控端会话元数据 / 设置变更 → 就地镜像到远程项目分片(取代乐观覆盖)。
          const p = push.payload as { sessionId?: string; patch?: Record<string, unknown> } | null;
          if (push.deviceId && p?.sessionId && p.patch) {
            applySessionRebalancePreferencePatch(p.sessionId, p.patch, push.deviceId);
            const terminal = p.patch.status === 'deleted' || p.patch.status === 'archived';
            if (!terminal && isRemoteTerminalSessionTombstoned(p.sessionId, push.deviceId)) {
              if (p.patch.status === 'active') requestRemoteReseed(push.deviceId);
              break;
            }
            const ownsSession = getStickySessionDeviceId(p.sessionId) === push.deviceId;
            if (Object.prototype.hasOwnProperty.call(p.patch, 'clearedAt')) {
              observeRemoteInputClearBoundary(p.sessionId, p.patch.clearedAt);
              if (!terminal && ownsSession && typeof p.patch.clearedAt === 'string' && getRemoteHistoryView(p.sessionId)) {
                reloadMessages(p.sessionId);
              }
            }
            remoteProjectsStore.applyPatch(push.deviceId, p.sessionId, p.patch);
            if (terminal && ownsSession) {
              // A background task can be deleted or archived from another
              // controller while this renderer still owns an offline outbox.
              // Retire it at the authoritative push boundary so reconnect
              // cannot dispatch into a task that no longer exists.
              removeRemoteSessionActivityEntry(p.sessionId, push.deviceId);
              _purgeSession(p.sessionId);
              break;
            }
            // fast 开关读 chat in-memory,分片更新不灌它 → 这里把 fastMode 同步进来(以被控端为准)。
            // 仅同步本窗口已有 chat slice 的会话：未打开的远端会话已写入 remoteProjectsStore，
            // 打开时由 ensureInitialMessages / sessions:get 水合，避免无关列表广播建壳挤爆 LRU。
            if (sessions.has(p.sessionId)) {
              mirrorSessionFields(p.sessionId, p.patch);
            }
            // 会话在被控端被删除 / 归档 → 同步清掉活动镜像,避免孤儿状态点。
            if (terminal) {
              removeRemoteSessionActivityEntry(p.sessionId, push.deviceId);
            }
          }
          break;
        }
        case 'local-db:sessions:activity': {
          // 被控端灵动岛 relay 的列表级实时活动(phase / attention)→ 控制端远程会话行
          // 右侧状态槽(error 红 / awaiting 蓝 / running spinner / 完成未读绿)。
          // 与手机端 applySessionActivity 同一套保留语义,详见 remoteSessionActivityStore。
          if (push.deviceId) applyRemoteSessionActivity(push.deviceId, push.payload);
          break;
        }
        case 'local-db:sessions:created':
          // 无 row 数据 → 重拉该设备会话列表(reconcile,非直接造壳)。
          if (push.deviceId) requestRemoteReseed(push.deviceId);
          break;
        case 'local-db:session:error-persisted': {
          // 被控端 terminal error 落库脏信号 → 让控制端已加载历史的远程会话同样失效,
          // 下次用户打开该会话时从被控端重拉,error 卡得以正常出现。
          // 当前正在被查看的会话:保留 live ErrorBanner 不干扰,但登记 pending,离开时再清。
          const ep = push.payload as { sessionId?: string; persistId?: string } | null;
          if (ep?.sessionId) {
            applyErrorPersistedDirtySignal(
              ep.sessionId,
              typeof ep.persistId === 'string' ? ep.persistId : undefined,
            );
          }
          break;
        }
        case 'maker:session-model-pref:changed': {
          // 旧被控端 / 旧控制端的 session-scoped pref 回流兼容:只更新当前控制端显示镜像,
          // 不碰本机 providerModelMemory、不回写被控端。新链路以 NEW_MAKER_DRAFT_CHANGED 的
          // providerModelMemory 全量镜像为权威。
          const p = push.payload as {
            sessionId?: string;
            agent?: AgentKind;
            providerId?: string;
            model?: string;
            effort?: string;
            fast?: boolean | 'ultrafast';
          } | null;
          if (p?.sessionId && p.agent && p.providerId && p.model) {
            const scopeKey = `session:${p.sessionId}`;
            if (p.effort !== undefined) {
              setMirrorEffort(scopeKey, p.agent, p.providerId, p.model, p.effort as Effort);
            }
            if (p.fast !== undefined) {
              setMirrorFast(scopeKey, p.agent, p.providerId, p.model, p.fast);
            }
          }
          break;
        }
        default:
          break;
      }
    },
    'device-link-remote-push',
  );

  // ── device-link:会话来源解析后重载历史 ──
  // remoteProjectsStore 注入 / 变更某会话的 deviceId(bootstrap / reseed / patch)时,
  // 把启动竞速里以 origin=undefined 误命中本机空库的已打开远程会话重载一次(经隧道拉真历史)。
  // 纯来源漂移驱动,正常 patched 推送(current===loaded)不误重载。teardown 时随其它监听一并清。
  {
    const unsub = remoteProjectsStore.subscribe(() => {
      for (const [sessionId, entry] of remoteHistoryViews) {
        const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
        if (deviceId) entry.view?.setNetworkAvailable(!isRemoteDeviceMarkedDisconnected(deviceId));
      }
      // Snapshot/reseed can be the first clear signal (the projection or patch
      // may have been dropped). Reconcile boundaries before any subscriber or
      // outbox pump can observe the new shard.
      observeRemoteInputClearBoundariesFromSnapshot();
      releaseArchivedRemoteTerminalTombstones();
      reconcileOpenSessionOrigins();
      // A remote shard can be reseeded before the relay presence event reaches
      // this renderer. Treat that as a reconnect edge for the in-memory outbox.
      const remoteOutboxSessionIds = new Set([
        ...remoteOptimisticSends.keys(),
        ...remoteClearFences.keys(),
      ]);
      for (const sessionId of remoteOutboxSessionIds) {
        clearRemoteInputProjectionProbeFailure(sessionId);
        void retryRemoteClearFence(sessionId);
        void pumpRemoteOptimisticSends(sessionId);
      }
    });
    ipcUnsubscribers.push(typeof unsub === 'function' ? unsub : () => {});
  }

  // device-link exposes both the relay status and per-device presence. They
  // are optional in older test bridges / older preload snapshots, so a missing
  // callback must not prevent the rest of the maker listeners from installing.
  bindIpc(
    (cb: (data: unknown, ownerStamp?: unknown) => void) =>
      window.electronAPI.deviceLink?.onStatusChanged?.(cb as never),
    (raw, ownerStamp) => {
      if (
        !isCurrentLiveIngress({
          ownerStamp,
          ownerStampPresent: ownerStamp !== undefined,
        })
      ) {
        return;
      }
      const change = raw as { status?: string; dataPathChangedDeviceId?: string } | null;
      if (change?.status !== 'online' || change.dataPathChangedDeviceId) {
        for (const records of remoteOptimisticSends.values()) {
          for (const record of records.values()) {
            if (!change?.dataPathChangedDeviceId || record.deviceId === change.dataPathChangedDeviceId) {
              record.receiptEpoch = (record.receiptEpoch ?? 0) + 1;
            }
          }
        }
      }
      if (change?.status !== 'online') return;
      const remoteOutboxSessionIds = new Set([
        ...remoteOptimisticSends.keys(),
        ...remoteClearFences.keys(),
      ]);
      for (const sessionId of remoteOutboxSessionIds) {
        clearRemoteInputProjectionProbeFailure(sessionId);
        void retryRemoteClearFence(sessionId);
        pumpRemoteOptimisticSendsAfterCurrent(sessionId);
      }
    },
    'device-link-status-changed-for-outbox',
  );
  bindIpc(
    (cb: (data: unknown, ownerStamp?: unknown) => void) =>
      window.electronAPI.deviceLink?.onPresenceChanged?.(cb as never),
    (raw, ownerStamp) => {
      if (
        !isCurrentLiveIngress({
          ownerStamp,
          ownerStampPresent: ownerStamp !== undefined,
        })
      ) {
        return;
      }
      const presence = raw as { deviceId?: string; online?: boolean } | null;
      if (!presence?.deviceId) return;
      const wasOnline = remotePresenceOnlineByDevice.get(presence.deviceId);
      remotePresenceOnlineByDevice.set(presence.deviceId, presence.online === true);
      if (wasOnline !== presence.online) {
        for (const records of remoteOptimisticSends.values()) {
          for (const record of records.values()) {
            if (record.deviceId === presence.deviceId) record.receiptEpoch = (record.receiptEpoch ?? 0) + 1;
          }
        }
      }
      if (presence.online !== true) return;
      // Only a real offline -> online edge may indicate that the controlled
      // process restarted and reset its local owner generation. Busy/name/
      // settings presence updates also carry online=true; those must retain
      // the monotonic fence so a late older frame stays rejected.
      if (wasOnline !== true) resetRemoteDataOwnerPushFence(presence.deviceId);
      for (const [sessionId, records] of remoteOptimisticSends) {
        if ([...records.values()].some((record) => record.deviceId === presence.deviceId)) {
          clearRemoteInputProjectionProbeFailure(sessionId, presence.deviceId);
          pumpRemoteOptimisticSendsAfterCurrent(sessionId);
        }
      }
      for (const [sessionId, fence] of remoteClearFences) {
        if (fence.deviceId === presence.deviceId) void retryRemoteClearFence(sessionId);
      }
    },
    'device-link-presence-changed-for-outbox',
  );

  // ── Main 端写库的消息推送 (e.g. feishu /ctr 接管路径下 persistUserMessage /
  //   persistAssistantMessage) ──
  // renderer 自己发出的 user 消息已经乐观 push 过, 落库后这条 broadcast 也会到,
  //   按 clientId dedupe 避免重复显示。
  // 接管路径下 main 端写的 user/assistant 消息 renderer 没乐观 push,
  //   这里直接补进 messages 数组让 UI 立刻看到。
  bindIpc(
    window.electronAPI.localDb.messages.onCreated,
    (raw, ownerStamp) =>
      handleMessageCreatedRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'local-db-messages-created',
  );
  bindIpc(
    (cb: (data: unknown, ownerStamp?: unknown) => void) =>
      window.electronAPI.localDb.messages.onDeleted?.(cb),
    (raw, ownerStamp) =>
      handleMessageDeletedRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'local-db-messages-deleted',
  );

  // ── terminal error 脏信号 ──
  // terminal error 行落库后 main 发此信号(不走 messages:created,避免 live 会话
  // ErrorBanner + ErrorMessageCard 双显示)。
  // 只对真后台(非 streaming、且未被 activeView 查看)的会话做两件事:
  //   1. historyLoaded=true → 置 false,下次用户打开时 ensureInitialMessages 重拉。
  //   2. store.error 存在(live ErrorBanner) → 清掉,让重拉后 ErrorMessageCard 独自出现。
  // 正在被查看的会话跳过:它们有 live ErrorBanner(含 Retry/Cancel),不应被脏信号干扰。
  bindIpc(
    (cb: (data: unknown, ownerStamp?: unknown) => void) =>
      window.electronAPI.localDb.messages.onErrorPersisted?.(cb),
    (raw: unknown, ownerStamp?: unknown) => {
      if (
        !isCurrentLiveIngress({
          ownerStamp,
          ownerStampPresent: ownerStamp !== undefined,
        })
      ) {
        return;
      }
      const p = raw as { sessionId?: string; persistId?: string } | null;
      if (!p?.sessionId) return;
      applyErrorPersistedDirtySignal(
        p.sessionId,
        typeof p.persistId === 'string' ? p.persistId : undefined,
      );
    },
    'local-db-session-error-persisted',
  );

  // ── per-turn 费用推送 (turnCostBroadcaster) ──
  // main 在 turn 结束后把该轮费用 patch 进最后一条 assistant 的 agent_meta 并广播;
  // 这里按 clientId 找到消息补上字段(MessageActionBar 显示)。消息不在内存
  // (会话未打开 / 已被 rewind) → no-op,后开窗口走历史加载读 agent_meta 同源补齐。
  // 可选调用兜底:renderer HMR 先于 main 重启时老 preload 没有这个 fanOut,
  // 直接取值会让 initGlobalListeners 整体崩掉(费用推送丢了无妨,历史加载兜底)。
  bindOptionalIpc(
    window.electronAPI.onUsageMessageTurnCost,
    window.electronAPI,
    (raw, ownerStamp) =>
      handleUsageMessageTurnCostRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'usage-message-turn-cost',
  );
  bindOptionalIpc(
    window.electronAPI.onUsageMessageModelMismatch,
    window.electronAPI,
    (raw, ownerStamp) =>
      handleUsageMessageModelMismatchRaw(raw, {
        ownerStamp,
        ownerStampPresent: ownerStamp !== undefined,
      }),
    'usage-message-model-mismatch',
  );

  // ── 意识拦截(订阅槽①):用户消息被钩子拦下 ──
  // 有乐观气泡(空闲即发)→ 原地降级为被拦态;没有(会话忙,消息只以队列
  // 灰字存在,drain 到头才被拦)→ 用广播带回的原文补渲一条被拦气泡——
  // 两条路都保证用户看得见"这条被谁拦了",绝不无声蒸发。被拦消息本就没
  // 入库,离开会话即消失(UI 瞬态,预期语义)。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onUserMessageBlocked,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as {
        sessionId?: string;
        clientId?: string;
        ghostId?: string;
        ghostName?: string;
        reason?: string;
        text?: string;
      } | null;
      if (!p?.sessionId || !p.clientId || !p.ghostId) return;
      const blocked = {
        ghostId: p.ghostId,
        ghostName: p.ghostName ?? p.ghostId,
        reason: p.reason ?? '',
      };
      setState(p.sessionId, (s) => {
        if (s.messages.some((m) => m.clientId === p.clientId)) {
          return {
            ...s,
            messages: s.messages.map((m) =>
              m.clientId === p.clientId
                ? { ...m, blockedByGhost: blocked, isPendingPersist: false }
                : m,
            ),
          };
        }
        const appended: ChatMessage = {
          clientId: p.clientId!,
          role: 'user',
          content: p.text ?? '',
          isStreaming: false,
          createdAt: new Date().toISOString(),
          blockedByGhost: blocked,
        };
        return { ...s, messages: [...s.messages, appended] };
      });
    },
    'ghosts-user-message-blocked',
  );

  // ── 意识改写(订阅槽①):用户消息正文被钩子优化 ──
  // main 已用改写版落库 + 送 agent;这里把乐观气泡 content 静默换成改写版
  // (无标记,所见即送给 AI 的),保持气泡与 AI 实收一致。乐观气泡(空闲发)
  // 必在;会话忙时排队消息无乐观气泡,找不到就忽略——落库后 messages:created
  // 会用改写版 content 显示。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onUserMessageRewritten,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as { sessionId?: string; clientId?: string; text?: string } | null;
      if (!p?.sessionId || !p.clientId || typeof p.text !== 'string') return;
      setState(p.sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) =>
          m.clientId === p.clientId ? { ...m, content: p.text! } : m,
        ),
      }));
    },
    'ghosts-user-message-rewritten',
  );

  // ── 出口钩子(will-assistant-message):AI 回复被润色改写 ──
  // main 已把改写版落库(updateMessageContent);这里把已显示的 assistant 气泡
  // content 静默换成改写版(与落库一致)。找不到该 clientId(极少:消息还没
  // hydrate)则忽略——messages:created/更新会带最终内容。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onAssistantMessageRewritten,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as { sessionId?: string; clientId?: string; text?: string } | null;
      if (!p?.sessionId || !p.clientId || typeof p.text !== 'string') return;
      setState(p.sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) =>
          m.clientId === p.clientId ? { ...m, content: p.text!, ghostReplyPending: false } : m,
        ),
      }));
    },
    'ghosts-assistant-message-rewritten',
  );

  // ── 出口钩子(will-assistant-message):后台处理中/完成的轻指示 ──
  // 回复已显示、意识还在跑那段(最长 5 分钟)挂"意识处理中";完成(pending=false)
  // 或超时清掉。render(自绘卡)的呈现切换由 ghostCardStore 驱动(byCallId 命中
  // 本条 clientId),此处只管指示位。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onAssistantMessagePending,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as { sessionId?: string; clientId?: string; pending?: boolean } | null;
      if (!p?.sessionId || !p.clientId || typeof p.pending !== 'boolean') return;
      setState(p.sessionId, (s) => ({
        ...s,
        messages: s.messages.map((m) =>
          m.clientId === p.clientId ? { ...m, ghostReplyPending: p.pending } : m,
        ),
      }));
    },
    'ghosts-assistant-message-pending',
  );

  // ── 意识钩子熔断(订阅槽①):连续失败降级只旁听,提示用户 ──
  bindOptionalIpc(
    window.electronAPI.ghosts?.onHookFused,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as { name?: string } | null;
      if (!p) return;
      toast.error(i18n.t('chat.ghostHook.fused', { name: p.name ?? '' }));
    },
    'ghosts-hook-fused',
  );

  // ── 意识系统提示(notify 槽 + 主机代言 notice):壳与身份头(图标+名字)
  // 主机画。两种来源同通道:意识自发的带 text(main 侧已资格审/净化/限速,
  // 原样作纯文本渲染);主机代言的带 textKey/textArgs(凭证入库、授权成功等
  // 主机权威事件)——文案跟用户语言走,按 GHOST_HOST_NOTICE_KEYS 白名单翻译,
  // 白名单外静默丢(防版本错配把生肉 key 摆上界面)。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onNotify,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      const p = raw as {
        name?: string;
        iconDataUrl?: string;
        text?: string;
        textKey?: string;
        textArgs?: Record<string, string>;
        tone?: string;
      } | null;
      if (!p || typeof p.name !== 'string') return;
      let text: string | null = null;
      if (typeof p.text === 'string') {
        text = p.text;
      } else if (
        typeof p.textKey === 'string' &&
        (GHOST_HOST_NOTICE_KEYS as readonly string[]).includes(p.textKey)
      ) {
        text = i18n.t(`chat.ghostNotify.${p.textKey}`, p.textArgs ?? {});
      }
      if (!text) return;
      const tone =
        p.tone === 'success' || p.tone === 'warning' || p.tone === 'error' ? p.tone : 'info';
      toast[tone](text, {
        // 正文最长 200 字;时长按文案长度自适应——「连接成功:@xxx」这类短讯
        // 3s 足够,长文案给足 6s 读完(error 走库默认 8s);hover 会暂停消失
        ...(tone === 'error' ? {} : { duration: text.length <= 24 ? 3000 : 6000 }),
        source: { name: p.name, ...(p.iconDataUrl ? { iconDataUrl: p.iconDataUrl } : {}) },
      });
    },
    'ghosts-notify',
  );

  // ── 插件预览开页(preview 槽):main 已按身份卡白名单守门 + 限速 + 解析
  // 落点会话,这里只落地——右侧栏开 web-browser 标签,并弹带插件身份头的
  // 轻提示(用户明确知道"这个页面是谁开的",不是自己点出来的也不慌)。
  // 广播到达全部窗口,但只有主窗口处理:openUrlInSidebarBrowser 内部的
  // routeSidebarCommand 会按"贴附/抽离"把命令送到正确归宿;抽离的侧栏子窗口
  // 若也处理,同一条广播会开出两个标签。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onPreviewOpen,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      if (isSidebarWindow() || isSecondaryWindow()) return;
      const p = raw as {
        ghostId?: string;
        name?: string;
        iconDataUrl?: string;
        sessionId?: string;
        url?: string;
        reuseExisting?: true;
      } | null;
      if (!p || typeof p.name !== 'string') return;
      if (typeof p.sessionId !== 'string' || typeof p.url !== 'string') return;
      // userInitiated:false —— 这是插件在后台干完活自己要求开的页,不是用户点的。
      // 标签照常落地、内容照常加载,但不得把侧边栏子窗口抢到前台打断用户
      // (detached 形态 + Windows 上 focus() 即抢前台)。
      const pluginPreview = isPluginInstanceKey(p.ghostId) && isDataOwnerPushStampCurrent(ownerStamp)
        ? { instanceId: p.ghostId, ownerStamp, ...(p.reuseExisting === true ? { reuseExisting: true as const } : {}) }
        : undefined;
      void openUrlInSidebarBrowser(p.sessionId, p.url, { userInitiated: false, pluginPreview }).catch(() => {
        /* 标签落地失败(会话桶异常等)不致命,静默 */
      });
      toast.info(i18n.t('chat.ghostPreview.opened'), {
        duration: 3000,
        source: { name: p.name, ...(p.iconDataUrl ? { iconDataUrl: p.iconDataUrl } : {}) },
      });
    },
    'ghosts-preview-open',
  );

  // ── 插件任务页开页(taskView 槽):main 已做资格审与落点解析,这里只在该任务的
  // 右侧栏打开 / 聚焦任务页页签。只由主窗口处理；显式 focus 才按用户导航打开。
  bindOptionalIpc(
    window.electronAPI.ghosts?.onTaskViewOpen,
    window.electronAPI.ghosts,
    (raw: unknown, ownerStamp?: unknown) => {
      if (!isCurrentLocalLiveIngress(ownerStamp)) return;
      if (isSidebarWindow() || isSecondaryWindow()) return;
      const p = raw as {
        instanceId?: unknown; sessionId?: unknown; focus?: unknown;
        usageActivation?: import('../../shared/pluginUsage').PluginViewUsageActivation;
      } | null;
      if (!p || typeof p.instanceId !== 'string' || typeof p.sessionId !== 'string') return;
      void openPluginTaskTab(p.sessionId, p.instanceId, {
        userInitiated: p.focus === true,
        ...(p.usageActivation ? { usageActivation: p.usageActivation } : {}),
      }).catch(() => {
        /* 标签落地失败(任务桶异常等)不致命,静默 */
      });
    },
    'ghosts-task-view-open',
  );

  // ── 后台活动熄灭 → stale running 对账(终态事件丢失的自动自愈)──
  // 数据源与 sessionBackgroundActivityStore 同一广播;这里只做调度,拉取与
  // 收口逻辑在 scheduleBackgroundTaskReconcile。仅本机会话:device-link 镜像
  // 会话的快照有降级空表窗口,不可当权威(与远程豁免 running 折算同口径)。
  // 远程判定用**粘滞版**(与面板水合、Stop gating 同口径):relay 瞬断重连会
  // 清空注册表,非粘滞判定在该窗口把远程会话误判成本机 → 到点拿本机空快照把
  // 镜像里真实在跑的任务错误收口;触发沿(timer 到点)还会再复查一次。
  // 可选调用兜底:老 preload 没有该 fanOut 时不得让 initGlobalListeners 整体崩掉。
  bindOptionalIpc(
    window.electronAPI?.maker?.onSessionBackgroundActivityChanged,
    window.electronAPI?.maker,
    (raw: unknown) => {
      const p = raw as { sessionId?: string; active?: boolean } | null;
      if (!p || typeof p.sessionId !== 'string' || !p.sessionId) return;
      if (p.active) {
        invalidateBackgroundTaskReconcile(p.sessionId);
        backgroundTaskStaleRetrySessions.delete(p.sessionId);
        cancelBackgroundTaskReconcile(p.sessionId);
        return;
      }
      // A new inactive edge starts a fresh, bounded stale-task retry window and
      // invalidates any response from the previous activity lifecycle.
      invalidateBackgroundTaskReconcile(p.sessionId);
      backgroundTaskStaleRetrySessions.delete(p.sessionId);
      if (isRemoteSessionSticky(p.sessionId)) return;
      // 调度前粗筛:没有 running 条目就不必挂定时器;到点后还会再次捕获候选集。
      // 唤醒桥接(pendingTaskWake)泄漏时 running 条目为空,同样需要对账,放行。
      if (
        makerChatStore.captureRunningClaudeTaskIds(p.sessionId).size === 0 &&
        makerChatStore.capturePendingWakeBridge(p.sessionId).count === 0
      )
        return;
      scheduleBackgroundTaskReconcile(p.sessionId);
    },
    'session-background-activity-reconcile',
  );
}

/** Primarily for tests — tears down the global listeners. */
function __teardownGlobalListeners(): void {
  for (const unsub of ipcUnsubscribers) unsub();
  ipcUnsubscribers.length = 0;
  globalListenersInitialized = false;
  _stopSoftEvictionTimer();
  clearTextDeltaFlushTimer();
  pendingTextDeltaBatches.clear();
  pendingThinkingDeltaBatches.clear();
  for (const timer of backgroundTaskReconcileTimers.values()) clearTimeout(timer);
  backgroundTaskReconcileTimers.clear();
  clearAllRemoteMessageRepairTimers();
  remoteHistoryPrefetchedAt.clear();
  _viewedSessions.clear();
  clearDeferredStateNotificationTimer();
  pendingDeferredStateNotifications.clear();
  _pendingErrorClearOnLeave.clear();
  _deferredTurnErrorPersist.clear();
  _liveErrorEpoch.clear();
  _staleDeferredErrorPersistIds.clear();
  _disposedLiveErrorIntents.clear();
  remotePresenceOnlineByDevice.clear();
  resetRemoteDataOwnerPushFence();
  const remoteOptimisticSessionIds = new Set([
    ...remoteOptimisticSends.keys(),
    ...remoteOptimisticRetryTimers.keys(),
    ...remoteOptimisticSettlingTimers.keys(),
  ]);
  for (const sessionId of remoteOptimisticSessionIds) {
    clearRemoteOptimisticSendsForSession(sessionId);
  }
  for (const sessionId of remoteClearFences.keys()) {
    clearRemoteClearFence(sessionId, { pump: false });
  }
  remoteOptimisticMaterializationRecoveries.clear();
  syncRemoteOptimisticAttachmentUrls();
  remoteOptimisticPumps.clear();
  remoteOptimisticLocallyRemoved.clear();
  remoteClearInFlight.clear();
  remoteInputProjectionRequests.clear();
  remoteInputProjectionProbeStateBySession.clear();
  // A test/HMR teardown starts a fresh renderer epoch. Session LRU/view
  // eviction intentionally does not clear these maps: a reconnect can rebuild
  // the mirror with an empty shard and still needs the last known clear token.
  remoteInputClearBoundaryBySession.clear();
  rendererClearBoundaryBySession.clear();
  rendererClearGenerationBySession.clear();
  // Stage 2 C1: 老的 cc-agent:* fan-out 已退役, __resetCCAgentFanOuts 也跟着删了。
  // 新链路 maker:* fan-out 当前不会泄漏 (initGlobalListeners 顶部 if guard +
  // dispose 时调对应 unsub()), 不需要 reset 兜底; 真发现 HMR fan-out 重复时
  // 再给 maker.* 的 4 个 fanOut 加一个 __resetMakerFanOuts。
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function subscribe(sessionId: string, cb: () => void): () => void {
  let set = listeners.get(sessionId);
  if (!set) {
    set = new Set();
    listeners.set(sessionId, set);
  }
  set.add(cb);
  return () => {
    const s = listeners.get(sessionId);
    if (!s) return;
    s.delete(cb);
    if (s.size === 0) listeners.delete(sessionId);
  };
}

function subscribeToMessageRemovals(sessionId: string, listener: MessageRemovalListener): () => void {
  let subscribers = messageRemovalListeners.get(sessionId);
  if (!subscribers) {
    subscribers = new Set();
    messageRemovalListeners.set(sessionId, subscribers);
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) messageRemovalListeners.delete(sessionId);
  };
}

function notifyMessageRemovals(sessionId: string, clientIds: Iterable<string>): void {
  for (const listener of messageRemovalListeners.get(sessionId) ?? []) listener(clientIds);
}

// Only committed rewinds use this path. A cache reload alone is not evidence of removal.
function notifyRewoundMessages(sessionId: string, clientId: string): void {
  if (!messageRemovalListeners.has(sessionId)) return;
  const messages = sessions.get(sessionId)?.messages ?? [];
  const index = messages.findIndex((message) => message.clientId === clientId);
  if (index >= 0) {
    notifyMessageRemovals(sessionId, messages.slice(index).map((message) => message.clientId));
  }
}

function allPendingQuestions(state: SessionChatState): PendingAskUser[] {
  const queue = state.pendingAskUserQueue ?? [];
  return state.pendingAskUser && !queue.some((q) => q.requestId === state.pendingAskUser!.requestId)
    ? [state.pendingAskUser, ...queue] : queue;
}

function questionSelection(state: SessionChatState, queue: PendingAskUser[], selected: PendingAskUser | null): Partial<SessionChatState> {
  const drafts = { ...state.askUserDrafts };
  const draft = state.protectedAskUser?.draft ?? state.askUserDraft;
  if (draft) drafts[draft.requestId] = draft;
  const unchanged = selected === state.pendingAskUser;
  // A withdrawn question is no longer in the queue; switching away must not lose its supplement draft.
  const displaced = !unchanged && state.protectedAskUser &&
    !queue.some((q) => q.requestId === state.protectedAskUser!.pending.requestId) ? state.protectedAskUser : undefined;
  const parked = displaced
    ? [...(state.parkedProtectedAsks ?? []).filter((p) => p.pending.requestId !== displaced.pending.requestId), displaced]
    : state.parkedProtectedAsks;
  return {
    pendingAskUserQueue: queue, pendingAskUser: selected, askUserDrafts: drafts,
    askUserDraft: unchanged ? state.askUserDraft : selected ? drafts[selected.requestId] ?? null : null,
    protectedAskUser: unchanged ? state.protectedAskUser : undefined,
    parkedProtectedAsks: parked,
    askUserViewerState: unchanged ? state.askUserViewerState : 'expanded',
  };
}

/** Bring back the oldest displaced supplement once nothing else needs the answer card. */
function restoreParkedQuestion(patch: Partial<SessionChatState>): Partial<SessionChatState> {
  const [next, ...rest] = patch.parkedProtectedAsks ?? [];
  if (!next || patch.pendingAskUser || patch.protectedAskUser) return patch;
  return { ...patch, protectedAskUser: next, parkedProtectedAsks: rest, askUserViewerState: 'expanded' };
}

function upsertPendingQuestion(state: SessionChatState, question: PendingAskUser): Partial<SessionChatState> {
  const queue = allPendingQuestions(state);
  const index = queue.findIndex((q) => q.requestId === question.requestId);
  const next = index < 0 ? [...queue, question] : queue.map((q, i) => i === index ? question : q);
  // A blocking question takes focus without destroying optional questions/drafts.
  const selected = question.delivery !== 'async' || !state.pendingAskUser || state.pendingAskUser.requestId === question.requestId
    ? question : state.pendingAskUser;
  const patch = questionSelection(state, next, selected);
  // Older executors can still expire a request mid-edit; keep that local fallback until submitted.
  if (state.protectedAskUser && question.delivery === 'async' && !queue.some((q) => q.requestId === state.protectedAskUser!.pending.requestId)) {
    patch.protectedAskUser = state.protectedAskUser;
    patch.askUserViewerState = state.askUserViewerState;
  }
  if (index >= 0 && queue[index] !== question) {
    delete patch.askUserDrafts![question.requestId];
    if (selected === question) { patch.askUserDraft = null; patch.protectedAskUser = undefined; }
  }
  return patch;
}

function removePendingQuestion(
  state: SessionChatState, requestId: string, releaseDraft: boolean, withdrawalReason?: PendingAskUser['withdrawalReason'],
): Partial<SessionChatState> {
  const all = allPendingQuestions(state);
  const queue = all.filter((q) => q.requestId !== requestId);
  const selected = state.pendingAskUser && state.pendingAskUser.requestId !== requestId ? state.pendingAskUser : queue[0] ?? null;
  const patch = questionSelection(state, queue, selected);
  const draft = patch.askUserDrafts![requestId];
  const removed = all.find((q) => q.requestId === requestId);
  delete patch.askUserDrafts![requestId];
  patch.parkedProtectedAsks = (patch.parkedProtectedAsks ?? []).filter((p) => p.pending.requestId !== requestId);
  if (state.protectedAskUser?.pending.requestId === requestId) patch.protectedAskUser = releaseDraft ? undefined : state.protectedAskUser;
  else if (!releaseDraft && removed && draft?.started) {
    // Withdrawn while another question was shown: keep the unsent supplement for later.
    patch.parkedProtectedAsks = [...patch.parkedProtectedAsks, {
      pending: withdrawalReason ? { ...removed, withdrawalReason } : removed, draft,
    }];
  }
  return restoreParkedQuestion(patch);
}

function retainAsyncQuestions(state: SessionChatState): Partial<SessionChatState> {
  const queue = allPendingQuestions(state).filter((q) => q.delivery === 'async');
  return questionSelection(state, queue, queue.find((q) => q.requestId === state.pendingAskUser?.requestId) ?? queue[0] ?? null);
}

function selectAskUserQuestion(sessionId: string, requestId: string): void {
  setState(sessionId, (state) => {
    const queue = allPendingQuestions(state);
    const selected = queue.find((q) => q.requestId === requestId);
    if (!selected || state.pendingAskUser?.delivery !== 'async' || selected === state.pendingAskUser) return state;
    return { ...state, ...questionSelection(state, queue, selected) };
  });
}

const resumeQuestionPresentations = new WeakMap<PendingAskUser, PendingAskUser>();
function visibleAskUser(state: SessionChatState): PendingAskUser | null {
  const pending = state.protectedAskUser?.pending;
  if (!pending) return state.pendingAskUser;
  if (state.agentStatus.isRunning && !state.turnStoppedByUser && !state.queuePaused) return pending;
  let presentation = resumeQuestionPresentations.get(pending);
  if (!presentation) {
    presentation = { ...pending, resumeOnSubmit: true };
    resumeQuestionPresentations.set(pending, presentation);
  }
  return presentation;
}

function selectLightState(state: SessionChatState): SessionChatLightState {
  const queueHead = state.pendingQueue[0];
  return {
    agentSwitchIntent: state.agentSwitchIntent,
    agentStatus: state.agentStatus,
    isStreaming: state.isStreaming,
    error: state.error,
    usageLimitRecovery: state.usageLimitRecovery,
    errorReason: state.errorReason,
    reconnectHandoff: state.reconnectHandoff,
    toolLoop: state.toolLoop,
    outputLimit: state.outputLimit,
    recoverableError: state.recoverableError,
    errorRetryText: state.errorRetryText,
    queueHeadRetry: state.inputRecovery?.kind === 'queue-head'
      && queueHead?.clientId === state.inputRecovery.clientId
      && !queueHead.origin && !queueHead.originalSyntheticTrigger && !queueHead.sourcePlugin,
    errorCanContinue: state.errorCanContinue,
    errorPersistId: state.errorPersistId,
    disposedErrorPersistId: state.disposedErrorPersistId,
    credentialSwitchWait: state.credentialSwitchWait,
    usageLimitWait: state.usageLimitWait,
    networkRecoveryWait: state.networkRecoveryWait,
    continuationInFlightClientId: state.continuationInFlightClientId,
    continuationTurnClientId: state.continuationTurnClientId,
    continuationInFlightProjectionCapability: state.continuationInFlightProjectionCapability,
    isLoadingMore: state.isLoadingMore,
    hasMoreMessages: state.hasMoreMessages,
    // 派生布尔给 UI / 判定用,正本始终是 historyWindowIslands 区间模型。
    historyWindowHasIsland: state.historyWindowIslands.length > 0,
    isFirstMessage: state.isFirstMessage,
    historyLoaded: state.historyLoaded,
    pendingPermission: state.pendingPermission,
    pendingAskUser: visibleAskUser(state),
    pendingAskUserQueue: state.pendingAskUserQueue,
    pendingPluginSetup: state.pendingPluginSetup,
    pluginSetupViewerState: state.pluginSetupViewerState,
    pluginSetupCommandInFlight: state.pluginSetupCommandInFlight,
    pluginSetupCommandError: state.pluginSetupCommandError,
    askUserViewerState: state.askUserViewerState,
    askUserDraft: state.protectedAskUser?.draft ?? state.askUserDraft,
    pendingPlanReview: state.pendingPlanReview,
    pendingIssueConfirm: state.pendingIssueConfirm,
    pendingInputHandoff: state.pendingInputHandoff,
    pendingRenameSessionsConfirm: state.pendingRenameSessionsConfirm,
    pendingGhostGrantConfirm: state.pendingGhostGrantConfirm,
    pendingRemoteDesktopConfirmation: state.pendingRemoteDesktopConfirmation,
    planViewerState: state.planViewerState,
    lastExpandedPlanViewerState: state.lastExpandedPlanViewerState,
    pendingQueue: state.pendingQueue,
    unsentInputs: state.unsentInputs,
    steeringQueueClientIds: state.steeringQueueClientIds,
    steerUnsupported: state.steerUnsupported,
    queuePaused: state.queuePaused,
    queueEditLocks: state.queueEditLocks,
    queueInteractionLocks: state.queueInteractionLocks,
    queueAbortPending: state.queueAbortPending,
    queueExpanded: state.queueExpanded,
    fastMode: state.fastMode,
    planModeEnabled: state.planModeEnabled,
    pendingTaskWake: state.pendingTaskWake,
    pendingTaskWakeStarted: state.pendingTaskWakeStarted,
    turnStoppedByUser: state.turnStoppedByUser,
  };
}

function lightStateEquals(a: SessionChatLightState, b: SessionChatLightState): boolean {
  return (
    a.agentSwitchIntent === b.agentSwitchIntent &&
    a.agentStatus === b.agentStatus &&
    a.isStreaming === b.isStreaming &&
    a.error === b.error &&
    a.usageLimitRecovery === b.usageLimitRecovery &&
    a.errorReason === b.errorReason &&
    a.reconnectHandoff === b.reconnectHandoff &&
    a.toolLoop === b.toolLoop &&
    a.outputLimit === b.outputLimit &&
    a.recoverableError === b.recoverableError &&
    a.errorRetryText === b.errorRetryText &&
    a.queueHeadRetry === b.queueHeadRetry &&
    a.errorCanContinue === b.errorCanContinue &&
    a.errorPersistId === b.errorPersistId &&
    a.disposedErrorPersistId === b.disposedErrorPersistId &&
    a.credentialSwitchWait === b.credentialSwitchWait &&
    a.usageLimitWait === b.usageLimitWait &&
    a.networkRecoveryWait === b.networkRecoveryWait &&
    a.continuationInFlightClientId === b.continuationInFlightClientId &&
    a.continuationTurnClientId === b.continuationTurnClientId &&
    a.continuationInFlightProjectionCapability === b.continuationInFlightProjectionCapability &&
    a.isLoadingMore === b.isLoadingMore &&
    a.hasMoreMessages === b.hasMoreMessages &&
    a.historyWindowHasIsland === b.historyWindowHasIsland &&
    a.isFirstMessage === b.isFirstMessage &&
    a.historyLoaded === b.historyLoaded &&
    a.pendingPermission === b.pendingPermission &&
    a.pendingAskUser === b.pendingAskUser &&
    a.pendingPluginSetup === b.pendingPluginSetup &&
    a.pluginSetupViewerState === b.pluginSetupViewerState &&
    a.pluginSetupCommandInFlight === b.pluginSetupCommandInFlight &&
    a.pluginSetupCommandError === b.pluginSetupCommandError &&
    a.askUserViewerState === b.askUserViewerState &&
    a.askUserDraft === b.askUserDraft &&
    a.pendingPlanReview === b.pendingPlanReview &&
    a.pendingIssueConfirm === b.pendingIssueConfirm &&
    a.pendingInputHandoff === b.pendingInputHandoff &&
    a.pendingRenameSessionsConfirm === b.pendingRenameSessionsConfirm &&
    a.pendingGhostGrantConfirm === b.pendingGhostGrantConfirm &&
    a.pendingRemoteDesktopConfirmation === b.pendingRemoteDesktopConfirmation &&
    a.planViewerState === b.planViewerState &&
    a.lastExpandedPlanViewerState === b.lastExpandedPlanViewerState &&
    a.pendingQueue === b.pendingQueue &&
    a.steeringQueueClientIds === b.steeringQueueClientIds &&
    a.steerUnsupported === b.steerUnsupported &&
    a.queuePaused === b.queuePaused &&
    a.queueEditLocks === b.queueEditLocks &&
    a.queueInteractionLocks === b.queueInteractionLocks &&
    a.queueAbortPending === b.queueAbortPending &&
    a.queueExpanded === b.queueExpanded &&
    a.fastMode === b.fastMode &&
    a.planModeEnabled === b.planModeEnabled &&
    a.pendingTaskWake === b.pendingTaskWake &&
    a.pendingTaskWakeStarted === b.pendingTaskWakeStarted &&
    a.turnStoppedByUser === b.turnStoppedByUser
  );
}

function getLightSnapshot(sessionId: string): SessionChatLightState {
  const next = selectLightState(getOrCreateState(sessionId));
  const cached = lightSnapshotCache.get(sessionId);
  if (cached && lightStateEquals(cached, next)) return cached;
  lightSnapshotCache.set(sessionId, next);
  return next;
}

function subscribeLight(sessionId: string, cb: () => void): () => void {
  let prev = getLightSnapshot(sessionId);
  return subscribe(sessionId, () => {
    const next = getLightSnapshot(sessionId);
    if (next === prev) return;
    prev = next;
    cb();
  });
}

function getSnapshot(sessionId: string): SessionChatState {
  return getOrCreateState(sessionId);
}

/**
 * Sidebar unsent-content indicator read: does this session have a PAUSED,
 * non-empty pending queue? Deliberately a NON-creating read (`sessions.get`,
 * not `getOrCreateState`) — the sidebar queries this for every listed session,
 * and `getOrCreateState` would touch the LRU + materialize phantom state for
 * sessions the user never opened. Returns false when no state exists.
 */
function hasPausedQueue(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  return state ? isQueuePausedWithPending(state) : false;
}

/**
 * 会话级「还在等」的事实：队列里还有没派发的输入，且队列或执行未被暂停。
 *
 * 与气泡上的「排队中」标签同一份数据（都读这里的 pendingQueue）：会话不能显示
 * 成空闲，否则「排队中」这条消息会不会被执行只能靠猜(#11299)。侧栏行与底部状态栏
 * 共用队列判定。
 *
 * 与 `hasPausedQueue` 一样是 NON-creating read（sessions.get，不 getOrCreateState），
 * 侧栏对每个列出的会话都会查一次。
 */
function hasQueuedInput(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  if (!state) return false;
  return hasUnpausedQueuedInput({
    queuedCount: state.pendingQueue.filter((item) => !isHiddenPendingQueueClientId(item.clientId)).length,
    queuePaused: state.queuePaused,
    queueInteractionLocks: state.queueInteractionLocks,
  });
}

/**
 * 输入框推荐提示词在全局 running→stopped 边沿后读取的终态资格快照。
 * 必须是 non-creating read：后台会话可能已被 demote / LRU，不能为了补推荐
 * materialize 空 state 并把 Stop / error 等守卫误读成默认值。
 */
export interface PromptRecommendationCompletionStatus {
  turnStoppedByUser: boolean;
  hasTerminalError: boolean;
  sideTask: boolean;
  hasBackgroundAgentWork: boolean;
  hasAutoDrainingQueue: boolean;
}

function getPromptRecommendationRunStartedAt(sessionId: string): number | null {
  return sessions.get(sessionId)?.agentStatus.startedAt ?? null;
}

function getPromptRecommendationCompletionStatus(
  sessionId: string,
): PromptRecommendationCompletionStatus | null {
  const state = sessions.get(sessionId);
  if (!state) return null;
  return {
    turnStoppedByUser: state.turnStoppedByUser,
    hasTerminalError: !!state.error && !state.lastStopWasSideTask,
    sideTask: state.lastStopWasSideTask,
    hasBackgroundAgentWork: hasBackgroundAgentWork(sessionId, state),
    // 与 useCCAgentChat.isAgentBusy 对齐：暂停队列允许当前完成轮展示推荐，
    // 自动续跑队列则等最终一轮结束后再生成。
    hasAutoDrainingQueue: state.pendingQueue.length > 0 && !isQueueEffectivelyPaused(state),
  };
}

/** Non-creating read: optional invitations yield to all known work and unresolved errors. */
function hasGithubStarBlockingWork(): boolean {
  for (const [sessionId, state] of sessions) {
    if (_isSessionBusy(sessionId, state) || state.error || state.recoverableError
      || state.pendingQueue.length > 0 || state.steeringQueueClientIds.length > 0 || state.pendingAppPermissions?.length
      || state.credentialSwitchWait || state._authRetryInFlight || state.queueAbortPending) return true;
  }
  return false;
}

/**
 * F-SB-7: Subscribe to ALL session state changes. Fires whenever any session's
 * state updates. Used by Sidebar to track running status across sessions.
 */
function subscribeAll(cb: () => void): () => void {
  globalListeners.add(cb);
  return () => {
    globalListeners.delete(cb);
  };
}

/**
 * F-SB-7: Per-session status info exposed to Sidebar.
 * `isRunning`            — agent is actively processing.
 * `hasError`             — session ended with an error (used to suppress done notification).
 * `hasPendingAskUser`    — session is waiting for user to answer a question.
 * `hasPendingPermission` — session is waiting for user to grant permission.
 * `hasPendingPlanReview` — session is waiting for user to review a plan (FP-3).
 * `hasPendingPluginSetup` — session is waiting for local plugin setup.
 */
export interface SessionStatusInfo {
  isRunning: boolean;
  hasError: boolean;
  /** 本次 running→stopped 来自 skipTurnReset side-task(mivo 等): 终态通知全跳过。 */
  sideTask?: boolean;
  hasPendingAskUser: boolean;
  hasPendingPermission: boolean;
  hasPendingPlanReview: boolean;
  hasPendingPluginSetup: boolean;
  /** A nonterminal input-handoff card exists, including reading/working/finishing phases. */
  hasPendingInputHandoff?: boolean;
  /** The current handoff step actually needs an owner action and may trigger a reminder. */
  hasActionableInputHandoff?: boolean;
  /** Stable identities for pending interactions; changes even when pending booleans stay true. */
  pendingRequestKeys?: readonly string[];
  /**
   * The turn this snapshot belongs to. Started when the agent begins running and
   * kept after it stops, so a later needs-reply or error can name that turn.
   * Absent for a pending card that appeared without a running edge in this window.
   */
  turnStartedAt?: number | null;
}

/**
 * F-SB-7: Returns a snapshot of all tracked sessions' status.
 * Only includes sessions that are either running or have an error.
 * The returned Map is referentially stable when nothing changed.
 *
 * 契约(2026-07 卡顿修复,useSyncExternalStore 要求):getRunningSnapshot 是
 * **纯 getter**——两次 notify 之间无论被调用多少次,永远返回同一个引用。
 * 实现:mutation 咽喉(setState / purge)只把 _statusSnapshotDirty 置位,
 * getter 在 dirty 时才重算并缓存。旧实现在 getter 内部消费 running→stopped
 * transition(第一次读到、第二次就删),连续调用返回不同 Map,触发 React
 * "getSnapshot should be cached" 警告并在高频更新下放大重渲染。
 *
 * running→stopped 的一次性投递改为显式调度:重算时检测到边沿 → 条目进
 * _stopTransitions(合并进快照,携带 hasError / sideTask / pending 标志)→
 * 调度一个 macrotask 统一清除 + 再次 notify。所有订阅者在同一代快照里
 * 都能看到 transition(不再被"谁先读谁消费"的 race 抢走);清除后条目消失,
 * error-only 会话不会常驻累积(与旧设计的防累积目标一致)。消费方本就
 * 兼容"条目已消失"(hasSessionTerminalError / wasLastStopSideTask 兜底)。
 */
let _statusSnapshot: ReadonlyMap<string, SessionStatusInfo> = new Map();
let _statusSnapshotDirty = true;
/** 待投递的 running→stopped 一次性条目(键 = sessionId)。 */
const _stopTransitions = new Map<string, SessionStatusInfo>();
let _stopTransitionClearScheduled = false;

/** mutation 侧唯一入口:状态可能变了,下次读快照时重算。 */
function markStatusSnapshotDirty(): void {
  _statusSnapshotDirty = true;
}

/**
 * transition 条目的显式清除:macrotask 里统一清空 + notify 全局订阅者。
 * 用 setTimeout(0) 而非 microtask,给 React 一个完整任务周期把携带 transition
 * 的那代快照渲染/派发出去;即使个别订阅者错过(自身 effect 晚于清除),
 * 它们的边沿检测有 store 权威查询兜底(见 useSessionRunningStatus)。
 */
function scheduleStopTransitionClear(): void {
  if (_stopTransitionClearScheduled) return;
  _stopTransitionClearScheduled = true;
  setTimeout(() => {
    _stopTransitionClearScheduled = false;
    if (_stopTransitions.size === 0) return;
    _stopTransitions.clear();
    _statusSnapshotDirty = true;
    globalListeners.forEach((cb) => {
      cb();
    });
  }, 0);
}

function pendingRequestKeys(state: SessionChatState): string[] {
  const keys: string[] = [];
  if (state.pendingAskUser) keys.push(`ask:${state.pendingAskUser.requestId}`);
  if (state.pendingPermission) keys.push(`permission:${state.pendingPermission.requestId}`);
  if (state.pendingPlanReview) keys.push(`plan:${state.pendingPlanReview.requestId}`);
  const visibleSetup = state.pendingPluginSetup && !state.pendingPluginSetup.terminal
    ? state.pendingPluginSetup
    : state.pendingPluginSetupQueue.find((setup) => !setup.terminal);
  if (visibleSetup) keys.push(`plugin:${visibleSetup.requestId}`);
  if (isInputHandoffAwaitingOwner(state.pendingInputHandoff)) {
    const handoff = state.pendingInputHandoff!;
    keys.push(`handoff:${handoff.requestId}:${handoff.stepNumber}`);
  }
  return keys.sort();
}

function applyInputHandoffInteractionRequest(sessionId: string, raw: unknown): void {
  const parsed = parsePendingInputHandoff(raw);
  if (!parsed) return;
  setState(sessionId, (state) => {
    const current = state.pendingInputHandoff;
    if (current?.requestId === parsed.requestId && parsed.revision < current.revision) return state;
    return { ...state, pendingInputHandoff: parsed };
  });
}

function samePendingRequestKeys(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if ((left?.length ?? 0) !== (right?.length ?? 0)) return false;
  return !right?.some((key, index) => left?.[index] !== key);
}

function computeRunningSnapshot(): Map<string, SessionStatusInfo> {
  const next = new Map<string, SessionStatusInfo>();
  for (const [id, state] of sessions) {
    const hasPendingAskUser = state.pendingAskUser !== null;
    const hasPendingPermission = state.pendingPermission !== null;
    const hasPendingPlanReview = state.pendingPlanReview !== null;
    const hasPendingPluginSetup = hasPendingPluginSetupInteraction(
      state.pendingPluginSetup,
      state.pendingPluginSetupQueue,
    );
    const hasPendingInputHandoff = isInputHandoffAwaitingOwner(state.pendingInputHandoff);
    const hasActionableInputHandoff = !!state.pendingInputHandoff &&
      inputHandoffDialogHasContent(state.pendingInputHandoff, false);
    const requestKeys = pendingRequestKeys(state);
    // Keep the turn clock after the agent stops. A needs-reply or error that
    // follows this turn has to name the same turn, not "whatever is running now".
    const turnStartedAt = state.agentStatus.startedAt ?? state.agentStatus.lastStartedAt ?? null;

    // 后台 subagent 折算:主 turn 已结束但 wake 型后台任务(local_agent /
    // local_workflow)还在跑,或正处于「任务终态 → wake turn 启动」的桥接空窗
    // (pendingTaskWake)——两种情况会话都仍在工作,sidebar spinner 不该停、
    // 「已完成」通知不该发。任务全部终态后 SDK 自动开 wake turn 接续 running,
    // 真正的 running→stopped 转换推迟到最终 turn 结束才发生。
    // (远程会话豁免,见 hasBackgroundAgentWork 注释。)
    const bgTaskRunning = hasBackgroundAgentWork(id, state);

    // Recovery is still unfinished work. Keep the existing running edge alive
    // so a dispatch failure can settle as error without another vendor turn.
    const recoveryPending = !state.error && hasSessionRecoveryPending(id);
    if (state.agentStatus.isRunning || bgTaskRunning || recoveryPending) {
      // Currently running — always include.
      next.set(id, {
        isRunning: true,
        hasError: false,
        hasPendingAskUser,
        hasPendingPermission,
        hasPendingPlanReview,
        hasPendingPluginSetup,
        hasPendingInputHandoff,
        hasActionableInputHandoff,
        pendingRequestKeys: requestKeys,
        turnStartedAt,
      });
    } else if (
      hasPendingAskUser ||
      hasPendingPermission ||
      hasPendingPlanReview ||
      hasPendingPluginSetup ||
      hasPendingInputHandoff
    ) {
      // Session has a pending prompt for the user — include so the Sidebar
      // can show the "needs attention" notification dot.
      next.set(id, {
        isRunning: false,
        hasError: false,
        hasPendingAskUser,
        hasPendingPermission,
        hasPendingPlanReview,
        hasPendingPluginSetup,
        hasPendingInputHandoff,
        hasActionableInputHandoff,
        pendingRequestKeys: requestKeys,
        turnStartedAt,
      });
    }
  }

  // running→stopped 边沿检测(对比上一代快照):生成一次性投递条目。
  // side-task(skipTurnReset)结束不是 turn 终态:整个 transition 标记为
  // sideTask,通知判定(done/error/dot)全部跳过(见 lastStopWasSideTask)。
  for (const [id, prev] of _statusSnapshot) {
    if (!prev.isRunning) continue;
    if (next.get(id)?.isRunning) continue;
    const state = sessions.get(id);
    if (!state) continue; // 会话已 purge:无终态可投递
    _stopTransitions.set(id, {
      isRunning: false,
      hasError: !!state.error && !state.lastStopWasSideTask,
      sideTask: state.lastStopWasSideTask,
      hasPendingAskUser: state.pendingAskUser !== null,
      hasPendingPermission: state.pendingPermission !== null,
      hasPendingPlanReview: state.pendingPlanReview !== null,
      hasPendingPluginSetup: hasPendingPluginSetupInteraction(
        state.pendingPluginSetup,
        state.pendingPluginSetupQueue,
      ),
      hasPendingInputHandoff: isInputHandoffAwaitingOwner(state.pendingInputHandoff),
      hasActionableInputHandoff: !!state.pendingInputHandoff &&
        inputHandoffDialogHasContent(state.pendingInputHandoff, false),
      pendingRequestKeys: pendingRequestKeys(state),
      turnStartedAt: state.agentStatus.startedAt ?? state.agentStatus.lastStartedAt ?? null,
    });
  }

  // 合并待投递条目(覆盖 pending 分支的同 id 条目,与旧 else-if 优先级一致);
  // 期间又跑起来的会话 transition 作废(新 turn 已接续,不该报终态)。
  for (const [id, info] of _stopTransitions) {
    if (next.get(id)?.isRunning) {
      _stopTransitions.delete(id);
      continue;
    }
    if (!sessions.has(id)) {
      _stopTransitions.delete(id); // 已 purge:条目随之作废
      continue;
    }
    next.set(id, info);
  }
  if (_stopTransitions.size > 0) scheduleStopTransitionClear();
  return next;
}

function getRunningSnapshot(): ReadonlyMap<string, SessionStatusInfo> {
  if (!_statusSnapshotDirty) return _statusSnapshot;
  _statusSnapshotDirty = false;
  const next = computeRunningSnapshot();
  // Referential equality check — avoid re-renders when nothing changed
  if (next.size === _statusSnapshot.size) {
    let same = true;
    for (const [id, info] of next) {
      const prev = _statusSnapshot.get(id);
      if (
        !prev ||
        prev.isRunning !== info.isRunning ||
        prev.hasError !== info.hasError ||
        prev.sideTask !== info.sideTask ||
        prev.hasPendingAskUser !== info.hasPendingAskUser ||
        prev.hasPendingPermission !== info.hasPendingPermission ||
        prev.hasPendingPlanReview !== info.hasPendingPlanReview ||
        prev.hasPendingPluginSetup !== info.hasPendingPluginSetup ||
        !!prev.hasPendingInputHandoff !== !!info.hasPendingInputHandoff ||
        !!prev.hasActionableInputHandoff !== !!info.hasActionableInputHandoff ||
        !samePendingRequestKeys(prev.pendingRequestKeys, info.pendingRequestKeys)
      ) {
        same = false;
        break;
      }
    }
    if (same) return _statusSnapshot;
  }
  _statusSnapshot = next;
  return _statusSnapshot;
}

/**
 * F-SB-7: Authoritative terminal-error read for a session, independent of the
 * running-status snapshot generation. Stop-transition entries now live in the
 * snapshot for a full delivery window (until the scheduled clear fires) and
 * reads no longer consume them — but a subscriber whose effect runs late
 * (e.g. a debounced timer) can still observe the entry-already-cleared
 * generation and must not fall back to hasError=false — it queries here
 * instead.
 */
/** 最近一次 running→stopped 是否来自 side-task(见 lastStopWasSideTask)。
 * useSessionRunningStatus 在 transition entry 已被调度清除后以此兜底,
 * 使 side-task 结束不触发 done/error 终态通知。 */
export function wasLastStopSideTask(sessionId: string): boolean {
  return !!sessions.get(sessionId)?.lastStopWasSideTask;
}

function hasSessionTerminalError(sessionId: string): boolean {
  const s = sessions.get(sessionId);
  // side-task 结束保留的旧 error 不算「本次 run 的终态失败」(与 transition
  // snapshot 的豁免同口径, 见 lastStopWasSideTask)。
  return !!s?.error && !s.lastStopWasSideTask;
}

/** Non-creating read: recovery can outlive the one-generation stop snapshot. */
function hasSessionRecoveryPending(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  return !!state && hasSessionRecoveryPendingState(state);
}

/**
 * Automatic continuation can be in its retry backoff after the foreground
 * turn has gone idle. In that window Main keeps the session handle alive, but
 * the renderer may only have the typed recovery marker (or a queued auto-resume
 * item), rather than a running task snapshot.
 */
function hasSessionRecoveryPendingState(state: SessionChatState): boolean {
  return (
    state.messages.some((message) =>
      message.clientId === AUTO_RESUME_PENDING_CLIENT_ID ||
      message.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
    ) ||
    (!isQueueEffectivelyPaused(state) && state.pendingQueue.some((item) => item.autoResume === true)) ||
    (state.inputRecovery?.kind === 'active-turn' && state.inputRecovery.item.autoResume === true)
  );
}

// 远程回执 error 免疫的兜底探针:活动镜像缺条目(推送丢失 / 未达)时,
// sessionAttentionStore 回落到消息层的终止错误判定(注入避免循环依赖)。
setRemoteTerminalErrorProbe(hasSessionTerminalError);

interface ActiveSessionSnapshot {
  sessionId: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  isTurnRunning: boolean;
}

interface ActiveTurnBoundaryMarker {
  sessionIncarnation: number;
  sdkSessionId: string | null;
  startedAt: number | null;
  streamingClientId: string | null;
  continuationTurnClientId: string | null;
  pendingTaskWakeGen: number;
  isStreaming: boolean;
}

function captureActiveTurnBoundaryMarker(
  sessionId: string,
  state: SessionChatState,
): ActiveTurnBoundaryMarker {
  return {
    sessionIncarnation: sessionIncarnations.get(sessionId) ?? 0,
    sdkSessionId: state.sdkSessionId,
    startedAt: state.agentStatus.startedAt,
    streamingClientId: state.streamingClientId,
    continuationTurnClientId: state.continuationTurnClientId,
    pendingTaskWakeGen: state.pendingTaskWakeGen,
    isStreaming: state.isStreaming,
  };
}

function sameActiveTurnBoundaryMarker(
  sessionId: string,
  state: SessionChatState,
  marker: ActiveTurnBoundaryMarker,
): boolean {
  return (
    (sessionIncarnations.get(sessionId) ?? 0) === marker.sessionIncarnation &&
    state.sdkSessionId === marker.sdkSessionId &&
    state.agentStatus.startedAt === marker.startedAt &&
    state.streamingClientId === marker.streamingClientId &&
    state.continuationTurnClientId === marker.continuationTurnClientId &&
    state.pendingTaskWakeGen === marker.pendingTaskWakeGen &&
    state.isStreaming === marker.isStreaming
  );
}

function isActiveSessionSnapshot(value: unknown): value is ActiveSessionSnapshot {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.sessionId === 'string' &&
    (item.agentKind === 'claude-code' ||
      item.agentKind === 'codex' ||
      item.agentKind === 'pi' ||
      item.agentKind === 'acp') &&
    typeof item.isTurnRunning === 'boolean'
  );
}

/** A rejected account change can leave the old owner with already-closed SDK sessions. */
export async function reconcileSessionsAfterDataOwnerRollback(): Promise<void> {
  const listActive = typeof window === 'undefined' ? undefined : window.electronAPI?.maker?.listActive;
  if (typeof listActive !== 'function') return;
  const owner = getDataOwnerGeneration();
  if (owner.dataOwnerId === null) return;
  const candidates = [...sessions].flatMap(([id, state]) => {
    if (isRemoteSessionSticky(id) || !hasActiveTurnStateForOwnerBoundary(state)) return [];
    return [[id, captureActiveTurnBoundaryMarker(id, state)] as const];
  });
  if (candidates.length === 0) return;
  try {
    const active = await listActive();
    // Compare the publication object too: A -> null -> A may reuse the same
    // main generation on rollback, but must invalidate the older read.
    if (getDataOwnerGeneration() !== owner) return;
    if (!Array.isArray(active) || !active.every(isActiveSessionSnapshot)) return;
    const liveTurns = new Map(active.map((item) => [item.sessionId, item.isTurnRunning]));
    for (const [id, marker] of candidates) {
      // Keep a turn that Main still reports running, and never apply a delayed
      // absence to a new turn or changed session. Ignore unrelated renderer
      // updates while retaining the marker for the turn we actually queried.
      // A live-but-idle handle has already stopped its turn and must take the
      // same finalizer path.
      let current = sessions.get(id);
      const initialMainTurnRunning = liveTurns.get(id);
      if (
        initialMainTurnRunning === true ||
        !current ||
        !sameActiveTurnBoundaryMarker(id, current, marker)
      )
        continue;
      let mainTurnRunning: boolean | undefined = initialMainTurnRunning;
      // The first query can legitimately race a replacement turn created by
      // another renderer. Re-read every non-running snapshot immediately
      // before finalization so a stale idle/absence result cannot close that
      // new turn.
      if (initialMainTurnRunning === false || initialMainTurnRunning === undefined) {
        const latest = await listActive();
        if (getDataOwnerGeneration() !== owner) return;
        if (!Array.isArray(latest) || !latest.every(isActiveSessionSnapshot)) return;
        const latestSession = latest.find((item) => item.sessionId === id);
        if (latestSession) {
          mainTurnRunning = latestSession.isTurnRunning;
        }
        if (latestSession?.isTurnRunning === true) {
          continue;
        }
        const refreshed = sessions.get(id);
        if (!refreshed || !sameActiveTurnBoundaryMarker(id, refreshed, marker)) {
          continue;
        }
        current = refreshed;
      }
      // listActive keeps idle session handles that still own background work.
      // isTurnRunning=false only says the foreground turn ended; do not close
      // any task Main may still be running while rolling back a rejected owner
      // transition (wake and non-wake tasks alike).
      if (
        mainTurnRunning === false &&
        (hasRunningBackgroundTask(current) || hasSessionRecoveryPendingState(current))
      ) continue;
      bumpInteractionReconcileEpoch(id);
      supersedeInputProjectionRequests(id, { supersedeOperations: true });
      flushPendingTextDelta(id);
      setState(id, forceFinalizeOnSessionClosed);
    }
  } catch (error) {
    log.warn('Failed to reconcile maker sessions after auth rollback:', error);
  }
}

/**
 * Renderer reload recovery: main keeps the live SDK sessions, but this module's
 * in-memory `isStreaming` state is lost. Pull the main-side turn snapshot once
 * after listeners are installed so Stop/running indicators recover without
 * waiting for another status event.
 */
function syncActiveTurnsFromMain(): void {
  const listActive = window.electronAPI?.maker?.listActive;
  if (typeof listActive !== 'function') return;

  void listActive()
    .then((items) => {
      if (!Array.isArray(items)) return;
      const active = items.filter(isActiveSessionSnapshot);
      for (const item of active) {
        setState(item.sessionId, (s) => {
          // 插件引擎(acp)事件走 Claude Code 通用 reducer，与 mirrorSessionFields 保持一致。
          const resolvedKind: SessionChatState['agentKind'] =
            item.agentKind === 'acp' ? 'claude-code' : item.agentKind;
          const agentKindPatch = s.agentKind === resolvedKind ? null : resolvedKind;
          if (!item.isTurnRunning) {
            return agentKindPatch ? { ...s, agentKind: agentKindPatch } : s;
          }
          return {
            ...s,
            ...(agentKindPatch ? { agentKind: agentKindPatch } : {}),
            isStreaming: true,
            error: null,
            usageLimitRecovery: null,
            errorReason: null,
            reconnectHandoff: undefined,
            toolLoop: null,
            outputLimit: null,
            recoverableError: null,
            activeTurnRetryText: null,
            errorRetryText: null,
            agentStatus: {
              ...s.agentStatus,
              status: s.agentStatus.status || 'Running',
              isRunning: true,
              // Reload recovery of a turn this window never saw start. Stamp a
              // fresh clock; the previous turn's leftover would make this
              // recovered turn's failure look like a repeat alert.
              ...turnClockForRunning(s.agentStatus),
            },
          };
        });
      }
    })
    .catch((err) => log.warn('Failed to sync active maker sessions:', err));
}

function setTitleUpdateCallback(sessionId: string, cb: (() => void) | undefined): void {
  if (cb) titleUpdateCallbacks.set(sessionId, cb);
  else titleUpdateCallbacks.delete(sessionId);
}

/**
 * initGlobalListeners 注入的「interaction-request 分发」引用,供 reconcilePendingInteractions
 * 复用(打开/重连会话时把当前挂起交互重建成可操作面板)。handler 无闭包局部依赖。
 */
let applyInteractionRequestRef:
  ((raw: unknown, source?: { remoteDeviceId?: string }) => void) | null = null;

/**
 * 快照重建:拉取某会话当前挂起的交互(permission/ask/plan)并重建可操作面板。
 *
 * 背景:pending 交互状态原本只由实时 INTERACTION_REQUEST push 设置 —— 在交互挂起**之后**
 * 才打开/重连/刷新该会话的窗口(典型:控制端「新窗口」打开远程会话)会错过那条 push,
 * 面板不显示。这里经 makerApiFor(按来源路由:本机本机 IPC / 远程隧道)主动拉快照,
 * 喂给同一套分发逻辑重建(ask/plan 按 requestId 去重,复用历史里那条消息,不产生重复)。
 */
function reconcilePendingInteractions(
  sessionId: string,
  isCurrent?: () => boolean,
): Promise<number> {
  if (!sessionId) return Promise.resolve(0);
  // The interaction snapshot is an async read, so its lifecycle must be
  // independent from the optional history-load guard supplied by only some
  // callers.  Purge/clear/reload advance messagesEpoch; an origin change
  // means the response came from a different authority.  Keep the captured
  // values even when no session slice exists yet: an unmounted session may
  // legitimately be materialized by a fresh interaction snapshot, while a
  // purged session cannot be resurrected because its epoch/tombstone changes.
  const interactionEpochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const interactionAuthorityEpochAtStart = _inputProjectionAuthorityEpoch.get(sessionId) ?? 0;
  const interactionDataOwnerAtStart = getDataOwnerGeneration();
  // Only the newest interaction snapshot may mutate the pending-card slice.
  // This also covers a dismiss/answer/request event arriving while the host
  // query is in flight, and prevents an older concurrent reconcile from
  // subtractively deleting a newer plugin_setup card.
  const interactionReconcileEpochAtStart = beginInteractionReconcile(sessionId);
  const interactionOriginAtStart = remoteProjectsStore.getSessionDeviceId(sessionId);
  const stickyDeviceAtStart = getStickySessionDeviceId(sessionId);
  const isCurrentInteractionReconcile = () =>
    isDataOwnerGenerationCurrent(interactionDataOwnerAtStart) &&
    (_messagesEpoch.get(sessionId) ?? 0) === interactionEpochAtStart &&
    (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === interactionAuthorityEpochAtStart &&
    (_interactionReconcileEpoch.get(sessionId) ?? 0) === interactionReconcileEpochAtStart &&
    remoteProjectsStore.getSessionDeviceId(sessionId) === interactionOriginAtStart &&
    (!stickyDeviceAtStart || !isRemoteTerminalSessionTombstoned(sessionId, stickyDeviceAtStart)) &&
    (!isCurrent || isCurrent());
  if (!isCurrentInteractionReconcile()) return Promise.resolve(0);
  // best-effort 面板重建:对既有调用方仍是 fire-and-forget。它被 ensureInitialMessages 的
  // listMessagesFor.then 内联调用,若 getPendingInteractions **同步**抛错(如某路由分支
  // API 缺失)而不只是 reject,异常会冒泡到外层 .catch 把 historyLoaded 误打回 false。
  // 故把同步调用也包进 try/catch —— 重建失败绝不能影响历史加载。
  // 返回结果 promise(resolve 值 = 实际重建的挂起交互数;失败会 reject,内部已挂
  // 日志 catch 防 unhandledrejection):reconcileRemoteMessages 把它并入同步代数完成
  // 语义——needs-interaction 未读的 passive 远程回执必须等交互面板真实重建后才放行,
  // 且守卫早退路径只在真有提示(count>0)时才算一代完成。
  try {
    const interactionApi = stickyDeviceAtStart
      ? makerApiForDevice(stickyDeviceAtStart)
      : makerApiFor(sessionId);
    const run = interactionApi.getPendingInteractions(sessionId).then((list) => {
      if (!isCurrentInteractionReconcile()) return 0;
      if (!Array.isArray(list)) return 0;
      // A successful list response is the Host-authoritative snapshot for Setup
      // interactions. Reconcile it subtractively before replaying the snapshot so
      // a Device Link reconnect cannot leave cards that the Host already closed.
      // Permissions also need subtraction after a lost decision receipt.
      const authoritativePluginSetupIds = new Set<string>();
      const authoritativePermissionIds = new Set<string>();
      const authoritativeQuestionIds = new Set<string>();
      const authoritativePlanIds = new Set<string>();
      const authoritativeRemoteDesktopConfirmationIds = new Set<string>();
      const authoritativeIssueConfirmIds = new Set<string>();
      const authoritativeGhostGrantConfirmIds = new Set<string>();
      const authoritativeInputHandoffIds = new Set<string>();
      for (const item of list) {
        const request = item?.request;
        if (request?.kind === 'input_handoff' && typeof request.requestId === 'string') {
          authoritativeInputHandoffIds.add(request.requestId);
        }
        if (request?.kind === 'permission' && typeof request.requestId === 'string') {
          authoritativePermissionIds.add(request.requestId);
        }
        if (request?.kind === 'ask_user_question' && typeof request.requestId === 'string') {
          authoritativeQuestionIds.add(request.requestId);
        }
        if (request?.kind === 'plan_review' && typeof request.requestId === 'string') {
          authoritativePlanIds.add(request.requestId);
        }
        if (
          request?.kind === 'plugin_setup' &&
          typeof request.requestId === 'string' &&
          request.requestId.length > 0
        ) {
          authoritativePluginSetupIds.add(request.requestId);
        }
        if (
          (request?.kind === 'issue_confirm' ||
            request?.kind === 'rename_sessions_confirm' ||
            request?.kind === 'ghost_grant_confirm') &&
          typeof request.requestId === 'string' &&
          request.requestId.length > 0
        ) {
          if (request.kind === 'issue_confirm' && remoteInteractionHandling({ request }) === 'resolvable') {
            authoritativeIssueConfirmIds.add(request.requestId);
          } else if (
            request.kind === 'ghost_grant_confirm' &&
            remoteInteractionHandling({ request }) === 'resolvable'
          ) {
            authoritativeGhostGrantConfirmIds.add(request.requestId);
          } else {
            authoritativeRemoteDesktopConfirmationIds.add(request.requestId);
          }
        }
      }
      if (!isCurrentInteractionReconcile()) return 0;
      setState(sessionId, (state) => {
        // Missing dismissal pushes must not leave old questions blocking the
        // composer. Only a successful, current Host snapshot can retire them.
        const survivingQuestions = allPendingQuestions(state).filter((q) => authoritativeQuestionIds.has(q.requestId));
        const nextAskUser = state.pendingAskUser &&
          authoritativeQuestionIds.has(state.pendingAskUser.requestId)
          ? state.pendingAskUser : survivingQuestions[0] ?? null;
        const nextPlanReview = state.pendingPlanReview &&
          authoritativePlanIds.has(state.pendingPlanReview.requestId)
          ? state.pendingPlanReview : null;
        let messagesChanged = false;
        const messages = state.messages.map((message) => {
          if (message.askUserStatus === 'pending' && message.askUserRequestId &&
            !authoritativeQuestionIds.has(message.askUserRequestId)) {
            messagesChanged = true;
            return { ...message, askUserStatus: 'expired' as const };
          }
          if (message.planReviewStatus === 'pending' && message.planReviewRequestId &&
            !authoritativePlanIds.has(message.planReviewRequestId)) {
            messagesChanged = true;
            return { ...message, planReviewStatus: 'expired' as const };
          }
          return message;
        });
        const appPermissions = state.pendingAppPermissions?.filter(p => authoritativePermissionIds.has(p.requestId));
        const appPermissionsChanged = appPermissions?.length !== state.pendingAppPermissions?.length;
        const nextPermission = state.pendingPermission &&
          authoritativePermissionIds.has(state.pendingPermission.requestId)
          ? state.pendingPermission : null;
        // Terminal snapshots are not listed by the Host; keep them for their
        // short visual grace until the dismissal push arrives.
        const nextInputHandoff = state.pendingInputHandoff &&
          (state.pendingInputHandoff.terminal === true ||
            authoritativeInputHandoffIds.has(state.pendingInputHandoff.requestId))
          ? state.pendingInputHandoff : null;
        const currentSurvives =
          state.pendingPluginSetup !== null &&
          authoritativePluginSetupIds.has(state.pendingPluginSetup.requestId);
        const survivingQueue = state.pendingPluginSetupQueue.filter(
          (setup) =>
            authoritativePluginSetupIds.has(setup.requestId) &&
            (!currentSurvives || setup.requestId !== state.pendingPluginSetup?.requestId),
        );
        const nextCurrent = currentSurvives
          ? state.pendingPluginSetup
          : (survivingQueue.shift() ?? null);
        const currentChanged = nextCurrent !== state.pendingPluginSetup;
        const queueChanged =
          survivingQueue.length !== state.pendingPluginSetupQueue.length ||
          survivingQueue.some((setup, index) => setup !== state.pendingPluginSetupQueue[index]);
        const nextCommand =
          state.pluginSetupCommandInFlight &&
          authoritativePluginSetupIds.has(state.pluginSetupCommandInFlight.requestId)
            ? state.pluginSetupCommandInFlight
            : null;
        const nextIssueConfirm = (stickyDeviceAtStart || interactionOriginAtStart) &&
          state.pendingIssueConfirm && !authoritativeIssueConfirmIds.has(state.pendingIssueConfirm.requestId)
          ? null : state.pendingIssueConfirm;
        const nextGhostGrantConfirm =
          stickyDeviceAtStart || interactionOriginAtStart
            ? state.pendingGhostGrantConfirm &&
              authoritativeGhostGrantConfirmIds.has(state.pendingGhostGrantConfirm.requestId)
              ? state.pendingGhostGrantConfirm
              : null
            : state.pendingGhostGrantConfirm;
        const nextGhostGrantConfirmQueue =
          stickyDeviceAtStart || interactionOriginAtStart
            ? state.pendingGhostGrantConfirmQueue.filter((grant) =>
                authoritativeGhostGrantConfirmIds.has(grant.requestId),
              )
            : state.pendingGhostGrantConfirmQueue;
        const [promotedGhostGrantConfirm = null, ...remainingGhostGrantConfirms] =
          nextGhostGrantConfirm
            ? [nextGhostGrantConfirm, ...nextGhostGrantConfirmQueue]
            : nextGhostGrantConfirmQueue;
        const ghostGrantQueueChanged =
          remainingGhostGrantConfirms.length !== state.pendingGhostGrantConfirmQueue.length ||
          remainingGhostGrantConfirms.some(
            (grant, index) => grant !== state.pendingGhostGrantConfirmQueue[index],
          );
        const nextRemoteDesktopConfirmation =
          stickyDeviceAtStart || interactionOriginAtStart
            ? state.pendingRemoteDesktopConfirmation &&
              authoritativeRemoteDesktopConfirmationIds.has(
                state.pendingRemoteDesktopConfirmation.requestId,
              )
              ? state.pendingRemoteDesktopConfirmation
              : null
            : state.pendingRemoteDesktopConfirmation;
        const nextRemoteDesktopConfirmationQueue =
          stickyDeviceAtStart || interactionOriginAtStart
            ? state.pendingRemoteDesktopConfirmationQueue.filter((confirmation) =>
                authoritativeRemoteDesktopConfirmationIds.has(confirmation.requestId),
              )
            : state.pendingRemoteDesktopConfirmationQueue;
        const [promotedRemoteDesktopConfirmation = null, ...remainingRemoteConfirmations] =
          nextRemoteDesktopConfirmation
            ? [nextRemoteDesktopConfirmation, ...nextRemoteDesktopConfirmationQueue]
            : nextRemoteDesktopConfirmationQueue;
        const remoteQueueChanged =
          remainingRemoteConfirmations.length !==
            state.pendingRemoteDesktopConfirmationQueue.length ||
          remainingRemoteConfirmations.some(
            (confirmation, index) =>
              confirmation !== state.pendingRemoteDesktopConfirmationQueue[index],
          );

        if (
          !currentChanged &&
          !appPermissionsChanged &&
          !queueChanged &&
          !messagesChanged &&
          survivingQuestions.length === allPendingQuestions(state).length &&
          nextAskUser === state.pendingAskUser &&
          nextPlanReview === state.pendingPlanReview &&
          nextPermission === state.pendingPermission &&
          nextInputHandoff === state.pendingInputHandoff &&
          nextIssueConfirm === state.pendingIssueConfirm &&
          promotedGhostGrantConfirm === state.pendingGhostGrantConfirm &&
          !ghostGrantQueueChanged &&
          nextCommand === state.pluginSetupCommandInFlight &&
          promotedRemoteDesktopConfirmation === state.pendingRemoteDesktopConfirmation &&
          !remoteQueueChanged
        ) {
          return state;
        }
        return {
          ...state,
          messages: messagesChanged ? messages : state.messages,
          pendingAskUser: nextAskUser,
          pendingAskUserQueue: survivingQuestions,
          askUserDraft: nextAskUser?.requestId === state.pendingAskUser?.requestId ? state.askUserDraft : (nextAskUser && state.askUserDrafts?.[nextAskUser.requestId]) || null,
          askUserViewerState: nextAskUser ? state.askUserViewerState : 'expanded',
          pendingPlanReview: nextPlanReview,
          planViewerState: nextPlanReview ? state.planViewerState : 'expanded',
          lastExpandedPlanViewerState: nextPlanReview ? state.lastExpandedPlanViewerState : 'expanded',
          pendingPermission: nextPermission,
          pendingAppPermissions: appPermissions,
          pendingInputHandoff: nextInputHandoff,
          pendingIssueConfirm: nextIssueConfirm,
          pendingGhostGrantConfirm: promotedGhostGrantConfirm,
          pendingGhostGrantConfirmQueue: remainingGhostGrantConfirms,
          pendingPluginSetup: nextCurrent,
          pendingPluginSetupQueue: survivingQueue,
          pluginSetupViewerState: currentChanged ? 'expanded' : state.pluginSetupViewerState,
          pluginSetupCommandInFlight: nextCommand,
          pluginSetupCommandError: currentChanged ? null : state.pluginSetupCommandError,
          pendingRemoteDesktopConfirmation: promotedRemoteDesktopConfirmation,
          pendingRemoteDesktopConfirmationQueue: remainingRemoteConfirmations,
        };
      });
      for (const item of list) {
        if (!isCurrentInteractionReconcile()) return 0;
        applyInteractionRequestRef?.(
          {
            sessionId,
            request: item.request,
            persistId: item.persistId,
          },
          {
            remoteDeviceId: stickyDeviceAtStart ?? interactionOriginAtStart ?? undefined,
          },
        );
      }
      return list.length;
    });
    run.catch((err) => log.warn('reconcilePendingInteractions failed', err));
    return run;
  } catch (err) {
    log.warn('reconcilePendingInteractions failed', err);
    const rejected = Promise.reject<number>(err);
    rejected.catch(() => undefined);
    return rejected;
  }
}

/**
 * Ensure the initial history has been fetched for this session. Idempotent —
 * subsequent calls after the first successful fetch are no-ops.
 */
// Guard set to prevent concurrent fetches (historyLoaded stays false until data arrives)
const _historyFetchInFlight = new Set<string>();
/** 首拉请求 token:origin 变化 / reload / purge 时作废旧 Promise,防本机竞态响应回写远程会话。 */
const _historyFetchToken = new Map<string, number>();
let _nextHistoryFetchToken = 0;

function invalidateHistoryFetch(sessionId: string): void {
  _historyFetchToken.set(sessionId, ++_nextHistoryFetchToken);
}

/**
 * device-link:记录每个 session 的历史「按哪个 origin(deviceId)加载」。
 * undefined = 本机会话 / 加载时来源尚未解析;string = 已解析的被控设备 id。
 *
 * 背景:控制端启动时路由可能**先于** remote-projects bootstrap 恢复到某远程会话,
 * 此刻 getSessionDeviceId 仍是 undefined → ensureInitialMessages 误命中本机空库
 * (被控端 row 不在本地)→ 拿到空历史且 historyLoaded=true 卡死,即便随后 mapping
 * 注入也不再重试。reconcileOpenSessionOrigins 据此 Map 检测 origin 漂移
 * (undefined→deviceId)后重载,经隧道拉被控端真历史。
 */
const _historyLoadOrigin = new Map<string, string | undefined>();

/**
 * input projection 请求的来源与代际守卫。
 *
 * projection 查询可能跨过 device-link origin 切换:启动时先按本机来源发起的请求,可能在
 * 远程来源已经接管后才返回。若无守卫,旧本机 projection 会覆盖远程 projection(尤其把
 * continuationTurnClientId 从非空写回 null),让仍在运行的续跑行停止转圈。
 *
 * origin 变化时 epoch 单调递增,因此即使来源经历 A→undefined→A 的 ABA 也不会重新放行
 * 更早请求。查询按 origin + epoch 丢弃旧响应；直接操作按 origin + authority epoch 拒绝
 * 来源漂移或终态前发出的响应。实时 push 另在接收点按 source device 校验。
 */
const _inputProjectionOrigin = new Map<string, string | undefined>();
const _inputProjectionEpoch = new Map<string, number>();
const _inputProjectionAuthorityEpoch = new Map<string, number>();
let _nextInputProjectionEpoch = 0;

/**
 * Interaction snapshots have their own lifecycle epoch. A pending
 * permission/ask/plan card is not message history: dismissing or answering it
 * must invalidate an older `getPendingInteractions()` response without
 * cancelling unrelated message pagination.
 */
const _interactionReconcileEpoch = new Map<string, number>();

function bumpInteractionReconcileEpoch(sessionId: string): number {
  const next = (_interactionReconcileEpoch.get(sessionId) ?? 0) + 1;
  _interactionReconcileEpoch.set(sessionId, next);
  return next;
}

function beginInteractionReconcile(sessionId: string): number {
  return bumpInteractionReconcileEpoch(sessionId);
}

function nextInputProjectionEpoch(): number {
  _nextInputProjectionEpoch += 1;
  return _nextInputProjectionEpoch;
}

function supersedeInputProjectionRequests(
  sessionId: string,
  opts: { supersedeOperations?: boolean } = {},
): void {
  const origin = remoteProjectsStore.getSessionDeviceId(sessionId);
  _inputProjectionOrigin.set(sessionId, origin);
  const epoch = nextInputProjectionEpoch();
  _inputProjectionEpoch.set(sessionId, epoch);
  if (opts.supersedeOperations) {
    _inputProjectionAuthorityEpoch.set(sessionId, epoch);
  }
}

function invalidateInputProjectionRequests(sessionId: string): void {
  _inputProjectionOrigin.delete(sessionId);
  _inputProjectionEpoch.delete(sessionId);
  remoteInputProjectionRequests.delete(sessionId);
  remoteInputProjectionProbeStateBySession.delete(sessionId);
  // authority 代际不能 delete：pre-purge 操作可能捕获 0，delete 后回落 0 会误放行，
  // 并通过 setState 复活已 purge 的 session。保留单调墓碑，与 messagesEpoch 同理。
  _inputProjectionAuthorityEpoch.set(sessionId, nextInputProjectionEpoch());
}

/**
 * An account/local-mode boundary invalidates standalone projection operations
 * too. They do not necessarily have a remote optimistic outbox record, so
 * clearing only the outbox would still let an old owner's late projection
 * mutate the new owner's session slice.
 */
function invalidateInputProjectionRequestsForDataOwnerBoundary(): void {
  const sessionIds = new Set<string>([
    ...sessions.keys(),
    ..._inputProjectionOrigin.keys(),
    ..._inputProjectionEpoch.keys(),
    ..._inputProjectionAuthorityEpoch.keys(),
    ...remoteInputProjectionRequests.keys(),
  ]);
  for (const sessionId of sessionIds) invalidateInputProjectionRequests(sessionId);
}

function beginInputProjectionRequest(sessionId: string, origin: string | undefined): number {
  _inputProjectionOrigin.set(sessionId, origin);
  const epoch = nextInputProjectionEpoch();
  _inputProjectionEpoch.set(sessionId, epoch);
  return epoch;
}

function noteInputProjectionOrigin(
  sessionId: string,
  origin: string | undefined,
): { epoch: number; changed: boolean } {
  const previous = _inputProjectionOrigin.get(sessionId);
  if (!_inputProjectionOrigin.has(sessionId) || previous !== origin) {
    _inputProjectionOrigin.set(sessionId, origin);
    const epoch = nextInputProjectionEpoch();
    _inputProjectionEpoch.set(sessionId, epoch);
    _inputProjectionAuthorityEpoch.set(sessionId, epoch);
    return { epoch, changed: true };
  }
  return { epoch: _inputProjectionEpoch.get(sessionId)!, changed: false };
}

function isCurrentInputProjectionOrigin(sessionId: string, origin: string | undefined): boolean {
  return getStickySessionDeviceId(sessionId) === origin;
}

function isCurrentInputProjectionRequest(
  sessionId: string,
  origin: string | undefined,
  epoch: number,
  dataOwner: DataOwnerGeneration,
): boolean {
  return (
    isDataOwnerGenerationCurrent(dataOwner) &&
    isCurrentInputProjectionOrigin(sessionId, origin) &&
    (_inputProjectionEpoch.get(sessionId) ?? 0) === epoch
  );
}

interface InputProjectionOperation {
  api: RoutableMaker;
  origin: string | undefined;
  pinnedDeviceId?: string;
  dataOwner: DataOwnerGeneration;
  epoch: number;
}

/**
 * 捕获一次会返回 projection 的操作路由。`api` 与 origin 必须在同一时刻定格：
 * origin 漂移后重新调用 makerApiFor 会把同一业务意图错发到另一台设备。
 * authority epoch 只由终态 / 来源切换推进；普通 push 与同源并发操作仍按响应到达顺序落地。
 */
function beginInputProjectionOperation(
  sessionId: string,
  pinnedDeviceId?: string,
): InputProjectionOperation {
  // Queue controls are still writes to the session owner. The live mirror can
  // be empty for a short window while relay subscriptions are rebuilding, but
  // stickySessionOrigin retains the last authoritative device and prevents a
  // weak-link click from falling back to the controller's local maker.
  const routedDeviceId = pinnedDeviceId ?? getStickySessionDeviceId(sessionId);
  const origin = routedDeviceId;
  return {
    api: routedDeviceId ? makerApiForDevice(routedDeviceId) : makerApiFor(sessionId),
    origin,
    ...(pinnedDeviceId ? { pinnedDeviceId } : {}),
    dataOwner: getDataOwnerGeneration(),
    epoch: _inputProjectionAuthorityEpoch.get(sessionId) ?? 0,
  };
}

function applyInputProjectionOperationResponse(
  sessionId: string,
  operation: InputProjectionOperation,
  projection: AgentInputProjection,
): boolean {
  if (
    !isDataOwnerGenerationCurrent(operation.dataOwner) ||
    (operation.pinnedDeviceId
      ? getStickySessionDeviceId(sessionId) !== operation.pinnedDeviceId
      : !isCurrentInputProjectionOrigin(sessionId, operation.origin)) ||
    (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) !== operation.epoch
  ) {
    return false;
  }
  const previous = sessions.get(sessionId)?.remoteQueueSnapshot;
  if (operation.origin && previous && projection.queueSnapshot) {
    if (previous.host !== projection.queueSnapshot.host) {
      void requestInputProjection(sessionId, operation.origin, undefined, projection.queueSnapshot.host).catch(() => undefined);
      return false;
    }
    if (previous.sequence >= projection.queueSnapshot.sequence) return false;
  }
  // 直接操作响应会 supersede 早先的查询；apply 的默认路径负责推进查询 epoch。
  applyInputProjection(projection);
  return true;
}

/**
 * Renderer 收到权威 turn 终态时，同时作废所有此前发出的 projection 查询。
 * reducer 本身保持纯函数；调用方在 setState 前执行这条时序屏障。
 */
function supersedeInputProjectionOnTerminalEvent(
  sessionId: string,
  event: Pick<CCAgentStreamEvent, 'type' | 'data' | 'turnContinuationId'>,
): void {
  if (isTurnContinuationBoundaryEvent(event)) return;
  if (event.type === 'done') {
    if ((event.data as { silentStop?: boolean } | null | undefined)?.silentStop !== true) {
      bumpInteractionReconcileEpoch(sessionId);
      supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    }
    return;
  }
  if (event.type === 'error' && isTerminalErrorData(event.data)) {
    bumpInteractionReconcileEpoch(sessionId);
    supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  }
}

function runInputProjectionOperation(
  sessionId: string,
  invoke: (input: RoutableMaker['input']) => Promise<AgentInputProjection>,
): Promise<{ applied: boolean; projection: AgentInputProjection }> {
  const operation = beginInputProjectionOperation(sessionId);
  return invoke(operation.api.input).then((projection) => ({
    applied: applyInputProjectionOperationResponse(sessionId, operation, projection),
    projection,
  }));
}

type RemoteOptimisticDispatchResult =
  | { kind: 'accepted' }
  | { kind: 'retry' }
  | { kind: 'deferred' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: unknown };

type RemoteOptimisticPreparationResult =
  | { kind: 'ready' }
  | { kind: 'deferred' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error?: unknown };

function isRemoteOptimisticSendRegistered(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
): boolean {
  return (
    remoteOptimisticSendRecords(sessionId)?.get(record.queued.clientId) === record &&
    isDataOwnerGenerationCurrent(record.dataOwner)
  );
}

async function prepareRemoteOptimisticSend(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
): Promise<RemoteOptimisticPreparationResult> {
  if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
  if (hasPendingRemoteClearFence(sessionId)) {
    record.phase = 'waiting-for-connection';
    scheduleRemoteClearRetry(sessionId);
    return { kind: 'deferred' };
  }
  if (record.materializationPending) {
    record.phase = 'preflight';
    return { kind: 'deferred' };
  }
  if (!record.preflightCompleted && record.beforeEnqueue) {
    record.phase = 'preflight';
    try {
      const proceed = await record.beforeEnqueue();
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (!proceed) return { kind: 'failed' };
      record.preflightCompleted = true;
    } catch (error) {
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (!isDeferredRemoteSendError(error)) return { kind: 'failed', error };
      markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
      return { kind: 'deferred' };
    }
  } else {
    record.preflightCompleted = true;
  }

  // Any send without a known token probes the pinned host before dispatch. This
  // includes steer: a clear boundary is a content-ownership fence, not merely
  // an enqueue concern. Older hosts may reject the projection invoke; the
  // compatibility fallback below still permits the original steer attempt.
  const forceProbe = record.forceClearBoundaryProbe;
  if (
    !forceProbe &&
    record.expectedClearBoundaryMs === undefined &&
    !record.clearBoundaryProbeCompleted
  ) {
    const knownBoundary = getKnownRemoteInputClearBoundary(sessionId);
    if (knownBoundary !== undefined) {
      record.expectedClearBoundaryMs = knownBoundary;
      record.clearBoundaryProbeCompleted = true;
    }
  }
  if (
    !forceProbe &&
    record.expectedClearBoundaryMs === undefined &&
    !record.clearBoundaryProbeCompleted
  ) {
    const probeState = remoteInputProjectionProbeStateBySession.get(sessionId);
    if (
      probeState &&
      isRemoteInputProjectionProbeStateCurrent(sessionId, probeState, record.deviceId)
    ) {
      if (
        probeState.status === 'blocked' &&
        (isDeferredRemoteSendError(probeState.error) ||
          isRemoteInputClearBoundaryError(probeState.error))
      ) {
        markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
        return { kind: 'deferred' };
      }
      record.expectedClearBoundaryMs = probeState.boundary;
      record.clearBoundaryProbeCompleted = true;
    }
  }
  if (
    record.expectedClearBoundaryMs === undefined &&
    (!record.clearBoundaryProbeCompleted || forceProbe)
  ) {
    record.clearBoundaryProbeInFlight = true;
    try {
      const projectionResult = await requestInputProjection(sessionId, record.deviceId);
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) {
        return { kind: 'cancelled' };
      }
      if (projectionResult && !projectionResult.current) {
        markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
        return { kind: 'deferred' };
      }
      const projection = projectionResult?.projection;
      if (projection) {
        const hasBoundary = Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs');
        if (hasBoundary) {
          const observedBoundary = normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs);
          if (observedBoundary === undefined) {
            return {
              kind: 'failed',
              error: new Error('Remote input projection carried an invalid clear boundary'),
            };
          }
          // A push/snapshot may have already advanced the local mirror while the
          // probe was in flight. Never regress to that probe's stale token.
          const currentBoundary = remoteInputClearBoundaryBySession.get(sessionId);
          record.expectedClearBoundaryMs =
            typeof currentBoundary === 'number' &&
            (observedBoundary === null || observedBoundary < currentBoundary)
              ? currentBoundary
              : observedBoundary;
        }
      }
      // `requestInputProjection` has already applied the response. Marking the
      // record complete here avoids a second apply/pump cycle and lets all later
      // FIFO items reuse the same modern/legacy capability result.
      record.clearBoundaryProbeCompleted = true;
      record.forceClearBoundaryProbe = false;
      record.clearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
    } catch (error) {
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      // A clear may be sealing while the relay is otherwise healthy. Keep the
      // local bubble and retry after the boundary settles instead of restoring
      // the composer as a permanent failure. Other projection failures retain
      // the pre-probe compatibility path: enqueue can still be attempted, and
      // main will enforce its own clear/state checks.
      if (isDeferredRemoteSendError(error) || isRemoteInputClearBoundaryError(error)) {
        markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
        return { kind: 'deferred' };
      }
      record.forceClearBoundaryProbe = false;
      record.clearBoundaryProbeCompleted = true;
    } finally {
      record.clearBoundaryProbeInFlight = false;
    }
  }

  return { kind: 'ready' };
}

async function reconcileUncertainRemoteSteer(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
  operation: InputProjectionOperation,
): Promise<RemoteOptimisticDispatchResult> {
  const [projectionResult, persistedResult] = await Promise.allSettled([
    operation.api.input.getProjection(sessionId),
    aroundMessagesByClientIdForDevice(record.deviceId, sessionId, record.queued.clientId, {
      radius: 0,
    }),
  ]);
  if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };

  let projectionConclusive = false;
  let persistedLookupConclusive = false;
  let hasAcceptanceEvidence = false;
  let freshProjection: AgentInputProjection | null = null;

  if (projectionResult.status === 'fulfilled') {
    projectionConclusive = true;
    freshProjection = projectionResult.value;
    hasAcceptanceEvidence =
      freshProjection.pendingQueue.some((item) => item.clientId === record.queued.clientId) ||
      freshProjection.steeringQueueClientIds?.includes(record.queued.clientId) === true;
  } else {
    log.warn('remote optimistic steer projection reconciliation failed:', projectionResult.reason);
  }

  if (persistedResult.status === 'fulfilled') {
    persistedLookupConclusive = true;
    hasAcceptanceEvidence ||= persistedResult.value.some(
      (message) => message.clientId === record.queued.clientId,
    );
  } else if (isRemoteAroundClientIdMiss(persistedResult.reason)) {
    // around-client-id 用 NOT_FOUND 表达“该 clientId 尚未落库”。这是一次成功的
    // 否定查询，不应被当成断线继续悬置。
    persistedLookupConclusive = true;
  } else {
    log.warn('remote optimistic steer DB reconciliation failed:', persistedResult.reason);
  }

  if (hasAcceptanceEvidence) {
    record.steerDispatchUncertain = false;
    markRemoteOptimisticSendAccepted(sessionId, record.queued.clientId);
  }
  if (freshProjection) {
    applyInputProjectionOperationResponse(sessionId, operation, freshProjection);
  }
  if (hasAcceptanceEvidence) {
    const current = remoteOptimisticSendRecords(sessionId)?.get(record.queued.clientId);
    if (!current?.currentlyQueued) {
      retainOrClearRemoteOptimisticSendAfterProjection(sessionId, record.queued.clientId);
    }
    markSessionHasUserMessage(sessionId);
    void reconcileRemoteMessages(sessionId);
    return { kind: 'accepted' };
  }

  if (projectionConclusive && persistedLookupConclusive) {
    // 两个权威面都确认没有这条 steer。改用同一 clientId enqueue：若 steer 恰好
    // 在查询后才被 main 接管，coordinator 的 queue/active/steering/recent 窗口
    // 会把这次补投幂等去重；否则消息获得一个可靠的排队落点。
    record.steerDispatchUncertain = false;
    record.deliveryMode = 'queue';
    record.phase = 'preflight';
    return { kind: 'retry' };
  }

  markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
  return { kind: 'deferred' };
}

function remoteQueueEntry(record: RemoteOptimisticSendRecord, waiting = false): QueuedMessage {
  return {
    ...record.queued,
    isPendingEnqueue: true,
    remoteDelivery: record.localDelivery ?? (waiting ? { state: 'waiting' } : undefined),
  };
}

function showRemoteQueueDelivery(
  sessionId: string, record: RemoteOptimisticSendRecord, delivery?: RemoteQueueDelivery,
): void {
  record.localDelivery = delivery;
  const clientId = record.queued.clientId;
  setState(sessionId, (state) => {
    const entry = remoteQueueEntry(record);
    const pendingQueue = state.pendingQueue.some((item) => item.clientId === clientId)
      ? state.pendingQueue.map((item) => item.clientId === clientId ? entry : item)
      : [entry, ...state.pendingQueue];
    return { ...state, pendingQueue,
      messages: state.messages.filter((message) => message.clientId !== clientId || !message.isPendingPersist) };
  });
}

function beginRemoteQueueConfirmation(sessionId: string, record: RemoteOptimisticSendRecord) {
  const operation = beginInputProjectionOperation(sessionId, record.deviceId);
  const epoch = record.receiptEpoch;
  const isCurrent = () => isRemoteOptimisticSendRegistered(sessionId, record)
    && getStickySessionDeviceId(sessionId) === record.deviceId
    && (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === operation.epoch
    && (rendererClearGenerationBySession.get(sessionId) ?? 0) === record.clearGeneration
    && record.receiptEpoch === epoch
    && !hasPendingRemoteClearFence(sessionId);
  return { isCurrent };
}

async function confirmRemoteQueueDelivery(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
  confirmation: ReturnType<typeof beginRemoteQueueConfirmation>,
  allowDurableRetry = false,
): Promise<'accepted' | 'missing' | 'retry-safe' | 'unknown'> {
  const clientId = record.queued.clientId;
  const { isCurrent } = confirmation;
  if (!isCurrent()) return 'unknown';
  const readProjection = () => window.electronAPI.deviceLink.invoke(record.deviceId,
    'maker:input:get-projection', [sessionId, { deliveryClientIds: [clientId] }]) as Promise<AgentInputProjection>;
  const validProjection = (projection: AgentInputProjection | undefined): projection is AgentInputProjection => {
    if (projection?.sessionId !== sessionId || !Array.isArray(projection.pendingQueue)
        || !isAcceptedRemoteProjectionBoundary(sessionId, projection)) return false;
    const previous = sessions.get(sessionId)?.remoteQueueSnapshot;
    const snapshot = projection.queueSnapshot;
    if (previous && snapshot && (previous.host !== snapshot.host || previous.sequence > snapshot.sequence)) return false;
    if (record.expectedClearBoundaryMs === undefined) return typeof projection.clearBoundaryMs !== 'number';
    return projection.clearBoundaryMs === undefined || record.expectedClearBoundaryMs === projection.clearBoundaryMs;
  };
  let projection: AgentInputProjection | undefined;
  if (allowDurableRetry && record.retrySafe) {
    projection = await readProjection();
    if (!isCurrent()) return 'unknown';
  }
  let persisted: Message | undefined;
  let exactMiss = false;
  const matches = (row: Message) => row.role === 'user' && row.sessionId === sessionId && row.clientId === clientId;
  try {
    const rows = await aroundMessagesByClientIdForDevice(record.deviceId, sessionId, clientId, { radius: 0 }, true);
    persisted = rows.find(matches);
  } catch (error) {
    const parsed = extractIpcError(error);
    exactMiss = parsed?.code === 'NOT_FOUND' && !/no (?:local IPC )?handler|handler not registered/i.test(parsed.message);
    if (isCurrent() && extractRemoteOptionalReadMiss(error, 'local-db:messages:around-client-id', { allowMissingHandler: false })) {
      const page = await window.electronAPI.deviceLink.invoke(record.deviceId, 'local-db:messages:view',
        [sessionId, { lazyDetails: true }]) as HistoryViewPage<Message> | null;
      if (page?.version === HISTORY_VIEW_VERSION && Array.isArray(page.items)) {
        for (const leaf of historyViewLeaves(page.items)) {
          if (leaf.type !== 'messages') continue;
          persisted = leaf.messages.find((row) => matches(row) && Number.isSafeInteger(row.rowid));
          if (persisted) break;
        }
      }
    }
  }
  if (!isCurrent()) return 'unknown';
  if (persisted) {
    settleRemoteOptimisticHistory(sessionId, clientId, persisted);
    return 'accepted';
  }
  if (allowDurableRetry && record.retrySafe && validProjection(projection) && projection.inputDeliveryVersion === 1) {
    const receipt = projection.deliveryReceipts?.find((entry) => entry.clientId === clientId);
    // v1 enqueues deduplicate both coordinator IDs and persisted messages.
    // They can accept the original ID even when the exact history read fails.
    return receipt?.state === 'removed' || projection.withdrawnQueueClientIds?.includes(clientId)
      ? 'unknown' : 'retry-safe';
  }
  if (!exactMiss) return 'unknown';
  projection ??= await readProjection();
  if (!isCurrent() || !validProjection(projection) || projectionContainsInput(projection, clientId)) return 'unknown';
  record.retrySafe = projection.inputDeliveryVersion === 1;
  return 'missing';
}

async function retryRemotePendingMessage(sessionId: string, clientId: string): Promise<void> {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  const delivery = record?.localDelivery;
  if (!record || !delivery || delivery.checking || record.dispatching || record.accepted
      || !isRemoteOptimisticSendRegistered(sessionId, record)) return;
  if (delivery.state === 'failed' && !record.needsDeliveryProof) {
    showRemoteQueueDelivery(sessionId, record);
    await pumpRemoteOptimisticSends(sessionId);
    return;
  }
  const confirmation = beginRemoteQueueConfirmation(sessionId, record);
  showRemoteQueueDelivery(sessionId, record, { ...delivery, checking: true });
  const evidence = await confirmRemoteQueueDelivery(sessionId, record, confirmation, record.retrySafe)
    .catch(() => 'unknown' as const);
  if (!isRemoteOptimisticSendRegistered(sessionId, record) || record.accepted) return;
  if (!confirmation.isCurrent() || (evidence !== 'missing' && evidence !== 'retry-safe')) {
    showRemoteQueueDelivery(sessionId, record, { state: 'unconfirmed' });
    return;
  }
  if (delivery.state === 'unconfirmed' && evidence === 'missing') {
    showRemoteQueueDelivery(sessionId, record, { state: 'failed' });
    return;
  }
  record.retryProofCurrent = confirmation.isCurrent;
  showRemoteQueueDelivery(sessionId, record);
  await pumpRemoteOptimisticSends(sessionId);
}

function discardRemotePendingMessage(
  sessionId: string, clientId: string, delivery: RemoteQueueDelivery,
): void {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || record.localDelivery !== delivery || delivery.checking || record.dispatching
      || record.accepted || !isRemoteOptimisticSendRegistered(sessionId, record)) return;
  // Retire only this controller's outbox entry. No remote cancellation, retry,
  // or history mutation. A late persisted echo still goes through normal history.
  clearRemoteOptimisticSend(sessionId, clientId);
  setState(sessionId, state => ({
    ...state,
    pendingQueue: state.pendingQueue.filter(entry => entry.clientId !== clientId),
  }));
  if (!remoteOptimisticSendRecords(sessionId)?.size) clearSessionStarting(sessionId);
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

async function dispatchRemoteOptimisticSend(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
): Promise<RemoteOptimisticDispatchResult> {
  if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
  if (record.accepted) return { kind: 'accepted' };
  if (record.dispatching) return { kind: 'deferred' };
  record.dispatching = true;
  record.phase = 'dispatching';
  record.attempt += 1;
  traceRemoteSendDispatching(record.queued.clientId);
  clearRemoteOptimisticRetryTimer(sessionId);

  const operation = beginInputProjectionOperation(sessionId, record.deviceId);
  try {
    if (record.deliveryMode === 'steer') {
      if (record.steerDispatchUncertain) {
        return await reconcileUncertainRemoteSteer(sessionId, record, operation);
      }
      const accepted = await operation.api.input.steer(sessionId, record.queued, {
        touchUserSend: true,
        ...(record.expectedClearBoundaryMs !== undefined
          ? { expectedClearBoundaryMs: record.expectedClearBoundaryMs }
          : {}),
      });
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (!accepted) throw new Error('Remote steer was not accepted');
      markRemoteOptimisticSendAccepted(sessionId, record.queued.clientId);
      void requestInputProjection(sessionId);
      return { kind: 'accepted' };
    }
    const retryProof = record.retryProofCurrent;
    record.retryProofCurrent = undefined;
    if (retryProof && !retryProof()) {
      showRemoteQueueDelivery(sessionId, record, { state: 'unconfirmed' });
      return { kind: 'deferred' };
    }
    if (getOrCreateState(sessionId).pendingQueue.some(item => item.clientId === record.queued.clientId && item.remoteDelivery)) {
      showRemoteQueueDelivery(sessionId, record);
    }
    const probe = remoteInputProjectionProbeStateBySession.get(sessionId);
    if (!retryProof && probe && isRemoteInputProjectionProbeStateCurrent(sessionId, probe, record.deviceId)) {
      record.retrySafe = probe.inputDeliveryVersion === 1;
    }
    const projection = await operation.api.input.enqueue(sessionId,
      record.retrySafe ? { ...record.queued, durableDelivery: true } : record.queued, {
      sendAtMs: Date.now(),
      ...(record.expectedClearBoundaryMs !== undefined
        ? { expectedClearBoundaryMs: record.expectedClearBoundaryMs }
        : {}),
    });
    if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
    markRemoteOptimisticSendAccepted(sessionId, record.queued.clientId);
    if (record.authRetryPersistOnProjectionError) {
      setState(sessionId, (s) => ({
        ...s,
        _authRetryPersistOnProjectionError: {
          clientId: record.queued.clientId,
          ...record.authRetryPersistOnProjectionError!,
        },
      }));
    }
    const applied = applyInputProjectionOperationResponse(sessionId, operation, projection);
    if (applied) markSessionHasUserMessage(sessionId);
    if (!projection.pendingQueue.some((item) => item.clientId === record.queued.clientId)) {
      retainOrClearRemoteOptimisticSendAfterProjection(sessionId, record.queued.clientId);
    }
    return { kind: 'accepted' };
  } catch (error) {
    if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
    if (isRemoteInputPreparationSupersededError(error)) {
      // The host invalidated the input while it was being prepared (for
      // example, a remote clear advanced the coordinator generation). This
      // message is no longer safe to re-probe or enqueue; restore the draft
      // immediately without surfacing a user-facing error.
      return { kind: 'failed', error: undefined };
    }
    if (record.deliveryMode === 'queue') {
      // The controller's attachment reader rejects before sending any frame.
      if (extractIpcError(error)?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED' && !record.needsDeliveryProof) {
        return { kind: 'failed', error };
      }
      const ipcError = extractIpcError(error);
      const message = ipcError
        ? ipcError.message.startsWith(`[${ipcError.code}]`) ? ipcError.message : `[${ipcError.code}] ${ipcError.message}`
        : formatRemoteError(error).replace(/^Error invoking remote method .*?: Error: /, '');
      const refusal = remoteInputRefusal(message.replace(/^\[DEVICE_LINK_CHANNEL_NOT_ALLOWED\]/, '[CHANNEL_NOT_ALLOWED]'));
      // A stable preflight refusal applies to this write. Retain uncertainty if
      // an earlier attempt using this ID may still have been accepted.
      if (refusal && !record.needsDeliveryProof) {
        showRemoteQueueDelivery(sessionId, record, { state: 'failed', refusal });
        if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
        return { kind: 'deferred' };
      }
      if (isDefinitelyUndeliveredRemoteMutationError(error)) {
        markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
        return { kind: 'deferred' };
      }
      record.needsDeliveryProof = true;
      const confirmation = beginRemoteQueueConfirmation(sessionId, record);
      const evidence = await confirmRemoteQueueDelivery(sessionId, record, confirmation,
        record.retrySafe && record.attempt === 1).catch(() => 'unknown' as const);
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (record.accepted) return { kind: 'accepted' };
      if (evidence === 'retry-safe' && confirmation.isCurrent()) {
        record.retryProofCurrent = confirmation.isCurrent;
        showRemoteQueueDelivery(sessionId, record);
        return { kind: 'retry' };
      }
      const missing = evidence === 'missing' && confirmation.isCurrent();
      showRemoteQueueDelivery(sessionId, record, { state: missing ? 'failed' : 'unconfirmed' });
      if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
      return { kind: 'deferred' };
    }
    if (isRemoteInputClearBoundaryError(error)) {
      // The clear token can advance between the click-time probe and dispatch.
      // Re-open the probe exactly once so a stale renderer token can recover;
      // if the host still rejects the refreshed token, settle normally instead
      // of spinning the outbox forever.
      if (record.clearBoundaryRecoveryAttempted) {
        return { kind: 'failed', error: undefined };
      }
      record.clearBoundaryRecoveryAttempted = true;
      record.expectedClearBoundaryMs = undefined;
      record.clearBoundaryProbeCompleted = false;
      record.clearBoundaryProbeInFlight = false;
      record.forceClearBoundaryProbe = true;
      remoteInputProjectionProbeStateBySession.delete(sessionId);
      remoteInputProjectionRequests.delete(sessionId);
      markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
      return { kind: 'deferred' };
    }
    if (isTerminalRemoteInputError(error)) {
      return { kind: 'failed', error };
    }
    if (record.deliveryMode === 'steer' && isAmbiguousRemoteSteerError(error)) {
      record.steerDispatchUncertain = true;
      return await reconcileUncertainRemoteSteer(sessionId, record, operation);
    }
    let reconciliationError: unknown;
    let reconciled = false;
    try {
      // An invoke timeout is ambiguous. Ask the same pinned device before
      // deciding whether it is safe to send again with the same clientId.
      const fresh = await operation.api.input.getProjection(sessionId);
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      const freshHasQueue = fresh.pendingQueue.some(
        (item) => item.clientId === record.queued.clientId,
      );
      const freshHasSteeringMarker =
        fresh.steeringQueueClientIds?.includes(record.queued.clientId) === true;
      if (freshHasQueue || freshHasSteeringMarker) {
        markRemoteOptimisticSendAccepted(sessionId, record.queued.clientId);
        reconciled = true;
      } else {
        const current = remoteOptimisticSendRecords(sessionId)?.get(record.queued.clientId);
        if (current) current.currentlyQueued = false;
      }
      applyInputProjectionOperationResponse(sessionId, operation, fresh);
    } catch (projectionError) {
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      reconciliationError = projectionError;
      log.warn('remote optimistic send reconciliation failed:', projectionError);
    }

    if (reconciled) {
      const current = remoteOptimisticSendRecords(sessionId)?.get(record.queued.clientId);
      if (!current?.currentlyQueued) {
        retainOrClearRemoteOptimisticSendAfterProjection(sessionId, record.queued.clientId);
      }
      markSessionHasUserMessage(sessionId);
      return { kind: 'accepted' };
    }
    const shouldDefer =
      record.deliveryMode === 'steer'
        ? isDefinitelyUndeliveredRemoteSteerError(error)
        : isDeferredRemoteSendError(error) || isDeferredRemoteSendError(reconciliationError);
    if (shouldDefer) {
      markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
      return { kind: 'deferred' };
    }
    return { kind: 'failed', error };
  } finally {
    record.dispatching = false;
  }
}

function settleRemoteOptimisticFailure(sessionId: string, clientId: string, error?: unknown): void {
  traceRemoteSendDropped(clientId);
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (record?.composerResolvedOptimistically && isDataOwnerGenerationCurrent(record.dataOwner)) {
    try {
      record.onRemoteOptimisticFailure?.(clientId, error);
    } catch (restoreError) {
      log.warn('remote optimistic composer restore failed:', restoreError);
    }
  }
  // The callback republishes restored draft attachment URLs synchronously.
  // Retire the outbox ref afterwards so media protection transfers without a
  // cleanup-eligible gap in main's renderer registry.
  clearRemoteOptimisticSend(sessionId, clientId);
  // 同会话还有其它乐观发送在飞时不能清 starting,否则后一条会提前退出运行中档。
  if (!remoteOptimisticSendRecords(sessionId)?.size) {
    clearSessionStarting(sessionId);
  }
  setState(sessionId, (s) => ({
    ...s,
    pendingQueue: s.pendingQueue.filter((item) => item.clientId !== clientId),
    messages: s.messages.filter(
      (message) => !(message.clientId === clientId && message.isPendingPersist),
    ),
    ...(error !== undefined
      ? {
          // Keep the code so the banner can expose recovery guidance in its active locale.
          error: remoteErrorMessageForBanner(error),
          usageLimitRecovery: null,
          errorReason: null,
          reconnectHandoff: undefined,
          toolLoop: null,
          outputLimit: null,
          recoverableError: null,
          errorRetryText: null,
        }
      : {}),
  }));
}

async function pumpRemoteOptimisticSends(sessionId: string): Promise<void> {
  const existing = remoteOptimisticPumps.get(sessionId);
  if (existing) return existing;
  // 若当前没有可派发的记录，直接返回，不要往 remoteOptimisticPumps 里挂一个已结束的
  // Promise 等微任务 finally 清理；否则同拍内紧随其后的 sendMessage 会命中 existing 并漏排。
  const initialRecord = firstUnacceptedRemoteOptimisticSend(sessionId);
  if (!initialRecord || initialRecord.dispatching || initialRecord.localDelivery) return;
  // Self-reference is intentional: a detached clear/owner generation must not
  // keep draining after a newer pump replaces this Promise in the registry.
  let run!: Promise<void>;
  // TypeScript needs definite assignment for the async closure's self-reference.
  // eslint-disable-next-line prefer-const
  run = (async () => {
    while (true) {
      const record = firstUnacceptedRemoteOptimisticSend(sessionId);
      if (!record || record.dispatching || record.localDelivery) return;
      const prepared = await prepareRemoteOptimisticSend(sessionId, record);
      if (prepared.kind === 'deferred') return;
      if (prepared.kind === 'cancelled') {
        if (remoteOptimisticPumps.get(sessionId) !== run) return;
        continue;
      }
      if (prepared.kind === 'failed') {
        settleRemoteOptimisticFailure(sessionId, record.queued.clientId, prepared.error);
        continue;
      }
      const result = await dispatchRemoteOptimisticSend(sessionId, record);
      if (result.kind === 'deferred') return;
      if (result.kind === 'retry') continue;
      // A DB ACK may retire this record before its invoke response arrives. That
      // cancellation settles only the current item; later FIFO entries still need
      // the active pump to dispatch them deterministically. A clear/owner boundary,
      // however, detaches the old pump so it cannot race a newer generation.
      if (result.kind === 'cancelled') {
        if (remoteOptimisticPumps.get(sessionId) !== run) return;
        continue;
      }
      if (result.kind === 'failed') {
        settleRemoteOptimisticFailure(sessionId, record.queued.clientId, result.error);
        continue;
      }
    }
  })().finally(() => {
    if (remoteOptimisticPumps.get(sessionId) === run) remoteOptimisticPumps.delete(sessionId);
  });
  remoteOptimisticPumps.set(sessionId, run);
  return run;
}

function pumpRemoteOptimisticSendsAfterCurrent(sessionId: string): void {
  const existing = remoteOptimisticPumps.get(sessionId);
  if (!existing) {
    void pumpRemoteOptimisticSends(sessionId);
    return;
  }
  const clearGenerationAtSchedule = rendererClearGenerationBySession.get(sessionId) ?? 0;
  const dataOwnerAtSchedule = getDataOwnerGeneration();
  const rerunIfCurrent = () => {
    if (!isDataOwnerGenerationCurrent(dataOwnerAtSchedule)) return;
    if ((rendererClearGenerationBySession.get(sessionId) ?? 0) !== clearGenerationAtSchedule) {
      return;
    }
    void pumpRemoteOptimisticSends(sessionId);
  };
  void existing.then(rerunIfCurrent, rerunIfCurrent);
}

/**
 * 会直接触发 Agent 工作的 input 操作统一入口。与纯投影操作分开，避免 setExpanded / 清锁
 * 等内部收尾在切换期间被拒后残留状态；compact / retry / resume 这类用户派发则从 RPC
 * 发起前直到 settle 全程占住发送 token，保持点击顺序。
 */
function runAgentDispatchProjectionOperation(
  sessionId: string,
  invoke: (input: RoutableMaker['input']) => Promise<AgentInputProjection>,
): Promise<{ applied: boolean; projection: AgentInputProjection }> {
  return withAgentSendDispatch(
    sessionId,
    () => Promise.reject(new Error('Agent switch is still in progress')),
    () => runInputProjectionOperation(sessionId, invoke),
  );
}

/**
 * 会话消息切片的代际号:整体重置切片的路径递增——reloadMessages(rewind / origin
 * 漂移重载)、clearSessionAfterGuard(/clear)、_purgeSession(删除 / 归档 / LRU 驱逐)、
 * dropMessagesFromClientId(edit-last 截断)、removeMessagesByClientIds(分组删除)、
 * _trimMessagesIfNeeded(超长裁剪)、_softEvictIdleSessions(超预算软淘汰)、
 * reconcileRemoteMessages 的权威重建分支(远程对账翻满上限仍未接回已知区段)。
 * 判据只有一条:**这次改动是否换掉了窗口整体或 oldestMessageId** —— 换了就必须 bump,
 * 并由这条路径自己释放分页锁(被作废的请求分辨不出锁属于哪一代,不会代清)。
 * loadOlderMessages 的追页循环在发起时快照代际,提交前比对——不一致说明
 * 追页期间切片已被整体重置,拉回的窗口作废(只复位 spinner,不把可能已软删的行
 * merge 回刚清空的 slice)。追页循环把竞态窗口从 1 次 RTT 拉长到最多 10 次
 * (隧道下可达数秒),这层守卫随之补上(subagent review 记录的既有竞态类别)。
 * purge 时保留条目(bump 而非 delete)是**有意**的:删掉会让"捕获 0 → purge → 重建后仍是 0"
 * 的路径误判为未变。代价是这张表随本进程见过的 sessionId 单调增长(每条一个 number),
 * 上界是历史会话数 —— 拿不回来,但也换不掉:删条目就等于放弃这层守卫。
 */
const _messagesEpoch = new Map<string, number>();

function bumpMessagesEpoch(sessionId: string): void {
  _messagesEpoch.set(sessionId, (_messagesEpoch.get(sessionId) ?? 0) + 1);
}

/**
 * 作废当前逻辑历史窗口:既让在途分页不能提交回旧窗口,也让下一次挂载重新获得自动
 * 补载预算。在真正替换当前窗口的路径中,纯内存 trim 是唯一例外——它正是要保留
 * “这个窗口已经自动补过”的事实,避免切回会话后重复拉同一段历史,所以仍只调用
 * bumpMessagesEpoch。
 */
function invalidateMessageHistoryWindow(sessionId: string): void {
  getRemoteHistoryView(sessionId)?.reset();
  bumpMessagesEpoch(sessionId);
  resetSessionAutomaticHistoryLoadCompletion(sessionId);
}

function isCurrentHistoryFetch(
  sessionId: string,
  token: number,
  origin: string | undefined,
  epoch: number,
): boolean {
  return (
    sessions.has(sessionId) &&
    _historyFetchToken.get(sessionId) === token &&
    (_messagesEpoch.get(sessionId) ?? 0) === epoch &&
    remoteProjectsStore.getSessionDeviceId(sessionId) === origin
  );
}

/** 只释放仍属于这次请求的首拉占用,不误伤 reload 后已经接管的新请求。 */
function releaseHistoryFetchIfCurrent(sessionId: string, token: number): void {
  if (_historyFetchToken.get(sessionId) === token) {
    _historyFetchInFlight.delete(sessionId);
  }
}

/**
 * 释放一条被代际作废的首拉,并在没有新请求接管时补发当前代的首拉。
 *
 * 消息删除 / clear / trim 等路径会 bump `_messagesEpoch` 令在途响应失效,但它们
 * 不一定会主动重载。若这里仅释放 in-flight 占用,会留下 historyLoaded=false 的
 * 会话,而挂载中的视图不会再次触发 ensureInitialMessages。只有这次请求仍持有
 * token、代际确实变化、会话仍存在且没有其它请求接管时才重试,避免与 reload / purge
 * 或新一轮首拉重复发起。
 */
function retryInvalidatedInitialHistoryFetchIfNeeded(
  sessionId: string,
  token: number,
  origin: string | undefined,
  epoch: number,
): void {
  const ownsFetch = _historyFetchToken.get(sessionId) === token;
  // Release the shared pagination lock only when this fetch still owns the
  // token.  A stale callback from a superseded fetch must not clear the lock
  // that a newer replacement backfill is actively holding.
  if (ownsFetch) {
    setState(sessionId, (s) => (s.isLoadingMore ? { ...s, isLoadingMore: false } : s));
  }
  const epochChanged = (_messagesEpoch.get(sessionId) ?? 0) !== epoch;
  const originUnchanged = remoteProjectsStore.getSessionDeviceId(sessionId) === origin;
  releaseHistoryFetchIfCurrent(sessionId, token);
  if (!ownsFetch || !epochChanged || !originUnchanged || !sessions.has(sessionId)) return;
  const state = sessions.get(sessionId);
  if (!state || state.historyLoaded || _historyFetchInFlight.has(sessionId)) return;
  ensureInitialMessages(sessionId);
}

/**
 * DB sessions.agent_kind('cc' / 'codex' / 'pi')→ maker-core AgentKind 的唯一映射点。
 * 缺失 / 异常值走 fallback(默认 'claude-code',老 row 兼容)。所有从 session
 * row 派生 agentKind 的地方必须走这里,不要在调用点手写三元(历史上多处各写
 * 一份,遗漏 fallback 语义差异被 review 逐个揪出)。
 */
function dbAgentKindToMakerKind(
  dbKind: string | null | undefined,
  fallback: 'claude-code' | 'codex' | 'pi' = 'claude-code',
): 'claude-code' | 'codex' | 'pi' {
  if (dbKind === 'codex') return 'codex';
  if (dbKind === 'cc') return 'claude-code';
  if (dbKind === 'pi') return 'pi';
  return fallback;
}

/**
 * 已发起过冷缓存 hydrate 的会话(每次"从空切片开始加载"只 hydrate 一次)。
 * fresh 首拉落地时清条目 —— 之后若切片被整体重置(rewind / origin 漂移重载)且缓存
 * 仍然有效,下一轮 ensureInitialMessages 可以再借它一次。
 */
const _cacheHydrateStarted = new Set<string>();

/**
 * 「这个会话的盘上缓存已经过期,在权威数据回来之前一律不许 hydrate」。
 *
 * 与 `_cacheHydrateStarted` 的区别是**粘滞**:rewind 之类的作废式重载之后,如果紧随的
 * 权威首拉失败(被控端离线),`_cacheHydrateStarted` 会被放开以便下次重试,而缓存本身仍是
 * rewind 之前的旧窗口 —— 那时重挂会话就会把已经被软删的消息重新画上去(review: codex P1)。
 * 只有权威响应真正落地(它同时会刷新盘上缓存)才解除。
 */
const _cacheHydrateSuppressed = new Set<string>();

/**
 * 远程会话:从本地冷缓存乐观 hydrate 最近一页(并行于 fresh 首拉)。
 *
 * 只在 fresh 还没落地时补入,种入的行打 `cacheHydrated` 标记,
 * 由首拉落地时整批换掉。刻意不动 `historyLoaded` / `oldestMessageId`,并把
 * `hasMoreMessages` 留在 false:缓存窗口通常只活几百毫秒(fresh 到达前),
 * 拿缓存的游标去翻页会和随后落地的权威窗口打架(见首拉里孤岛游标那段);
 * 被控端离线时也不该发出注定失败的隧道翻页请求。
 *
 * 本机会话不参与:它的历史就在本机 SQLite,读它本来就是即时的。
 */
function hydrateRemoteMessagesFromCache(sessionId: string): void {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (!deviceId) return;
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const isCurrentHydration = () =>
    sessions.has(sessionId) && (_messagesEpoch.get(sessionId) ?? 0) === epochAtStart;
  // 作废式重载(rewind)之后盘上那份是过期窗口:权威数据没落地之前一律不借。
  if (_cacheHydrateSuppressed.has(sessionId)) return;
  if (_cacheHydrateStarted.has(sessionId)) return;
  _cacheHydrateStarted.add(sessionId);
  void readCachedMessages(deviceId, sessionId).then((rows) => {
    if (!isCurrentHydration()) return;
    if (rows.length === 0) return;
    // 缓存页整页都是"渲染后不留可见锚点"的行(orphan tool_result / 隐藏 thinking /
    // 合成指令行)时**不种入**:mapServerMessages 会产出非空数组,但 MessageStream 渲染 0 项,
    // 而 CCAgentSessionView 又会因 messages 非空而收起 loading 覆盖层 —— 被控端离线时
    // 就是一片永久空白(review: codex P1)。这种页对首屏没有价值,让 loading 照常显示、
    // 交给 fresh 首拉的 no-anchor-backfill 往前翻页处理。
    const mapped = mapServerMessages(rows).map((message) => ({
      ...message,
      cacheHydrated: true as const,
    }));
    if (rows.every(isNonAnchorHistoryRow) && getLatestMessageTodoState(mapped).insertion === null) {
      return;
    }
    if (mapped.length === 0) return;
    // 读缓存这一跳期间归属可能已经变了:设备被移除(mapping 消失)或会话换到了另一台设备。
    // 只看 chat state 挡不住这种情况 —— 于是 A 设备的历史会被种进一个已经不属于 A 的会话,
    // 而新的权威首拉若离线失败,屏上留着的就是**另一台机器**的消息(review: codex P1)。
    // 与写缓存那侧同一条纪律:落地前重核归属。
    if (remoteProjectsStore.getSessionDeviceId(sessionId) !== deviceId) return;
    // 抑制标记也要在**落地前**再看一眼:这次读是在 rewind 之前发起的,而 rewind 期间
    // 切片被清空并置了抑制 —— 只在入口检查挡不住这笔在途的读,它会把 rewind 之前的行
    // 插进刚清空的切片,权威首拉再失败就一直留在屏上(review: codex P1)。
    if (_cacheHydrateSuppressed.has(sessionId)) return;
    if (!isCurrentHydration()) return;
    setState(sessionId, (s) => {
      // A pre-received reply does not contain the earlier disk history. Fill
      // missing rows while keeping every newer in-memory body and its identity.
      const history = getRemoteHistoryView(sessionId)?.getSnapshot();
      if (s.historyLoaded && !history?.stale) return s;
      const current = new Map(s.messages.map(message => [message.clientId, message]));
      const newerReceipts = new Set(mapped.filter(message => {
        const existing = current.get(message.clientId);
        return !existing?.isStreaming && isHistoryCacheReceipt(existing?.cacheReceipt)
          && historyCacheReceiptFollows(message.cacheReceipt, history?.readReceipt, history?.stale)
          && historyCacheReceiptFollows(message.cacheReceipt, existing?.cacheReceipt);
      }).map(message => message.clientId));
      // hasMoreMessages 显式压成 false:缓存窗口期间不许向上翻页。翻回来的权威老行
      // 不带 cacheHydrated,首拉落地剔除缓存行后会在窗口中间留出一段洞,得靠后续翻页
      // 才收敛。首拉通常几百毫秒就到并写回真实的 hasMore,压掉这段的代价近乎为零。
      return { ...s, messages: mergeMessages(mapped, s.messages, { addOnly: true, addOnlyExcept: newerReceipts }), hasMoreMessages: false };
    });
  });
}

/**
 * fresh 首拉**落地**:放开 hydrate 守卫(切片此后由权威数据主导),粘滞抑制也一并解除 ——
 * 权威响应到达时缓存已被同一条链刷新过(见 makerTransport 的写点),不再是过期窗口。
 */
/**
 * 权威侧作废了这个远程会话的历史(/clear、删消息、rewind 与 edit-last 截断):
 *  1. 置粘滞抑制 —— 在途的 `readCachedMessages` 回调会在落地前再查一次它,不会把刚被删掉
 *     的行插回空切片。这些路径都**不会**触发最新页重拉,没有"权威接管"来纠正
 *     (review: codex P1);
 *  2. 清盘 —— 进程内标记跨重启就没了,盘上那份必须一起消失。
 * 本机会话没有缓存,直接 no-op。
 */
function invalidateRemoteMessageCache(sessionId: string, pinnedDeviceId?: string): void {
  const deviceId =
    pinnedDeviceId ??
    getStickySessionDeviceId(sessionId) ??
    remoteProjectsStore.getSessionDeviceId(sessionId);
  if (!deviceId) return;
  _cacheHydrateStarted.add(sessionId);
  _cacheHydrateSuppressed.add(sessionId);
  clearCachedMessages(deviceId, sessionId);
}

function settleCacheHydration(sessionId: string): void {
  _cacheHydrateStarted.delete(sessionId);
  _cacheHydrateSuppressed.delete(sessionId);
}

/**
 * fresh 首拉**失败**(典型:被控端离线):只放开「本轮已发起」的守卫以便下次重试,
 * **不解除**粘滞抑制 —— 缓存过期这件事不会因为一次失败的请求而改变。
 */
function releaseCacheHydrationAfterFailure(sessionId: string): void {
  _cacheHydrateStarted.delete(sessionId);
}

export type HistoryChatMessage = ChatMessage & { id: string; createdAt: string };
const remoteHistoryViews = new Map<string, {
  view: HistoryViewController<HistoryChatMessage> | undefined;
  intentQueue: { tail: Promise<void> };
  isCurrent(): boolean;
  mirrorPaused: boolean;
}>();
function releaseRemoteHistoryView(sessionId: string, expected?: HistoryViewController<HistoryChatMessage>): void {
  const entry = remoteHistoryViews.get(sessionId);
  if (!entry?.view || (expected && entry.view !== expected)) return;
  // Detach before publishing inactivity; the old subscriber cannot refill the slice.
  const view = entry.view;
  entry.view = undefined;
  view.setActive(false);
  // Keep the ordering through an immediate A -> B -> A replacement. Remove
  // an unused slot only after its final release has reached the old Host.
  const tail = entry.intentQueue.tail;
  void tail.finally(() => {
    if (remoteHistoryViews.get(sessionId) === entry && !entry.view && entry.intentQueue.tail === tail) {
      remoteHistoryViews.delete(sessionId);
    }
  });
}
export function getRemoteHistoryView(sessionId: string) {
  const entry = remoteHistoryViews.get(sessionId);
  if (entry?.view && !entry.isCurrent()) {
    releaseRemoteHistoryView(sessionId, entry.view);
    return undefined;
  }
  return entry?.view;
}
/** 历史视图已接管渲染、但它的快照里还没有这一行。 */
function isAwaitingHistoryView(sessionId: string, clientId: string): boolean {
  const view = getRemoteHistoryView(sessionId);
  if (!view) return false;
  const snapshot = view.getSnapshot();
  const inPage = historyViewLeaves(snapshot.items).some((item) =>
    item.type === 'messages' && item.messages.some((row) => row.clientId === clientId));
  if (inPage) return false;
  for (const detail of snapshot.details.values()) {
    if (detail.messages.some((row) => row.clientId === clientId)) return false;
  }
  return true;
}
/**
 * 本端发出的 user 行(乐观气泡、排队项、插话)落库回声时，历史视图通常还没重读到它：
 * 回声去掉 isPendingPersist 后它既不在快照里、也不再算本地行，气泡会消失到下一次
 * 防抖重读才回来。沿用远程发送的位置预留，等历史视图确认(confirmRemoteUsers)再撤。
 */
function reserveEchoedLocalUser(
  sessionId: string,
  before: SessionChatState,
  messages: ChatMessage[],
  clientId: string,
): ChatMessage[] {
  const index = messages.findIndex((message) => message.clientId === clientId);
  const row = index >= 0 ? messages[index] : undefined;
  if (!row || row.role !== 'user' || row.localSendPrecedingClientIds) return messages;
  // 只为「本次落库交接」预留(Codex review P2)：session.treeRehydrate 等会把活动路径
  // 的历史行重播成 messages:created，而 localSentUserMessageIds(最多 200 条、本端
  // 生命周期内长寿命)仍盖着这些旧 user 行；把重播当新回声会让旧气泡被长期挪到历史
  // 尾部，后续刷新读不到这些较老的 id，confirmRemoteUsers 永远撤不掉预留。因此
  // before 里已经是持久态的行一律视为重播，不预留；只有乐观气泡/排队插话交接给
  // 持久态、或本端发送账本此刻仍对得上(行尚未进 before.messages)才预留。
  const prior = before.messages.find((message) => message.clientId === clientId);
  if (prior && prior.isPendingPersist !== true) return messages;
  // 「本端发送」只认明确证据(Codex review P2)：仅在 pendingQueue 里不足以证明归属——
  // IM / 手机 / 定时任务注入的 user 项同样经 pendingQueue 派发，且不登记
  // localSentUserMessageIds；误判会把 DB 回声当本地 user 尾项提前插入或重排。
  // 排队项要作为证据必须自证归属：isPendingEnqueue 只由本端发送/插话的乐观入队
  // 记录打上(sendMessageCore / steerMessageCore / 本端 remote 乐观发送)，外部注入项
  // 从 main 投影回来时没有它。
  const sentHere =
    prior?.isPendingPersist === true ||
    isLocalSentUserMessage(sessionId, clientId) ||
    before.pendingQueue.some(
      (item) => item.clientId === clientId && item.isPendingEnqueue === true,
    );
  if (!sentHere) return messages;
  const next = messages.slice();
  next[index] = reserveRemoteUser(row, messages.slice(0, index));
  return next;
}
function createRemoteHistoryView(sessionId: string) {
  const existing = getRemoteHistoryView(sessionId);
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (!deviceId && (typeof window === 'undefined' || !window.electronAPI?.localDb?.messages?.historyView)) return undefined;
  if (existing) return existing;
  const entry = remoteHistoryViews.get(sessionId) ?? {
    view: undefined, intentQueue: { tail: Promise.resolve() }, isCurrent: () => false,
    mirrorPaused: false,
  };
  const owner = getDataOwnerGeneration();
  // Begin the protected disk read before taking write tokens for remote requests.
  const cached = deviceId ? readRemoteHistoryCache<HistoryChatMessage>(deviceId, sessionId) : Promise.resolve(null);
  let writeCache: ReturnType<typeof remoteHistoryCacheWriter> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  // Only exact durable rows present before the latest read can retire. Summary
  // endpoints/counts alone cannot prove that a newer live body has persisted.
  const borrowedDetailRows = new WeakSet<ChatMessage>();
  let latestReadRows = new WeakSet<ChatMessage>();
  let latestReadEndMs = 0;
  const isCurrent = (): boolean => isDataOwnerGenerationCurrent(owner)
    && remoteProjectsStore.getSessionDeviceId(sessionId) === deviceId
    && remoteHistoryViews.get(sessionId)?.view === view;
  const mapRows = (rows: Message[]): HistoryChatMessage[] => mapServerMessages(rows).map((row) => ({
    ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '',
  }));
  const call = async <T,>(channel: string, args: unknown[]): Promise<T> => {
    if (!isCurrent()) throw new Error('History source changed');
    const value = deviceId ? await window.electronAPI.deviceLink.invoke(deviceId, channel, args)
      : channel === 'local-db:messages:view'
        ? await window.electronAPI.localDb.messages.historyView(sessionId, args[1] as { before?: string; lazyDetails?: boolean })
        : channel === 'local-db:messages:work-details'
          ? await window.electronAPI.localDb.messages.workDetails(sessionId, args[1] as import('@cindy/maker-shared/message-window').HistoryWorkReference, args[2] as { after?: string })
          : undefined;
    if (!isCurrent()) throw new Error('History source changed');
    return value as T;
  };
  const view = new HistoryViewController<HistoryChatMessage>({
    diagnostic: (event) => log.debug('history view changed', {
      hostRef: deviceId?.slice(0, 8) ?? 'local', sessionRef: sessionId.slice(0, 8), ...event,
    }),
    // 渲染死循环(React #185)被拦下时留证据:哪个范围、当时的读取状态。只有 id 与计数。
    expansionLoop: (event) => log.warn('history expansion loop stopped', {
      hostRef: deviceId?.slice(0, 8) ?? 'local', sessionRef: sessionId.slice(0, 8), ...event,
    }),
    page: async (before) => {
      const writer = deviceId ? remoteHistoryCacheWriter(deviceId, sessionId) : undefined;
      const readRows = new WeakSet(sessions.get(sessionId)?.messages ?? []);
      // Remote reads ask for Host-projected running lines; a local view already holds live rows.
      const page = await call<HistoryViewPage<Message>>('local-db:messages:view', [sessionId, { before, lazyDetails: true, ...(deviceId ? { workLines: true } : {}) }]);
      if (page == null) throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
      writeCache = writer;
      if (!before) {
        latestReadRows = readRows;
        latestReadEndMs = historyViewEndMs(page);
      }
      return { ...page, items: mapHistoryViewMessages(page.items, mapRows) };
    },
    details: async (ref, after) => {
      const writer = deviceId ? remoteHistoryCacheWriter(deviceId, sessionId) : undefined;
      const page = await call<HistoryDetailPage<Message>>('local-db:messages:work-details', [sessionId, ref, { after }]);
      writeCache = writer;
      const messages = mapRows(page.messages);
      for (const row of messages) borrowedDetailRows.add(row);
      return { ...page, messages };
    },
    expanded: async (refs) => {
      // Releasing an old view must still clear its original Host's interest.
      // The existing intent queue orders this after any in-flight expand.
      if (!refs.length) {
        if (deviceId && isDataOwnerGenerationCurrent(owner)) {
          await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:messages:view-intent', [sessionId, []]);
        }
      } else await call<void>('local-db:messages:view-intent', [sessionId, refs]);
    },
  }, entry.intentQueue);
  entry.view = view;
  entry.isCurrent = isCurrent;
  remoteHistoryViews.set(sessionId, entry);
  view.setNetworkAvailable(!deviceId || !isRemoteDeviceMarkedDisconnected(deviceId));
  let mirrorScheduled = false;
  let mirrorEpoch = 0;
  const mirrorSnapshot = () => {
    mirrorScheduled = false;
    if (!isCurrent() || !sessions.has(sessionId) || entry.mirrorPaused) return;
    if ((_messagesEpoch.get(sessionId) ?? 0) !== mirrorEpoch) return;
    const snapshot = view.getSnapshot();
    if (isHistoryViewUnavailable(snapshot.error)) {
      // Keep the last usable mirror until the raw fallback succeeds and replaces it.
      setState(sessionId, (state) => {
        const messages = confirmRemoteUsers(state.messages,
          new Set(state.messages.filter((row) => !row.isPendingPersist).map((row) => row.clientId)));
        return messages === state.messages ? state : { ...state, messages };
      });
      return;
    }
    if (!snapshot.ready) return;
    const available = historyViewLeaves(snapshot.items).flatMap((item) => item.type === 'messages' ? item.messages : []);
    for (const detail of snapshot.details.values()) available.push(...detail.messages);
    // Restored page rows are cached too. Keep their read order when borrowing them
    // into the raw store, so a delayed disk receipt is comparable without treating live rows as old.
    const borrowed = deviceId && snapshot.stale ? available.map(message => ({ ...message,
      cacheHydrated: true as const, cacheReceipt: snapshot.readReceipt })) : available;
    setState(sessionId, (state) => {
      const rawMessages = state.messages.some((message) => message.cacheHydrated
        && !historyCacheReceiptFollows(message.cacheReceipt, snapshot.readReceipt, snapshot.stale))
        ? state.messages.filter((message) => !message.cacheHydrated
          || historyCacheReceiptFollows(message.cacheReceipt, snapshot.readReceipt, snapshot.stale))
        : state.messages;
      let messages = confirmRemoteUsers(
        mergeMessages(borrowed, rawMessages, { addOnly: true }),
        new Set(available.filter((message) => message.role === 'user').map((message) => message.clientId)),
        new Set(available.map(message => message.clientId)),
      );
      if (!snapshot.stale && !snapshot.error) {
        const availableIds = new Set(available.map(row => row.clientId));
        // A long turn need not finish before its completed tools can retire.
        // Preserve the recent running tail and any body owned by visible details;
        // old pairs are independently proven by DB echoes and a later page read.
        const running = historyWorkSummaries(snapshot.items).some(summary => summary.isStreaming);
        const retired = retiredDurableToolPairs(messages, (row, index) =>
          latestReadRows.has(row) && !availableIds.has(row.clientId)
          && Date.parse(row.createdAt ?? '') <= latestReadEndMs
          && (!running || index < messages.length - 10));
        const reclaimableToolIds = new Set(messages.filter(row => row.role === 'tool_use'
          && row.toolUseId && isRetirableHistoryTool(row.toolName ?? '')).map(row => row.toolUseId));
        for (const row of messages) {
          if (borrowedDetailRows.has(row) && !availableIds.has(row.clientId)
            && (row.role === 'thinking' || ((row.role === 'tool_use' || row.role === 'tool_result')
              && !!row.toolUseId && reclaimableToolIds.has(row.toolUseId)))
            && !row.isStreaming && !row.isPendingPersist) retired.add(row);
        }
        // History owns these folded bodies and can load them through workDetails.
        // Leave prose, artifacts, live rows and all runtime/interaction state intact.
        if (retired.size) messages = messages.filter(row => !retired.has(row));
      }
      const isLoadingMore = view.isLoadingOlder();
      return state.historyLoaded && state.messages === messages
        && state.hasMoreMessages === snapshot.hasMore
        && state.isLoadingMore === isLoadingMore
        && state.oldestMessageId === snapshot.nextCursor
        ? state
        : { ...state, historyLoaded: true, messages,
            hasMoreMessages: snapshot.hasMore, isLoadingMore,
            oldestMessageId: snapshot.nextCursor };
    });
  };
  view.subscribe(() => {
    if (persistTimer) clearTimeout(persistTimer);
    if (!isCurrent() || !sessions.has(sessionId)) return;
    const snapshot = view.getSnapshot();
    if (!snapshot.ready && view.isActive() && isHistoryViewUnavailable(snapshot.error)) {
      void reconcileRemoteMessages(sessionId, { force: true }).catch(() => undefined);
    }
    const historyUnavailable = isHistoryViewUnavailable(snapshot.error);
    if (snapshot.ready || historyUnavailable) {
      const isLoadingMore = historyUnavailable ? false : view.isLoadingOlder();
      setState(sessionId, (state) => {
        const historyReadSource = snapshot.ready ? 'outline' : state.historyReadSource;
        return state.isLoadingMore === isLoadingMore && state.historyReadSource === historyReadSource
          ? state : { ...state, isLoadingMore, historyReadSource };
      });
    }
    if (historyUnavailable) writeCache = undefined;
    else if (snapshot.ready && !snapshot.loading && !snapshot.error && writeCache) {
      const writer = writeCache;
      persistTimer = setTimeout(() => { if (isCurrent()) writer(snapshot); }, 1200);
    }
    if (mirrorScheduled) return;
    mirrorScheduled = true;
    mirrorEpoch = _messagesEpoch.get(sessionId) ?? 0;
    queueMicrotask(mirrorSnapshot);
  });
  void view.restoreCachedView(async () => {
    const snapshot = await cached;
    return isCurrent() ? snapshot : null;
  });
  return view;
}

// Activity version already read ahead, per device and task, valid only while that mirror entry
// is current (account switch or cache invalidation resets it). Memory only.
const remoteHistoryPrefetchedAt = new Map<string, { version: string; owner: ReturnType<typeof getDataOwnerGeneration>; token: number }>();
const remoteHistoryPrefetchRuns = new Map<string, { again: boolean; request: HistoryPrefetchRequest }>();

/**
 * After a list read that may follow missed pushes (bootstrap/reconnect), read the latest
 * history page of recently changed tasks into the mirror a task restores on open. Open tasks
 * read their own view. Sequential and best effort: a failed read waits for the next refresh.
 */
async function prefetchRemoteHistories(deviceId: string, sessionIds?: ReadonlySet<string>): Promise<void> {
  const run = remoteHistoryPrefetchRuns.get(deviceId);
  if (run) {
    run.again = true;
    run.request = mergeHistoryPrefetchRequest(run.request, sessionIds);
    return;
  }
  const state = { again: true, request: mergeHistoryPrefetchRequest(undefined, sessionIds) };
  remoteHistoryPrefetchRuns.set(deviceId, state);
  const owner = getDataOwnerGeneration();
  const key = (sessionId: string) => JSON.stringify([deviceId, sessionId]);
  const isCurrent = (sessionId: string) => isDataOwnerGenerationCurrent(owner)
    && !isRemoteDeviceMarkedDisconnected(deviceId)
    && remoteProjectsStore.getSessionDeviceId(sessionId) === deviceId;
  try {
    while (state.again) {
      state.again = false;
      const request = state.request;
      state.request = mergeHistoryPrefetchRequest(undefined, new Set());
      const candidates = selectHistoryPrefetchSessions(remoteProjectsStore.getDeviceSessions(deviceId, 'active'), {
        limit: request.recent ? undefined : 0, targets: request.targets,
        eligible: (session) => session.status === 'active' && session.source !== 'scheduler' && !getRemoteHistoryView(session.id),
        prefetchedAt: (sessionId) => {
          const entry = remoteHistoryPrefetchedAt.get(key(sessionId));
          return entry && isDataOwnerGenerationCurrent(entry.owner)
            && entry.token === sessionCacheInvalidationToken(sessionId) ? entry.version : undefined;
        },
      });
      for (const session of candidates) {
        if (!isCurrent(session.id)) continue;
        const token = sessionCacheInvalidationToken(session.id);
        const previous = await readRemoteHistoryCache<HistoryChatMessage>(deviceId, session.id);
        if (!historySnapshotCovers(previous, session)) {
          // Capture write authority before the read, like an open view does.
          const write = remoteHistoryCacheWriter(deviceId, session.id);
          const readReceipt = nextHistoryCacheReceipt();
          const readPage = async (before?: string): Promise<HistoryViewPage<HistoryChatMessage> | null> => {
            const page = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:messages:view',
              [session.id, { lazyDetails: true, ...(before ? { before } : {}) }]) as HistoryViewPage<Message> | null;
            return page && { ...page, items: mapHistoryViewMessages(page.items, (rows: Message[]) => mapServerMessages(rows).map((row) => ({
              ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '',
            }))) };
          };
          let page: HistoryViewPage<HistoryChatMessage> | null;
          let latestPage: HistoryViewPage<HistoryChatMessage> | null;
          try {
            page = latestPage = await readPage();
            if (page) page = await readContinuousHistoryPage(page, previous, readPage,
              () => isCurrent(session.id) && token === sessionCacheInvalidationToken(session.id) && !getRemoteHistoryView(session.id));
          } catch (error) {
            // A Host without the history view serves tasks the old way; nothing to read ahead.
            if (isHistoryViewUnavailable(error)) return;
            throw error;
          }
          if (page == null || !isCurrent(session.id) || getRemoteHistoryView(session.id)) continue;
          const snapshot = historySnapshotForCache(page, previous,
            (candidate) => fitsRemoteHistoryCache(encodeRemoteHistory(candidate)), latestPage ?? page);
          if (!snapshot) continue;
          write({ ...snapshot, readReceipt });
        }
        const version = historyPrefetchVersion(session);
        if (version !== undefined) {
          remoteHistoryPrefetchedAt.set(key(session.id), { version, owner, token });
        }
      }
    }
  } catch {
    // Offline or slow Host: the task opens through its normal read; the next refresh retries.
  } finally {
    remoteHistoryPrefetchRuns.delete(deviceId);
  }
}

function ensureInitialMessages(sessionId: string): void {
  const state = getOrCreateState(sessionId);
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) {
    _historyLoadOrigin.set(sessionId, deviceId);
    noteInputProjectionOrigin(sessionId, deviceId);
    createRemoteHistoryView(sessionId);
    hydrateRemoteMessagesFromCache(sessionId);
    return;
  }
  requestInputProjection(sessionId);
  // Prefetch and other non-mounted callers still create a cache entry. Give
  // it a leave time like a viewed session so a cancelled navigation cannot
  // leave messages permanently exempt from soft eviction.
  if (!_activeViewSessions.has(sessionId)) {
    _lastViewedAt.set(sessionId, Date.now());
    _ensureSoftEvictionTimer();
  }
  if (state.historyLoaded) return;
  if (_historyFetchInFlight.has(sessionId)) return;
  const historyEpochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const historyOriginAtStart = remoteProjectsStore.getSessionDeviceId(sessionId);
  const confirmRawHistory = captureRawHistoryConfirmation(sessionId);
  const historyFetchToken = ++_nextHistoryFetchToken;
  _historyFetchToken.set(sessionId, historyFetchToken);
  const isCurrentHistoryLoad = () =>
    isCurrentHistoryFetch(sessionId, historyFetchToken, historyOriginAtStart, historyEpochAtStart);
  // 行水合并行异步读的陈旧性守卫: fetch 启动时定格 rev, 应用时比对(见 planModeRev)。
  const planModeRevAtFetchStart = state.planModeRev;

  // Mark in-flight to prevent concurrent callers from double-fetching.
  // historyLoaded stays false until data actually arrives.
  _historyFetchInFlight.add(sessionId);
  emitStateNotifications(sessionId);
  // 记录本次加载所依据的 origin(可能 undefined)。remote-projects 注入该会话来源后,
  // reconcileOpenSessionOrigins 比对此值发现漂移 → 重载(见上方说明)。
  _historyLoadOrigin.set(sessionId, historyOriginAtStart);

  // 远程会话:与 fresh 首拉**并行**从冷缓存乐观 hydrate,让冷启动 / 被控端离线时
  // 立刻看到上次看到的最近一页(而不是空白 + spinner)。不设 historyLoaded ——
  // fresh 仍在路上,它落地时会把这些 cacheHydrated 行整批剔掉再 merge(见下方两个提交分支)。
  hydrateRemoteMessagesFromCache(sessionId);

  // Seed sdkSessionId from the server so resume works on app restart.
  // device-link 远程 session 经隧道读被控端 row(本地 DB 没有,直接 get 会 404)。
  getSessionFor(sessionId)
    .then((session) => {
      if (
        !isCurrentHistoryFetch(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        )
      ) {
        // The history list owns the shared in-flight guard and will settle the
        // invalidated generation. Do not release it while that request is still
        // pending, otherwise a caller could start a second initial fetch beside it.
        return;
      }
      setState(sessionId, (s) => {
        const updates: Partial<SessionChatState> = {};
        // agentKind 是真实 reducer 路由,始终跟随 DB；乐观切换展示单独放在
        // agentSwitchIntent,两者不能混槽。
        const nextAgentKind = dbAgentKindToMakerKind(session.agentKind);
        if (s.agentKind !== nextAgentKind) {
          updates.agentKind = nextAgentKind;
        }
        // Remote codex target (P2): restore from DB so lazy-create after
        // restart routes back to the same remote machine.
        const nextRemoteHostId = session.remoteHostId ?? null;
        if (s.remoteHostId !== nextRemoteHostId) {
          updates.remoteHostId = nextRemoteHostId;
        }
        const nextSessionProviderId = session.providerId ?? null;
        if (s.sessionProviderId !== nextSessionProviderId) {
          updates.sessionProviderId = nextSessionProviderId;
        }
        if (session.sdkSessionId && s.sdkSessionId !== session.sdkSessionId) {
          updates.sdkSessionId = session.sdkSessionId;
        }
        // Restore persisted fastMode so FastToggle reflects the DB state on session switch / restart.
        if (session.fastMode !== undefined && s.fastMode !== session.fastMode) {
          updates.fastMode = session.fastMode;
        }
        // 计划模式同 fastMode: 从 DB 恢复, 让「+」菜单勾选态 / chip 跨切换与重启保持。
        // rev 守卫: fetch 期间发生过本地写入(典型: pending 首发已消耗一次性勾选)
        // 时,读回的行值陈旧,丢弃 —— 防止刚被消耗的勾选被复燃(bot review P2)。
        if (
          session.planModeEnabled !== undefined &&
          s.planModeRev === planModeRevAtFetchStart &&
          s.planModeEnabled !== session.planModeEnabled
        ) {
          updates.planModeEnabled = session.planModeEnabled;
        }
        // 重启 / session 切换时从 DB 恢复 cost + context 进圆环。
        // tokenUsage 不恢复 —— 它是 per-turn 内存值, 新 session 打开就该归 0,
        // 显示"上一 turn 残留" UI 上是误导 (用户决策, sessions.total_token_usage 列保留但停用)。
        if (
          session.contextTokens > 0 ||
          session.contextWindow > 0 ||
          (session.totalCostUsd ?? 0) > 0
        ) {
          updates.agentStatus = {
            ...s.agentStatus,
            costUsd: session.totalCostUsd ?? s.agentStatus.costUsd,
            contextTokens: session.contextTokens || s.agentStatus.contextTokens,
            contextWindow: session.contextWindow || s.agentStatus.contextWindow,
            // Read projection can supply catalog metadata; only status events prove runtime origin.
          };
        }
        return Object.keys(updates).length > 0 ? { ...s, ...updates } : s;
      });
    })
    .catch((err) => {
      if (
        !isCurrentHistoryFetch(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        )
      ) {
        // See the resolve branch above: let listMessagesFor settle the shared
        // initial-fetch guard and decide whether the current generation retries.
        return;
      }
      const ipcError = extractIpcError(err);
      if (ipcError?.code === 'NOT_FOUND') {
        log.debug('session metadata unavailable during initial routing', ipcError.code);
      } else {
        log.warn('Failed to fetch session for sdkSessionId:', err);
      }
    });

  (async () => {
    const view = createRemoteHistoryView(sessionId);
    if (view) {
      await view.refresh();
      if (!isCurrentHistoryLoad() || getRemoteHistoryView(sessionId) !== view) {
        retryInvalidatedInitialHistoryFetchIfNeeded(sessionId, historyFetchToken, historyOriginAtStart, historyEpochAtStart);
        return null;
      }
      const snapshot = view.getSnapshot();
      if (!snapshot.error && snapshot.ready) {
        if (isCurrentHistoryLoad()) {
          // The structured snapshot is persisted through the same mirror-cache barriers.
          settleCacheHydration(sessionId);
        }
        releaseHistoryFetchIfCurrent(sessionId, historyFetchToken);
        void reconcilePendingInteractions(sessionId);
        scheduleIdlePlanDiscoveryIfNeeded(sessionId);
        return null;
      }
      if (!isHistoryViewUnavailable(snapshot.error)) throw snapshot.error;
      releaseRemoteHistoryView(sessionId, view);
    }
    return listMessagesFor(sessionId);
  })()
    .then(async (existing) => {
      if (existing === null) return;
      if (
        !isCurrentHistoryFetch(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        )
      ) {
        retryInvalidatedInitialHistoryFetchIfNeeded(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        );
        return;
      }
      if (existing.length === 0) {
        if (
          !isCurrentHistoryFetch(
            sessionId,
            historyFetchToken,
            historyOriginAtStart,
            historyEpochAtStart,
          )
        ) {
          retryInvalidatedInitialHistoryFetchIfNeeded(
            sessionId,
            historyFetchToken,
            historyOriginAtStart,
            historyEpochAtStart,
          );
          return;
        }
        // 权威侧确认这个会话没有可见消息(被控端 /clear、rewind 到头、消息被删干净)。
        // 冷缓存 hydrate 出来的行必须在这里一并抹掉,否则控制端会一直显示被清掉的正文。
        // 盘上那份不用在这里单独删:listMessagesFor 的写点收到空页时就把缓存清了。
        settleCacheHydration(sessionId);
        if (!isCurrentHistoryLoad()) return;
        setState(sessionId, (s) => ({
          ...s,
          messages: s.messages.some((m) => m.cacheHydrated === true)
            ? s.messages.filter((m) => m.cacheHydrated !== true)
            : s.messages,
          historyLoaded: true,
          historyReadSource: confirmRawHistory(s.historyReadSource),
          hasMoreMessages: false,
        }));
        _historyFetchInFlight.delete(sessionId);
        // 历史加载完 → 重建当前挂起交互(新窗口/重连/刷新打开时面板才会出现)。
        void reconcilePendingInteractions(sessionId, isCurrentHistoryLoad).catch(() => undefined);
        return;
      }

      // no-anchor / plan-boundary backfill: 初始页若全是"渲染后不留可见锚点"的行,映射结果就是空列表,
      // 而 MessageStream 在 visibleRenderItems.length === 0 时不触发自动翻页 —— 结果是
      // DB 里有 2000+ 条消息,重启后 ChatView 渲染 0 项,看起来"内容消失了"。
      // 四类命中(见 isNonAnchorHistoryRow):
      //   - 全是 tool_result:配对的 tool_use 父消息在更老的页里,orphan 会被丢弃;
      //   - 全是被隐藏的 thinking 行:如一轮搜索密集、在产出可见正文前就失败的会话,
      //     最新 50 行可能全是加密推理;
      //   - 计划工具行:计划只在输入框上方的胶囊呈现,不在消息流中留锚点;
      //   - 合成指令行:渲染 null,混在这些行里同样撑不出可见锚点。
      //
      // 计划 UI(胶囊或流内卡)都从当前消息窗口派生。打开路径不再为「第一页没看到
      // plan」去翻 10 页:绝大多数任务根本没有 plan,那次固定税会把单线程 DB worker
      // 堵住。无锚点仍按 10 页兜底;已经看到计划事件但最新 TaskUpdate 还缺创建/列表
      // 边界时继续补页。没看到 plan 的任务改到空闲后再最多翻 1 页
      // (见 scheduleIdlePlanDiscoveryIfNeeded)。窗口不完整时由渲染层决定不画半截卡。
      let merged: Message[] = existing;
      let oldestRow = oldestMessageRow(merged, 'newest-first');
      if (!oldestRow) {
        if (
          !isCurrentHistoryFetch(
            sessionId,
            historyFetchToken,
            historyOriginAtStart,
            historyEpochAtStart,
          )
        ) {
          retryInvalidatedInitialHistoryFetchIfNeeded(
            sessionId,
            historyFetchToken,
            historyOriginAtStart,
            historyEpochAtStart,
          );
          return;
        }
        setState(sessionId, (s) => ({
          ...s,
          historyLoaded: true,
          historyReadSource: confirmRawHistory(s.historyReadSource),
          hasMoreMessages: false,
        }));
        _historyFetchInFlight.delete(sessionId);
        void reconcilePendingInteractions(sessionId).catch(() => undefined);
        return;
      }
      let hasMore = serverMessagePageHasMore(existing);
      const MAX_NO_ANCHOR_BACKFILL_PAGES = 10;
      const MAX_PLAN_RESOLUTION_BACKFILL_PAGES = 10;

      // Make the newest page visible as soon as it arrives. `historyLoaded`
      // deliberately remains false until the optional anchor/plan backfill is
      // complete: several consumers use that flag to gate remote reconciliation
      // and resume/restore side effects. `isLoadingMore` is the shared lock that
      // keeps user-triggered pagination from racing this background backfill.
      const initialHasVisibleAnchor = existing.some((row) => !isNonAnchorHistoryRow(row));
      const initialPlanState = historyRowsPlanBackfillState(existing, hasMore);
      const initialNeedsBackfill =
        hasMore &&
        (existing.every(isNonAnchorHistoryRow) ||
          (initialPlanState.hasPlanEvent && !initialPlanState.isResolved));
      if (initialHasVisibleAnchor) {
        const initialMapped = mapServerMessages(existing);
        const initialOldestId = oldestRow.id;
        settleCacheHydration(sessionId);
        setState(sessionId, (s) => ({
          ...s,
          // Keep historyLoaded=false until the full initial window is ready;
          // MessageStream renders this fresh page directly from `messages`.
          historyLoaded: false,
          messages: mergeMessages(
            initialMapped,
            s.messages.some((m) => m.cacheHydrated === true)
              ? s.messages.filter((m) => m.cacheHydrated !== true)
              : s.messages,
            {},
            'newest-first',
          ),
          isFirstMessage: false,
          oldestMessageId:
            s.historyWindowIslands.length > 0
              ? initialOldestId
              : (oldestServerMessageIdForWindow(
                  existing,
                  s.messages,
                  s.oldestMessageId,
                  'newest-first',
                ) ?? initialOldestId),
          hasMoreMessages: hasMore,
          isLoadingMore: initialNeedsBackfill,
        }));
      } else if (initialNeedsBackfill) {
        // The newest page has no renderable anchor, so there is nothing useful
        // to publish yet. Still acquire the shared pagination lock before the
        // first background await: a stale/local-only row may already give
        // loadOlderMessages a cursor, and it must not race this backfill.
        setState(sessionId, (s) => ({ ...s, isLoadingMore: true }));
      }
      let pagesFetched = 0;
      let planResolutionPagesFetched = 0;
      while (hasMore) {
        if (!isCurrentHistoryLoad()) return;
        const needsAnchorBackfill =
          merged.every(isNonAnchorHistoryRow) && pagesFetched < MAX_NO_ANCHOR_BACKFILL_PAGES;
        const planState = historyRowsPlanBackfillState(merged, hasMore);
        const needsPlanResolution =
          planState.hasPlanEvent &&
          !planState.isResolved &&
          planResolutionPagesFetched < MAX_PLAN_RESOLUTION_BACKFILL_PAGES;
        if (!needsAnchorBackfill && !needsPlanResolution) break;

        pagesFetched += 1;
        if (needsPlanResolution) planResolutionPagesFetched += 1;
        try {
          const older = await listMessagesFor(sessionId, {
            limit: 50,
            before: oldestRow.id,
          });
          if (
            !isCurrentHistoryFetch(
              sessionId,
              historyFetchToken,
              historyOriginAtStart,
              historyEpochAtStart,
            )
          ) {
            retryInvalidatedInitialHistoryFetchIfNeeded(
              sessionId,
              historyFetchToken,
              historyOriginAtStart,
              historyEpochAtStart,
            );
            return;
          }
          if (older.length === 0) {
            hasMore = false;
            break;
          }
          merged = [...merged, ...older];
          oldestRow = oldestMessageRow(merged, 'newest-first') ?? oldestRow;
          hasMore = serverMessagePageHasMore(older);
        } catch (err) {
          log.warn('no-anchor history backfill failed', err);
          break;
        }
      }

      // perf/session-switch 探针纯诊断:整段测量走 import.meta.env.DEV,生产
      // 构建里 Vite 把常量折成 false 后 dead-code 消除,零开销。
      const ingestStartMs = import.meta.env.DEV ? performance.now() : 0;
      if (
        !isCurrentHistoryFetch(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        )
      ) {
        retryInvalidatedInitialHistoryFetchIfNeeded(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        );
        return;
      }
      const mapped = mapServerMessages(merged);
      const oldestId = oldestRow.id;
      settleCacheHydration(sessionId);
      if (!isCurrentHistoryLoad()) return;
      setState(sessionId, (s) => {
        // Merge: keep any messages already appended by streaming events
        // (unlikely here since we gate history load on first mount, but
        // preserves slice invariants).
        //
        // 冷缓存 hydrate 的行先**整批剔除**再 merge:mergeMessages 只增不删,权威页里
        // 已经不存在的缓存行(被控端 /clear、rewind、删消息)否则会永久留在窗口里。
        // 仍在权威页里的那些会由 mapped 原样带回来,不会闪。
        const messages = mergeMessages(
          mapped,
          s.messages.some((m) => m.cacheHydrated === true)
            ? s.messages.filter((m) => m.cacheHydrated !== true)
            : s.messages,
          {},
          'newest-first',
        );
        return {
          ...s,
          historyLoaded: true,
          historyReadSource: confirmRawHistory(s.historyReadSource),
          messages,
          isFirstMessage: false,
          // 窗口里掺着跳转孤岛时,**本页的下沿**接管游标,不再取"两者中更老的那个"。
          //
          // 序列(#676 review codex P1):会话刚打开就直接深跳,首拉还没回来 → 补齐无从下手、
          // 退回 around 孤岛并用孤岛下沿播种游标(那时窗口里只有孤岛,只能这么播)。随后首拉
          // 的最新页落地,若仍保留更老的孤岛游标,缺失区间恰好比它**更新**:普通向上翻页与
          // 孤岛感知重试都只会请求比孤岛更老的行,那段洞永远拉不回来,除非整会话重载。
          // 换成最新页下沿后,往上翻会一页页穿过那段洞,补齐也能真正命中目标并自愈。
          //
          // 孤岛区间**不清**:洞还在,直到翻页真的把它填上(absorbIslandsCrossedByPaging)。
          oldestMessageId:
            s.historyWindowIslands.length > 0
              ? oldestId
              : (oldestServerMessageIdForWindow(
                  merged,
                  s.messages,
                  s.oldestMessageId,
                  'newest-first',
                ) ?? oldestId),
          hasMoreMessages: hasMore,
          isLoadingMore: false,
          historyWindowIslands: absorbIslandsCrossedByPaging(
            s.historyWindowIslands,
            messages,
            oldestId,
          ),
        };
      });
      if (import.meta.env.DEV) {
        const ingestDurMs = performance.now() - ingestStartMs;
        if (ingestDurMs >= 30) {
          perfLog.debug(
            `history:ingest sid=${sessionId} rows=${merged.length} dur=${Math.round(ingestDurMs)}ms`,
          );
        }
      }
      _historyFetchInFlight.delete(sessionId);
      // 历史加载完 → 重建当前挂起交互:历史里被转 expired 的 ask/plan 在此翻回 pending
      // (按 requestId 去重,不重复),permission 重新置 pendingPermission。
      void reconcilePendingInteractions(sessionId, isCurrentHistoryLoad).catch(() => undefined);
      scheduleIdlePlanDiscoveryIfNeeded(sessionId);
    })
    .catch(() => {
      if (
        !isCurrentHistoryFetch(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        )
      ) {
        retryInvalidatedInitialHistoryFetchIfNeeded(
          sessionId,
          historyFetchToken,
          historyOriginAtStart,
          historyEpochAtStart,
        );
        return;
      }
      // Allow retry on next mount
      _historyFetchInFlight.delete(sessionId);
      _historyFetchToken.delete(sessionId);
      // 首拉失败(典型:被控端离线)→ 放开「本轮已发起」的守卫以便下次重试,但**不解除**
      // rewind 之类的粘滞抑制(见 releaseCacheHydrationAfterFailure)。屏上已 hydrate 的
      // 缓存行**保持不动**:离线时它是用户唯一能看到的历史,清掉纯属倒退。
      releaseCacheHydrationAfterFailure(sessionId);
      setState(sessionId, (s) => ({ ...s, historyLoaded: false, isLoadingMore: false }));
    });
}

const IDLE_PLAN_DISCOVERY_DELAY_MS = 200;
const _idlePlanDiscoveryHandles = new Map<string, ReturnType<typeof setTimeout>>();

function cancelIdlePlanDiscovery(sessionId: string): void {
  const handle = _idlePlanDiscoveryHandles.get(sessionId);
  if (handle === undefined) return;
  _idlePlanDiscoveryHandles.delete(sessionId);
  clearTimeout(handle);
}

function scheduleIdlePlanDiscoveryIfNeeded(sessionId: string): void {
  if (!_activeViewSessions.has(sessionId)) return;
  const state = sessions.get(sessionId);
  if (!state?.historyLoaded || state.isLoadingMore || !state.hasMoreMessages) return;
  const planState = getLatestMessageTodoState(state.messages, {
    taskHistoryMayBeIncomplete: state.hasMoreMessages || state.historyWindowIslands.length > 0,
  });
  if (planState.hasPlanEvent && planState.isResolved) return;
  if (_idlePlanDiscoveryHandles.has(sessionId)) return;

  const run = () => {
    _idlePlanDiscoveryHandles.delete(sessionId);
    void loadOneOlderPageForPlanDiscovery(sessionId).catch(() => undefined);
  };

  _idlePlanDiscoveryHandles.set(sessionId, setTimeout(run, IDLE_PLAN_DISCOVERY_DELAY_MS));
}

function loadOneOlderPageForPlanDiscovery(sessionId: string): Promise<boolean> {
  if (!_activeViewSessions.has(sessionId)) return Promise.resolve(false);
  const state = sessions.get(sessionId);
  if (!state?.historyLoaded || state.isLoadingMore || !state.hasMoreMessages) {
    return Promise.resolve(false);
  }
  const planState = getLatestMessageTodoState(state.messages, {
    taskHistoryMayBeIncomplete: state.hasMoreMessages || state.historyWindowIslands.length > 0,
  });
  if (planState.hasPlanEvent && planState.isResolved) return Promise.resolve(false);
  if (planState.hasPlanEvent && !planState.isResolved) {
    return continuePlanResolutionAfterIdleDiscovery(sessionId).then(() => true);
  }
  // 先只翻 1 页。若这一页首次露出未解析完的 plan,再转入与首拉相同的有界 resolution
  // 回填;没有 plan 的长任务仍只付这一页。automatic=false:不消耗视口自动补载预算。
  return loadOlderMessages(sessionId, false, 1).then(async (advanced) => {
    if (!advanced) return false;
    await continuePlanResolutionAfterIdleDiscovery(sessionId);
    return advanced;
  });
}

const MAX_IDLE_PLAN_RESOLUTION_PAGES = 10;

async function continuePlanResolutionAfterIdleDiscovery(sessionId: string): Promise<void> {
  for (let page = 0; page < MAX_IDLE_PLAN_RESOLUTION_PAGES; page += 1) {
    if (!_activeViewSessions.has(sessionId)) return;
    const state = sessions.get(sessionId);
    if (!state?.historyLoaded || state.isLoadingMore || !state.hasMoreMessages) return;
    const planState = getLatestMessageTodoState(state.messages, {
      taskHistoryMayBeIncomplete: state.hasMoreMessages || state.historyWindowIslands.length > 0,
    });
    if (!planState.hasPlanEvent || planState.isResolved) return;
    const advanced = await loadOlderMessages(sessionId, false, 1);
    if (!advanced) return;
  }
}

/**
 * rewind-session: force-reload the message slice from server after a rewind
 * commit. Server already soft-deleted (rewind_at) the truncated rows and the
 * messages.list IPC filters them out, so a fresh fetch yields the truncated
 * view automatically. Resets pagination cursors and isStreaming flags so the
 * slice looks like a clean session (re-)open.
 */
function reloadMessages(
  sessionId: string,
  opts?: { allowCacheHydrate?: boolean; rewindFromClientId?: string },
): void {
  if (opts?.rewindFromClientId) notifyRewoundMessages(sessionId, opts.rewindFromClientId);
  discardPendingTextDelta(sessionId);
  if (!opts?.allowCacheHydrate) invalidateRemoteMessageCache(sessionId);
  // 代际递增:作废 in-flight 的 loadOlderMessages 追页窗口(见 _messagesEpoch 注释)。
  invalidateMessageHistoryWindow(sessionId);
  invalidateHistoryFetch(sessionId);
  // Drop the in-flight guard so ensureInitialMessages can run again.
  _historyFetchInFlight.delete(sessionId);
  _historyFetchToken.delete(sessionId);
  // 默认**不借**冷缓存:rewind 截断这类重载的起因恰恰意味着盘上那份缓存已经过期,
  // hydrate 它只会先闪一下刚被截掉的消息。重载后的首拉照常刷新缓存。
  //
  // 例外是启动竞速里的 origin 解析重载(undefined → deviceId):那次重载并没有让缓存
  // 过期,反而是这个会话**第一次**知道自己是远程会话。压着不 hydrate 的话,被控端离线时
  // 首拉必然失败,屏上就只剩空白 + spinner —— 而离线可见正是这份缓存的存在理由
  // (review: codex P1)。调用方据此显式放开(见 reconcileOpenSessionOrigins)。
  if (opts?.allowCacheHydrate) {
    _cacheHydrateStarted.delete(sessionId);
    _cacheHydrateSuppressed.delete(sessionId);
  } else {
    _cacheHydrateStarted.add(sessionId);
    // 粘滞:即使紧随的权威首拉失败(被控端离线),重挂会话也不许再借那份过期缓存。
    _cacheHydrateSuppressed.add(sessionId);
    // 但粘滞标记只活在**本进程**里:rewind 之后权威首拉失败、用户直接退出 app,重启后
    // 标记没了而盘上那份还是 rewind 之前的窗口 —— 下次离线冷启动照样 hydrate 出已被软删
    // 的消息(review: codex P1)。所以同时把盘上那份清掉:缓存是纯优化,重载后的首拉
    // 成功时会重新写上。
  }
  setState(sessionId, (s) => {
    const optimisticRecords = remoteOptimisticSendRecords(sessionId);
    const optimisticMessages = optimisticRecords
      ? s.messages.filter(
          (message) => message.isPendingPersist === true && optimisticRecords.has(message.clientId),
        )
      : [];
    return {
      ...s,
      // Origin reconciliation may reload history immediately after the local
      // outbox projects a bubble (for example when auto-title preview notifies
      // remoteProjectsStore). Preserve those unacknowledged local rows while
      // the authoritative history window resets.
      messages: optimisticMessages,
      taskUpdates: new Map(),
      pendingTaskWake: 0,
      pendingTaskWakeDuringTurn: 0,
      pendingTaskWakeStarted: false,
      turnStoppedByUser: false,
      historyLoaded: false,
      hasMoreMessages: false,
      oldestMessageId: null,
      isStreaming: false,
      // 窗口从最新重新拉起 → 不再有孤岛。
      historyWindowIslands: EMPTY_WINDOW_ISLANDS,
      // 分页锁归本次重置释放:窗口和游标都清了,in-flight 的翻页 / 跳转补齐也已被上面的
      // bumpMessagesEpoch 作废,锁再留着只会让行首守卫卡住下一次翻页。由这里清而不是
      // 让被作废的请求代清 —— 它们无法分辨锁是自己那一代的还是重置后新代际的(#676 review)。
      isLoadingMore: false,
    };
  });
  ensureInitialMessages(sessionId);
}

/** 消息菜单删除的本地镜像：移除本动作覆盖的 clientId，并清掉关联的 live task 别名。 */
function removeMessagesByClientIds(
  sessionId: string,
  clientIds: readonly string[],
  options: { invalidateHistory?: boolean } = {},
): void {
  const deletedClientIds = new Set(clientIds.filter(Boolean));
  if (deletedClientIds.size === 0) return;
  notifyMessageRemovals(sessionId, deletedClientIds);
  // 远程会话:删消息(菜单删除镜像 / 被控端 messages:deleted 推送)**不会**触发"最新页"
  // 重拉 —— 那是唯一的写缓存路径。盘上那份还带着刚被删掉的行,此刻退出 app,下次离线冷
  // 启动就把它 hydrate 回来(review: codex P1)。缓存是纯优化,清掉即可(下一次成功的
  // 最新页拉取会重新写上)。
  invalidateRemoteMessageCache(sessionId);
  // An older item can be retracted while the next item is still streaming.
  // Retire only the deleted item's batch; keep unrelated text and its ingress fence.
  const pending = pendingTextDeltaBatches.get(sessionId);
  const pendingClientId = pending?.persistId ?? sessions.get(sessionId)?.streamingClientId;
  if (!pendingClientId || deletedClientIds.has(pendingClientId)) discardPendingTextDeltaOnly(sessionId);
  const pendingThinking = pendingThinkingDeltaBatches.get(sessionId);
  if (pendingThinking && deletedClientIds.has(pendingThinking.blockId)) {
    discardPendingThinkingDeltaOnly(sessionId);
  }
  // 作废删除提交前发起的历史分页，避免旧页响应把已经清除的行重新 merge 回来。
  if (options.invalidateHistory !== false) invalidateMessageHistoryWindow(sessionId);
  setState(sessionId, (s) => {
    const removedMessages = s.messages.filter((message) => deletedClientIds.has(message.clientId));
    const messages = s.messages.filter((message) => !deletedClientIds.has(message.clientId));
    const deletedTaskAliases = new Set<string>(deletedClientIds);
    for (const message of removedMessages) {
      if (message.toolUseId) deletedTaskAliases.add(message.toolUseId);
      if (message.parentToolUseId) deletedTaskAliases.add(message.parentToolUseId);
    }
    let taskUpdates = s.taskUpdates;
    if (taskUpdates && taskUpdates.size > 0) {
      const nextTaskUpdates = new Map<string, AgentTaskUpdate>();
      let changed = false;
      for (const [key, task] of taskUpdates) {
        if (
          deletedTaskAliases.has(key) ||
          deletedTaskAliases.has(task.taskId) ||
          (task.parentToolUseId !== undefined && deletedTaskAliases.has(task.parentToolUseId))
        ) {
          changed = true;
          continue;
        }
        nextTaskUpdates.set(key, task);
      }
      if (changed) taskUpdates = nextTaskUpdates;
    }
    // 第四条 epoch-reset 路径:上面 invalidateHistory 时已 bump epoch 作废 in-flight
    // 的翻页 / 跳转补齐,锁同样由本次重置释放。被作废的请求不会代清(它们分辨不出锁
    // 属于哪一代),漏清会让行首守卫把该会话的翻页永久卡住 —— 既有回归
    // 「discards an in-flight paging window after grouped deletion」正守着这条。
    const lockReset = options.invalidateHistory !== false ? { isLoadingMore: false } : {};
    if (messages.length === s.messages.length && taskUpdates === s.taskUpdates) {
      // 删除推送只涉及本渲染层窗口之外的行(典型:另一个窗口 / 设备删的消息)时,本地
      // 没有任何行要移除 —— 但 epoch 已经 bump 了,in-flight 请求照样被作废。这条早退
      // 路径同样必须放锁,否则该会话的翻页与跳转会永久卡住(#676 review)。
      return s.isLoadingMore && options.invalidateHistory !== false ? { ...s, ...lockReset } : s;
    }
    return {
      ...s,
      messages,
      taskUpdates,
      isFirstMessage: !messages.some((message) => message.role === 'user'),
      // 删除落在孤岛区间内会把孤岛从中间截断,剩余部分的连通性不再可判 → 保守按
      // 整窗不连续建模(主段为空)。删在主段里则与旧 boolean 同口径:不另记孤岛。
      historyWindowIslands: conservativeIfIslandRowRemoved(
        s.historyWindowIslands,
        s.messages,
        deletedClientIds,
        messages,
      ),
      ...lockReset,
    };
  });
}

/** 旧调用点兼容：精确移除一个 clientId。 */
function removeMessageByClientId(sessionId: string, clientId: string): void {
  removeMessagesByClientIds(sessionId, [clientId], { invalidateHistory: false });
}

/**
 * edit-last-message: 本地裁掉从 clientId(含)开始的所有消息。
 *
 * 编辑最后一条 user 消息 = rewindCommit(后端已把 target 及其之后的行软删)
 * + 立即重发新文本。这里不走 reloadMessages(清空 + 异步重拉会和重发的乐观
 * 气泡竞态,产生"整屏清空→回填"的闪烁,违反视觉连续性),而是按后端软删的
 * 同一语义在内存里确定性裁剪:target 起(含)整段移除,与 rewind.commit 事务的
 * selectRewindMessageIds(createdAt >= target)对齐。clientId 不在列表时 no-op。
 */
function dropMessagesFromClientId(sessionId: string, clientId: string): void {
  notifyRewoundMessages(sessionId, clientId);
  // edit-last 已经在权威侧提交了 rewind,而"重发"可能失败(受支持的失败路径)—— 那时不会有
  // 任何最新页拉取来刷新缓存,盘上仍是 rewind 之前的尾巴(review: codex P1)。
  invalidateRemoteMessageCache(sessionId);
  discardPendingTextDelta(sessionId);
  // 代际递增:这是与 reloadMessages / _purgeSession 并列的第三条"切片被本地截断"
  // 路径,同样必须作废 in-flight 的分页 / 跳转补齐。漏 bump 的后果是它们把 rewind
  // 刚软删掉的行当作有效响应 merge 回渲染层(#676 review)。clientId 不在列表时
  // 也照 bump:代价只是让 in-flight 分页重新取一次,比漏作废安全。
  invalidateMessageHistoryWindow(sessionId);
  setState(sessionId, (s) => {
    const idx = s.messages.findIndex((m) => m.clientId === clientId);
    // 目标已经不在切片里(reload / 重开把它清掉了)也必须放锁:上面 bump 过 epoch,
    // in-flight 请求已被作废,而它们刻意不自清 —— 漏这条早退路径同样会让翻页永久卡住
    // (#676 review,与 removeMessagesByClientIds 的 unchanged-state 早退同一形状)。
    if (idx < 0) return s.isLoadingMore ? { ...s, isLoadingMore: false } : s;
    // taskUpdates 必须随裁剪一起重置(对齐 reloadMessages):buildRenderItems
    // 会把「没有匹配到已渲染 tool_use」的 task update 兜底渲染成独立任务卡片,
    // 被裁 turn 的残留 update 会以孤儿卡片的形式回到消息流(bot review P1)。
    // 早于裁剪点的历史任务卡失去 update 后回落为按消息内容渲染——与
    // reloadMessages / 冷启动后的历史渲染同语义,无回归。
    return {
      ...s,
      messages: s.messages.slice(0, idx),
      // 从最新一侧截断:整座落在截断区里的孤岛随洞一起消失;被拦腰截断的那座保守按
      // 整窗不连续建模(存活部分的最老边界未知,见 pruneIslandsAfterNewestTruncation)。
      historyWindowIslands: pruneIslandsAfterNewestTruncation(
        s.historyWindowIslands,
        s.messages,
        idx,
      ),
      taskUpdates: new Map(),
      isStreaming: false,
      // 同 reloadMessages / clearSessionAfterGuard:本地截断也是 epoch-reset 路径,
      // 锁由它自己释放。上面已 bump epoch 作废 in-flight 请求,而它们的 finally 会
      // 因 epoch 变化跳过清理(避免误解锁新代际),漏清就会让翻页永久卡住(#676 review)。
      isLoadingMore: false,
    };
  });
}

/**
 * device-link:remote-projects 注入 / 变更会话来源后,把「来源已漂移」的已打开会话
 * 重载一次。典型场景:控制端启动竞速里以 origin=undefined 命中本机空库的远程会话,
 * 待 remoteProjectsStore 注入其 deviceId(undefined→string)后经隧道重载真历史。
 *
 * 仅在来源真正解析 / 改变时重载(current 已定义且与加载时不同):
 *  - 本机会话:current 恒 undefined → 永不触发。
 *  - 已正确加载的远程会话:current === loaded → 普通 patched 推送不误重载。
 *  - 设备下线(current 变 undefined):跳过——视图随即被移除,重载只会命中本机空库。
 * reloadMessages → ensureInitialMessages 会以新 origin 重记 _historyLoadOrigin,
 * 故下一轮 current === loaded,不会自激循环。
 */
function reconcileOpenSessionOrigins(): void {
  for (const sessionId of sessions.keys()) {
    const current = remoteProjectsStore.getSessionDeviceId(sessionId);
    const hasHistoryOrigin = _historyLoadOrigin.has(sessionId);
    const isActiveView = _activeViewSessions.has(sessionId);
    const hasTrackedProjectionOrigin = _inputProjectionOrigin.has(sessionId);
    // 未打开且从未加载历史/请求过 projection 的后台会话（仅因推送留在 sessions Map），
    // 不参与来源漂移重载，避免 remoteProjectsStore 每次刷新都对后台远端会话发起 4 路首拉风暴。
    if (!isActiveView && !hasHistoryOrigin && !hasTrackedProjectionOrigin) continue;

    // 即使当前来源暂时为空也要推进 projection 代际:否则 A→断连→A 的 ABA 会让
    // 最初按 A 发起的旧查询在来源恢复后重新通过检查,覆盖恢复后的权威投影。
    const originChange = noteInputProjectionOrigin(sessionId, current);
    if (originChange.changed) {
      releaseRemoteHistoryView(sessionId);
      bumpInteractionReconcileEpoch(sessionId);
      // 来源变更后旧设备的 owner / capability 都失效。在新来源 projection 回来前
      // fail closed，不能让 B 的历史沿用 A 的精确 owner 或 legacy 兜底。
      setState(sessionId, (state) =>
        state.continuationInFlightClientId === null &&
        state.continuationTurnClientId === null &&
        state.continuationInFlightProjectionCapability === 'unknown'
          ? state
          : {
              ...state,
              continuationInFlightClientId: null,
              continuationTurnClientId: null,
              continuationInFlightProjectionCapability: 'unknown',
            },
      );
    }
    if (current === undefined) continue;
    // 从未发起过历史首拉的会话不属于「启动竞速 / 来源漂移需要重载的已打开会话」，
    // 等用户真正打开时由 ensureInitialMessages 拉取。
    if (!hasHistoryOrigin) continue;
    const loaded = _historyLoadOrigin.get(sessionId);
    if (current === loaded && !originChange.changed) {
      if (isActiveView && !sessions.get(sessionId)?.historyLoaded && !isRemoteDeviceMarkedDisconnected(current)) {
        ensureInitialMessages(sessionId);
      }
      continue;
    }
    // undefined → deviceId 是启动竞速的**首次解析**(上一次首拉命中的是本机空库),
    // 缓存并未因此过期 → 放开 hydrate,让被控端离线时也能看到上次的最近一页。
    // 设备之间真的换了 origin(string → 另一个 string)时不放开:那是另一台机器的历史。
    reloadMessages(sessionId, { allowCacheHydrate: loaded === undefined });
  }
}

/**
 * device-link:对账打开的远程会话消息(host-authoritative heal)。
 *
 * 背景:被控端实时流(maker:event / messages:created)走重 topic `push`,fire-and-forget
 * 有损 —— 断连窗口 / 被控端重启(订阅 registry 清空)/ relay 丢帧都会让某一轮消息静默丢失;
 * 而打开的远程会话首拉(ensureInitialMessages)后只靠 live push 增长、从不补,丢了就永久缺
 * (除非重开)。这里经隧道重拉最近一页,用 mergeMessages 按 clientId **合并去重、保序**地把
 * 被控端有、控制端缺的消息补回(不清空、不闪)。被控端 DB = 单一真相源。
 *
 * 触发源在 useRemoteSessionSync:WS 重连 / 被控端回在线 / turn 结束 / 窗口聚焦 / 手动重新同步。
 *
 * 守卫:
 *  - 仅远程会话(本机会话 push 不丢)→ 本机零回归。
 *  - historyLoaded=false → 交给 ensureInitialMessages,不重复拉。
 *  - isStreaming=true → 跳过(不打断在串的 turn;turn 结束会再触发一次)。
 *    例外:`opts.force`(仅 stall 看门狗在**被控端权威报 not-running 之后**才传)放行 ——
 *    此时 isStreaming 是「卡死残留」而非真在串,必须能补回丢失的终态/消息。
 *    repair 为已授权的补流信号:允许在途对账,保留历史未覆盖或拉取期间更新的 live 行。
 *  - 无新 clientId → no-op(不产生新数组引用,避免无谓重渲染)。
 */
/**
 * 同一会话的对账**单飞 + 尾随重跑**:已有一次在飞就不再并发第二次,只把"期间又被触发过"记下来,
 * 等这次收尾后补跑一次。
 *
 * 为什么必须单飞:两次对账重叠会产生一整族只有并发才成立的错况 —— 旧那次拿过期的 existingIds
 * 覆盖新窗口、用陈旧快照 hydrate 更新的行、bump 代际清掉别人刚拿到的分页锁、浅重叠的后继把深翻
 * 的前驱整段丢掉、以及"谁解释了这次代际 bump"的出处追踪。#676 的 review 连着七八轮都在这族里:
 * 每加一道谓词(seq / rebuilt / rebuildEpoch / superseded 补交)就长出新的角落。单飞把这族问题
 * 从根上消掉,而不是继续加谓词。
 *
 * 为什么不是"排队":排队会让最新的触发等一次可能长达数秒的隧道翻页。这里是**合并**:第二次触发
 * 不自己跑,而是保证当前这次结束后再跑一次最新的 —— 触发不丢,也不并发。
 *
 * 交互面板重建(reconcilePendingInteractions)照旧立刻跑:它幂等,而 turn 内的权限 / ask / plan
 * 提示必须尽快重建,不能被合并推迟。
 */
const _remoteReconcileInFlight = new Map<
  string,
  {
    run: Promise<boolean>; rerun: boolean; rerunForce: boolean; rerunRepair: boolean;
    /** Latest push time among the repairs merged into this flight (Infinity = uncovered); see reconcileRemoteMessages. */
    rerunCoveredSince?: number;
    preserveClientIds: Set<string>;
  }
>();

type HistoryViewForceFlight = {
  run: Promise<boolean>;
  rerun: boolean;
  rowsAtStart: Map<string, ChatMessage>;
  latestOpts: {
    force?: boolean;
    repair?: boolean;
    freshHistory?: boolean;
    activationRead?: boolean;
    preserveClientIds?: ReadonlySet<string>;
  };
};

const _historyViewForceInFlight = new Map<string, HistoryViewForceFlight>();

function reconcileRemoteMessages(sessionId: string, opts?: {
  force?: boolean;
  repair?: boolean;
  freshHistory?: boolean;
  /**
   * The caller just reactivated the view, which already started a post-signal
   * read in the current generation. Join it instead of queueing a second read.
   */
  activationRead?: boolean;
  preserveClientIds?: ReadonlySet<string>;
  /**
   * Repair only: the time the triggering push arrived. A latest-page read started
   * strictly after it already covers the push, so the repair joins that read (or skips
   * when it has finished) instead of forcing another page and interaction read.
   */
  coveredSince?: number;
}): Promise<boolean> {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return Promise.resolve(false);
  const view = getRemoteHistoryView(sessionId);
  if (view && (view.getSnapshot().ready || opts?.freshHistory || opts?.repair)) {
    if (!view.isActive() && !opts?.activationRead) return Promise.resolve(false);
    const runHistoryView = (flight?: HistoryViewForceFlight) => {
      const syncToken = noteRemoteSessionSyncStarted(sessionId);
      // A post-notice read satisfies the "read after the signal" rule below by
      // construction: the signal is the push, and the read began after it. Same
      // millisecond is not "after": the read may have been issued first.
      const covered = opts?.coveredSince !== undefined && view.latestReadStartedAt() > opts.coveredSince;
      flushPendingThinkingDeltaOnly(sessionId, true);
      const rowsAtStart = new Map((sessions.get(sessionId)?.messages ?? []).map((row) => [row.clientId, row]));
      const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
      const noteHydration = (before: readonly ChatMessage[], after: readonly ChatMessage[]) => {
        if (!flight) return;
        const previous = new Map(before.map((row) => [row.clientId, row]));
        for (const row of after) {
          // Advance only our own writes. A row changed by live ingress must
          // keep its old baseline so the trailing read still protects it.
          if (flight.rowsAtStart.get(row.clientId) === previous.get(row.clientId)) {
            flight.rowsAtStart.set(row.clientId, row);
          }
        }
      };
      // Read receipts also need a post-signal page: joining a pre-existing read
      // cannot certify this sync generation. Preserve the view and expansion.
      // Interaction requests travel the same ordered reliable stream as the push
      // that is being repaired, so a covered repair leaves their resync to the
      // turn-end / focus / reconnect reconciles that still run unconditionally.
      return Promise.all([
        covered
          ? (view.isReadingLatest() ? view.refresh(false, false) : Promise.resolve())
          : view.refresh(false, !opts?.activationRead),
        covered ? Promise.resolve(0) : reconcilePendingInteractions(sessionId),
      ]).then(async () => {
        // Covered means a read began after the notice AND applied. A failed read
        // (error is cleared by the next read's start, so use the success stamp)
        // leaves the push unrepaired: issue the repair read the skip would have saved.
        if (covered && opts?.coveredSince !== undefined && view.isActive()
          && view.latestReadOkStartedAt() <= opts.coveredSince) {
          await Promise.all([view.refresh(false, !opts?.activationRead), reconcilePendingInteractions(sessionId)]);
        }
        if (getRemoteHistoryView(sessionId) !== view || !view.isActive()) return false;
        if (isHistoryViewUnavailable(view.getSnapshot().error)) {
          releaseRemoteHistoryView(sessionId, view);
          return runRemoteReconcile(sessionId, { ...opts, force: true }, noteHydration);
        }
        {
          // readPage starts expanded details without awaiting them. Join those
          // same reads before certifying receipts; their display may still be old.
          // Historical folded bodies stay lazy. A force recovery must still seal
          // live rows already on screen when their final push was lost; only
          // ranges containing those rows may be read without user expansion.
          const liveRows = opts?.force ? [...rowsAtStart.values()].filter((row) => row.isStreaming) : [];
          const summaries = historyWorkSummaries(view.getSnapshot().items);
          const recoveryKeys = new Set(summaries.filter((summary) => liveRows.some((row) => {
            if (summary.parentToolUseId && !row.parentToolUseId) return false;
            const createdAt = Date.parse(row.createdAt ?? '');
            return row.clientId === summary.anchorClientId
              || (createdAt >= summary.startedAtMs && createdAt <= summary.endedAtMs);
          })).map((summary) => summary.key));
          await Promise.all(summaries
            .filter((summary) => recoveryKeys.has(summary.key) || view.getSnapshot().expanded.has(summary.key))
            .map((summary) => recoveryKeys.has(summary.key)
              ? view.loadDetails(summary, { allowCollapsed: true }) : view.loadDetails(summary)));
          if (getRemoteHistoryView(sessionId) !== view || !view.isActive()
            || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return false;
          const detailsSnapshot = view.getSnapshot();
          const incompleteDetails = historyWorkSummaries(detailsSnapshot.items).some((summary) => {
            if (!recoveryKeys.has(summary.key) && !detailsSnapshot.expanded.has(summary.key)) return false;
            const detail = detailsSnapshot.details.get(summary.key);
            return !detail?.complete || !!detail.error || detail.revision !== summary.revision;
          });
          if (incompleteDetails) {
            if (!opts?.force) return false;
            // Collapse can cancel a joined detail read without rejecting it.
            // Missing, partial, failed or stale details cannot certify recovery.
            // Use the same authoritative fallback as a transient read failure;
            // if that read also fails, preserve rejection.
            return runRemoteReconcile(sessionId, opts, noteHydration);
          }
        }
        if (getRemoteHistoryView(sessionId) !== view || !view.isActive()) return false;
        const snapshot = view.getSnapshot();
        if (snapshot.error) throw snapshot.error;
        if ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return false;
        if (opts?.force && snapshot.ready) {
          // Host thinking snapshots use synthetic IDs and carry no terminal
          // marker. Only durable rows may seal an existing live row; provisional
          // rows already participate in the ordinary add-only subscription.
          const details = historyWorkSummaries(snapshot.items).flatMap((summary) => {
            const detail = snapshot.details.get(summary.key);
            return detail?.complete
              && !detail.error && detail.revision === summary.revision ? detail.messages : [];
          });
          const available = details.concat(historyViewLeaves(snapshot.items)
            .flatMap((item) => item.type === 'messages' ? item.messages : []))
            .filter((row) => !row.id.startsWith('history-live:')
              && !opts?.preserveClientIds?.has(row.clientId));
          // Apply any thinking delta buffered during the async history read before
          // comparing object identity against rowsAtStart, so newer live thinking deltas
          // are never overwritten by a stale durable row.
          flushPendingThinkingDeltaOnly(sessionId, true);
          setState(sessionId, (state) => {
            // The ordinary view subscriber is add-only. Explicit recovery must
            // hydrate stale live shells, or their handoff keeps masking sealed rows.
            // Preserve rows changed by live events while this read was pending.
            const untouched = new Set(state.messages.filter((row) => rowsAtStart.get(row.clientId) === row).map((row) => row.clientId));
            const messages = mergeMessages(available, state.messages, { addOnly: true, addOnlyExcept: untouched });
            noteHydration(state.messages, messages);
            return messages === state.messages ? state : { ...state, messages };
          });
        }
        // Failed, inactive or superseded views return above without certifying
        // unread content. Raw-history fallbacks report their own sync generation.
        if (snapshot.ready) noteRemoteSessionSyncCompleted(sessionId, syncToken);
        return snapshot.ready;
      });
    };
    if (!opts?.force) return runHistoryView();
    const existing = _historyViewForceInFlight.get(sessionId);
    if (existing) {
      existing.rerun = true;
      existing.latestOpts = opts;
      return existing.run;
    }
    flushPendingThinkingDeltaOnly(sessionId, true);
    const entry: HistoryViewForceFlight = {
      run: Promise.resolve(false),
      rerun: false,
      rowsAtStart: new Map((sessions.get(sessionId)?.messages ?? []).map((row) => [row.clientId, row])),
      latestOpts: opts,
    };
    _historyViewForceInFlight.set(sessionId, entry);
    entry.run = (async () => {
      try {
        let applied: boolean;
        try {
          applied = await runHistoryView(entry);
        } catch (error) {
          // Replacing the view while its page is in flight rejects the old
          // controller read. A coalesced force signal still needs to retry on
          // the replacement view; without a pending force, preserve the
          // original error for callers that explicitly await this promise.
          if (!entry.rerun || !sessions.has(sessionId)) throw error;
          applied = false;
        }
        if (entry.rerun && sessions.has(sessionId)) {
          _historyViewForceInFlight.delete(sessionId);
          flushPendingThinkingDeltaOnly(sessionId, true);
          const preserveClientIds = new Set(entry.latestOpts.preserveClientIds);
          for (const row of sessions.get(sessionId)?.messages ?? []) {
            if (entry.rowsAtStart.has(row.clientId) && entry.rowsAtStart.get(row.clientId) !== row) {
              preserveClientIds.add(row.clientId);
            }
          }
          applied = await reconcileRemoteMessages(sessionId, {
            ...entry.latestOpts,
            preserveClientIds,
          });
        }
        return applied;
      } finally {
        if (_historyViewForceInFlight.get(sessionId) === entry) _historyViewForceInFlight.delete(sessionId);
      }
    })();
    void entry.run.catch(() => undefined);
    return entry.run;
  }
  // 返回完成 promise 供调用方需要时等待;既有调用方均按 fire-and-forget 使用。
  if (!sessionId || !isRemoteSession(sessionId)) return Promise.resolve(false);
  const inFlight = _remoteReconcileInFlight.get(sessionId);
  if (inFlight) {
    inFlight.rerun = true;
    if (opts?.force) {
      inFlight.rerunForce = true;
      // The latest forced signal identifies the current live block. A later
      // snapshot-less resync can authoritatively seal the previous block.
      inFlight.preserveClientIds = new Set(opts.preserveClientIds);
    }
    if (opts?.repair) {
      inFlight.rerunRepair = true;
      // A read certifies only notices that precede it, so the rerun must start
      // after the LATEST notice merged here; a repair without a notice time can
      // never be certified.
      inFlight.rerunCoveredSince = Math.max(inFlight.rerunCoveredSince ?? -Infinity, opts.coveredSince ?? Infinity);
    }
    // A push-driven repair is served by the rerun; only explicit resyncs need
    // the interaction snapshot refreshed ahead of it.
    if (!opts?.repair) void reconcilePendingInteractions(sessionId).catch(() => undefined);
    return inFlight.run;
  }
  const entry: {
    run: Promise<boolean>; rerun: boolean; rerunForce: boolean; rerunRepair: boolean;
    rerunCoveredSince?: number; preserveClientIds: Set<string>;
  } = {
    run: Promise.resolve(false),
    rerun: false,
    rerunForce: false,
    rerunRepair: false,
    preserveClientIds: new Set(),
  };
  _remoteReconcileInFlight.set(sessionId, entry);
  entry.run = (async () => {
    let applied = false;
    try {
      applied = await runRemoteReconcile(sessionId, opts);
    } finally {
      const rerun = entry.rerun;
      const rerunForce = entry.rerunForce;
      const rerunRepair = entry.rerunRepair;
      const rerunCoveredSince = entry.rerunCoveredSince;
      // 先摘掉在飞标记,再补跑 —— 补跑会自己建新的 entry,期间来的触发继续被那一份合并。
      _remoteReconcileInFlight.delete(sessionId);
      if (rerun && sessions.has(sessionId)) {
        applied = await reconcileRemoteMessages(
          sessionId,
          {
            force: rerunForce, repair: rerunRepair, preserveClientIds: entry.preserveClientIds,
            ...(rerunCoveredSince !== undefined ? { coveredSince: rerunCoveredSince } : {}),
          },
        );
      }
    }
    return applied;
  })();
  // 显式挂一个吞掉的 rejection handler:返回的 promise 语义不变(仍然会 reject,需要的调用方照样
  // 能 await 到),但 Node / renderer 不再把它当成 unhandled rejection —— 绝大多数调用方是
  // `void makerChatStore.reconcileRemoteMessages(...)` 这种 fire-and-forget(#676 review copilot)。
  // 旧实现靠 `run.then(onOk, onErr)` 顺带完成了这件事,单飞包装接手后必须自己补上。
  void entry.run.catch(() => undefined);
  return entry.run;
}

function runRemoteReconcile(sessionId: string, opts?: {
  force?: boolean;
  repair?: boolean;
  preserveClientIds?: ReadonlySet<string>;
  /** Loopback Host recovery also covers a view whose first read failed. */
  hostRecovery?: { isCurrent: () => boolean };
}, noteHydration?: (before: readonly ChatMessage[], after: readonly ChatMessage[]) => void): Promise<boolean> {
  // 挂起交互面板重建**无条件先行**,不受下方 isStreaming 守卫约束:turn 内弹出的
  // permission / ask / plan 正是 isStreaming=true 的常见态(pendingPermission 与
  // isRunning 共存),断连重连 / 聚焦时若被守卫吞掉,交互面板不重建、用户无法回应,
  // 会话会卡死。同时它并入下方同步代的完成语义(finally 处 await):needs-interaction
  // 未读的 passive 远程回执必须等提示真实重建后才放行。
  const interactionsSync = reconcilePendingInteractions(sessionId, opts?.hostRecovery?.isCurrent);
  flushPendingThinkingDeltaOnly(sessionId, true);
  const state = sessions.get(sessionId);
  // A repair without force started while streaming is deliberately additive: it may insert
  // durable rows whose push was lost, but it must never hydrate or replace the
  // live row that the stream is still producing.
  if (!state || (!state.historyLoaded && !opts?.hostRecovery) || (state.isStreaming && !opts?.force && !opts?.repair)) {
    // 消息对账被守卫挡下,但交互重建照跑。为它单独开一代:turn 进行中的
    // needs-interaction 未读,其「内容」就是权限 / ask / plan 提示本身——提示真实
    // 重建(count>0)才算一代完成,挂起的 passive 回执随之放行,不必等 turn 结束。
    // count=0 不上报:isStreaming 可能是终帧丢失的卡死残留(completed 未读在挂),
    // 没有提示可展示,不能凭一次空交互拉取放行回执——等 turn-end / 看门狗 finalize
    // 后的完整消息对账。重建失败同样不上报,由下一轮触发补齐。
    const guardedSyncToken = noteRemoteSessionSyncStarted(sessionId);
    interactionsSync.then(
      (count) => {
        if (count > 0) noteRemoteSessionSyncCompleted(sessionId, guardedSyncToken);
      },
      () => undefined,
    );
    // 映射成 Promise<void> 并吞掉 rejection(engine 路径 fire-and-forget 无 catch;
    // 失败已由 reconcilePendingInteractions 内部日志记录)。
    return interactionsSync.then(
      () => false,
      () => false,
    );
  }
  const existingIds = new Set(state.messages.map((m) => m.clientId));
  // 起始快照的**对象引用**表:提交时用它区分"这一行期间被 live push 动过没有"。ChatMessage 不可变,
  // 只有内容真变了才会换新对象,所以引用相同 ⇒ 没被动过 ⇒ 可以用权威快照 hydrate;引用变了就只补
  // 不改,免得几秒前取的页把更新的内容盖回去(#676 review codex P1)。
  const rowsAtStart = new Map(state.messages.map((m) => [m.clientId, m]));
  // 代际快照:对账要翻最多 10 页(隧道下可达数秒),这期间窗口可能已被别的路径整体重建
  // ——包括**另一次对账**:CCAgentSessionView 会直接发起一次,而 useRemoteSessionSync
  // 独立地 fire-and-forget 再排一次,两次可以重叠。旧的那次若不比对代际就落地,会拿着
  // 过期的 existingIds 覆盖新窗口,还会 bump 代际、把新一次跳转刚拿到的分页锁清掉
  // (那次跳转随即被作废,同时放开了另一个请求去抢游标)(#676 review codex P1)。
  const reconcileEpochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const viewAtRead = getRemoteHistoryView(sessionId);
  const confirmRawHistory = captureRawHistoryConfirmation(sessionId);
  const readingRawHistory = !viewAtRead || isHistoryViewUnavailable(viewAtRead.getSnapshot().error);
  // 远程回执新鲜度括号:启动记代、成功完成上报(失败不报)。回执只被「入队之后
  // 才启动且成功完成」的对账放行,见 sessionAttentionStore 的门槛说明。
  const syncToken = noteRemoteSessionSyncStarted(sessionId);
  // 拉回的窗口是否真实进入 UI(或确证无需应用);isStreaming 守卫丢弃合并时置 false。
  let windowApplied = true;
  const run = (async () => {
    try {
      // 断连窗口 / 被控端重启可能丢失 > 一页的消息;只拉最近一页会在更早处留永久空洞。
      // 从最近一页向更早翻,直到:某页与已有消息重叠(clientId 命中 = 已接回已知区段)/
      // 翻到历史起点(不足一页)/ 触上限(10 页 = 500 行防御)。累计后一次 mergeMessages
      // 合并去重保序补回被控端有、控制端缺的消息(被控端 DB = 单一真相源)。
      const MAX_PAGES = 10;
      const collected: Message[] = [];
      let before: string | undefined;
      let reachedKnownWindow = false;
      let reachedHistoryStart = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await listMessagesFor(sessionId, { limit: 50, before });
        if (opts?.hostRecovery && !opts.hostRecovery.isCurrent()) {
          windowApplied = false;
          return;
        }
        if (rows.length === 0) {
          reachedHistoryStart = true;
          break;
        }
        collected.push(...rows);
        const hasKnownOverlap = rows.some((r) => existingIds.has(r.clientId));
        const overlapDecision = getRemoteReconciliationOverlapDecision(rows, hasKnownOverlap);
        if (overlapDecision.reachedKnownWindow) reachedKnownWindow = true;
        if (overlapDecision.shouldStop) {
          break; // 接回已知区段,无需再往前
        }
        if (!serverMessagePageHasMore(rows)) {
          reachedHistoryStart = true;
          break; // 已到历史起点
        }
        const oldest = oldestMessageRow(rows, 'newest-first');
        if (!oldest) {
          reachedHistoryStart = true;
          break;
        }
        before = oldest.id;
      }
      // 本次对账整体作废的两种情形:
      //  1. 代际已变:窗口被 rewind / clear / trim / demote / 另一次对账重建过;
      //  2. 已经有一次**更晚启动**的对账成功落地过:它读到的是更新的真相,本次的 existingIds
      //     与拉回的行都过期了。判据刻意放在提交点而不是启动点 —— 后启动那次可能中途 reject,
      //     那时旧那次拉回的缺失窗口还是有效的,丢掉它等于把这次 heal 整个作废,而对账都是
      //     fire-and-forget、空闲会话没有保证的重试(#676 review codex P1)。
      // 两种都不能落地(会覆盖新窗口、用过期字段 hydrate 更新的行),更不能 bump 代际去清掉
      // 新代际的分页锁。不上报同步完成,交给下一轮触发。
      //
      // 代际比对是唯一一道:同一会话的对账已经单飞(见 reconcileRemoteMessages 的包装),
      // 所以"代际变了"必然来自真正的窗口重置(rewind / clear / trim / demote / purge),
      // 不可能是另一次对账。本次拉回的行与 existingIds 都属于旧代际 → 整体作废,不上报同步完成,
      // 交给下一轮触发(单飞的尾随重跑也会补上)。
      const epochNow = _messagesEpoch.get(sessionId) ?? 0;
      if (epochNow !== reconcileEpochAtStart) {
        windowApplied = false;
        return;
      }
      const currentView = getRemoteHistoryView(sessionId);
      const confirmsRawHistory = readingRawHistory && (!currentView
        || (currentView === viewAtRead && isHistoryViewUnavailable(currentView.getSnapshot().error)));
      if (collected.length === 0) {
        setState(sessionId, (s) => {
          const historyLoaded = s.historyLoaded || !!opts?.hostRecovery;
          const historyReadSource = confirmsRawHistory ? confirmRawHistory(s.historyReadSource) : s.historyReadSource;
          return historyLoaded === s.historyLoaded && historyReadSource === s.historyReadSource ? s
            : { ...s, historyLoaded, historyReadSource };
        });
        return;
      }
      const mapped = mapServerMessages(collected).filter(
        (message) => !opts?.preserveClientIds?.has(message.clientId),
      );
      // 翻满上限仍没接回已知区段 → 下面走权威重建分支:整片旧窗口被换掉、oldestMessageId
      // 也被改写。这是第八条"整体重建窗口"的路径,必须 bump epoch 作废 in-flight 的翻页 /
      // 跳转补齐 —— 否则那些请求会带着**重建前**的游标返回,把一段脱离上下文的旧历史接到
      // 新窗口上;更坏的是若那一页里有跳转目标,补齐会判 covered、连孤岛标记都不留,退化成
      // 本 PR 要修的那个静默空洞(#676 review codex P1)。
      //
      // 取舍:被作废的跳转会返回 null,用户那次搜索跳转落空、需要再点一次。反过来(让跳转
      // 赢、把对账推到下一轮触发)会让被控端权威内容继续缺着,而走到这个分支本身就说明本地
      // 窗口已经严重过期。所以让权威重建赢。
      //
      // historyWindowIslands 按"是否保留了晚到的本地行"决定清不清,见下方 lateArrivals。
      const isContiguous = reachedKnownWindow;
      // 代际 bump 与分页锁释放都**只在重建确定提交时**做。不能放在 setState 外面提前 bump:
      // 更新器里的 isStreaming 守卫可能否掉重建。也不能等 setState 通知完成后才 bump:
      // MessageStream 要在同一次通知里观察到窗口已失效、重置已挂载的自动补载预算。
      // updater 同步执行且下面所有早退都已经结束,在 return 新 state 前失效正好满足两边。
      flushPendingThinkingDeltaOnly(sessionId, true);
      setState(sessionId, (s) => {
        const historyReadSource = confirmsRawHistory ? confirmRawHistory(s.historyReadSource) : s.historyReadSource;
        const historyLoaded = s.historyLoaded || !!opts?.hostRecovery;
        // promise 期间可能已开始新 turn(streaming)→ 放弃本次合并,turn 结束会再触发。
        // force 时(stall 看门狗已确认被控端 not-running)放行:此处 isStreaming 是卡死残留。
        // 丢弃合并 = 拉回的窗口没进 UI:置 windowApplied=false,本次不得上报同步完成
        // (否则挂起的远程已读回执会在缺帧内容尚未展示时被放行),等 turn 结束的下一轮。
        // Snapshot repairs are additive; force recovery instead uses the
        // reference-guarded authoritative merge below, including when a
        // force signal was coalesced with an earlier repair.
        if (s.isStreaming && opts?.repair && !opts.force) {
          const repaired = mergeMessages(mapped, s.messages, { addOnly: true }, 'newest-first');
          if (repaired === s.messages && historyReadSource === s.historyReadSource) return s;
          return { ...s, messages: repaired, historyReadSource };
        }
        if (s.isStreaming && !opts?.force) {
          windowApplied = false;
          return s;
        }
        // 权威重建时保留下来的"快照之后新到的本地行"(典型:分页期间的 remote push,也可能是
        // 并发跳转刚 merge 进来的孤岛)。
        const lateArrivals = isContiguous
          ? []
          : s.messages.filter((message) => !existingIds.has(message.clientId)
            || (opts?.repair && message.isStreaming === true));
        // 只给"启动到现在没被动过"的行开 hydrate 口子:其余只补不改。单飞之后,期间唯一可能动过
        // 这些行的就是 live push(messages:created),它比本次快照更新,不该被旧快照盖回去。
        const untouchedSinceStart = new Set<string>();
        for (const message of s.messages) {
          // A missing terminal push can leave isStreaming stuck. The existing
          // reference guard protects concurrent deltas; an unchanged row must
          // still accept its durable counterpart, including the terminal state.
          if (rowsAtStart.get(message.clientId) === message) {
            untouchedSinceStart.add(message.clientId);
          }
        }
        const messages = isContiguous
          ? mergeMessages(
              mapped,
              s.messages,
              { addOnly: true, addOnlyExcept: untouchedSinceStart },
              'newest-first',
            )
          : mergeAuthoritativeRemoteWindow(mapped, lateArrivals, 'newest-first');
        noteHydration?.(s.messages, messages);
        // 无缺失且无权威字段变化 → 不换引用(视同已应用)。
        if (messages === s.messages && historyLoaded === s.historyLoaded) {
          return historyReadSource === s.historyReadSource ? s : { ...s, historyReadSource };
        }
        if (isContiguous) return { ...s, messages, historyLoaded, historyReadSource };
        invalidateMessageHistoryWindow(sessionId);
        const oldestRow = oldestMessageRow(collected, 'newest-first');
        // 保留下来的晚到行是否**可证明**与新窗口连续:
        //  - 比权威窗口最新一行还新 → 就是分页期间的 live push,接在尾部,连续;
        //  - 落在权威窗口时间范围之内 → 那段范围本身是连续拉回来的,不产生洞;
        //  - 比权威窗口最老一行还老 → 与新窗口之间隔着没加载的历史,**是孤岛**。
        // 第三种典型来源:搜索补齐在 existingIds 快照之后落地,它相对旧窗口是 covered、
        // 所以标记还是 false,重建把旧窗口换掉之后它就成了孤岛(#676 review codex P1)。
        // 所以这里必须**按事实赋值**,而不是"没有晚到行才清、否则沿用旧值"。
        //
        // 判据只认"落在权威窗口的时间范围**之内**":那段范围是本次连续翻回来的,所以范围内
        // 的行不可能在它与新窗口之间留洞。范围**之外**的一律按孤岛处理,包括比最新一行还新的
        // —— device-link 的实时推送是有损的(fire-and-forget),被控端连产多行时可能只送到
        // 最后一行,"比权威窗口更新"只证明它来得更晚,不证明中间那几行也送到了
        // (#676 review codex P1)。代价是分页期间来过 push 的会话会多做一次补齐尝试,
        // 换来的是不会把有损通道造成的缺口当成连续。
        // 比较必须走 (createdAt, rowid) 这条完整时间线,不能只比毫秒:同一毫秒里插入的两行
        // 靠 rowid 定序(messages 表与分页都用它),只比时间戳会把"与权威窗口最新行同毫秒、
        // 但 rowid 更大"的晚到行判成范围内,而它与权威窗口之间那一行可能正好被有损推送丢了
        // (#676 review codex P1)。
        const newestRow = newestMessageRowForWindow(collected);
        const authoritativeClientIds = new Set(collected.map((row) => row.clientId));
        const hasDetachedArrival =
          oldestRow !== null &&
          newestRow !== null &&
          lateArrivals.some((message) => {
            // 本次权威页里就带着它 → 必然连续。
            if (authoritativeClientIds.has(message.clientId)) return false;
            // thinking 行要换回**落库那条时间线**再比:mapServerMessages 把它的 createdAt 改写成
            // `finishedAt - durationMs`(块的开始时刻,渲染层算时长用),而 oldestRow / newestRow
            // 是原始 DB 行。混着比会让一个"想了很久"的 thinking 落在页范围里,而它与权威窗口之间
            // 那一行可能正好被有损推送丢了(#676 review codex P1)。换算不出来就保守判脱离。
            const timelineRow = thinkingSafeTimelineRow(message);
            if (timelineRow === null) return true;
            const cmpOldest = compareMessageTimeline(timelineRow, oldestRow);
            if (cmpOldest < 0) return true;
            const cmpNewest = compareMessageTimeline(timelineRow, newestRow);
            if (cmpNewest > 0) return true;
            // 与某个边界打平 ⇒ 同毫秒且至少一侧没有 rowid(rowid 唯一,都有则不会打平)。
            // 生产的 local-db:messages:created 广播走 messageToCamel,**不带 rowid**
            // (list 结果才带),所以 live push 与边界同毫秒时根本排不出先后 —— 中间那一行
            // 可能正好被有损推送丢了。这种无法判定的情况保守按脱离处理(#676 review codex P1)。
            //
            // 另一条路是"让广播也带上 rowid",但那要改 IPC / 隧道 payload 形状(跨端 wire),
            // 为一个边界精度换协议改动不值当;保守判脱离的代价只是多做一次补齐尝试。
            return cmpOldest === 0 || cmpNewest === 0;
          });
        return {
          ...s,
          messages,
          historyLoaded,
          historyReadSource,
          oldestMessageId: oldestRow?.id ?? s.oldestMessageId,
          hasMoreMessages: !reachedHistoryStart,
          // 锁归本次重置释放(与 reloadMessages / clear / trim / demote 同规矩):被作废的
          // 请求不会代清,漏清会让行首守卫把该会话的翻页永久卡住。
          isLoadingMore: false,
          // 晚到行全部脱离权威窗口 → 窗口整体不可信:保守按"主段为空"建模(任何目标都
          // 继续走补齐尝试,与旧 boolean=true 同语义)。没有脱离行 → 权威窗口本身是
          // 连续拉回的一段,整窗即主段,窗口内搜索直接 focus。
          historyWindowIslands: hasDetachedArrival
            ? conservativeIslandsFor(messages)
            : EMPTY_WINDOW_ISLANDS,
        };
      });
    } finally {
      // 消息路径的早返 / 异常都要等交互重建落定;交互失败会让 run reject(替换原结果),
      // 语义正确:本代不完成。
      await interactionsSync;
    }
  })();
  run.then(
    () => {
      // 只有拉回的窗口真实进入 UI(或确证无需应用:host 无消息 / 无差异)才上报完成;
      // 被 isStreaming 守卫丢弃的合并不算,防止回执在缺帧内容未展示时被放行。
      if (windowApplied) noteRemoteSessionSyncCompleted(sessionId, syncToken);
    },
    (err) => log.warn('reconcileRemoteMessages failed', { sessionId, err: String(err) }),
  );
  return run.then(() => windowApplied);
}

/** Repair only loaded/visible/running local slices of an explicit Host client.
 * Reuse the normal projection, interaction and history reducers. This function
 * never dispatches a message, clears drafts or touches Device Link sessions.
 */
async function reconcileHostConnection(isCurrent: () => boolean): Promise<void> {
  const owner = getDataOwnerGeneration();
  const current = () => isCurrent() && isDataOwnerGenerationCurrent(owner);
  const candidates = [...sessions].filter(([id, state]) =>
    !isRemoteSessionSticky(id) && (_activeViewSessions.has(id) || state.historyLoaded
      || state.isStreaming || state.agentStatus.isRunning),
  ).map(([id]) => id);
  // Bound parallel reads, and keep the rest of the UI usable during recovery.
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (next < candidates.length && current()) {
      const id = candidates[next++];
      const sessionCurrent = () => current() && sessions.has(id) && !isRemoteSessionSticky(id);
      try {
        const runtimeAtRead = sessions.get(id)?.agentStatus;
        await requestInputProjection(id, undefined, {
          isCurrent: () => sessionCurrent() && sessions.get(id)?.agentStatus === runtimeAtRead,
        });
        if (!sessionCurrent()) continue;
        const applied = await runRemoteReconcile(id, {
          force: true, repair: true, hostRecovery: { isCurrent: sessionCurrent },
        });
        if (!applied && sessionCurrent()) throw new Error('Host history changed during recovery');
      } catch (error) { failures.push(error); }
    }
  }));
  if (current() && failures.length) throw failures[0];
}

/**
 * 远程会话 stall 看门狗在**确认被控端 turn 已结束**后,把控制端镜像卡死的 turn 态强制收尾。
 * 复用 forceFinalizeOnSessionClosed(已实现 isRunning/startedAt/streamingClientId/isStreaming
 * 清零 + pending 交互过期),不重写。
 *
 * 幂等 & race-safe:forceFinalizeOnSessionClosed 对「已收尾」状态早返 no-op(不新建对象),
 * setState 的 next===prev 短路不通知 —— 故晚到的真 done/closed 帧再跑其正常 reducer 也无害
 * (flag 已清 → no-op 或无害重清),不会复活已死 turn、不会双 finalize。
 * 仅远程会话生效(本机 push 不丢)→ 本机零回归。
 */
function finalizeStuckRemoteTurn(sessionId: string): void {
  if (!isRemoteSession(sessionId)) return;
  // 看门狗确认被控端已停止 = 权威终态；在清本地 owner 前先作废所有旧查询，
  // 防止 stall 期间悬挂的 getProjection 随后把已死 turn 重新点亮。
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  flushPendingTextDelta(sessionId); // 收尾前把残留增量落定,避免丢最后一截文本
  setState(sessionId, forceFinalizeOnSessionClosed);
}

/**
 * 向上翻页单次手势最多追加的页数(每页 50 行)。
 *
 * 为什么要追页:重度 agentic 会话里,单个 turn 动辄几百行 tool_use / tool_result /
 * thinking——单页 50 行可能整页都是同一 turn 的中段工作过程,渲染层
 * (MessageStream 的 groupWorkRuns / groupAnsweredTurnItems)会把它们全部折进
 * 顶部已折叠的「已工作 Xs」组,可见高度零增长。用户看到 spinner 转完却
 * "什么都没加载出来",要反复滚动很多次才憋出一条可见消息(2026-07 用户反馈)。
 * 只有 user 行是可靠的可见锚点(turn 边界,必然渲染独立消息;中段正文 / thinking
 * 在最后一段 thinking 之前的都会被折叠),所以带着 spinner 连续追页直到页里出现
 * user 行或翻完历史。页数打满即使没见到 user 行也先提交——游标已推进,下次手势
 * 从更老的位置继续,每次手势至少推进 MAX_LOAD_OLDER_PAGES × 50 行。
 */
const MAX_LOAD_OLDER_PAGES = 10;

/**
 * 加载并提交更早的历史。返回 true 仅表示当前缓存窗口确实向前推进;
 * 行首守卫、空页、全程失败、代际作废和提交异常都返回 false。
 * automatic=true 时只在推进成功后耗尽该缓存窗口的跨 mount 自动补载预算。
 */
function loadOlderMessages(
  sessionId: string,
  automatic = false,
  maxPages = MAX_LOAD_OLDER_PAGES,
): Promise<boolean> {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return Promise.resolve(false);
  const view = getRemoteHistoryView(sessionId);
  if (view?.getSnapshot().ready) {
    const before = view.getSnapshot().nextCursor;
    const epoch = _messagesEpoch.get(sessionId) ?? 0;
    return view.refresh(true).then(() => {
      if (getRemoteHistoryView(sessionId) !== view) return false;
      if (isHistoryViewUnavailable(view.getSnapshot().error)) {
        releaseRemoteHistoryView(sessionId, view);
        return reconcileRemoteMessages(sessionId, { force: true }).then(() => loadOlderMessages(sessionId, automatic, maxPages));
      }
      if (view.getSnapshot().error) throw view.getSnapshot().error;
      const snapshot = view.getSnapshot();
      return getRemoteHistoryView(sessionId) === view && snapshot.ready && view.isActive()
        && (_messagesEpoch.get(sessionId) ?? 0) === epoch && snapshot.nextCursor !== before;
    });
  }
  const state = getOrCreateState(sessionId);
  if (state.isLoadingMore || !state.hasMoreMessages) return Promise.resolve(false);

  let firstPageOpts: { limit: number; before?: string; beforeTs?: number };
  if (state.oldestMessageId) {
    firstPageOpts = { limit: 50, before: state.oldestMessageId };
  } else if (state.messages.length > 0) {
    // 无 ID 时默认用 messages[0]。有孤岛时那是孤岛最老行,beforeTs 会翻到缺口
    // 更早的一侧;改用主连续段(最后一个孤岛最新边界行之后)的下沿,才能填孤岛与
    // 尾段之间的洞 —— 与 canFocusWithoutJumpLoad / 补齐快速通道同一把结构尺子,
    // 不再用时间阈值近似(见 oldestMessageOfMainContiguousRun)。
    const oldest =
      state.historyWindowIslands.length > 0
        ? (oldestMessageOfMainContiguousRun(state.messages, state.historyWindowIslands) ??
          state.messages[0])
        : state.messages[0];
    if (!oldest.createdAt) return Promise.resolve(false);
    const ts = new Date(oldest.createdAt).getTime();
    if (!Number.isFinite(ts)) return Promise.resolve(false);
    firstPageOpts = { limit: 50, beforeTs: ts };
  } else {
    return Promise.resolve(false);
  }

  setState(sessionId, (s) => ({ ...s, isLoadingMore: true }));

  // 代际快照:追页期间会话被 rewind/reload/purge 时,提交前比对发现代际已变
  // 即作废本次窗口(拉回的行可能已被服务端软删,merge 回去会让被裁剪的消息复活)。
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;

  // 远程会话(device-link)往上翻页加载更多历史:会话与消息只在被控端,必须走 origin-aware
  // 的 listMessagesFor(本地会话回落 messageService.list),否则查控制端空库 → 旧历史加载为空。
  // 与初始加载 / backfill(本文件其余处)保持一致。
  return (async () => {
    try {
      const collected: Message[] = [];
      // 跨页提前按 clientId 去重,避免重叠页虚增回填预算和游标进度;
      // mergeMessages 仍在发布窗口时兜底消息身份唯一性。
      const collectedClientIds = new Set<string>();
      let pageOpts = firstPageOpts;
      // 初值 true:首页就 fetch 失败时不能把 hasMoreMessages 误收成 false(要留给用户重试)。
      let hasMore = true;
      let oldestId: string | null = state.oldestMessageId;
      try {
        for (let page = 0; page < maxPages; page++) {
          const rows = await listMessagesFor(sessionId, pageOpts);
          if (rows.length === 0) {
            hasMore = false;
            break;
          }
          for (const row of rows) {
            if (collectedClientIds.has(row.clientId)) continue;
            collectedClientIds.add(row.clientId);
            collected.push(row);
          }
          const oldestRow = oldestMessageRow(rows, 'newest-first');
          if (oldestRow) oldestId = oldestRow.id;
          hasMore = serverMessagePageHasMore(rows);
          if (!hasMore) break; // 已到历史起点
          // 页里出现真实 user 行 = 拿到可见锚点,本次手势已有内容可渲染,停止追页。
          // 合成指令行(isSyntheticTriggerRow)渲染 null,不算可见锚点。
          if (rows.some((row) => row.role === 'user' && !isSyntheticTriggerRow(row))) break;
          if (!oldestRow) break;
          pageOpts = { limit: 50, before: oldestRow.id };
        }
      } catch (err) {
        // 半程失败:已拉到的页照常提交(游标推进、内容不丢),hasMoreMessages 维持
        // 可重试;全程失败(collected 空)走下面的空分支只还原 spinner。
        log.warn('loadOlderMessages page fetch failed', { sessionId, err: String(err) });
      }

      // 代际比对:追页期间切片被整体重置(reloadMessages / /clear / edit-last 截断 /
      // purge)→ 本次窗口作废,直接退出且**不碰 isLoadingMore**。
      //
      // 早先这里会顺手复位 spinner,理由是"reload 的 setState 不清 isLoadingMore"。
      // 那条前提已经不成立:三条 epoch-reset 路径(reloadMessages /
      // clearSessionAfterGuard / dropMessagesFromClientId)现在各自显式释放锁。而在
      // 重置之后,新代际很可能已经开始自己的分页并重新置了锁 —— 这里再无条件清一次,
      // 就是把别人的锁放掉,让后续滚动 / 跳转并发去抢同一个游标,重新制造游标回退与
      // 重复分页(#676 review)。谁重置谁释放,被作废的请求一律不碰。
      if ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return false;

      if (collected.length === 0) {
        setState(sessionId, (s) => ({
          ...s,
          // 只有确证翻完(空页)才收 hasMoreMessages;fetch 失败保持原值让用户可重试。
          hasMoreMessages: hasMore ? s.hasMoreMessages : false,
          isLoadingMore: false,
        }));
        return false;
      }

      const mapped = mapServerMessages(collected);
      let didAdvanceWindow = false;
      setState(sessionId, (s) => {
        const messages = mergeMessages(mapped, s.messages, {}, 'newest-first');
        const nextOldestMessageId = oldestId ?? s.oldestMessageId;
        didAdvanceWindow =
          messages.length > s.messages.length || nextOldestMessageId !== s.oldestMessageId;
        return {
          ...s,
          messages,
          oldestMessageId: nextOldestMessageId,
          hasMoreMessages: hasMore,
          isLoadingMore: false,
          // 翻页从主段游标向更老一侧推进:被跨过的孤岛(行落进本批拉取范围)接回主段,
          // 从显式模型里消失 —— 这是"孤岛 + 已翻到历史起点"的会话恢复零成本跳转的通道。
          historyWindowIslands: absorbIslandsCrossedByPaging(
            s.historyWindowIslands,
            messages,
            nextOldestMessageId,
          ),
        };
      });
      if (didAdvanceWindow && automatic) {
        markSessionAutomaticHistoryLoadCompleted(sessionId);
      }
      return didAdvanceWindow;
    } catch (err) {
      // map/merge/commit 阶段兜底(subagent review P1):任何异常都必须复位
      // isLoadingMore,否则行首守卫会让该会话永久无法再翻页(spinner 卡死)。
      log.warn('loadOlderMessages commit failed', { sessionId, err: String(err) });
      // 但只放**自己那一代**的锁。当前代码里这条 catch 只可能在代际比对**之后**触发
      // (所有 await 都在内层 try 里,fetch reject 被它吞掉、随后照常走比对),所以这道守卫
      // 今天不可达;加上它是为了让"谁重置谁释放、被作废的请求一律不碰锁"这条不变式
      // 不依赖调用顺序 —— 将来若有人在比对之前插入 await,不至于又变成"误放别人的锁"
      // (#676 review greptile)。
      if ((_messagesEpoch.get(sessionId) ?? 0) === epochAtStart) {
        setState(sessionId, (s) => ({ ...s, isLoadingMore: false }));
      }
      return false;
    }
  })();
}

/**
 * 跳转补齐的预算:按**行数**计,并把它当作 render item 数的保守上界。
 *
 * 为什么要有预算:MessageStream 的锚定渲染窗口(visibleRenderItems 的
 * firstVisibleItemKey 分支)是 `slice(startIdx)` —— 从锚点一直切到末尾、没有上界。
 * 补齐把 messages 变长后,跳转到很早的位置就会一次挂载"锚点 → 末尾"的全部 item。
 *
 * 为什么不再按 role / 工具名折算:折算模型必须逐一追平 buildRenderItems 的每种 item
 * 展开规则,而那套规则会持续演化。#676 的 review 连着四轮各挖出一种被低估的展开路径:
 * agent_task 卡(每个 Agent/Task/Workflow 调用 1:1)、按空洞切段后的孤立单行调用、
 * ghost_call 配卡后的独立 ghost_card、TodoWrite / update_plan 的 agent_plan 卡
 * (该卡现已移出流内,计划改钉在 composer 上方的 PinnedPlanPanel;历史结论不变)、
 * 以及结果含媒体时额外产出的 tool_media —— 每次都是"某行额外产生 item",而折算恰恰
 * 假设"多行合成一个 item"。低估预算的方向是危险的那一侧(放进更多实际渲染量),所以
 * 不再猜比例:一行最多产出一个可见 item 的量级,直接按行数当上界。
 *
 * 代价说清楚:工具密集的会话补齐能力因此下降(600 行而不是折算后的两千多行),更早
 * 退回不连续的 around 窗口 —— 那时由渲染层的 HISTORY_GAP_SPLIT_MS 守卫兜底,不会折出
 * 跨空洞的假组或谎报时长。这条取舍的根因仍是锚定窗口没有上界:只要它在,补齐规模就得
 * 受渲染体量牵制。彻底的解法是把锚定窗口做成双向有界 + 配套向下扩窗(与滚到顶时的
 * expandWindow 对称),它要联动改 MessageStream 的 startIdx / windowAtTop /
 * isNearBottom / expandWindow / handleScroll 五处派生,且滚动手感必须实机验证,
 * 故留作独立改动。
 *
 * 600 是 RENDER_WINDOW_INITIAL_ITEMS(80)的 7.5 倍量级:可感知但不冻结。预算对照的是
 * **窗口总行数**(s.messages.length),不是单次跳转的新增量 —— 否则连续几次向更早处跳转
 * 会各自重新起算,把挂载树累积到几千行。
 */
const JUMP_BACKFILL_MAX_ITEMS = 600;
const JUMP_BACKFILL_PAGE_SIZE = 100;

/**
 * 请求次数安全上限,与行预算分开计。
 *
 * 不能只按"页数"计预算:device-link 会话的 messages:list 结果超过 relay 帧上限时,
 * sliceRemoteMessageWindowForChannel 只返回一个很短的前缀并打 remoteRowsTrimmed。
 * 那种分片每次只带回几行,若和整页共用同一个计数器,远程会话会在远未取到 2000 行时
 * 就耗尽预算、退回不连续的 around 窗口(#676 review)。所以体量走
 * JUMP_BACKFILL_MAX_ITEMS,请求次数只作为防死循环的独立兜底。
 */
const JUMP_BACKFILL_MAX_REQUESTS = 80;

/**
 * 补齐结果。每一态对应一套 fallback 处置,合并任意两态都会踩坑:
 *
 * - `covered`    已补齐,窗口连续。游标 / hasMore 归 backfill 维护,fallback 不得回退。
 * - `exhausted`  沿旧游标翻到历史起点仍未命中(目标已被 rewind 软删等)。backfill 自己已
 *                把 hasMoreMessages 置 false,但 fallback 随后**要**把它改回 true —— 它
 *                merge 进来的 around 行可能比旧游标更早,"旧游标之上没有更多"这个结论对
 *                合并后的新边界不成立;钉死 false 会让向上翻页永久停在孤岛上沿。
 * - `busy`       让位给正在飞行的 loadOlderMessages。锁是别人的,fallback **不能**写
 *                isLoadingMore —— 提前释放会让下一次滚动/跳转从同一游标再开一个请求,
 *                正是这把锁要防的游标竞态。
 * - `unavailable` 超页数上限或请求异常。同 `exhausted`:fallback 置 hasMore=true,
 *                因为 merge 进来的 around 行会把窗口上沿推到旧游标之外。
 * - `cancelled`  切片被 rewind / clear / purge 故意重置。调用方**不能**再 merge 之前
 *                抓到的 around 行,否则会把刚被移除的消息(甚至已 purge 的切片)塞回窗口。
 */
type JumpBackfillOutcome = 'covered' | 'exhausted' | 'busy' | 'unavailable' | 'cancelled';

/**
 * 把当前窗口从最新连续向上补齐,直到 `covered` 判定命中目标。
 *
 * 为什么要补:跳转到历史消息如果只把目标附近的窗口 merge 进来,它与已加载的尾部
 * 窗口之间会隔着一段没加载的历史——渲染层看到两段"相邻"item,中间的 user 行(唯一
 * 的 turn 边界)全部缺席,整段被折成一个「已工作 Xs」,用户看到的就是"中间掉了很多
 * 条消息"(实测一条组吞掉 47 小时、40 条 user 消息)。补齐后窗口始终是"某点 → 最新"
 * 的连续区间:没有空洞,向下滚也一定能回到最新。
 *
 * 用现有 `before` 游标向上翻页实现,不需要给 messages:list 加 `after` 方向,
 * 因而不触碰 device-link 隧道的跨端 wire protocol。远程会话经 listMessagesFor
 * 自动走 origin-aware 路由。
 */
async function backfillHistoryUntil(
  sessionId: string,
  /**
   * 要连上的目标行 clientId。
   *
   * 判定"已覆盖"只能看**本次翻页真正取回来的行**里有没有它,不能看合并后的 messages 里
   * 有没有:退回 around 窗口时目标本来就以孤岛形式躺在 messages 里,拿合并后的数组判定,
   * 重试的第一页(哪怕内容完全无关)就会让判定成立、进而把孤岛标记清掉,"中间缺失"于是
   * 永远补不回来(#676 review)。翻页是从最新连续向上的,所以"本页取到目标"等价于
   * "从最新到目标已经连续"。
   */
  targetClientId: string,
  /**
   * 跳转发起时(**around 请求之前**)的 epoch 快照。必须由调用方传入:在这里才取
   * 就会漏掉 around 请求自己那个 await —— 若 /clear、rewind、purge 发生在 around
   * 请求飞行期间,函数内取到的已经是重置后的值,epochChanged() 永远为 false,陈旧的
   * around 行会被当成新代际 merge 回窗口,复活刚被移除的消息。
   */
  epochAtStart: number,
): Promise<{ outcome: JumpBackfillOutcome; ownsPagingLock: boolean }> {
  const epochChanged = () => (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart;
  // ownsPagingLock 随 outcome 一起交回调用方:提交时只有**自己置过锁**的那次才可以清它、
  // 才可以写游标。锁优先的守卫与成员快速通道都在置锁之前返回,它们没有所有权
  // (#676 review codex P1)。
  if (epochChanged()) return { outcome: 'cancelled', ownsPagingLock: false };

  // 锁优先,连"目标已在窗口内"这种零成本情况也不例外(#676 review)。
  //
  // 与 loadOlderMessages 共用 isLoadingMore 这把锁:它已在飞行中时不抢游标。两个流程
  // 并发读写同一个 oldestMessageId,响应乱序会让游标回退、重复拉页并耗尽上限;让位后
  // 退回 around 窗口(窗口可能不连续,由渲染层的空洞守卫兜底)比制造游标错乱更安全。
  // 反向由下面立刻置位 isLoadingMore 挡住后续 loadOlderMessages。
  //
  // 为什么不能先判 covered:covered 会让 commitAroundWindow 去写 oldestMessageId,
  // 那在别人持锁期间同样破坏游标单调性。busy 分支只做权威 merge、不碰任何分页状态,
  // 所以锁被占用时一律 busy —— 返回 busy 而不是 unavailable,是因为锁是别人的,
  // fallback 路径不得代为释放。
  if (getOrCreateState(sessionId).isLoadingMore) return { outcome: 'busy', ownsPagingLock: false };
  // 快速通道只在目标落在**主连续段**里时可信:some(clientId) 是成员判定,不是连续覆盖
  // 判定。窗口里掺过孤岛(补齐失败时 merge 的 around 窗口)时,目标可能正是那座孤岛上的行
  // —— 直接返回 covered 就等于承认"中间缺失"永久修不好。目标在主段内(最新 → 目标的整段
  // 历史已确认连续)才允许零成本短路;落在孤岛上的一律走下面的翻页补齐,让它自愈。
  const stateBeforeFetch = getOrCreateState(sessionId);
  if (
    isInsideMainContiguousRun(
      stateBeforeFetch.messages,
      stateBeforeFetch.historyWindowIslands,
      targetClientId,
    )
  ) {
    // 目标在主连续段内:成员判定就等于覆盖判定,可以零成本短路。
    // 注意 ownsPagingLock=false:这条路一个请求都没发、也没置锁,所以提交时不得清锁、
    // 不得写游标 —— 否则两个 around 响应同时落地时,这一次会把另一次刚拿到的锁清掉、
    // 并覆写它的游标(#676 review codex P1)。
    return { outcome: 'covered', ownsPagingLock: false };
  }

  setState(sessionId, (s) => ({ ...s, isLoadingMore: true }));

  // 页面**累积到本地**,循环结束才发布一次 state。
  //
  // 逐页 setState 的代价:device-link 帧裁剪会把每次响应压到只有几行,于是这个循环可能跑
  // 接近 80 次,每次都发布一个新的 messages 数组 —— 订阅者被通知 80 次、每次都重建一棵
  // 越来越大的消息树,还伴随反复的滚动锚定 churn,整体 O(请求数 × 窗口大小)。跳转期间
  // 用户等的是落点,中间态没有价值(#676 review)。一次性发布还顺带缩小了"半成品窗口被
  // trim / demote 等逻辑观察到"的窗口。
  //
  // 预算对照**窗口总量**(已有窗口 + 本次累积),不是本次跳转的新增量:先前跳转 merge 进来
  // 的行还留在 s.messages 里,只看新增量会让连续几次深跳各加一整份预算。
  const baseWindowSize = getOrCreateState(sessionId).messages.length;
  const collected: Message[] = [];
  const collectedIds = new Set<string>();
  let cursorId: string | null = getOrCreateState(sessionId).oldestMessageId;
  let hasMoreAtEnd = true;

  /**
   * 把累积的页一次性并入窗口。
   *
   * collected 为空时直接 return、**不改任何 state** —— 包括 hasMoreMessages:一页都没取到
   * 时该改成什么值取决于为何结束(触顶 / 异常 / 超预算),只有调用点知道,所以由调用点各自
   * setState(#676 review)。
   */
  const publishCollected = (): void => {
    if (collected.length === 0) return;
    const mapped = mapServerMessages(collected);
    setState(sessionId, (s) => {
      // addOnly:这些页可能是几秒前取到的,期间 live push 可能已经更新过其中某行;
      // 用旧快照 hydrate 会把 live 更新盖回去(见 mergeMessages 的 addOnly 说明)。
      const messages = mergeMessages(mapped, s.messages, { addOnly: true }, 'newest-first');
      return {
        ...s,
        messages,
        historyLoaded: true,
        isFirstMessage: false,
        oldestMessageId: cursorId ?? s.oldestMessageId,
        hasMoreMessages: hasMoreAtEnd,
        isLoadingMore: true,
        // 同 loadOlderMessages:被翻页跨过的孤岛接回主段、移出模型。
        historyWindowIslands: absorbIslandsCrossedByPaging(
          s.historyWindowIslands,
          messages,
          cursorId,
        ),
      };
    });
  };

  try {
    for (
      let request = 0;
      request < JUMP_BACKFILL_MAX_REQUESTS &&
      baseWindowSize + collected.length < JUMP_BACKFILL_MAX_ITEMS;
      request++
    ) {
      // 本次能再取多少行:预算按**窗口总量**算,而每页最多带回 PAGE_SIZE 行。只在循环条件里
      // 判"还没到上限"的话,最后一次请求可以把窗口顶出上限近一整页(#676 review copilot),
      // 所以把 limit 夹到剩余额度上,让上限真正是上限。
      const remainingBudget = JUMP_BACKFILL_MAX_ITEMS - (baseWindowSize + collected.length);
      const pageLimit = Math.min(JUMP_BACKFILL_PAGE_SIZE, remainingBudget);
      // 首页(窗口为空)不带游标 —— messages:list 默认返回最新一页。
      const opts: { limit: number; before?: string } = { limit: pageLimit };
      if (cursorId) opts.before = cursorId;

      const rows = await listMessagesFor(sessionId, opts);
      // 代际比对:追页期间 rewind / clear / purge 重置了切片 → 本次跳转整体作废,
      // 累积的页一并丢弃(它们属于旧代际)。
      if (epochChanged()) return { outcome: 'cancelled', ownsPagingLock: true };
      if (rows.length === 0) {
        hasMoreAtEnd = false;
        publishCollected();
        setState(sessionId, (s) => ({ ...s, hasMoreMessages: false }));
        return { outcome: 'exhausted', ownsPagingLock: true };
      }

      // 跨页按 clientId 去重:游标异常(如远端排序不稳)返回重叠页时,不去重会灌多份。
      for (const row of rows) {
        if (collectedIds.has(row.clientId)) continue;
        collectedIds.add(row.clientId);
        collected.push(row);
      }
      const oldestRow = oldestMessageRow(rows, 'newest-first');
      // 游标必须真的往更早处推进。远端排序 / 游标异常(before 没被正确消费、重复返回同一页)
      // 时,不检测就会打满 80 个请求而 collected 几乎不增长(#676 review copilot)。
      if (!oldestRow || oldestRow.id === opts.before) {
        publishCollected();
        return { outcome: 'unavailable', ownsPagingLock: true };
      }
      cursorId = oldestRow.id;
      // 满页判定要对照**本次实际请求的 limit**:预算收尾时 limit 被夹小了,拿 PAGE_SIZE 去比
      // 会把一页满页误判成"历史到底了"、错误地把 hasMoreMessages 关掉。
      hasMoreAtEnd = serverMessagePageHasMore(rows, pageLimit);

      // 只认"本页真的取到了目标" —— 窗口里有它可能只是先前 fallback 留下的孤岛。
      if (rows.some((row) => row.clientId === targetClientId)) {
        publishCollected();
        return { outcome: 'covered', ownsPagingLock: true };
      }
      // 已翻到历史起点仍没命中:目标不在本会话可见历史里(例如被 rewind 软删)。
      if (!hasMoreAtEnd) {
        publishCollected();
        return { outcome: 'exhausted', ownsPagingLock: true };
      }
    }
    // 触到窗口预算或请求上限:上方还有历史,hasMore 保持 true 让用户继续向上翻。
    publishCollected();
    return { outcome: 'unavailable', ownsPagingLock: true };
  } catch (err) {
    log.warn('backfillHistoryUntil failed', { sessionId, err: String(err) });
    // 半程失败:已拉到的页照常提交(与 loadOlderMessages 同口径,游标推进、内容不丢)。
    // 但请求 reject 也可能发生在切片被重置之后(典型:远程会话在 /clear 期间断链),
    // 那种情况不能当成"可重试的失败"交回调用方 —— 它会 merge 陈旧的 around 行、把重置
    // 刚移除的消息复活,purge 后还会把已删的切片重新 materialize 出来(#676 review)。
    // 注意 cancelled 也要报"持有过锁":重置路径会自己清锁,但若它先于本次置锁发生过…
    // 实际上 epoch 变了就一律由重置路径收口,调用方不会提交,ownsPagingLock 不被使用。
    if (epochChanged()) return { outcome: 'cancelled', ownsPagingLock: true };
    publishCollected();
    return { outcome: 'unavailable', ownsPagingLock: true };
  }
  // 注意:这里**不释放**分页锁 —— 它一路持有到调用方的 commitAroundWindow(见那里的
  // isLoadingMore 处置)。
  //
  // 原先在 finally 里释放,于是"backfill 返回"与"调用方提交"之间多出一个 microtask 空档:
  // 另一次跳转(隧道响应的 continuation 尤其容易排在这里)可以在空档里抢到锁,随后旧那次的
  // exhausted / unavailable 提交又把 isLoadingMore 清掉 —— 新持有者的游标就暴露给并发分页了
  // (#676 review codex P1)。改为持有到提交:backfill 返回后到 commitAroundWindow 之间全是
  // 同步代码,没有可插入的空档。
  //
  // 被作废(cancelled)那条路不释放:epoch 已变说明重置路径接管了,而重置路径自己会清锁 ——
  // 被作废的请求不该代劳(它分辨不出锁属于哪一代)。
}

/**
 * 跳转入口的收尾:把 around 行 merge 进窗口,并按补齐结果决定游标 / 锁怎么落。
 * 两个入口(按 message id / 按 clientId)共用,避免五态处置在两处漂移。
 *
 * around 行是权威内容,除 `cancelled` 外每条路径都要 merge —— 重复跳转同一条消息
 * 时靠它把本地旧内容 hydrate 成最新(典型:tool_result 由 verbose 收敛成权威短内容)。
 */
/**
 * around 快照能否 hydrate 跳转目标那一行 —— 只有"跳转期间它没被动过"才可以。
 *
 * 目标行的 hydrate 是 around 提交的目的(重复跳转把本地 verbose 的 tool_result 收敛成权威
 * 内容),但 around 是在补齐循环**之前**取的:若这期间 local-db:messages:created 把目标行更新
 * 过,拿旧快照 hydrate 就会把更新的内容 / 元数据盖回去(#676 review codex P1)。
 *
 * 判据用**对象引用**:store 里的 ChatMessage 是不可变的,只有内容真的变了才会被换成新对象
 * (mergeMessages / hydratePersistedMessage 都有 shallowEqual 短路)。引用没变 ⇒ 没被动过。
 * 这样不需要给每条消息加修订号(messages 表没有 updatedAt)。
 *
 * 跳转前窗口里本来就没有这一行(before === undefined)时照常放行:那一行是被 merge **新增**
 * 进来的,不存在"盖掉更新"的问题。
 */
function hydrateTargetIfUntouched(
  sessionId: string,
  targetClientId: string | null,
  before: ChatMessage | undefined,
): string | null {
  if (!targetClientId) return null;
  const now = getOrCreateState(sessionId).messages.find(
    (message) => message.clientId === targetClientId,
  );
  // 一条判据同时覆盖两种情形:
  //  - 跳转前就有这一行:引用没变 ⇒ 期间没被 live push 动过 → 可以 hydrate;
  //  - 跳转前没有这一行(before === undefined):现在仍然没有才放行。若期间被 push 补进来了,
  //    那份内容比 around 快照**更新**,拿旧快照 hydrate 就是回退(#676 review codex P1)。
  return now === before ? targetClientId : null;
}

function commitAroundWindow(
  sessionId: string,
  rows: Message[],
  mapped: ChatMessage[],
  outcome: JumpBackfillOutcome,
  /**
   * 本次跳转是否**自己置过**分页锁(backfillHistoryUntil 一路持有到这里)。
   *
   * 不持有时(锁被 loadOlderMessages 占着 → busy;或成员快速通道零成本短路 → covered)
   * 一律只做权威 merge:游标 / hasMore / isLoadingMore 全都不碰。碰了就是改别人的分页状态
   * —— 清掉别人刚拿到的锁、或把游标覆写成"更新的值"破坏单调性(#676 review codex P1)。
   */
  ownsPagingLock: boolean,
  /**
   * 本次跳转的目标 clientId —— around 快照只被允许 hydrate 这一行。
   *
   * around 是在整个补齐循环**之前**取的,隧道下可能已经陈旧好几秒;期间 live push 可能已经把
   * 窗口里某行更新过。默认 hydrate 是 persisted 赢,于是陈旧的 around 快照会把更新的内容 /
   * 元数据盖回去(#676 review codex P1)。
   *
   * 但对**目标那一行**,hydrate 恰恰是这次提交的目的:重复跳转同一条消息时靠它把本地
   * verbose 的 tool_result 收敛成权威内容(既有回归 makerChatStoreAroundClientId 守着)。
   * 所以只给目标开口子,其余一律只补缺行。
   */
  hydrateClientId: string | null,
): void {
  setState(sessionId, (s) => {
    const messages = mergeMessages(
      mapped,
      s.messages,
      {
        addOnly: true,
        ...(hydrateClientId ? { addOnlyExcept: new Set([hydrateClientId]) } : {}),
      },
      'oldest-first',
    );
    if (!ownsPagingLock) {
      // busy 意味着补齐**根本没跑**(让位给正在飞行的分页),这次 merge 进来的 around 行与
      // 尾部窗口之间可能隔着没加载的历史 → 交给 updateIslandsAfterAroundMerge 按"around 块
      // 与窗口里既有行是否重叠"决定记孤岛、并入既有孤岛还是并入主段:一行没加进(addedRows
      // 等价于 messages 没变)时窗口形状没动,孤岛集合原样返回 —— 绝不凭空记一座
      // (#676 review codex P1 的 busy 零新增用例)。
      //
      // covered 且不持锁 = 成员快速通道:它成立的前提就是"目标在主连续段里",
      // 所以 radius 内的邻居与目标同处连续区间,不产生孤岛,孤岛集合不动。
      if (outcome === 'covered') {
        return messages === s.messages ? s : { ...s, messages };
      }
      const nextIslands = updateIslandsAfterAroundMerge(
        s.historyWindowIslands,
        s.messages,
        messages,
        rows,
      );
      if (messages === s.messages && nextIslands === s.historyWindowIslands) return s;
      return { ...s, messages, historyWindowIslands: nextIslands };
    }
    // 已补齐:hasMore 归 backfill 维护,不能被 around 窗口的边界回退。
    // 但游标要取两侧更早的那个:radius 决定的 around 窗口可能含比"命中那一页的
    // oldestMessageId"更早的行(目标落在该页靠旧的一侧时),只 merge 不推进游标会让
    // 下一次向上翻页重复已加载区间、连翻几次都看不到新内容(#676 review)。
    // oldestServerMessageIdForWindow 本身就是"取更早者"的语义。
    if (outcome === 'covered') {
      return {
        ...s,
        messages,
        // 锁由本次提交释放(backfill 一路持有到这里,见那里的说明)。
        isLoadingMore: false,
        // 与其它 outcome 同口径:跳转成功也意味着历史已经加载过、不再是空会话。
        // 漏掉会让依赖这两个标志的 UI / 副作用判定在"只经跳转建立窗口"的路径上不一致
        // (#676 review copilot)。
        historyLoaded: true,
        isFirstMessage: false,
        // 注意这里**不动**孤岛集合:absorbIslandsCrossedByPaging 已按"本次翻页真的跨过"
        // 逐座收口(目标所在的孤岛被接回主段时自然消失)。补齐到达目标只证明
        // "尾部 → 本次目标"连续,不证明更早的孤岛都被跨过:先前一次失败的深跳留下孤岛 A,
        // 之后跳一个更近的目标 B 并补齐成功,B↔A 之间的洞和 A 自己的行都还在。清掉
        // 模型会让之后跳回 A 走成员快速通道、永不修复(#676 review 给的两孤岛序列)。
        oldestMessageId: oldestServerMessageIdForWindow(
          rows,
          s.messages,
          s.oldestMessageId,
          'oldest-first',
        ),
      };
    }
    // mergeMessages 只增不减 → "长度没变"等价于"这次 merge 没引入任何新行"。
    const addedRows = messages.length !== s.messages.length;
    return {
      ...s,
      messages,
      historyLoaded: true,
      isFirstMessage: false,
      // 退回 around 窗口 = 窗口里多了一座孤岛(或并入既有孤岛;around 块与主段重叠时
      // 则是主段向更老延伸,不产生新孤岛 —— 见 updateIslandsAfterAroundMerge)。
      // 一行都没加进来时窗口形状没变,孤岛集合保持原值。
      historyWindowIslands: updateIslandsAfterAroundMerge(
        s.historyWindowIslands,
        s.messages,
        messages,
        rows,
      ),
      // 游标:已有连续窗口时**留在它的边缘**,不跟着孤岛前移(#676 review)。
      //
      // 退回 around 窗口时,缺失的区间比那座孤岛更新。若把 oldestMessageId 推到孤岛上,
      // 之后正常的向上翻页只会取比孤岛更老的行 —— 缺失区间再也拉不回来,而重试也救不了
      // (窗口已经吃满预算,补齐一个请求都不会发)。保留在连续段最老处,向上翻页就会
      // 一页页填补连续段与孤岛之间的空档。
      //
      // 但窗口还没有游标时(会话首次打开就直接跳转,尾部窗口尚未建立)必须用 around 窗口的
      // 边界播种,否则游标为 null 会让下一次翻页从最新重新开始、把跳转位置顶掉 ——
      // 既有回归「hands the cursor back to the latest page when initial history resolves after
      // a jump」与「keeps search result windows in chronological order across jumps」守着这条。
      oldestMessageId:
        s.oldestMessageId ?? oldestServerMessageIdForWindow(rows, s.messages, null, 'oldest-first'),
      // hasMoreMessages:**merge 真的加进了行**时置 true,否则保持原值。
      //
      // 置 true 的理由:那些新行比旧游标更早(否则早就 covered 了),窗口最老边界因此前移,
      // "从旧游标往上没有更多"这个结论对新边界不成立,而 around 行之上是否还有历史是未知的。
      // 锁成 false 会让用户再也翻不动这段历史(makerChatStoreActiveView 的 loadOlder 系列
      // 8 个用例覆盖这个语义)。
      //
      // 但一行都没加进来时,窗口边界没动,旧结论仍然成立:此时若把已经确证为 false 的
      // hasMoreMessages 翻回 true,已经完整翻到历史起点的会话会重新亮起"还有更多历史",
      // 每次窗口内搜索都会把它重新亮一次(#676 review codex P1)。
      hasMoreMessages: addedRows ? true : s.hasMoreMessages,
      // 锁由本次提交释放。
      isLoadingMore: false,
    };
  });
}

async function loadAroundMessage(
  sessionId: string,
  messageId: string,
  opts?: { radius?: number },
): Promise<ChatMessage | null> {
  // epoch 必须在 around 请求**之前**快照:这个 await 本身也是竞态窗口,若
  // /clear、rewind、purge 发生在它飞行期间,之后再取就已经是重置后的值,陈旧的
  // around 行会被当成新代际 merge 回窗口。
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  // 按来源路由:远程会话经隧道 local-db:messages:around(直连本机会查控制端空库,跳转必失败)。
  const view = getRemoteHistoryView(sessionId);
  const rows = await aroundMessagesFor(sessionId, messageId, view?.getSnapshot().ready ? { radius: 0 } : opts);
  if (view?.getSnapshot().ready) {
    const target = rows.find((row) => row.id === messageId);
    try {
      return target ? await view.locate(target.clientId, target.createdAt) : null;
    } catch (error) {
      if (!isHistoryViewUnavailable(error)) throw error;
      if (getRemoteHistoryView(sessionId) !== view || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;
      releaseRemoteHistoryView(sessionId, view);
      return loadAroundMessage(sessionId, messageId, opts);
    }
  }
  if (rows.length === 0) return null;

  const mapped = mapServerMessages(rows);
  const targetRow = rows.find((row) => row.id === messageId) ?? null;
  const targetClientId = targetRow?.clientId ?? null;
  // 补齐可能跑好几秒;先记下目标行**当前的对象引用**,提交时据此判断它有没有被 live push 动过
  // (见 hydrateTargetIfUntouched)。
  const targetRowBeforeBackfill = targetClientId
    ? getOrCreateState(sessionId).messages.find((message) => message.clientId === targetClientId)
    : undefined;

  // 优先把窗口从最新连续补齐到目标,不留历史空洞(见 backfillHistoryUntil)。
  // 补不到(超上限 / 翻完 / 让位并发分页)则退回 around 窗口 merge:此时窗口仍不
  // 连续,由渲染层的 HISTORY_GAP_SPLIT_MS 守卫兜底,不至于把两段折成一个工作组。
  const { outcome, ownsPagingLock } = targetClientId
    ? await backfillHistoryUntil(sessionId, targetClientId, epochAtStart)
    : {
        outcome: ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart
          ? 'cancelled'
          : 'unavailable') as JumpBackfillOutcome,
        // 没有 targetClientId 时根本没调 backfill,也就没有锁。
        ownsPagingLock: false,
      };

  // 切片在跳转期间被 rewind / clear / purge 重置:整个跳转作废。绝不能再 merge
  // 之前抓到的 around 行,那会把刚被移除的消息重新塞回窗口。
  //
  // outcome 只反映 backfill **返回那一刻**的代际。它 return 之后、本函数从 await 恢复
  // 之前还有一个 microtask 间隙:重置的延续可能正好插在这里,于是 backfill 用旧代际算出
  // 的 covered / exhausted 仍是"有效"的,而切片已经清空。所以 merge 前再校验一次
  // (#676 review)。
  //
  // exhausted **不**在作废条件里:它仍会走下面的 around merge,让跳转能定位到目标。这是一个
  // 已知取舍 —— exhausted 意味着一路翻到历史起点都没见到目标,而 around 与 list 两个
  // handler 的可见性过滤同口径(都过滤 rewind_at 与 clearedAt),所以这种矛盾态只能是两次
  // 查询之间目标被别处删除 / rewound,此时 around 快照已陈旧。把它一并作废在正确性上更
  // 干净,但会反转十几处既有测试的 mock 前提(它们用 around 播种窗口而 list 默认返回空页),
  // 故留作独立改动;陈旧行的生命周期止于会话重建(reload / clear / demote / trim),
  // 不持久化、不跨会话(#676 review)。
  if (outcome === 'cancelled' || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;

  commitAroundWindow(
    sessionId,
    rows,
    mapped,
    outcome,
    ownsPagingLock,
    hydrateTargetIfUntouched(sessionId, targetClientId, targetRowBeforeBackfill),
  );

  if (!targetClientId) return null;
  return (
    getOrCreateState(sessionId).messages.find((message) => message.clientId === targetClientId) ??
    null
  );
}

async function loadAroundMessageClientId(
  sessionId: string,
  clientId: string,
  opts?: { radius?: number },
): Promise<ChatMessage | null> {
  // 同 loadAroundMessage:epoch 在 around 请求之前快照,覆盖该请求自身的竞态窗口。
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const view = getRemoteHistoryView(sessionId);
  const rows = await aroundMessagesByClientIdFor(sessionId, clientId, view?.getSnapshot().ready ? { radius: 0 } : opts);
  if (view?.getSnapshot().ready) {
    const target = rows.find((row) => row.clientId === clientId);
    try {
      return target ? await view.locate(clientId, target.createdAt) : null;
    } catch (error) {
      if (!isHistoryViewUnavailable(error)) throw error;
      if (getRemoteHistoryView(sessionId) !== view || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;
      releaseRemoteHistoryView(sessionId, view);
      return loadAroundMessageClientId(sessionId, clientId, opts);
    }
  }
  if (rows.length === 0) return null;

  const mapped = mapServerMessages(rows);

  // 同 loadAroundMessage:先连续补齐,避免跳转窗口与尾部窗口之间留下历史空洞。
  // 同 loadAroundMessage:补齐之前记下目标行的对象引用,提交时判断它有没有被 live push 动过。
  const targetRowBeforeBackfill = getOrCreateState(sessionId).messages.find(
    (message) => message.clientId === clientId,
  );

  const { outcome, ownsPagingLock } = await backfillHistoryUntil(sessionId, clientId, epochAtStart);

  // 切片被重置 → 跳转作废,不 merge 旧的 around 行。merge 前再校验一次 epoch:outcome
  // 只反映 backfill 返回那一刻的代际,它 return 之后到这里恢复之间还有一个 microtask
  // 间隙(见 loadAroundMessage 同款注释)。
  //
  // exhausted 不作废,取舍见 loadAroundMessage 的同款注释。
  if (outcome === 'cancelled' || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;

  commitAroundWindow(
    sessionId,
    rows,
    mapped,
    outcome,
    ownsPagingLock,
    hydrateTargetIfUntouched(sessionId, clientId, targetRowBeforeBackfill),
  );

  return (
    getOrCreateState(sessionId).messages.find((message) => message.clientId === clientId) ?? null
  );
}

function buildQueuedMessage(
  sessionId: string,
  text: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  files?: AttachedFile[],
  mentions?: MentionedResource[],
  opts?: {
    vendorOptions?: Record<string, unknown>;
    /** chat-text-quote:text 开头 blockquote 为引用功能拼接产出(渲染判据)。 */
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    authRetryPersistOnProjectionError?: {
      data: Record<string, unknown> | null;
      agentMeta: Record<string, unknown> | null;
    };
    /** 订阅槽①:透传一次性跳过意识拦截钩标记(预留;v1 无强制发送 UI,无调用点置位)。 */
    bypassGhostHooks?: boolean;
    replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
  },
  identity?: { clientId: string; createdAt: string },
): QueuedMessage {
  const clientId = identity?.clientId ?? crypto.randomUUID();
  const attachmentPayload = buildUserMessageAttachmentPayload(files);
  const { serializedFiles, imageAttachments, fileAttachments, persistImageRefs, persistFileRefs } =
    attachmentPayload;
  const { sessionRefs, sessionRefDevices } = extractSessionReferenceState(
    text,
    undefined,
    undefined,
    opts?.agentReferences,
  );
  const createOpts = buildCreateOptsForCurrentSession(
    sessionId,
    model,
    effort,
    permissionMode,
    workingDir,
    opts,
  );

  const chatMessage: ChatMessage & { role: 'user' } = {
    clientId,
    role: 'user',
    content: text,
    isStreaming: false,
    createdAt: identity?.createdAt ?? new Date().toISOString(),
    ...(opts?.quotesEncoded === true && { quotesEncoded: true }),
    ...(opts?.agentReferences?.length && { agentReferences: opts.agentReferences }),
    ...(opts?.pastedTextRanges?.length && { pastedTextRanges: opts.pastedTextRanges }),
    ...(opts?.slashCommandRanges !== undefined && {
      slashCommandRanges: opts.slashCommandRanges,
    }),
    ...(opts?.replyQuote && { replyQuote: opts.replyQuote }),
    ...(imageAttachments && imageAttachments.length > 0 && { images: imageAttachments }),
    ...(fileAttachments && fileAttachments.length > 0 && { files: fileAttachments }),
    ...(files && files.length > 0 && { retryFiles: files }),
    ...(mentions && mentions.length > 0 && { retryMentions: mentions }),
  };

  // agent-meta: 提前算好持久化 content，避免 main 落库时再做转换。
  // image-local-cache: 只把 ImageRef 形态（含 url）的图片塞进持久化 JSON；
  // F6 fallback (base64) 留在内存里，不进 storage（spec F6 验收条件）。
  // file-persist: fileAttachments 已经是 {name, path} 形态，与 FileRef 完全一致，
  // 一并塞进持久化 JSON，重启后 mapServerMessages 能把 chip 复原。
  const persistedContent = stringifyUserContent(
    text,
    persistImageRefs,
    persistFileRefs,
    opts?.quotesEncoded === true,
    opts?.pastedTextRanges,
    opts?.slashCommandRanges,
    [],
    opts?.agentReferences,
    opts?.replyQuote,
  );

  return {
    clientId,
    text,
    persistedContent,
    model,
    effort,
    permissionMode,
    workingDir,
    vendorOptions: opts?.vendorOptions,
    files: serializedFiles,
    mentions,
    ...(sessionRefs.length > 0 ? { sessionRefs } : {}),
    ...(sessionRefDevices ? { sessionRefDevices } : {}),
    agentReferences: opts?.agentReferences,
    chatMessage,
    createOpts,
    userName: currentUserName,
    ...(opts?.bypassGhostHooks ? { bypassGhostHooks: true } : {}),
  };
}

/** 返回物化结果是否已交给 outbox(记录已被清除 / 撤销时为 false)。 */
function completeRemoteOptimisticMaterialization(
  sessionId: string,
  clientId: string,
  buildMaterializedQueued: () => QueuedMessage,
): boolean {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (
    !record ||
    !record.materializationPending ||
    !isRemoteOptimisticSendRegistered(sessionId, record)
  ) {
    return false;
  }

  const previousQueued = record.queued;
  const queued = buildMaterializedQueued();
  // createOpts / userName 属于点击时快照。附件烧录期间设置或登录态可能变化，
  // 不能让迟到物化把这条消息悄悄改成新的发送配置。
  queued.createOpts = previousQueued.createOpts;
  if (previousQueued.userName === undefined) delete queued.userName;
  else queued.userName = previousQueued.userName;

  record.queued = queued;
  record.materializationPending = false;
  record.phase = 'preflight';
  record.attachmentUrls = [
    ...new Set([...record.attachmentUrls, ...collectRemoteOptimisticAttachmentUrls(queued.files)]),
  ];
  syncRemoteOptimisticAttachmentUrls();

  setState(sessionId, (state) => {
    let changed = false;
    const pendingQueue = state.pendingQueue.map((item) => {
      if (item.clientId !== clientId || item.isPendingEnqueue !== true) return item;
      changed = true;
      return { ...queued, isPendingEnqueue: true, remoteDelivery: item.remoteDelivery };
    });
    const messages = state.messages.map((message) => {
      if (message.clientId !== clientId || message.isPendingPersist !== true) return message;
      changed = true;
      return { ...queued.chatMessage, isPendingPersist: true,
        ...(message.localSendPrecedingClientIds ? { localSendPrecedingClientIds: message.localSendPrecedingClientIds } : {}) };
    });
    return changed ? { ...state, pendingQueue, messages } : state;
  });
  const onMaterializationReady = record.onMaterializationReady;
  delete record.onMaterializationReady;
  onMaterializationReady?.(queued);
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
  return true;
}

function extractSessionReferenceState(
  text: string,
  previous?: readonly AgentInputSessionRef[],
  previousDevices?: Readonly<Record<string, string>>,
  agentReferences?: readonly AgentInputReference[],
): {
  sessionRefs: NonNullable<AgentInputQueuedMessage['sessionRefs']>;
  sessionRefDevices?: Record<string, string>;
} {
  // 粘滞版归属解析(与 learn/goal/makerTransport 链路对齐):relay 瞬时重连
  // 会 clear sessionId→deviceId 注册表,裸查表在这个窗口把远程会话错判成
  // 本地 → 引用解析落到控制端空本地库,内容注入失败。
  // 普通会话链接只传 sessionId（由模型按需读历史），已内联的消息芯片也已在正文携带原文；
  // 仅对未内联的原始 `?message=` 锚点保留 side-channel 引用并受 8 条协议上限约束。
  // 已知来源电脑通过 `sessionRefDevices` 保留，供投影层补齐 `deviceId::sessionId` / `?device=`。
  const allRefs = reconcileSessionRefsForText(
    text,
    previous,
    (id) => getStickySessionDeviceId(id) ?? previousDevices?.[id],
  );
  return {
    sessionRefs: selectSessionRefsForHydration(
      allRefs,
      collectInlineMessageReferenceKeys(agentReferences),
    ),
    sessionRefDevices: extractSessionRefDevices(allRefs.filter((ref) => !ref.messageClientId)),
  };
}

export function buildCreateOptsForCurrentSession(
  sessionId: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  opts?: { vendorOptions?: Record<string, unknown> },
): AgentInputCreateOpts {
  const current = getOrCreateState(sessionId);
  const deviceLinkRemote = isRemoteSessionSticky(sessionId);
  const intent = builtinAgentSwitchIntent(current.agentSwitchIntent);
  return {
    agentKind: current.agentKind,
    workingDir,
    model,
    effort,
    permissionMode,
    fastMode: current.fastMode,
    planMode: current.planModeEnabled,
    displayReasoning: 'summarized',
    userPrompt: getUserPrompt(),
    // device-link routes to the target desktop, so omit the controller setting.
    // SSH remote follows the controller's global setting like local sessions:
    // memory lives on this machine, scoped per hostId+remote path
    // (maker-core buildMemoryScopeKey), and reaches the remote agent via the
    // host HTTP MCP bridge.
    ...(deviceLinkRemote ? {} : { makerMemoryEnabled: getMakerMemoryEnabled() }),
    ...(current.remoteHostId ? { remoteHostId: current.remoteHostId } : {}),
    ...(opts?.vendorOptions ? { vendorOptions: opts.vendorOptions } : {}),
    ...(current.sdkSessionId ? { resumeSessionId: current.sdkSessionId } : {}),
    // Same-engine credential previews and plugin-engine intents keep the committed source in the send snapshot.
    ...(intent && !isSameEngineNonPiModelIntent(intent, current.agentKind)
      ? { providerId: intent.providerId }
      : current.sessionProviderId !== undefined
        ? { providerId: current.sessionProviderId }
        : {}),
  };
}

/**
 * 同一任务连续打字只需偶尔提醒一次；任务所在电脑会在提醒时顺延预热进程的空闲回收。
 * 换了模型、深度、权限、引擎或目录时任务所在电脑可能已关掉旧进程，下一次输入立即重新提醒。
 */
const PREWARM_REQUEST_INTERVAL_MS = 30_000;
const lastPrewarmRequest = new Map<string, { at: number; settings: string }>();

function prewarmSettingsKey(createOpts: AgentInputCreateOpts): string {
  return JSON.stringify([
    createOpts.agentKind,
    createOpts.workingDir,
    createOpts.model,
    createOpts.providerId ?? null,
    createOpts.effort,
    createOpts.permissionMode,
    createOpts.fastMode ?? null,
    createOpts.planMode ?? null,
  ]);
}

/**
 * 输入框开始输入（打字、粘贴、开始语音输入）：请任务所在电脑（本机或被控电脑）提前启动 Agent。只在任务空闲、
 * 没有排队或在途发送时请求；createOpts 与下一次发送构造的相同，执行字段由任务所在
 * 电脑按数据库校正。尽力而为，结果不影响发送。
 */
function prewarmSession(
  sessionId: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
): void {
  if (!sessionId || !workingDir) return;
  const current = getOrCreateState(sessionId);
  if (
    current.agentStatus.isRunning ||
    current.isStreaming ||
    current.pendingQueue.length > 0 ||
    current.agentSwitchIntent ||
    remoteOptimisticSendRecords(sessionId)?.size
  ) {
    return;
  }
  const createOpts = buildCreateOptsForCurrentSession(
    sessionId,
    model,
    effort,
    permissionMode,
    workingDir,
  );
  const settings = prewarmSettingsKey(createOpts);
  const now = Date.now();
  const last = lastPrewarmRequest.get(sessionId);
  if (last && last.settings === settings && now - last.at < PREWARM_REQUEST_INTERVAL_MS) return;
  lastPrewarmRequest.set(sessionId, { at: now, settings });
  void prewarmSessionFor(sessionId, createOpts).catch(() => undefined);
}

function touchSessionUserSend(sessionId: string, workingDir: string, wasFirst: boolean, clientId: string): void {
  const sendAt = new Date();
  const userSendAtIso = sendAt.toISOString();
  // 真人发送保留旧时间字段的乐观投影；换手时间由 main 的 sessions:patched 下发。
  emitPatch(
    sessionId,
    wasFirst
      ? { workingDir, userSendAt: userSendAtIso, updatedAt: userSendAtIso }
      : { userSendAt: userSendAtIso, updatedAt: userSendAtIso },
  );
  // 侧栏优先级在真实 isRunning 之前先把刚发送的任务当成 running,避免先沉底再跳顶。
  markSessionStarting(sessionId, clientId);
}

/**
 * Pure visual toggle for queues longer than the inline display limit. It never
 * gates drain; queue dispatch is controlled only by queuePaused and interaction
 * locks.
 */
function setQueueExpanded(sessionId: string, expanded: boolean): void {
  if (!sessionId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.setExpanded(sessionId, expanded, boundaryOpts)
      : input.setExpanded(sessionId, expanded),
  ).catch((err) => log.warn('setQueueExpanded failed:', err));
}

function resumeQueue(sessionId: string): void {
  if (!sessionId) return;
  // #2194 (Codex review P2): 暂停队列的「继续」是本端点击意图——恢复后 drain
  // 派发的队首项落库时会作为新尾部 user 行出现，不登记则门控误判为外部注入，
  // 续跑在屏幕外开始（队列可能来自上一次 renderer 生命周期或外部入口）。
  // 点击时刻快照队首。main 的 resume 在返回 projection 前就会 emit 并
  // scheduleDrain，快的恢复队列上队首行可能抢在回执回调前落库、被基线化为
  // 外部（Codex review P2）：点击意图在点击时刻已确定，先登记，回执确认未
  // 生效（仍 paused / 队首已不在队列）或 IPC 失败再回滚（会话已 purge 时
  // 回滚为 no-op，不会复活条目）。
  const preResumeState = sessions.get(sessionId);
  const preResumeHeadClientId =
    preResumeState && isQueueEffectivelyPaused(preResumeState)
      ? (preResumeState.pendingQueue[0]?.clientId ?? null)
      : null;
  if (preResumeHeadClientId) {
    markLocalSentUserMessage(sessionId, preResumeHeadClientId);
  }
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runAgentDispatchProjectionOperation(sessionId, (input) =>
    input.resume(sessionId, { ...boundaryOpts, resumeExecution: true }),
  )
    .then(({ projection }) => {
      if (
        preResumeHeadClientId &&
        !(
          sessions.has(sessionId) &&
          !isQueueEffectivelyPaused(projection) &&
          projection.pendingQueue.some((item) => item.clientId === preResumeHeadClientId)
        )
      ) {
        unmarkLocalSentUserMessage(sessionId, preResumeHeadClientId);
      }
    })
    .catch((err) => {
      if (preResumeHeadClientId) {
        unmarkLocalSentUserMessage(sessionId, preResumeHeadClientId);
      }
      log.warn('resumeQueue failed:', err);
    });
}

function setQueueInteractionLock(sessionId: string, lockId: string, locked: boolean): void {
  if (!sessionId || !lockId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.setInteractionLock(sessionId, lockId, locked, boundaryOpts)
      : input.setInteractionLock(sessionId, lockId, locked),
  ).catch((err) => log.warn('setQueueInteractionLock failed:', err));
}

function setQueueEditLock(sessionId: string, clientId: string, locked: boolean): void {
  if (!sessionId || !clientId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.setEditLock(sessionId, clientId, locked, boundaryOpts)
      : input.setEditLock(sessionId, clientId, locked),
  ).catch((err) => log.warn('setQueueEditLock failed:', err));
}

/**
 * 设置/清除队列停点。clientId = 挂起那一条(它及之后不再自动派发),null = 恢复。
 * 与其它队列编辑同口径:只靠 main 回填的 projection,本地不预改队列。
 */
function setQueueHold(sessionId: string, clientId: string | null): void {
  if (!sessionId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.setHold(sessionId, clientId, boundaryOpts)
      : input.setHold(sessionId, clientId),
  ).catch((err) => log.warn('setQueueHold failed:', err));
}

function moveQueueItem(sessionId: string, clientId: string, targetIndex: number): void {
  if (!sessionId || !clientId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.move(sessionId, clientId, targetIndex, boundaryOpts)
      : input.move(sessionId, clientId, targetIndex),
  ).catch((err) => log.warn('moveQueueItem failed:', err));
}

/**
 * F-QUEUE-DEFER: Remove a single un-dispatched queued message by clientId.
 * Used by the ✕ button on each row of `PendingQueuePanel`. Safe to call any
 * time — if the entry has already been dispatched (no longer in queue) this
 * is a no-op. Does NOT touch `messages[]` because the entry never had a
 * bubble (per F-QUEUE-DEFER bubble lifecycle).
 */
function removeFromQueue(sessionId: string, clientId: string): void {
  if (!sessionId || !clientId) return;
  markRemoteOptimisticLocallyRemoved(sessionId, clientId);
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.remove(sessionId, clientId, boundaryOpts)
      : input.remove(sessionId, clientId),
  )
    .then(() => clearRemoteOptimisticSend(sessionId, clientId))
    .catch((err) => {
      unmarkRemoteOptimisticLocallyRemoved(sessionId, clientId);
      log.warn('removeFromQueue failed:', err);
    });
}

async function mutateUnsentInput(sessionId: string, unsentInput: UnsentInputMutation): Promise<void> {
  await runInputProjectionOperation(sessionId, input => input.remove(sessionId, null, {
    ...getRemoteInputClearBoundaryOpts(sessionId),
    unsentInput,
  }));
}

/**
 * F-QUEUE-DEFER: 编辑一条已入队但尚未派发的消息文本。仅替换 text/persistedContent/
 * chatMessage.content，附件、@mention、model、effort、permissionMode、workingDir
 * 全部沿用入队时的 snapshot —— 用户在编辑期间改了模型/权限模式不会回灌到这条历史
 * 队列项。空字符串 / 与原值相同 / clientId 找不到 → no-op（删除走 removeFromQueue）。
 * persistedContent 解析失败时降级为纯文本写回，避免落库时丢字段。
 */
function updateQueueItem(sessionId: string, clientId: string, newText: string): void {
  if (!sessionId || !clientId) return;
  const trimmed = newText.trim();
  if (!trimmed) return;
  const queued = getOrCreateState(sessionId).pendingQueue.find((q) => q.clientId === clientId);
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const refs = extractSessionReferenceState(newText, queued?.sessionRefs, queued?.sessionRefDevices);
  const editOpts = refs.sessionRefDevices ? { ...boundaryOpts, sessionRefDevices: refs.sessionRefDevices } : boundaryOpts;
  runInputProjectionOperation(sessionId, (input) =>
    editOpts
      ? input.updateText(
          sessionId,
          clientId,
          newText,
          refs.sessionRefs,
          undefined,
          editOpts,
        )
      : input.updateText(
          sessionId,
          clientId,
          newText,
          refs.sessionRefs,
        ),
  ).catch((err) => log.warn('updateQueueItem failed:', err));
}

export interface QueueItemContentUpdate {
  content: {
    text: string;
    mentions: MentionedResource[];
    hasQuotes: boolean;
    agentReferences: AgentInputReference[];
    pastedTextRanges: PastedTextRange[];
    slashCommandRanges: SlashCommandRange[];
  };
  files: AttachedFile[];
}

function queuedContentProjectionMatches(
  accepted: QueuedMessage | undefined,
  replacement: QueuedMessage,
): boolean {
  if (!accepted || accepted.text !== replacement.text) return false;
  const stableFiles = (files: QueuedMessage['files']) =>
    (files ?? []).map((file) => ({
      id: file.id,
      name: file.name,
      ext: file.ext,
      category: file.category,
      mimeType: file.mimeType,
      originalName: file.originalName ?? file.name,
      textContent: file.textContent,
      truncated: file.truncated,
      annotated: file.annotated,
    }));
  return (
    JSON.stringify(stableFiles(accepted.files)) ===
      JSON.stringify(stableFiles(replacement.files)) &&
    JSON.stringify(accepted.mentions ?? []) === JSON.stringify(replacement.mentions ?? []) &&
    accepted.chatMessage.quotesEncoded === replacement.chatMessage.quotesEncoded &&
    JSON.stringify(accepted.chatMessage.agentReferences ?? []) ===
      JSON.stringify(replacement.chatMessage.agentReferences ?? []) &&
    JSON.stringify(accepted.chatMessage.pastedTextRanges ?? []) ===
      JSON.stringify(replacement.chatMessage.pastedTextRanges ?? []) &&
    JSON.stringify(accepted.chatMessage.slashCommandRanges ?? []) ===
      JSON.stringify(replacement.chatMessage.slashCommandRanges ?? [])
  );
}

function cleanupUnacceptedQueueEditMaterialization(
  originalFiles: readonly AttachedFile[],
  preparedFiles: readonly AttachedFile[],
  queuedFiles: readonly AttachedFile[] = [],
): void {
  // 仍被原队列消息引用的文件(含免重烧复用的烧录图)绝不是本次编辑新生成的。
  const originalUrls = new Set(
    [...originalFiles, ...queuedFiles].map((file) => file.url).filter(Boolean),
  );
  const generatedUrls = preparedFiles
    .map((file) => file.url)
    .filter((url): url is string => Boolean(url) && !originalUrls.has(url));
  if (generatedUrls.length === 0) return;
  void window.electronAPI.cleanupCachedImages(generatedUrls).catch((error: unknown) => {
    log.warn('cleanup rejected queue edit images failed:', error);
  });
}

function cleanupAcceptedQueueEditReplacements(
  originalFiles: readonly AttachedFile[],
  originalRetryFiles: readonly AttachedFile[],
  preparedFiles: readonly AttachedFile[],
  acceptedFiles: readonly AttachedFile[],
): void {
  const acceptedUrls = new Set(acceptedFiles.map((file) => file.url).filter(Boolean));
  const retainedUrls = new Set(
    [...preparedFiles, ...acceptedFiles].flatMap((file) =>
      [file.url, file.annotationSourceUrl].filter((url): url is string => Boolean(url)),
    ),
  );
  const originalFilesById = new Map(originalFiles.map((file) => [file.id, file]));
  const removedUrls = [
    ...originalFiles
      .map((file) => file.url)
      .filter(
        (url): url is string => Boolean(url?.startsWith('xdt-image://')) && !acceptedUrls.has(url),
      ),
    ...originalRetryFiles
      .filter((file) => {
        const original = originalFilesById.get(file.id);
        return (
          original?.path === file.path &&
          original.url === file.url &&
          file.cacheUrlShared !== true &&
          Boolean(file.annotationSourceUrl?.startsWith('xdt-image://')) &&
          !retainedUrls.has(file.annotationSourceUrl!)
        );
      })
      .map((file) => file.annotationSourceUrl!),
  ];
  if (removedUrls.length > 0) {
    void window.electronAPI
      .cleanupCachedImages([...new Set(removedUrls)])
      .catch((error: unknown) => {
        log.warn('cleanup replaced queue edit images failed:', error);
      });
  }

  const acceptedPaths = new Set(acceptedFiles.map((file) => file.path));
  cleanupStagedChatAttachmentFiles(
    originalFiles.filter((file) => !acceptedPaths.has(file.path)),
  );
}

function cleanupAcceptedQueueEditMaterializationSources(
  queuedFiles: readonly AttachedFile[],
  editedFiles: readonly AttachedFile[],
  preparedFiles: readonly AttachedFile[],
  acceptedFiles: readonly AttachedFile[],
  remoteMediaSession: boolean,
): void {
  const queuedUrls = new Set(queuedFiles.map((file) => file.url).filter(Boolean));
  const retainedUrls = new Set(
    (remoteMediaSession ? acceptedFiles : [...preparedFiles, ...acceptedFiles]).flatMap((file) =>
      [file.url, file.annotationSourceUrl].filter((url): url is string => Boolean(url)),
    ),
  );
  const removedSourceUrls = [
    ...new Set(
      editedFiles.flatMap((file) => {
        if (
          file.cacheUrlShared === true ||
          !file.url?.startsWith('xdt-image://') ||
          queuedUrls.has(file.url) ||
          retainedUrls.has(file.url)
        ) {
          return [];
        }
        return [file.url];
      }),
    ),
  ];
  if (removedSourceUrls.length === 0) return;
  void window.electronAPI.cleanupCachedImages(removedSourceUrls).catch((error: unknown) => {
    log.warn('cleanup accepted queue edit annotation sources failed:', error);
  });
}

/**
 * 队列中可"免重烧复用"的烧录附件(按附件 id):队列消息的 retryFile 描述的正是
 * 这张烧录图(annotationRestore 配对规则),且烧录图是 `cindy-media://` 内容寻址
 * 文件——渲染进程的缓存清理 IPC 从不物理删除 cindy-media(见 image-cache:cleanup-files),
 * 复用后无论编辑被接受还是拒绝,都不会有清理路径删掉仍被队列 / 新消息引用的字节。
 * 旧版 xdt-image:// 烧录图按文件删除,保守起见不复用、照旧重烧。
 * 返回的是 retryFile 本身:保留原图与笔迹(下次编辑仍可还原)和标注区域。
 */
function reusableQueuedAnnotatedFiles(queued: QueuedMessage): Map<string, AttachedFile> {
  const retryFilesById = new Map(
    (queued.chatMessage.retryFiles ?? []).map((file) => [file.id, file]),
  );
  const reusable = new Map<string, AttachedFile>();
  for (const file of queued.files ?? []) {
    const retryFile = retryFilesById.get(file.id);
    if (!retryFile || !queuedAnnotationEditMeta(file, retryFile)) continue;
    if (!file.url?.startsWith('cindy-media://')) continue;
    reusable.set(file.id, retryFile);
  }
  return reusable;
}

function queueEditFilesMatch(
  left: readonly AttachedFile[] | undefined,
  right: readonly AttachedFile[] | undefined,
): boolean {
  const stable = (files: readonly AttachedFile[] | undefined) =>
    (files ?? []).map((file) => ({
      id: file.id,
      name: file.name,
      path: file.path,
      ext: file.ext,
      size: file.size,
      category: file.category,
      mimeType: file.mimeType,
      url: file.url,
      originalName: file.originalName ?? file.name,
      base64: file.base64,
      textContent: file.textContent,
      truncated: file.truncated,
      annotated: file.annotated,
      baseAnnotated: file.baseAnnotated,
      annotationSourceUrl: file.annotationSourceUrl,
      annotationStrokes: file.annotationStrokes,
    }));
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function queueEditFilesRemainUnchanged(
  queued: QueuedMessage,
  editedFiles: readonly AttachedFile[],
): boolean {
  if (queueEditFilesMatch(queued.files, editedFiles)) return true;
  const retryFilesById = new Map(
    (queued.chatMessage.retryFiles ?? []).map((file) => [file.id, file]),
  );
  // 与输入框编辑草稿同一套还原规则(annotationRestore),比较口径才一致。
  const editableQueuedFiles = (queued.files ?? []).map((file) => {
    const meta = queuedAnnotationEditMeta(file, retryFilesById.get(file.id));
    return meta ? toEditableAnnotatedAttachment(file, meta) : file;
  });
  return queueEditFilesMatch(editableQueuedFiles, editedFiles);
}

function canFallbackQueueEditToText(
  queued: QueuedMessage,
  replacement: QueuedMessage,
  content: QueueItemContentUpdate['content'],
  files: readonly AttachedFile[],
): boolean {
  if (!content.text.trim() || !queueEditFilesRemainUnchanged(queued, files)) return false;
  if (JSON.stringify(queued.mentions ?? []) !== JSON.stringify(content.mentions ?? [])) return false;
  if ((queued.chatMessage.quotesEncoded === true) !== content.hasQuotes) return false;
  if ((queued.chatMessage.agentReferences?.length ?? 0) > 0) return false;
  if ((queued.agentReferences?.length ?? 0) > 0) return false;
  if ((queued.chatMessage.pastedTextRanges?.length ?? 0) > 0) return false;
  if ((queued.chatMessage.slashCommandRanges?.length ?? 0) > 0) return false;
  if (replacement.chatMessage.agentReferences?.length) return false;
  if (replacement.chatMessage.pastedTextRanges?.length) return false;
  if (replacement.chatMessage.slashCommandRanges?.length) return false;
  return true;
}

async function updateQueueItemContent(
  sessionId: string,
  clientId: string,
  update: QueueItemContentUpdate,
): Promise<boolean> {
  if (!sessionId || !clientId) return false;
  const queued = getOrCreateState(sessionId).pendingQueue.find((item) => item.clientId === clientId);
  if (!queued) return false;
  const { content, files } = update;
  if (!content.text.trim() && files.length === 0) return false;
  const queuedFilesById = new Map((queued.files ?? []).map((file) => [file.id, file]));
  const reusableBurnedFiles = reusableQueuedAnnotatedFiles(queued);
  const filesForMaterialization = files.map((file) => {
    // 只改了文字、标注原样的图:直接沿用队列里已烧录的附件(retryFile 原样,含其
    // 所有权标记与原图 / 笔迹元数据),不重新解码 / 编码。
    const reused = reusableBurnedFiles.get(file.id);
    if (
      reused &&
      file.url === reused.annotationSourceUrl &&
      file.path === reused.annotationSourceUrl &&
      annotationStrokesEqual(file.annotationStrokes, reused.annotationStrokes)
    ) {
      return reused;
    }
    const queuedFile = queuedFilesById.get(file.id);
    if (!queuedFile || queuedFile.url !== file.url || queuedFile.path !== file.path) return file;
    return { ...file, cacheUrlShared: undefined, stagedPathShared: undefined };
  });
  const remoteMediaSession = isRemoteMediaSession(sessionId);
  // 队列编辑是交互式保存:烧录失败即中止(抛出,输入框里的编辑与笔迹原样保留,
  // 由 ChatInput 提示),不再悄悄把原图存进队列。此时尚未改动任何队列状态。
  const preparedFiles =
    (await materializeAnnotatedAttachmentsForSend(filesForMaterialization, sessionId, {
      stripAnnotationMeta: remoteMediaSession,
      burnFailure: 'abort',
    })) ?? [];

  // A supplementary answer keeps two copies: the model's native reply format in `text`, and the
  // readable "question + answer" in `chatMessage.content` that the edit draft starts from. Saving
  // that draft untouched must not turn the readable copy into what the model receives.
  const keepsReplyModelText = isAsyncQuestionReplyClientId(queued.clientId)
    && content.text === (queued.chatMessage.content ?? queued.text);
  const textUnchanged = keepsReplyModelText || content.text === queued.text;
  const queuedAgentReferences =
    queued.chatMessage.agentReferences?.length
      ? queued.chatMessage.agentReferences
      : (queued.agentReferences ?? []);
  const replacement = buildQueuedMessage(
    sessionId,
    content.text,
    queued.model,
    queued.effort,
    queued.permissionMode,
    queued.workingDir,
    preparedFiles,
    content.mentions,
    {
      ...(queued.vendorOptions ? { vendorOptions: queued.vendorOptions } : {}),
      ...((textUnchanged ? queued.chatMessage.quotesEncoded === true : content.hasQuotes)
        ? { quotesEncoded: true }
        : {}),
      ...((textUnchanged ? queuedAgentReferences : content.agentReferences).length > 0
        ? { agentReferences: textUnchanged ? queuedAgentReferences : content.agentReferences }
        : {}),
      ...((textUnchanged
        ? (queued.chatMessage.pastedTextRanges ?? [])
        : content.pastedTextRanges
      ).length > 0
        ? {
            pastedTextRanges: textUnchanged
              ? queued.chatMessage.pastedTextRanges
              : content.pastedTextRanges,
          }
        : {}),
      slashCommandRanges: textUnchanged
        ? queued.chatMessage.slashCommandRanges
        : content.slashCommandRanges,
      // The quote is part of the message, not of the edited text.
      ...(queued.chatMessage.replyQuote ? { replyQuote: queued.chatMessage.replyQuote } : {}),
    },
    {
      clientId: queued.clientId,
      createdAt: queued.chatMessage.createdAt ?? new Date().toISOString(),
    },
  );
  if (keepsReplyModelText) replacement.text = queued.text;
  const effectiveAgentReferences = textUnchanged ? queuedAgentReferences : content.agentReferences;
  const {
    sessionRefs: replacementSessionRefs,
    sessionRefDevices: replacementSessionRefDevices,
  } = extractSessionReferenceState(
    content.text,
    queued.sessionRefs,
    queued.sessionRefDevices,
    effectiveAgentReferences,
  );
  if (replacementSessionRefs.length > 0) replacement.sessionRefs = replacementSessionRefs;
  else delete replacement.sessionRefs;
  if (replacementSessionRefDevices) replacement.sessionRefDevices = replacementSessionRefDevices;
  else delete replacement.sessionRefDevices;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  let projection: AgentInputProjection;
  let usedTextFallback = false;
  try {
    ({ projection } = await runInputProjectionOperation(sessionId, (input) =>
      boundaryOpts
        ? input.updateContent(sessionId, clientId, replacement, boundaryOpts)
        : input.updateContent(sessionId, clientId, replacement),
    ));
  } catch (error) {
    if (
      extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' &&
      // The text-only channel would write the readable copy over the model's copy.
      !keepsReplyModelText &&
      canFallbackQueueEditToText(queued, replacement, content, files)
    ) {
      // update-text strips agentReferences, so any raw `?message=` link in the
      // fallback text needs side-channel hydration even if it was an inline chip.
      const fallbackRefs = extractSessionReferenceState(
        content.text,
        queued.sessionRefs,
        queued.sessionRefDevices,
      );
      const fallbackRefsArg =
        fallbackRefs.sessionRefs.length > 0 ? fallbackRefs.sessionRefs : undefined;
      const fallbackOpts = fallbackRefs.sessionRefDevices
        ? { ...boundaryOpts, sessionRefDevices: fallbackRefs.sessionRefDevices }
        : boundaryOpts;
      try {
        ({ projection } = await runInputProjectionOperation(sessionId, (input) =>
          fallbackOpts
            ? input.updateText(
                sessionId,
                clientId,
                content.text,
                fallbackRefsArg,
                undefined,
                fallbackOpts,
              )
            : input.updateText(sessionId, clientId, content.text, fallbackRefsArg),
        ));
        usedTextFallback = true;
      } catch (fallbackError) {
        cleanupUnacceptedQueueEditMaterialization(files, preparedFiles, queued.files ?? []);
        throw fallbackError;
      }
    } else {
      cleanupUnacceptedQueueEditMaterialization(files, preparedFiles, queued.files ?? []);
      throw error;
    }
  }
  const accepted = projection.pendingQueue.find((item) => item.clientId === clientId);
  const acceptedReplacement = usedTextFallback
    ? { ...replacement, files: queued.files }
    : replacement;
  const updated = queuedContentProjectionMatches(accepted, acceptedReplacement);
  if (updated && accepted) {
    if (usedTextFallback) {
      cleanupUnacceptedQueueEditMaterialization(files, preparedFiles, queued.files ?? []);
    } else {
      cleanupAcceptedQueueEditReplacements(
        queued.files ?? [],
        queued.chatMessage.retryFiles ?? [],
        preparedFiles,
        accepted.files ?? [],
      );
      cleanupAcceptedQueueEditMaterializationSources(
        queued.files ?? [],
        files,
        preparedFiles,
        accepted.files ?? [],
        remoteMediaSession,
      );
    }
  } else {
    cleanupUnacceptedQueueEditMaterialization(files, preparedFiles, queued.files ?? []);
  }
  return updated;
}

/**
 * 已确认「不再需要自动起名」的会话(main 返回 done=true:已起过名,或用户手动
 * 改过名)。纯粹是省 IPC 的缓存 —— 权威判定始终在 main。
 *
 * 只在 main 明确给出 done=true 时登记:瞬时失败(IPC/DB 异常、模型无结果)不登记,
 * 下一条带文字的消息会重试,不会因一次抖动把会话永久钉在占位标题上。
 */
const autoNameSettled = new Set<string>();

/**
 * 每个会话最近一次起名尝试的轮次号(sessionId → attempt)。
 *
 * 用户在首次 `maker:auto-title` 返回前连着发两条文字时,两次都会通过 `autoNameSettled`
 * 检查、各起一次尝试。若**较早**那次失败,它的撤回不能动预览 —— 更晚的尝试仍在飞,
 * 预览还有用户,撤回会让标题白闪一次「未命名任务」(PR #1031 review P1)。
 * 与 SessionMenuSheet 的 `renameSeqRef`、搜索框的 `requestSeqRef` 同款守卫。
 */
const autoNameAttempts = new Map<string, number>();

/** 纯附件消息合成占位标题时的类别兜底词(拿不到任何文件名时才用)。 */
function autoTitleFallbackLabels(): AutoTitleFallbackLabels {
  return {
    image: i18n.t('ccAgent.autoTitle.image'),
    file: i18n.t('ccAgent.autoTitle.file'),
  };
}

/**
 * 触发自动起名。
 *
 * **权威逻辑全在 main**(`maker:auto-title`):资格判定、立即占位、智能标题覆盖、
 * 条件写与合成占位归属表都在那边。renderer 只负责给素材,原因是同一个会话既可能
 * 被本机发送、也可能被另一台设备远控,归属表若分散在两个进程会互相误判成「用户
 * 手动改名」而永久跳过替换(PR #510 review)。标题落库后 main 广播
 * `sessions:patched`,sessionsStore 据此更新侧边栏。
 *
 * device-link 远程会话例外:权威标题由**被控端** main 写,控制端这里只在自己的
 * 投影层登记一条即时预览,免得干等一次隧道往返。
 *
 * 整条链路 fire-and-forget,失败只打日志,不阻塞发送主流程。
 */
function scheduleAutoName(
  sessionId: string,
  text: string,
  agentKind: 'claude-code' | 'codex' | 'pi',
  isUserText = true,
): void {
  // 与 main 共用 normalizeAutoTitle,两端算出的占位串逐字一致,回流时不跳变。
  const fallbackTitle = normalizeAutoTitle(text);
  // 连描述都合成不出来(既无文字也无可命名附件):保留默认标题,留给下一条消息。
  if (!fallbackTitle) return;
  // mirror clear / relay reconnect can empty remoteProjectsStore after the
  // message was accepted. Keep the title preview on the last known device too;
  // otherwise this same remote message is treated as a local title update.
  if (getStickySessionDeviceId(sessionId)) {
    // 带上 isUserText:合成描述对应「被控端先写占位、之后还要换掉」,要登记成系统
    // 占位归属;用户文字对应的标题可能就此定稿,登记了会让后续预览一直盖着它。
    remoteProjectsStore.setPendingTitlePreview(sessionId, fallbackTitle, isUserText);
    return;
  }
  if (autoNameSettled.has(sessionId)) return;
  // 本机会话的即时标题预览 —— 与上面远程分支的 setPendingTitlePreview 对称。
  //
  // 没有这一步,标题要等「IPC 往返 → main 读库 → 写占位 → 广播 sessions:patched」
  // 整条链路走完才更新:用户明明已经按下回车,侧边栏 / 会话头却还显示着建会话时的
  // 默认占位。main 随后写入的就是这里的 fallbackTitle(同一套 deriveAutoTitleSeed
  // 素材 + 同一个 normalizeAutoTitle),所以回流时不跳变。
  //
  // 「标题是否仍是哨兵」的判定在 sessionsStore 的订阅处(它持有列表缓存);本函数
  // 也被「补起名」路径调用(每条带文字的消息都来一次),无条件写会把用户手动改过的
  // 名在 UI 上顶掉。走 bus 而不是直接 import sessionsStore:后者会把它的模块级
  // 订阅副作用拉进所有 import 本模块的加载链。
  //
  // 单独 try:预览纯属锦上添花,它失败既不能打断下面的起名 IPC,更不能把异常抛回
  // sendMessageCore 打断消息入队(与本函数其余副作用同一条契约)。
  try {
    emitAutoTitlePreview(sessionId, fallbackTitle);
  } catch (err) {
    log.warn('Failed to emit auto-title preview:', err);
  }
  // 一次起名尝试的**唯一**收尾:三种结束方式(正常 resolve / IPC reject / 同步抛错)
  // 都走这里,判据只有一条 —— **main 没确认写入(`applied` 不为 true)就撤回预览**。
  //
  // reject 与同步抛错建模成「没有结果」,与 `{ applied: false }` 落在同一分支:
  // `runSessionAutoTitle` 在「资格读失败 / 占位与智能标题两段都没写进去」时是
  // **正常 resolve** 出 `applied: false` 的,只挂 `.catch` 会漏掉这一整类
  // (PR #1031 review P1)。把收尾收敛成一个函数,是为了不再出现第四条漏掉的路径。
  //
  // `applied: false, done: true`(用户已手动改过名)同样撤回:DB 里是用户的标题,
  // 叠加层不该继续盖着;store 那边的守卫会发现缓存里已不是这次预览而自动让位。
  const attempt = (autoNameAttempts.get(sessionId) ?? 0) + 1;
  autoNameAttempts.set(sessionId, attempt);
  const settleAutoName = (result?: { applied?: boolean; done?: boolean }): void => {
    if (result?.done) autoNameSettled.add(sessionId);
    if (result?.applied) return;
    // 更晚的尝试已经起飞 → 预览归它,本次失败不撤回(否则标题白闪一次兜底文案)。
    if (autoNameAttempts.get(sessionId) !== attempt) return;
    clearAutoTitlePreviewSafely(sessionId);
  };
  // 整条链路对发送主流程必须是无副作用的:起名失败(桥接缺失 / IPC 抛错)只记日志,
  // 绝不能把异常抛回 sendMessageCore 打断消息入队。
  try {
    void window.electronAPI.maker
      .autoTitle({ sessionId, text, agentKind, isUserText })
      .then(settleAutoName)
      .catch((err) => {
        // 不登记 settled —— 下一条带文字的消息会重试。
        log.warn('Failed to auto-name session:', err);
        settleAutoName();
      });
  } catch (err) {
    log.warn('Failed to invoke auto-title IPC:', err);
    settleAutoName();
  }
}

/**
 * main 没确认写入 → 撤回上面那次乐观预览。
 *
 * 预览是「马上会有权威标题回流」的赌注,它的失效条件是权威标题落地。起名没写成时
 * 那个条件永远不成立:叠加层会在每次全量刷新后继续顶着 DB 里的哨兵,会话永久显示一个
 * **库里并不存在**的标题(重启后又变回「未命名任务」,同一会话两种标题)。宁可退回可
 * 解释的兜底文案 —— 而且没登记 `autoNameSettled`,下一条带文字的消息会重试起名。
 *
 * 万一 IPC 是「写库成功、响应丢了」,撤回也不会造成错误状态:main 已经广播过
 * `sessions:patched`,store 那边的迟到撤回守卫(比对缓存里是否仍是这次预览)会让位。
 *
 * 同上契约:撤回自身失败只记日志,绝不外抛打断发送主流程。
 */
function clearAutoTitlePreviewSafely(sessionId: string): void {
  try {
    emitAutoTitlePreviewCleared(sessionId);
  } catch (err) {
    log.warn('Failed to clear auto-title preview:', err);
  }
}

/**
 * 非首条消息的补起名:标题仍是系统占位的会话,在用户发出第一句**带文字**的消息
 * 时把标题换成他写的内容。三类会话会走到这里:
 *
 *   - 首条消息是纯附件(只贴图没打字)的会话:标题此时是合成占位(文件名 /
 *     「图片」等),用户一打字就换成他自己的话。
 *   - 同上但连描述都合成不出来、标题仍是 "New Maker" 的会话。
 *   - fork 出来的会话:标题是占位的 "[Fork] <源标题>"(剥离 fork 为
 *     "[Fork·已剥离] ..."),天然带历史消息(isFirstMessage=false),走不到普通
 *     首条消息的起名分支。
 *
 * 素材同样经 {@link deriveAutoTitleSeed} 推导,与首条消息共用一套口径:直接拿
 * `projectLiteralUserText` 会把 mention chip 序列化出的 `@<path>` 当成用户散文,
 * 既违反「合成描述不喂标题模型」的契约,也可能让标题里出现 wire token
 * (PR #510 review)。
 *
 * 只有 `isUserText=true` 才补起名:纯附件的后续消息不该把已有的合成占位换成
 * 另一个文件名。是否仍是系统占位由 main 判定(它持有 DB 与归属表),这里不再读
 * 会话行 —— 远程会话的行根本不在本机 DB 里,读它只会抛错。
 */
function maybeAutoNameUnnamedSession(
  sessionId: string,
  seed: AutoTitleSeed | null,
  agentKind: 'claude-code' | 'codex' | 'pi',
): void {
  if (!seed?.isUserText) return;
  if (sessions.get(sessionId)?.autoTitleDisabled === true) return;
  scheduleAutoName(sessionId, seed.text, agentKind, true);
}

/**
 * 返回值:入队 intent 是否被 main 接受(true = enqueue resolve;false = 参数
 * 不合法被本函数拦下,或 enqueue reject——此时 error 态已写入 store)。
 * 绝大多数调用方是 fire-and-forget,不需要消费;edit-last-message 的重发
 * 路径用它决定是否把编辑文本落 composer 草稿兜底(rewind 已 commit,文本
 * 不能丢)。
 */
type SendMessageOpts = {
  /** Reuse the bubble already displayed during remote creation. */
  firstMessageIdentity?: { clientId: string; createdAt: string };
  vendorOptions?: Record<string, unknown>;
  /** 本条消息正文前缀含「选中引用」编码块,渲染侧据此启用胶囊化解析。 */
  quotesEncoded?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  authRetryPersistOnProjectionError?: {
    data: Record<string, unknown> | null;
    agentMeta: Record<string, unknown> | null;
  };
  /** 一次性跳过意识拦截钩(订阅槽①,预留;v1 无强制发送 UI):透传到排队项。 */
  bypassGhostHooks?: boolean;
  /** 伙伴私聊引用回复:随消息落库,气泡显示引用块,宿主把原消息作背景附给伙伴。 */
  replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
  /** 远程预检在乐观投影建立后执行；false 时按 clientId 精确回滚。 */
  beforeEnqueue?: () => Promise<boolean>;
  /** Renderer-local correlation, never serialized into a message or wire payload. */
  onInputCreated?: (clientId: string) => void;
  /** 远程乐观发送在稍后确认永久失败时恢复 composer。 */
  onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
  /**
   * 标注烧录失败时中止本次发送(返回 false、提示用户、不产生任何消息),而不是
   * 降级发原图。只有「返回 false 必定原样保留草稿」的调用方才能传(输入框对
   * 已有任务的发送);缺省保持降级 + 提示。device-link 乐观发送气泡已上屏,
   * 一律降级。
   */
  annotationBurnFailure?: 'abort';
};

/** remote(SSH / device-link)会话:标注编辑数据指向控制端本地缓存,发送时剥离。 */
function isRemoteMediaSession(sessionId: string): boolean {
  return Boolean(getOrCreateState(sessionId).remoteHostId ?? getStickySessionDeviceId(sessionId));
}

/**
 * 烧录降级提示:无法安全中止的发送路径发出了不含标注的原图,必须让用户知道。
 * 只在消息确实交出后调用(本机:dispatch 受理;device-link:物化结果进入 outbox),
 * 未发出的消息不能提示"已发送原图"。
 */
function notifyAnnotationBurnFallback(): void {
  toast.warning(i18n.t('chat.media.annotateBurnFailedSentOriginal'));
}

/**
 * 本机 / SSH 发送的标注物化:`annotationBurnFailure: 'abort'` 时烧录失败即中止
 * (提示 + 返回 false,调用方原样恢复草稿与笔迹供重试);否则降级发原图并提示。
 * 物化发生在 dispatch 之前,中止时尚未产生气泡、队列项或落库。
 */
function runLocalAnnotatedSend(
  sessionId: string,
  files: AttachedFile[] | undefined,
  burnFailure: 'abort' | undefined,
  dispatch: (prepared: AttachedFile[] | undefined) => Promise<boolean>,
): Promise<boolean> {
  let fellBack = false;
  return runRemoteOptimisticMaterialization(
    null,
    materializeAnnotatedAttachmentsForSend(files, sessionId, {
      stripAnnotationMeta: isRemoteMediaSession(sessionId),
      burnFailure: burnFailure === 'abort' ? 'abort' : 'fallback',
      onFallback: () => {
        fellBack = true;
      },
    }),
    async (prepared) => {
      const accepted = await dispatch(prepared);
      if (accepted && fellBack) notifyAnnotationBurnFallback();
      return accepted;
    },
  ).catch((error: unknown) => {
    if (!isAnnotationBurnInError(error)) throw error;
    toast.error(i18n.t('chat.media.annotateBurnFailedNotSent'));
    return false;
  });
}

/**
 * 共享发送边界：同步完成「无切换在途」检查与发送 token 登记，并保证同步抛错和
 * Promise settle 两条路径都会释放。`task` 仍在当前调用栈内启动，保留 sendMessage
 * 对 planMode 等点击时语义的同步定格。
 */
function withAgentSendDispatch<T>(
  sessionId: string,
  onSwitchPending: () => Promise<T>,
  task: () => Promise<T>,
): Promise<T> {
  const finishAgentSendDispatch = tryBeginAgentSendDispatch(sessionId);
  if (!finishAgentSendDispatch) return onSwitchPending();
  try {
    return task().finally(finishAgentSendDispatch);
  } catch (err) {
    finishAgentSendDispatch();
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

function sendMessage(
  sessionId: string,
  text: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  files?: AttachedFile[],
  mentions?: MentionedResource[],
  opts?: SendMessageOpts,
): Promise<boolean> {
  if (!sessionId) return Promise.resolve(false);
  // Allow send if there is text OR files
  if ((!text.trim() && (!files || files.length === 0)) || !workingDir)
    return Promise.resolve(false);
  // 提交瞬间解除 typing-first 限速，让首字流式增量立刻按 16ms/8ms 全速下发。
  clearComposerTypingActivity();
  // 用户在这个会话里发了消息：它是「用户亲手碰过」的会话，别按后台会话压行（MEM-OPT-3）。
  _locallyEngagedSessions.add(sessionId);
  if (isRemoteDeletedSessionSendBlocked(sessionId)) return Promise.resolve(false);
  // 用户在任务里发了消息:已经待生效的合并后自动归档本次不再进行(卡片上的提示随之消失)。
  cancelPendingGhostCardTaskAutoArchive(sessionId);
  const formDelivery = pendingGhostCardFormDelivery(sessionId);
  if (formDelivery) {
    const beforeEnqueue = opts?.beforeEnqueue;
    opts = { ...opts, beforeEnqueue: async () => await formDelivery && (beforeEnqueue ? await beforeEnqueue() : true) };
  }
  const remoteScopeAtStart = captureRemoteOptimisticSendScope(
    sessionId,
    opts?.onRemoteOptimisticFailure,
  );
  // A remote clear is allowed to seal in the background. Register the local
  // optimistic item and let its pump wait on the clear fence; local sessions
  // retain the historical synchronous guard.
  if (remoteClearInFlight.has(sessionId) && !remoteScopeAtStart) return Promise.resolve(false);
  if (remoteScopeAtStart && !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart)) {
    return Promise.resolve(false);
  }
  const clearGenerationAtStart =
    remoteScopeAtStart?.clearGeneration ?? rendererClearGenerationBySession.get(sessionId) ?? 0;

  // 共享发送边界兜住 composer 之外的入口（编辑重发、恢复等）。ChatInput 会从引用
  // 水合阶段先持有一层 token；这里允许嵌套登记，确保未来新增调用方也不会绕过
  // session-agent-switch 的双向互斥。检查与登记同步完成，不给切换插入空窗。
  return withAgentSendDispatch(
    sessionId,
    () => Promise.resolve(false),
    () => {
      // 非破坏性标注:发送时刻才把矢量笔迹烧录成位图(模型只认位图)。仅在真的
      // 存在待烧录附件时才走 async 物化——其余消息保持**全同步**发送路径,守住
      // "planMode 点击即消耗 / enqueue 在点击同步栈内发生"的既有语义
      // (planReviewDoneRace 测试守护;CI 曾因无条件 await 让步一拍而红)。
      if (!needsAnnotationMaterialize(files)) {
        return sendMessageCore(
          sessionId,
          text,
          model,
          effort,
          permissionMode,
          workingDir,
          files,
          mentions,
          opts,
          clearGenerationAtStart,
          remoteScopeAtStart,
          undefined,
          opts?.firstMessageIdentity,
        );
      }
      if (remoteScopeAtStart) {
        const identity = opts?.firstMessageIdentity ?? {
          clientId: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
        };
        const stripAnnotationMeta = isRemoteMediaSession(sessionId);
        // 先用原图建立稳定 clientId 的本地气泡/outbox，再后台烧录标注。这样
        // ChatInput 立即拿到 true、可继续输入；pump 会被 materializationPending
        // 挡住，绝不会把未烧录 payload 发到被控端。
        const accepted = sendMessageCore(
          sessionId,
          text,
          model,
          effort,
          permissionMode,
          workingDir,
          files,
          mentions,
          opts,
          clearGenerationAtStart,
          remoteScopeAtStart,
          files,
          identity,
          true,
        );
        void accepted.then(
          (optimisticallyAccepted) => {
            if (!optimisticallyAccepted) return;
            // 气泡已上屏、输入框已清空:烧录失败不中止,降级发原图;物化结果进入
            // outbox 后再提示(被 /clear 等撤销的消息不提示)。
            let fellBack = false;
            void materializeAnnotatedAttachmentsForSend(files, sessionId, {
              stripAnnotationMeta,
              onFallback: () => {
                fellBack = true;
              },
            })
              .then((prepared) => {
                const handedOff = completeRemoteOptimisticMaterialization(
                  sessionId,
                  identity.clientId,
                  () =>
                    buildQueuedMessage(
                      sessionId,
                      text,
                      model,
                      effort,
                      permissionMode,
                      workingDir,
                      prepared,
                      mentions,
                      opts,
                      identity,
                    ),
                );
                if (handedOff && fellBack) notifyAnnotationBurnFallback();
              })
              .catch((error) => {
                const record = remoteOptimisticSendRecords(sessionId)?.get(identity.clientId);
                if (record?.materializationPending) {
                  settleRemoteOptimisticFailure(sessionId, identity.clientId, error);
                }
              });
          },
          () => undefined,
        );
        return accepted;
      }
      return runLocalAnnotatedSend(
        sessionId,
        files,
        opts?.annotationBurnFailure,
        (prepared) =>
          sendMessageCore(
            sessionId,
            text,
            model,
            effort,
            permissionMode,
            workingDir,
            prepared,
            mentions,
            opts,
            clearGenerationAtStart,
            remoteScopeAtStart,
            files,
          ),
      );
    },
  ).then(
    (ok) => {
      if (!ok) clearSessionStarting(sessionId);
      return ok;
    },
    (err) => {
      clearSessionStarting(sessionId);
      throw err;
    },
  );
}

/** sendMessage 的主体(附件已完成标注物化)。无 await 前置,整个主体同步执行。 */
async function sendMessageCore(
  sessionId: string,
  text: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  files?: AttachedFile[],
  mentions?: MentionedResource[],
  opts?: SendMessageOpts,
  clearGenerationAtStart = 0,
  remoteScopeAtStart: RemoteOptimisticSendScope | null = null,
  recoveryFiles?: readonly AttachedFile[],
  identity?: { clientId: string; createdAt: string },
  materializationPending = false,
): Promise<boolean> {
  if (
    (remoteClearInFlight.has(sessionId) && !remoteScopeAtStart) ||
    (remoteScopeAtStart
      ? !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart)
      : (rendererClearGenerationBySession.get(sessionId) ?? 0) !== clearGenerationAtStart)
  ) {
    return false;
  }
  const starPromptOwner = getDataOwnerGeneration();
  const current = getOrCreateState(sessionId);
  const wasFirst = current.isFirstMessage;

  const queued = buildQueuedMessage(
    sessionId,
    text,
    model,
    effort,
    permissionMode,
    workingDir,
    files,
    mentions,
    opts,
    identity,
  );
  opts?.onInputCreated?.(queued.clientId);
  // #2194: 登记本端发送——MessageStream 的强 pin 只认这个集合，外部入口
  // （IM / 手机端 / 定时任务）注入的 user 消息不抢视口。后续路径 return false
  // （如 beforeEnqueue 回滚）会留下一个永不渲染的 id，无害。
  markLocalSentUserMessage(sessionId, queued.clientId);

  const deviceLinkRemote = remoteScopeAtStart !== null;
  const remoteRecord = remoteScopeAtStart
    ? registerRemoteOptimisticSend(
        sessionId,
        queued,
        remoteScopeAtStart.deviceId,
        'queue',
        remoteScopeAtStart.dataOwner,
        remoteScopeAtStart.recoverySequence,
        remoteScopeAtStart.expectedClearBoundaryMs,
        opts,
        recoveryFiles ?? files,
        materializationPending,
      )
    : undefined;
  if (deviceLinkRemote && !remoteRecord) return false;

  const waitingForPrevious = remoteRecord && firstUnacceptedRemoteOptimisticSend(sessionId) !== remoteRecord;
  // Busy sends must be visible before the main projection round-trip.  This is
  // especially important for local sessions: the coordinator can be waiting
  // for a delayed/stale turn boundary, so waiting for `input.enqueue()` to
  // resolve would make the user's message appear to disappear.  The
  // authoritative projection will replace the temporary marker (or remove it
  // on a pre-accept failure) once the IPC call settles.
  if (isSendBusyForQueue(current) || waitingForPrevious) {
    const entry = remoteRecord ? remoteQueueEntry(remoteRecord, waitingForPrevious) : { ...queued, isPendingEnqueue: true };
    setState(sessionId, (s) =>
      s.pendingQueue.some((item) => item.clientId === queued.clientId)
        ? s
        : { ...s, pendingQueue: [...s.pendingQueue, entry] },
    );
  } else {
    setState(sessionId, (s) =>
      s.messages.some((m) => m.clientId === queued.clientId)
        ? s
        : { ...s, messages: [...s.messages, deviceLinkRemote
          ? reserveRemoteUser({ ...queued.chatMessage, isPendingPersist: true }, s.messages)
          : { ...queued.chatMessage, isPendingPersist: true }] },
    );
  }

  if (!deviceLinkRemote && opts?.beforeEnqueue) {
    try {
      if (!(await opts.beforeEnqueue())) {
        clearRemoteOptimisticSend(sessionId, queued.clientId);
        setState(sessionId, (s) => ({
          ...s,
          pendingQueue: s.pendingQueue.filter((item) => item.clientId !== queued.clientId),
          messages: s.messages.filter(
            (message) => !(message.clientId === queued.clientId && message.isPendingPersist),
          ),
        }));
        return false;
      }
    } catch (err) {
      clearRemoteOptimisticSend(sessionId, queued.clientId);
      setState(sessionId, (s) => ({
        ...s,
        pendingQueue: s.pendingQueue.filter((item) => item.clientId !== queued.clientId),
        messages: s.messages.filter(
          (message) => !(message.clientId === queued.clientId && message.isPendingPersist),
        ),
      }));
      throw err;
    }
  }

  // 消息已过完所有本端拒绝点(clear/scope/beforeEnqueue),之后一定交给 coordinator 或
  // 远程 outbox:之后落库的错误属于这次发送,不再代关掉的那次错误补标。被拒的发送不作废,
  // 否则关掉的错误随后落库时补标不了。
  _disposedLiveErrorIntents.delete(sessionId);

  // 一次性契约收口(bot review P2):计划勾选在**点击发送**时消耗——本条消息的计划
  // 意图已定格在行内快照(createOpts.planMode,派发时经 SendOptions.planMode 权威
  // 生效),这里立即熄灭 store/DB/runtime 的勾选,会话忙时连续排队的后续消息不再
  // 重复携带计划意图。(steer 插话不走此消耗:它并入 in-flight turn,勾选留给
  // 下一个真正的新 turn。)
  if (queued.createOpts.planMode === true) {
    void setPlanMode(sessionId, false).catch(() => {
      /* setPlanMode 内部已记日志 */
    });
  }

  // Renderer 只做 UI 乐观排序；DB user_send_at 和队列事务都由 main coordinator
  // 在 enqueue intent 内处理。这里不再本地 mutate pendingQueue，也不再触发 drain。
  touchSessionUserSend(sessionId, workingDir, wasFirst, queued.clientId);

  // Auto-naming (F-CHAT-2) — only fires for the first message in the session,
  // and that is by definition not busy (queue would have been dispatched on a
  // previous turn). Safe to leave outside the isBusy branch.
  // 首条与补起名共用同一套素材推导:用户没打字时 seed.isUserText=false,
  // 只写合成占位、不调标题模型。
  const commitAutoTitle = (titleQueued = queued) => {
    const autoTitleSeed = deriveAutoTitleSeed(titleQueued, autoTitleFallbackLabels());
    if (wasFirst) {
      // 用会话真实 agentKind 起名 — 之前写死 'claude-code',导致 Codex 会话也
      // 用 Claude haiku 起标题:纯 Codex 用户(无 Claude 鉴权)会 oneShot 失败 →
      // fallback 原话,表现为"Codex 会话标题没有智能总结"。current.agentKind 已是
      // maker 格式('claude-code' | 'codex' | 'pi'),直接透传。起名走立即占位 + 后台覆盖。
      if (autoTitleSeed) {
        scheduleAutoName(
          sessionId,
          autoTitleSeed.text,
          current.agentKind,
          autoTitleSeed.isUserText,
        );
      }
      return;
    }
    // 补起名:首条是纯附件(只贴图没打字)、标题还是合成占位或默认名的会话,以及
    // fork 出来的占位标题会话,都在第一条带文字的消息上把标题换成用户写的内容。
    maybeAutoNameUnnamedSession(sessionId, autoTitleSeed, current.agentKind);
  };
  if (materializationPending && remoteRecord) {
    remoteRecord.onMaterializationReady = commitAutoTitle;
  } else {
    commitAutoTitle();
  }

  if (deviceLinkRemote && remoteRecord) {
    // Device-link sends are locally accepted as soon as their immutable outbox
    // record and optimistic projection exist. The pump owns even the first
    // preflight/invoke so a weak link never holds the composer dispatch lock.
    remoteRecord.composerResolvedOptimistically = true;
    void pumpRemoteOptimisticSends(sessionId);
    if (!opts?.authRetryPersistOnProjectionError) recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
    return true;
  }

  const operation = beginInputProjectionOperation(sessionId);
  return operation.api.input
    .enqueue(sessionId, queued, { sendAtMs: Date.now() })
    .then((projection) => {
      if (opts?.authRetryPersistOnProjectionError) {
        setState(sessionId, (s) => ({
          ...s,
          _authRetryPersistOnProjectionError: {
            clientId: queued.clientId,
            ...opts.authRetryPersistOnProjectionError!,
          },
        }));
      }
      const applied = applyInputProjectionOperationResponse(sessionId, operation, projection);
      if (applied) markSessionHasUserMessage(sessionId);
      // 暂停 / 输入锁 / 凭证切换等待只把消息收下,不会马上派发。starting
      // 表示「预期会跑」,不能把明确未派发的任务标成运行中。
      if (
        projection.pendingQueue.some((item) => item.clientId === queued.clientId)
        && (projection.queuePaused
          || Boolean(projection.credentialSwitchWait)
          || projection.queueInteractionLocks.length > 0)
      ) {
        clearSessionStarting(sessionId);
      }
      if (!opts?.authRetryPersistOnProjectionError) recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
      return true;
    })
    .catch((err) => {
      // 远端 lazy-create/startSession 抛的 [REMOTE_*] 不可恢复错误走 IPC reject 落这里
      // (不经 stream error event reducer)。保留已知 code 的 wrapper，让 ErrorBanner
      // 选择可操作的 provider 指引；未知 code 仍由 helper 解码为通用本地化摘要。
      const message = remoteErrorMessageForBanner(err);
      setState(sessionId, (s) => ({
        ...s,
        error: message,
        pendingQueue: s.pendingQueue.filter(
          (item) => !(item.clientId === queued.clientId && item.isPendingEnqueue === true),
        ),
        messages: s.messages.filter(
          (item) => !(item.clientId === queued.clientId && item.isPendingPersist === true),
        ),
        usageLimitRecovery: null,
        errorReason: null,
        recoverableError: null,
        errorRetryText: null,
      }));
      return false;
    });
}

function compactSession(
  sessionId: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  opts?: { vendorOptions?: Record<string, unknown> },
): Promise<boolean> {
  if (!sessionId || !workingDir) return Promise.resolve(false);
  const current = getOrCreateState(sessionId);
  if (current.agentKind === 'codex') return Promise.resolve(false);
  const createOpts = buildCreateOptsForCurrentSession(
    sessionId,
    model,
    effort,
    permissionMode,
    workingDir,
    opts,
  );
  // /compact 是控制 turn(上下文压缩), 与 sendUiTrigger 同口径: 显式普通执行,
  // 不进计划模式、不消耗用户的一次性勾选(false 语义见 SendOptions.planMode)。
  createOpts.planMode = false;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  return (
    runAgentDispatchProjectionOperation(sessionId, (input) =>
      input.compact(sessionId, createOpts, {
        userName: currentUserName,
        ...(boundaryOpts ?? {}),
      }),
    )
      // RPC 已执行成功时保留既有返回语义；origin 漂移只丢控制端镜像回写。
      .then(({ projection }) => projection.error === null)
      .catch((err) => {
        const message = remoteErrorMessageForBanner(err);
        setState(sessionId, (s) => ({
          ...s,
          error: message,
          usageLimitRecovery: null,
          recoverableError: null,
          errorRetryText: null,
        }));
        return false;
      })
  );
}

function steerMessage(
  sessionId: string,
  text: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  files?: AttachedFile[],
  mentions?: MentionedResource[],
  opts?: {
    vendorOptions?: Record<string, unknown>;
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    beforeEnqueue?: () => Promise<boolean>;
    /** Renderer-local correlation, never serialized into a message or wire payload. */
    onInputCreated?: (clientId: string) => void;
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
    /** 见 SendMessageOpts.annotationBurnFailure。 */
    annotationBurnFailure?: 'abort';
  },
): Promise<boolean> {
  if (!sessionId || (!text.trim() && (!files || files.length === 0)) || !workingDir) {
    return Promise.resolve(false);
  }
  if (isRemoteDeletedSessionSendBlocked(sessionId)) return Promise.resolve(false);
  const remoteScopeAtStart = captureRemoteOptimisticSendScope(
    sessionId,
    opts?.onRemoteOptimisticFailure,
  );
  if (remoteClearInFlight.has(sessionId) && !remoteScopeAtStart) return Promise.resolve(false);
  if (remoteScopeAtStart && !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart)) {
    return Promise.resolve(false);
  }
  const clearGenerationAtStart =
    remoteScopeAtStart?.clearGeneration ?? rendererClearGenerationBySession.get(sessionId) ?? 0;
  const current = getOrCreateState(sessionId);
  if (!canStartComposerSteer(current)) {
    // 明确未受理：立即反馈，返回 false 让输入框恢复草稿；projection 刷新只修镜像，
    // 不替用户重发。此时尚未创建消息或处理附件，不涉及已派发后的 ACK 边界。
    log.warn('steerMessage rejected: steering marker present in mirror', {
      sessionId,
      steeringQueueClientIds: current.steeringQueueClientIds,
      queueAbortPending: current.queueAbortPending,
    });
    toast.warning(i18n.t('newChat.chatInput.steerNotSent'));
    requestInputProjection(sessionId);
    return Promise.resolve(false);
  }
  return withAgentSendDispatch(
    sessionId,
    () => Promise.resolve(false),
    () => {
      // 同 sendMessage:无待烧录附件走全同步路径;有则物化后进同一核心。
      if (!needsAnnotationMaterialize(files)) {
        return steerMessageCore(
          sessionId,
          text,
          model,
          effort,
          permissionMode,
          workingDir,
          files,
          mentions,
          opts,
          clearGenerationAtStart,
          remoteScopeAtStart,
        );
      }
      if (remoteScopeAtStart) {
        const identity = {
          clientId: crypto.randomUUID(),
          createdAt: new Date().toISOString(),
        };
        const stripAnnotationMeta = isRemoteMediaSession(sessionId);
        const accepted = steerMessageCore(
          sessionId,
          text,
          model,
          effort,
          permissionMode,
          workingDir,
          files,
          mentions,
          opts,
          clearGenerationAtStart,
          remoteScopeAtStart,
          files,
          identity,
          true,
        );
        void accepted.then(
          (optimisticallyAccepted) => {
            if (!optimisticallyAccepted) return;
            // 气泡已上屏、输入框已清空:烧录失败不中止,降级发原图;物化结果进入
            // outbox 后再提示(被 /clear 等撤销的消息不提示)。
            let fellBack = false;
            void materializeAnnotatedAttachmentsForSend(files, sessionId, {
              stripAnnotationMeta,
              onFallback: () => {
                fellBack = true;
              },
            })
              .then((prepared) => {
                const handedOff = completeRemoteOptimisticMaterialization(
                  sessionId,
                  identity.clientId,
                  () =>
                    buildQueuedMessage(
                      sessionId,
                      text,
                      model,
                      effort,
                      permissionMode,
                      workingDir,
                      prepared,
                      mentions,
                      opts,
                      identity,
                    ),
                );
                if (handedOff && fellBack) notifyAnnotationBurnFallback();
              })
              .catch((error) => {
                const record = remoteOptimisticSendRecords(sessionId)?.get(identity.clientId);
                if (record?.materializationPending) {
                  settleRemoteOptimisticFailure(sessionId, identity.clientId, error);
                }
              });
          },
          () => undefined,
        );
        return accepted;
      }
      return runLocalAnnotatedSend(
        sessionId,
        files,
        opts?.annotationBurnFailure,
        (prepared) =>
          steerMessageCore(
            sessionId,
            text,
            model,
            effort,
            permissionMode,
            workingDir,
            prepared,
            mentions,
            opts,
            clearGenerationAtStart,
            remoteScopeAtStart,
            files,
          ),
      );
    },
  );
}

/** steerMessage 的主体(附件已完成标注物化)。 */
async function steerMessageCore(
  sessionId: string,
  text: string,
  model: string,
  effort: string,
  permissionMode: string,
  workingDir: string,
  files?: AttachedFile[],
  mentions?: MentionedResource[],
  opts?: {
    vendorOptions?: Record<string, unknown>;
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    beforeEnqueue?: () => Promise<boolean>;
    /** Renderer-local correlation, never serialized into a message or wire payload. */
    onInputCreated?: (clientId: string) => void;
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
  },
  clearGenerationAtStart = 0,
  remoteScopeAtStart: RemoteOptimisticSendScope | null = null,
  recoveryFiles?: readonly AttachedFile[],
  identity?: { clientId: string; createdAt: string },
  materializationPending = false,
): Promise<boolean> {
  if (
    (remoteClearInFlight.has(sessionId) && !remoteScopeAtStart) ||
    (remoteScopeAtStart
      ? !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart)
      : (rendererClearGenerationBySession.get(sessionId) ?? 0) !== clearGenerationAtStart)
  ) {
    return false;
  }
  const starPromptOwner = getDataOwnerGeneration();
  const queued = buildQueuedMessage(
    sessionId,
    text,
    model,
    effort,
    permissionMode,
    workingDir,
    files,
    mentions,
    opts,
    identity,
  );
  opts?.onInputCreated?.(queued.clientId);
  // #2194: 与 sendMessageCore 相同——本端 steer 也是明确的本地发送意图。
  markLocalSentUserMessage(sessionId, queued.clientId);
  const deviceLinkRemote = remoteScopeAtStart !== null;
  const remoteDeviceId = remoteScopeAtStart?.deviceId;
  const remoteRecord = remoteScopeAtStart
    ? registerRemoteOptimisticSend(
        sessionId,
        queued,
        remoteScopeAtStart.deviceId,
        'steer',
        remoteScopeAtStart.dataOwner,
        remoteScopeAtStart.recoverySequence,
        remoteScopeAtStart.expectedClearBoundaryMs,
        opts,
        recoveryFiles ?? files,
        materializationPending,
      )
    : undefined;
  if (deviceLinkRemote && !remoteRecord) return false;
  if (deviceLinkRemote) {
    setState(sessionId, (s) =>
      s.messages.some((message) => message.clientId === queued.clientId)
        ? s
        : { ...s, messages: [...s.messages, reserveRemoteUser({ ...queued.chatMessage, isPendingPersist: true }, s.messages)] },
    );
  }
  const rollbackOptimisticSteer = () => {
    if (!deviceLinkRemote) return;
    clearRemoteOptimisticSend(sessionId, queued.clientId);
    setState(sessionId, (s) => ({
      ...s,
      messages: s.messages.filter(
        (message) => !(message.clientId === queued.clientId && message.isPendingPersist),
      ),
    }));
  };
  if (!deviceLinkRemote && opts?.beforeEnqueue) {
    try {
      if (!(await opts.beforeEnqueue())) {
        rollbackOptimisticSteer();
        return false;
      }
    } catch (err) {
      rollbackOptimisticSteer();
      throw err;
    }
  }
  // 插话被受理(远程 outbox 收下 / 主进程受理或物化进队列)才作废关闭错误的待补标意图:之后
  // 落库的错误属于这次插话,不再代关掉的那次错误补标。被拒的插话不作废,否则关掉的错误随后
  // 落库时补标不了。
  touchSessionUserSend(sessionId, workingDir, false, queued.clientId);
  // 补起名同样要覆盖 steer:首条是纯附件的会话标题此时是合成占位,而用户完全
  // 可能趁这一轮还在跑就用「插话」写下第一句话。只走普通发送的话,这句话不会
  // 改名,标题会一直停在附件名直到他再排队发一条(PR #510 review P1)。
  // 素材在入队前推导(此刻 queued 还在手里),但**只有输入被受理才改名**:同会话
  // 已有在飞 steer / Stop 边界 / 输入锁都会让它被拒,拒掉的文本不该改名。
  const agentKind = getOrCreateState(sessionId).agentKind;
  const commitAutoTitle = (titleQueued = queued) =>
    maybeAutoNameUnnamedSession(
      sessionId,
      deriveAutoTitleSeed(titleQueued, autoTitleFallbackLabels()),
      agentKind,
    );
  if (deviceLinkRemote && remoteRecord) {
    // Match ordinary remote sends: the first steer attempt also belongs to the
    // outbox pump, so an invoke timeout cannot keep Send disabled. Auto-title
    // follows the local acceptance point and permanent failure restores text.
    if (materializationPending) remoteRecord.onMaterializationReady = commitAutoTitle;
    else commitAutoTitle();
    remoteRecord.composerResolvedOptimistically = true;
    _disposedLiveErrorIntents.delete(sessionId);
    void pumpRemoteOptimisticSends(sessionId);
    recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
    return true;
  }

  const steerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  return steerApi.input
    .steer(sessionId, queued, { touchUserSend: true })
    .then(async (ok) => {
      if (ok) {
        _disposedLiveErrorIntents.delete(sessionId);
        commitAutoTitle();
        requestInputProjection(sessionId);
        recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
        return true;
      }
      // steer 失败后拉一次权威 projection:投递结果不确定时 coordinator 会把这条
      // 消息物化进暂停队列(ack 超时 / post-send abort)。物化即"已处置"——文本
      // 由队列行接管显示,这里必须返回 true 让 composer 清空草稿,否则用户面前
      // 同时存在暂停行 + 草稿,再次发送会双份消费(review #939 第五轮)。
      try {
        const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
        const latest = await operation.api.input.getProjection(sessionId);
        const latestHasQueuedItem = latest.pendingQueue.some((q) => q.clientId === queued.clientId);
        if (!applyInputProjectionOperationResponse(sessionId, operation, latest)) {
          rollbackOptimisticSteer();
          return false;
        }
        if (latestHasQueuedItem) {
          // 物化进队列 = 这条输入已被主端接管、日后会派发,与受理同等 —— 起名也要
          // 跟上,否则纯附件/fork 之后的第一句话恰好在这条不确定路径上不改名
          // (review P1)。是否真该改名仍由 main 权威判定。
          _disposedLiveErrorIntents.delete(sessionId);
          commitAutoTitle();
          recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
          return true;
        }
      } catch (err) {
        log.warn('steer materialization check failed:', err);
      }
      rollbackOptimisticSteer();
      return false;
    })
    .catch((err) => {
      // 远端 lazy-create/startSession 抛的 [REMOTE_*] 不可恢复错误走 IPC reject 落这里
      // (不经 stream error event reducer)。保留已知 code 的 wrapper，让 ErrorBanner
      // 选择可操作的 provider 指引；未知 code 仍由 helper 解码为通用本地化摘要。
      const message = remoteErrorMessageForBanner(err);
      rollbackOptimisticSteer();
      setState(sessionId, (s) => ({
        ...s,
        error: message,
        usageLimitRecovery: null,
        recoverableError: null,
        errorRetryText: null,
      }));
      return false;
    });
}

/** 被拦消息重发在途集合(clientId):find 与撤气泡之间隔一个会话行 await,
 *  连点两次会重发两条——in-flight 守卫把第二次挡在门口。 */
const resendBlockedInFlight = new Set<string>();

/**
 * 订阅槽①:被拦消息经消息流编辑铅笔重发(UserMessageEditBox 的 commit 覆盖)。
 * 被拦消息从未落库、无 turn 可 rewind,所以走普通 sendMessage(不 rewind);
 * **不 bypass 钩子**——用户改干净了自然通过,没改干净就再次被拦(拦截即
 * 发不出去,没有强制放行)。newText = 编辑后的文本。发送参数从会话行现取。
 * 失败抛错,让 EditBox 保留编辑态。
 */
async function resendBlockedMessage(
  sessionId: string,
  clientId: string,
  newText: string,
  opts?: {
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
  },
): Promise<void> {
  if (!sessionId || !clientId) throw new Error('resendBlockedMessage: missing session/client id');
  if (resendBlockedInFlight.has(clientId)) return;
  const state = getOrCreateState(sessionId);
  const msg = state.messages.find((m) => m.clientId === clientId && m.blockedByGhost);
  if (!msg) throw new Error('resendBlockedMessage: message not found');
  // 会话行读取也是本次用户重发的一部分；token 必须在第一个 await 前登记。
  const finishAgentSendDispatch = tryBeginAgentSendDispatch(sessionId);
  if (!finishAgentSendDispatch) throw new Error('Agent switch is still in progress');
  resendBlockedInFlight.add(clientId);
  try {
    const row = await sessionService.get(sessionId);
    if (!row.workingDir || !row.model)
      throw new Error('resendBlockedMessage: session row missing model/workingDir');
    // 先撤掉被拦气泡(重发会 push 一条新 clientId 的乐观气泡,避免两条并存)。
    setState(sessionId, (s) => ({
      ...s,
      messages: s.messages.filter((m) => m.clientId !== clientId),
    }));
    try {
      const dispatched = await sendMessage(
        sessionId,
        newText,
        row.model,
        row.effort ?? 'medium',
        row.permissionMode ?? 'default',
        row.workingDir,
        msg.retryFiles,
        msg.retryMentions,
        opts?.quotesEncoded ||
          opts?.agentReferences?.length ||
          opts?.pastedTextRanges?.length ||
          opts?.slashCommandRanges !== undefined
          ? {
              ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
              ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
              ...(opts?.pastedTextRanges?.length
                ? { pastedTextRanges: opts.pastedTextRanges }
                : {}),
              ...(opts?.slashCommandRanges !== undefined
                ? { slashCommandRanges: opts.slashCommandRanges }
                : {}),
            }
          : undefined,
      );
      if (!dispatched) throw new Error('resendBlockedMessage: enqueue failed');
    } catch (err) {
      // 派发失败:把被拦气泡塞回原处再抛——气泡一撤 EditBox 即随组件卸载,
      // "失败抛错让 EditBox 保留编辑态"的承诺就落空了,用户编辑的文本会凭空
      // 消失。恢复后气泡仍是被拦态,用户可再点编辑重试。
      setState(sessionId, (s) =>
        s.messages.some((m) => m.clientId === clientId)
          ? s
          : { ...s, messages: [...s.messages, msg] },
      );
      throw err;
    }
  } finally {
    resendBlockedInFlight.delete(clientId);
    finishAgentSendDispatch();
  }
}

function steerQueuedMessage(sessionId: string, clientId: string): Promise<boolean> {
  if (!sessionId || !clientId) return Promise.resolve(false);
  // Capture the target before entering the dispatch coordinator. A relay
  // reconnect may clear remoteProjectsStore while the coordinator is waiting;
  // retrying through makerApiFor(sessionId) in that window would address the
  // controller's local maker instead of the queued message's host.
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const steerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  const current = getOrCreateState(sessionId);
  const queued = current.pendingQueue.find((q) => q.clientId === clientId);
  if (!queued) {
    // 行已被 drain/移除但 UI 还没刷过来 (race)。留痕 + 拉 projection 重同步。
    log.warn('steerQueuedMessage rejected: clientId not in pendingQueue mirror', {
      sessionId,
      clientId,
    });
    requestInputProjection(sessionId);
    return Promise.resolve(false);
  }
  if (!canStartQueuedSteer(current, clientId)) {
    // 同 steerMessage: 静默拒绝必须留痕, 并自愈可能 stale 的镜像。
    log.warn('steerQueuedMessage rejected: steering marker present in mirror', {
      sessionId,
      clientId,
      steeringQueueClientIds: current.steeringQueueClientIds,
      queueAbortPending: current.queueAbortPending,
    });
    requestInputProjection(sessionId);
    return Promise.resolve(false);
  }
  if (queued.held === true) {
    // 这条是用户设的停点:先拦在发起侧,不白跑一次 IPC;宿主仍会按自己的队列再判一次,
    // 因为投影可能还没收到别处设下的停点。
    log.warn('steerQueuedMessage rejected: queued message is paused', {
      sessionId,
      clientId,
    });
    requestInputProjection(sessionId);
    return Promise.resolve(false);
  }
  return withAgentSendDispatch(
    sessionId,
    () => Promise.resolve(false),
    () => {
      // #2194 (Codex review P1): main 的 steer 在返回成功**之前**就
      // persistAcceptedUserMessage，onCreated 推送可能抢在回执登记前把该行
      // 基线化为外部消息——校验通过后、IPC 之前先登记，确定失败再回滚
      // （unmark 不会复活已 purge 会话的条目）。
      markLocalSentUserMessage(sessionId, clientId);
      return steerApi.input
        .steer(sessionId, queued, {
          removeFromQueue: true,
          ...getRemoteInputClearBoundaryOpts(sessionId),
        })
        .then((ok) => {
          if (!ok) unmarkLocalSentUserMessage(sessionId, clientId);
          requestInputProjection(sessionId);
          return ok;
        })
        .catch((err) => {
          unmarkLocalSentUserMessage(sessionId, clientId);
          // 远端 lazy-create/startSession 抛的 [REMOTE_*] 不可恢复错误走 IPC reject 落这里
          // (不经 stream error event reducer),同样要解码成 i18n 文案,别裸显 bracket code。
          const message = remoteErrorMessageForBanner(
            err instanceof Error ? err.message : String(err),
          );
          setState(sessionId, (s) => ({
            ...s,
            error: message,
            usageLimitRecovery: null,
            recoverableError: null,
            errorRetryText: null,
          }));
          return false;
        });
    },
  );
}

/**
 * User-initiated stop. NOT called on session switch — that was the bug we
 * are fixing. Only fires when the user clicks the Stop button (or any other
 * explicit intent to abort).
 *
 * Queue semantics (2026-06): Stop no longer means "clear or shift gears" when
 * there are pending messages. If the caller keeps the queue, Stop aborts the
 * current turn and puts the queue into an explicit paused state; only the
 * queue's Continue button resumes drain. This avoids the old surprise where a
 * user stopped the current task but the next queued message immediately fired.
 */
function stopSession(
  sessionId: string,
  opts?: {
    keepQueue?: boolean;
    pauseQueue?: boolean;
    expectedClearBoundaryMs?: number | null;
  },
): void {
  if (!sessionId) return;
  // 用户主动 Stop：这个会话是他在盯的，行要留全（MEM-OPT-3 不按后台会话压它）。
  _locallyEngagedSessions.add(sessionId);
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  // Stop 的乐观终态必须立即作废此前同源查询与旧操作；不能等响应回来，
  // 否则旧结果会在 abort 往返期间把刚清掉的 owner 重新写回。先推进再捕获，
  // 让 Stop 自己的权威响应仍属于新代际。
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
  const clearBoundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const stopRequestId = crypto.randomUUID().slice(0, 8);
  const stopOpts = { ...opts, ...clearBoundaryOpts, stopRequestId };
  log.info('explicit stop sent', { request: stopRequestId });
  operation.api.input
    .stop(sessionId, stopOpts)
    .then((projection) => {
      applyInputProjectionOperationResponse(sessionId, operation, projection);
    })
    .catch((err) => log.warn('maker.input.stop failed:', err));
  // 控制请求必须先跨过 preload IPC。事故现场积压了 1,500+ 条大体积 tool/DB 事件；
  // 本地文本与 DB 批次收口即便变慢，也不能把真正的 turn/interrupt 挡在它们后面。
  flushPendingTextDelta(sessionId);
  setState(sessionId, (s) => {
    const id = s.streamingClientId;
    const retainedAsync = retainAsyncQuestions(s);
    const retainedAsyncIds = new Set(
      (retainedAsync.pendingAskUserQueue ?? []).map((q) => q.requestId),
    );
    // F7.6 / FP-3: expire blocking pending ask_user + plan_review messages on stop,
    // while keeping retained async questions pending so answering later still updates their bubble.
    const msgs = removeResumePendingCards(
      s.messages.map((m) => {
        if (id && m.clientId === id) return { ...m, isStreaming: false };
        if (
          m.role === 'ask_user' &&
          m.askUserStatus === 'pending' &&
          (!m.askUserRequestId || !retainedAsyncIds.has(m.askUserRequestId))
        ) {
          return { ...m, askUserStatus: 'expired' as const };
        }
        if (m.role === 'plan_review' && m.planReviewStatus === 'pending') {
          return { ...m, planReviewStatus: 'expired' as const };
        }
        return m;
      }),
    );

    return {
      ...s,
      messages: msgs,
      streamingClientId: null,
      streamingText: '',
      isStreaming: false,
      recoverableError: null,
      activeTurnRetryText: null,
      errorRetryText: null,
      pendingPermission: null,
      continuationTurnClientId: null,
      ...retainedAsync,
      pendingPlanReview: null,
      // 用户主动 Stop:wake 型 running 任务标 stopped、唤醒桥接清零,让 running
      // 快照立即回落。只收 wake 型——后台 bash / codex 任务不因 interrupt 而死,
      // 全标会造成 tasks 面板窗口期显示错(review P2)。若 SDK 侧任务实际还活着,
      // 后续 task_progress 会把条目翻回 running,状态自愈。
      taskUpdates: stopRunningAgentTasks(s.taskUpdates, 'wake'),
      pendingTaskWake: 0,
      pendingTaskWakeDuringTurn: 0,
      pendingTaskWakeStarted: false,
      turnStoppedByUser: true,
      agentStatus: {
        status: 'Idle',
        // Preserve all token/cost values — ring keeps showing last known context capacity
        tokenUsage: s.agentStatus.tokenUsage,
        costUsd: s.agentStatus.costUsd,
        contextTokens: s.agentStatus.contextTokens,
        contextWindow: s.agentStatus.contextWindow,
        isRunning: false,
        startedAt: null,
        ...stoppedTurnClock(s.agentStatus),
      },
    };
  });

  // No immediate drain here. If pauseQueue=true, Continue may clear queuePaused
  // before the abort has actually settled, so queueAbortPending keeps the drain
  // closed until the abort promise or a turn boundary releases it.
}

/**
 * F-QUEUE-3 legacy helper: Pop the most recently enqueued (un-dispatched) user
 * message and write its text back to the ChatInput composer.
 *
 * The current Stop button no longer calls this. Stop now pauses the queue; this
 * helper is kept for any explicit "undo queued draft" affordance that may come
 * back later.
 *
 * Returns true when a queued message was popped (caller should NOT proceed to
 * abort), false when the queue was empty (caller should run stopSession).
 *
 * F-QUEUE-DEFER (2026-05): bubble is no longer pushed at sendMessage time, so
 * the historical messages.filter(clientId) below is a no-op for tail entries
 * (they never had a bubble). Kept for safety in case a future code path pushes
 * a bubble before queueing.
 *
 * Behavior:
 *  - Removes the tail QueuedMessage from `pendingQueue`.
 *  - Overwrites the composer draft with the queued text (attachments are
 *    intentionally dropped — a future enhancement could deserialize them).
 *  - Does NOT call abort and does NOT touch isStreaming / pendingPermission /
 *    pendingAskUser / pendingPlanReview — the in-flight turn keeps running.
 */
function popQueueTail(sessionId: string): boolean {
  if (!sessionId) return false;
  const current = getOrCreateState(sessionId);
  const result = popQueueTailState(current);
  if (!result.tail) return false;

  setState(sessionId, () => result.state);

  // Notify ChatInput's draft subscriber so it force-setContent the editor.
  // Default (non-silent) so the listener fires.
  saveComposerDraft(sessionId, {
    text: plainTextToTiptapDoc(result.tail.text),
    attachments: [],
  });

  return true;
}

/**
 * 用户点了 live 横幅的重试或关闭:这次错误算已处置。尾部横幅跳过同一 persistId,
 * 并尽快把即将/已经落库的 error 行标 dismissed。离开视图不会走这里。
 */
function disposeLiveErrorPersist(sessionId: string): Promise<boolean> {
  const state = sessions.get(sessionId);
  const persistId = state?.errorPersistId;
  if (persistId) {
    return markLiveErrorRowDisposed(sessionId, persistId);
  }
  const pending = currentPendingErrorRow(sessionId);
  if (pending) {
    return pending.then((id) => (id ? markLiveErrorRowDisposed(sessionId, id) : false));
  }
  if (!state?.error) return Promise.resolve(false);
  const tailRowId = getLiveErrorMessageClientId(state);
  const persistPromise = tailRowId ? markLiveErrorRowDisposed(sessionId, tailRowId) : Promise.resolve(false);
  _disposedLiveErrorIntents.set(sessionId, {
    text: state.error,
    queueIds: new Set(state.pendingQueue.map((item) => item.clientId)),
  });
  return persistPromise;
}

function currentPendingErrorRow(sessionId: string): Promise<string | undefined> | undefined {
  const pending = _deferredTurnErrorPersist.get(sessionId);
  return pending && pending.epoch === (_liveErrorEpoch.get(sessionId) ?? 0) ? pending.promise : undefined;
}

function matchesRetriedInput(
  head: AgentInputQueuedMessage | undefined,
  recovery: AgentInputRecovery,
  preRetryQueueIds: Set<string>,
): boolean {
  if (!head || !recovery) return false;
  if (recovery.kind === 'queue-head') return head.clientId === recovery.clientId;
  if (preRetryQueueIds.has(head.clientId) || head.autoResume) return false;
  const failed = recovery.item;
  if (head.supersedesUserClientId === failed.clientId) return true;
  const sourceId = failed.retrySourceClientId ?? failed.supersedesUserClientId ?? failed.clientId;
  return head.originalSyntheticTrigger === 'continue' && head.retrySourceClientId === sourceId;
}

function markLiveErrorRowDisposed(sessionId: string, clientId: string): Promise<boolean> {
  setState(sessionId, (s) =>
    s.disposedErrorPersistId === clientId ? s : { ...s, disposedErrorPersistId: clientId },
  );
  return dismissErrorTailMessage(sessionId, clientId).then((persisted) => {
    // 落库失败时 errorDismissed 已回滚;这里一并撤掉跳过标记,让尾部错误提示重新出现、
    // 用户可以再关一次。否则提示被藏着,重启后这一行又冒出来。
    if (!persisted && sessions.get(sessionId)?.disposedErrorPersistId === clientId) {
      setState(sessionId, (s) =>
        s.disposedErrorPersistId === clientId ? { ...s, disposedErrorPersistId: null } : s,
      );
    }
    return persisted;
  });
}

/**
 * 返回 live 横幅拥有的精确落库行；旧 Host 没有绑定时才按尾部与文案安全认领。
 *
 * 错误落库后若用户没在看这个任务(或之后离开过)，live 横幅会交给历史错误卡，绑定一并清掉；
 * main 的输入投影仍带着这次错误，之后任何一次投影(打开任务、队列变化、协同派活等)都会把
 * live 横幅重新点亮，但投影只有错误文案、没有它对应的行，也没有错误代次。所以不在交接时
 * 保留绑定：后来的新错误(远程断线期间漏收的新一轮、scheduler 发送前失败直接换掉错误等)
 * 可能不经过新一轮启动就顶替旧错误，保留的绑定会被错用到新错误上，关闭标掉的是旧行。
 *
 * 改在显示/关闭时按当前看到的内容认领：共享尾部选择器找到未处置的 error 行
 * (跳过位置/模型/历史边界卡)，且文案与 live 横幅一致(liveErrorTextMatchesRow)，才认为
 * 是同一次错误。历史未加载、已有真实进展或文案不同就不认领，不会标到无关行。
 * 关闭的错误可能还没落库：尾部仍是同文案的旧行时，这里会把旧行一起标掉(它不在尾部之后
 * 就不再显示，没有可见影响)，真正那一行由 claimDisposedLiveErrorRow 等它落库后补标。
 */
export function getLiveErrorMessageClientId(
  state: Pick<SessionChatState, 'error' | 'errorPersistId' | 'historyLoaded' | 'messages' | 'disposedErrorPersistId'>,
): string | null {
  if (!state.error) return null;
  if (state.errorPersistId) return state.errorPersistId;
  if (!state.historyLoaded) return null;
  const tail = findErrorTailMessage(state.messages, state.disposedErrorPersistId);
  return tail && isUndisposedErrorRowFor(tail, state.error, state.disposedErrorPersistId)
    ? tail.clientId
    : null;
}

function isUndisposedErrorRowFor(
  row: ChatMessage,
  liveText: string,
  disposedErrorPersistId: string | null,
): boolean {
  return (
    row.role === 'error' &&
    !row.errorDismissed &&
    row.clientId !== disposedErrorPersistId &&
    typeof row.content === 'string' &&
    liveErrorTextMatchesRow(liveText, row.content, row.errorReason ?? undefined)
  );
}

/**
 * live 横幅文案是否就是这条错误(行 message / 投影 message + reason)。横幅有两种来源:
 * - error 事件写入：liveErrorBannerText(message, reason)。行 message 与事件 message 经同一
 *   redactSensitiveText 落库，事件附带的 errorStatus 不落库，所以横幅末尾的「(HTTP 4xx)」
 *   后缀去掉再比；
 * - 投影点亮：coordinator 记录的是同一条 message 原文，直接相等。
 */
function liveErrorTextMatchesRow(
  liveText: string,
  message: string,
  reason: string | undefined,
): boolean {
  if (liveText === message) return true;
  const bannerText = liveErrorBannerText(message, reason);
  return liveText === bannerText || liveText.replace(/ \(HTTP \d{3}\)$/, '') === bannerText;
}

/**
 * 当前未绑定的 live 横幅是不是刚被关掉的那次错误重新亮起来(例如关闭请求返回前，已在途的
 * 同文案投影又把它点亮)。是的话落库信号不能绑到它：绑上后这一行就算「属于当前横幅」，走不到
 * 补标，关闭请求随后清掉横幅，这一行仍未处置，刷新后又出现。
 * 意图有效期内同文案的横幅只可能是这种重亮：新错误要经过新一轮启动、新队列项或文案不同的
 * 投影，这些都会先作废意图(见 claimDisposedLiveErrorRow)。
 * 两边都是横幅文案，可能分别来自 error 事件和投影，所以两个方向各按行口径比一次。
 */
function disposedIntentCoversLiveError(sessionId: string, state: SessionChatState): boolean {
  const intent = _disposedLiveErrorIntents.get(sessionId);
  if (!intent || !state.error) return false;
  const reason = state.errorReason ?? undefined;
  return (
    liveErrorTextMatchesRow(intent.text, state.error, reason) ||
    liveErrorTextMatchesRow(state.error, intent.text, reason)
  );
}

/**
 * 关闭(或重试)走了兜底的 live 错误，等它的行落库后补标 dismissed。
 *
 * 时序：旧错误 A 已交给历史、尾部是 A；投影点亮同文案的新错误 B(没有绑定)；B 的落库信号
 * 到达前用户点了关闭。兜底只能看到尾部的 A，标掉 A 后 B 落库仍未处置，刷新后又出现。
 * 所以关闭时登记意图(横幅文案 + 当时的队列快照)，之后第一条不属于当前横幅的落库信号带着
 * persistId 到这里：读最新一页历史找到这一行，是未处置的 error 行且文案对得上就标 dismissed
 * (远程任务经 dismissErrorTailMessage 走隧道写被控端)。
 *
 * 直接读权威历史而不是等内存窗口重载：落库信号到达时这一行一定已写入；当前视图不会因此
 * 重载，后台任务要等用户再打开才重载，等它会让刷新/重启前这一行一直未处置。标记时同时设
 * disposedErrorPersistId，并发的历史重载即使先读到未处置的旧值，尾部横幅也会跳过它。
 *
 * 作废(之后同文案的行不再补标)：读到一条 error 行后(对上就标，对不上说明已是别的错误)；
 * 新一轮启动、新的队列项、本窗口发送/插话被受理、UI 触发；投影带来文案不同的新错误；/clear、
 * 删除、归档、LRU 驱逐。不设时间上限：新错误都要经过上面某一条，远程落库慢时也不该丢标记。
 * 剩余边界：作废之前落库的同文案新错误也会被标掉——它正是用户刚关掉的那种错误。
 */
function claimDisposedLiveErrorRow(sessionId: string, persistId: string): void {
  const intent = _disposedLiveErrorIntents.get(sessionId);
  if (!intent) return;
  void listMessagesFor(sessionId)
    .then((rows) => {
      if (_disposedLiveErrorIntents.get(sessionId) !== intent) return;
      const row = rows.find((m) => m.clientId === persistId);
      const mapped = row ? mapServerMessages([row])[0] : undefined;
      if (mapped?.role !== 'error') return;
      _disposedLiveErrorIntents.delete(sessionId);
      if (!isUndisposedErrorRowFor(mapped, intent.text, null)) return;
      markLiveErrorRowDisposed(sessionId, persistId);
    })
    .catch((err: unknown) => log.warn('read persisted error row for dismiss failed:', err));
}

function invalidateDisposedLiveErrorIntentOnTransition(
  sessionId: string,
  prev: SessionChatState,
  next: SessionChatState,
): void {
  const intent = _disposedLiveErrorIntents.get(sessionId);
  if (!intent) return;
  const turnStarted = !prev.agentStatus.isRunning && next.agentStatus.isRunning;
  // 本端乐观排进来、主进程还没收下的项不算：发送可能随后被拒、撤回，受理时由发送路径作废。
  const queueGrew =
    prev.pendingQueue !== next.pendingQueue &&
    next.pendingQueue.some(
      (item) => item.isPendingEnqueue !== true && !intent.queueIds.has(item.clientId),
    );
  if (turnStarted || queueGrew) _disposedLiveErrorIntents.delete(sessionId);
}

/** 取消账号限额重置后的自动继续:错误与手动重试保留,只撤等待。 */
function cancelUsageLimitWait(sessionId: string): void {
  if (!sessionId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.cancelUsageLimitWait(sessionId, boundaryOpts)
      : input.cancelUsageLimitWait(sessionId),
  ).catch((err) => log.warn('cancelUsageLimitWait failed:', err));
  // 不乐观清除：以主进程返回的投影为准。取消失败时等待仍会到点执行，提示必须留着。
}

/**
 * Dismiss the error banner without retrying. Also disposes the bound persist row
 * so the same error does not reappear as a tail banner in this view.
 */
function clearError(sessionId: string): Promise<boolean> {
  if (!sessionId) return Promise.resolve(false);
  const disposed = disposeLiveErrorPersist(sessionId);
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts ? input.clearError(sessionId, boundaryOpts) : input.clearError(sessionId),
  ).catch((err) => log.warn('clearError failed:', err));
  setState(sessionId, (s) => {
    if (
      s.error == null &&
      s.usageLimitRecovery == null &&
      s.recoverableError == null &&
      s.errorRetryText == null &&
      s.errorPersistId == null
    ) {
      return s;
    }
    return {
      ...s,
      error: null,
      usageLimitRecovery: null,
      errorReason: null,
      reconnectHandoff: undefined,
      toolLoop: null,
      outputLimit: null,
      recoverableError: null,
      errorRetryText: null,
      errorPersistId: null,
    };
  });
  return disposed;
}

function retryLastError(
  sessionId: string,
  expected?: { expectedQueueHeadClientId: string; expectedSwitchRevision: number },
  opts?: { ownerConfirmed?: boolean; confirmedRecoveryClientId?: string },
): Promise<void> {
  if (!sessionId) return Promise.resolve();
  // 续跑语义在 main:coordinator 判定失败 turn 已有 assistant 产出时,用共享英文
  // 常量 CONTINUE_AFTER_ERROR_PROMPT 替代重发原文(shared/interruptedTurn.ts),
  // renderer 不传文案、不做判定。
  // retryLastError 在 main 内会先 await 历史查询再入队，必须从点击时刻起占住与
  // Agent 切换共享的发送 token；否则后点的切换能越过这段查询，让重试改由新 Agent 执行。
  // #2194 (review P1): 人工 Retry 是本地意图，但重试项由 main 在
  // performRetryLastError 以**新 clientId** 生成，发送侧登记不到。权威归属：
  // 人工 retry 的零产出克隆项自带 `supersedesUserClientId`（仅 manual 非 auto
  // 路径设置，见 agent-input-coordinator.ts），直接按字段辨认——不猜队首差分
  // （异步窗口内可能混入外部入队）、不做文本猜测（维护者口径，#2222）。
  // 有产出分支的隐藏续跑指令由 main 显式清掉 supersedes 字段，但它同样是本次
  // 点击的产物：按 `originalSyntheticTrigger === 'continue'` 且非 autoResume
  // 辨认（auto 自动续跑不是用户动作，不标记；Codex review P1）。
  // queue-head（派发前失败）分支 main 原样重发**既有队首项**——没有新
  // clientId、没有 supersedesUserClientId。以点击时刻镜像的 inputRecovery
  // （projection 线上自带字段）取权威 clientId；重载后内存标记丢失时，续跑
  // 落库的新行仍能识别为本端意图（Codex review P2）。
  const clickedState = sessions.get(sessionId);
  const preRetryRecovery = clickedState?.inputRecovery ?? null;
  // A projection can clear the banner or install a new error before the IPC settles.
  // Keep only the clicked row (or its already pending persistence receipt).
  const clickedErrorRow = clickedState?.error
    ? clickedState.errorPersistId ?? currentPendingErrorRow(sessionId)
      ?? getLiveErrorMessageClientId(clickedState)
    : null;
  const incarnation = sessionIncarnations.get(sessionId);
  const preRetryQueueHeadClientId =
    preRetryRecovery?.kind === 'queue-head' ? preRetryRecovery.clientId : null;
  // 点击时刻的队列快照：回执里只登记**新出现**的项。点击前就在队列里的外部
  // 入队项（例如被 main 按文本标记 originalSyntheticTrigger='continue' 的
  // 外部项）不属于本次点击的产物，不能误认（Greptile review P1）。
  const preRetryQueueIds = new Set(
    (clickedState?.pendingQueue ?? []).map((item) => item.clientId),
  );
  // active-turn 重试的产物 clientId 由 main 生成、点击时刻未知，而 main 的
  // scheduleDrain（queueMicrotask）可能抢在 IPC 回执前把产物行落库——但
  // main 的 emit 先于 scheduleDrain，投影事件更早。记下一次性意图（含点击
  // 时刻队列快照），applyInputProjection 凭意图同步认领（Codex review P1）；
  // 回执 settle 时清理。queue-head 分支不产生新项，走下面的 id 预登记。
  if (preRetryRecovery?.kind === 'active-turn') {
    pendingLocalRetryIntents.set(sessionId, { queueIds: preRetryQueueIds });
  }
  // queue-head 重试的 clientId 点击时刻已知，但 main 的 scheduleDrain 经
  // queueMicrotask 在返回 projection 前就会跑，重发的队首行可能抢在回执
  // 回调前落库、被基线化为外部（Codex review P2）：先预登记，回执确认未
  // 生效或 IPC 失败再回滚（会话已 purge 时回滚为 no-op）。
  if (preRetryQueueHeadClientId) {
    markLocalSentUserMessage(sessionId, preRetryQueueHeadClientId);
  }
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const confirmedRecoveryClientId = opts?.ownerConfirmed === true
    && typeof opts.confirmedRecoveryClientId === 'string'
    && opts.confirmedRecoveryClientId.trim().length > 0
    ? opts.confirmedRecoveryClientId.trim()
    : undefined;
  const ownerConfirmed = opts?.ownerConfirmed === true && Boolean(confirmedRecoveryClientId);
  const retryOpts = expected || ownerConfirmed
    ? {
        ...boundaryOpts,
        ...expected,
        ...(ownerConfirmed ? { ownerConfirmed: true, confirmedRecoveryClientId } : {}),
      }
    : boundaryOpts;
  return runAgentDispatchProjectionOperation(sessionId, (input) =>
    retryOpts ? input.retryLastError(sessionId, retryOpts) : input.retryLastError(sessionId),
  ).then(
    ({ projection }) => {
      // 一次性意图的兜底清理：正常路径下 applyInputProjection 已凭意图认领
      // 并消费；未消费时（投影 stale 被丢 / 顺序异常）回执扫描仍是 fallback。
      pendingLocalRetryIntents.delete(sessionId);
      // 扫**回执自带的投影快照**而非当前 state：回执由 main 在 scheduleDrain 之前
      // 同步生成（agent-input-coordinator.ts performRetryLastError 末尾），必然含
      // 本次克隆；drain 可能抢在本回调前消费克隆并推送新投影覆盖 state
      // （Greptile review P1），那时扫 state.pendingQueue 会漏记。
      // 会话在 retry settle 前被 purge 时不登记——否则会把 localSentUserMessageIds
      // 条目重新创建出来（泄漏 + 同 id 会话重建后旧标记复活，Copilot review nit）。
      // purge 本身会清掉预登记，这里直接返回即可。
      if (!sessions.has(sessionId)) return;
      // 本次 retry 生效（outcome 'resumed'）时 main 在 unshift 前同步清掉
      // error / recovery，回执必然双空；superseded / no-op 时 recovery 原样
      // 保留，回执里根本没有本次点击的产物——并发出现在队首的外部 continue
      // 项不得误认（Greptile review P1）。
      const retryTookEffect = projection.error === null && projection.recovery === null;
      if (retryTookEffect) {
        // A concurrent clear can also return an empty error/recovery pair.
        // Main snapshots the retried item at the head before drain can consume it.
        if (clickedErrorRow && matchesRetriedInput(projection.pendingQueue[0], preRetryRecovery, preRetryQueueIds)) {
          void Promise.resolve(clickedErrorRow).then((id) => {
            if (id && sessionIncarnations.get(sessionId) === incarnation) {
              markLiveErrorRowDisposed(sessionId, id);
            }
          });
        }
        for (const item of projection.pendingQueue) {
          if (preRetryQueueIds.has(item.clientId)) continue;
          if (item.supersedesUserClientId) {
            markLocalSentUserMessage(sessionId, item.clientId);
          } else if (
            item.originalSyntheticTrigger === 'continue' &&
            item.autoResume !== true &&
            projection.pendingQueue[0]?.clientId === item.clientId
          ) {
            // 有产出人工 retry 的隐藏续跑指令：合成行渲染 null，不登记则续跑产出
            // 在屏幕外开始（Codex review P1）。auto 自动续跑不标记。
            // 还须是回执队首：retry 生效时 main 把本次续跑指令 unshift 到队首，
            // 且 unshift → getProjection 之间无 await（同步），队首必然是本次
            // 产物；并发的外部入队项只会被压在下面（Greptile review P1）。
            markLocalSentUserMessage(sessionId, item.clientId);
          }
        }
      }
      // queue-head 重试的预登记确认：仅当回执确认本次重试生效（error 清空且
      // recovery 已清）且**队首项仍在回执队列**（被本次 retry 重新武装，main
      // 同步 getProjection 先于 drain）才保留；若已被并发 drain 消费派发
      // （不在队列）或本次 retry 实为 superseded / no-op，回滚预登记——留着
      // 会让该外部行落库时误触发强制回底（Greptile review P1）。
      if (
        preRetryQueueHeadClientId &&
        !(
          retryTookEffect &&
          projection.pendingQueue.some((item) => item.clientId === preRetryQueueHeadClientId)
        )
      ) {
        unmarkLocalSentUserMessage(sessionId, preRetryQueueHeadClientId);
      }
    },
    (err) => {
      // IPC 失败：本次点击没有产生任何效果，清意图 + 回滚 queue-head 预登记。
      pendingLocalRetryIntents.delete(sessionId);
      if (preRetryQueueHeadClientId) {
        unmarkLocalSentUserMessage(sessionId, preRetryQueueHeadClientId);
      }
      throw err;
    },
  );
}

/**
 * silent-stop 耗尽横幅的「继续」按钮:清横幅 + 以合成 UI 动作发一条隐藏续跑指令
 * (复用 CONTINUE_AFTER_ERROR_PROMPT,与 coordinator 失败续跑同语义;renderer 按
 * [UI_ACTION_TRIGGER] 前缀过滤,不渲染气泡)。它走 sendUiTrigger → coordinator
 * enqueue → makerSendTransaction 落库,天然给 main 的 silent-stop 守卫充值额度
 * (点击是真实人类动作)。与 retryLastError 不同:耗尽横幅是 main 合成事件,
 * coordinator 无 recovery 状态,retryLastError 会 no-op,必须走本方法。
 */
function continueAfterSilentStop(sessionId: string): void {
  if (!sessionId) return;
  disposeLiveErrorPersist(sessionId);
  void sendUiTrigger(sessionId, CONTINUE_AFTER_ERROR_PROMPT).then(
    () => {
      setState(sessionId, (s) => ({
        ...s,
        error: null,
        usageLimitRecovery: null,
        errorReason: null,
        reconnectHandoff: undefined,
        toolLoop: null,
        outputLimit: null,
        errorRetryText: null,
        errorPersistId: null,
      }));
    },
    (err) => {
      log.warn('continueAfterSilentStop failed:', err);
    },
  );
}

/**
 * error-tail-banner:「忽略/关闭」会话尾部的 role='error' 行(中断标记行与普通
 * 失败行共用)。乐观更新内存消息的 errorDismissed(banner 判定即时熄灭,切换会话
 * 回来不复现),再走 dismiss-error 持久化(main 侧 merge,不丢原字段)。
 * dismissErrorMessageFor 按会话来源路由:远程会话经隧道写到被控端 DB(allowlist
 * 窄口径写),重连/历史重拉后不复活;老被控端不识别该 channel 时 catch 吞错,
 * 退化为本视图内存隐藏。
 *
 * 返回值 = **是否落库成功**(不会 reject):红点是告警查询的派生投影,调用方必须
 * 等落库完成再重算,否则重算会与这次异步写竞态 —— 读到旧状态就仍判定告警存在,
 * 横幅已消失而红点卡住。远程会话的调用方还要靠这个布尔决定是否发 explicit ack:
 * 隧道写失败时不能清红点,否则横幅已回滚重现而红点没了(PR #879 review P1)。
 *
 * 落库失败时**回滚乐观更新**(errorDismissed 置回 false):否则横幅已被乐观隐藏、
 * 而库里的告警仍在,重算会把红点恢复,用户看到「红点在但没有横幅可处置」,只能重载
 * 才恢复。回滚后横幅重新出现,与红点重新一致,用户可以再试。
 */
function dismissErrorTailMessage(sessionId: string, clientId: string): Promise<boolean> {
  if (!sessionId || !clientId) return Promise.resolve(false);
  const setDismissed = (dismissed: boolean): void => {
    setState(sessionId, (s) => ({
      ...s,
      messages: s.messages.map((m) =>
        m.clientId === clientId && m.role === 'error' ? { ...m, errorDismissed: dismissed } : m,
      ),
    }));
  };
  setDismissed(true);
  // 收敛成 Promise<boolean>:dismissErrorMessageFor 返回 Promise<unknown>(IPC 结果),
  // 调用方只关心「写成功了没有」。
  return dismissErrorMessageFor(sessionId, clientId).then(
    () => true,
    (err: unknown) => {
      log.warn('persist error dismiss failed, rolling back optimistic dismiss:', err);
      setDismissed(false);
      return false;
    },
  );
}

/**
 * F-CLEAR-1: Clear the current session's conversation context.
 * - Stops any running agent query
 * - Resets in-memory state (messages cleared, sdkSessionId nulled)
 * - Persists clearedAt + sdkSessionId=null to the server so old messages
 *   are permanently hidden and the next query starts a fresh conversation
 * - Stays on the same session (no navigation, no new session created)
 */
function clearSession(sessionId: string): Promise<void> {
  if (!sessionId) return Promise.resolve();
  const clearedAt = new Date().toISOString();

  return clearSessionAfterGuard(sessionId, clearedAt);
}

async function clearSessionAfterGuard(sessionId: string, clearedAt: string): Promise<void> {
  if (remoteClearInFlight.has(sessionId)) return;
  remoteClearInFlight.add(sessionId);
  try {
    await clearSessionAfterGuardImpl(sessionId, clearedAt);
  } finally {
    remoteClearInFlight.delete(sessionId);
  }
}

async function clearSessionAfterGuardImpl(sessionId: string, clearedAt: string): Promise<void> {
  // Pin the clear lifecycle to the last known device before any await. The
  // mirror is intentionally cleared below, so live origin lookup is no longer
  // reliable for either clearSession or closeSession.
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  noteRendererClearBoundary(sessionId, clearedAt);
  // Invalidate old history/projection operations before the first network await.
  // The clear guard itself must be the new authority generation, otherwise an
  // older projection can win the race and reinsert pre-clear queue state.
  invalidateMessageHistoryWindow(sessionId);
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  if (remoteDeviceId) {
    // Arm before the first remote await. New sends made while the invoke is
    // pending are accepted into the local optimistic ledger but cannot cross
    // the host's clear boundary.
    armRemoteClearFence(sessionId, remoteDeviceId, clearedAt);
  }
  clearRemoteOptimisticMaterializationRecoveriesForSession(sessionId, {
    preserveComposerTransitions: true,
    markComposerTransitionsPurged: true,
  });
  clearRemoteOptimisticSendsForSession(sessionId);
  // 远程会话:/clear 之后**不会**再有一次"最新页"拉取(唯一写缓存的那条路径),盘上那份
  // 仍是清空前的正文 —— 此刻退出 app,下次离线冷启动就把已经被清掉的对话 hydrate 回来
  // (review: codex P1)。放在守卫之前:无论守卫成功、失败还是超时,缓存都必须消失。
  invalidateRemoteMessageCache(sessionId, remoteDeviceId);
  // Arm main-side clear guards before closing the CLI and clearing renderer state.
  let guardTimeoutId: ReturnType<typeof setTimeout> | undefined;
  let guardResult:
    | { kind: 'projection'; projection: AgentInputProjection }
    | { kind: 'error'; err: unknown }
    | { kind: 'timeout' };
  const clearOperation = beginInputProjectionOperation(sessionId, remoteDeviceId);
  try {
    guardResult = await Promise.race([
      clearOperation.api.input.clearSession(sessionId, clearedAt).then(
        (projection) => ({ kind: 'projection' as const, projection }),
        (err) => ({ kind: 'error' as const, err }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        guardTimeoutId = setTimeout(
          () => resolve({ kind: 'timeout' }),
          CLEAR_SESSION_GUARD_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    guardResult = { kind: 'error', err };
  } finally {
    if (guardTimeoutId) clearTimeout(guardTimeoutId);
  }
  if (guardResult.kind === 'projection') {
    let remoteClearResolved = true;
    if (remoteDeviceId) {
      remoteClearResolved = resolveRemoteClearFenceFromProjection(
        sessionId,
        remoteDeviceId,
        clearedAt,
        guardResult.projection,
        { pump: false },
      );
    }
    applyInputProjectionOperationResponse(sessionId, clearOperation, guardResult.projection);
    if (remoteDeviceId) {
      if (remoteClearResolved) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
      else scheduleRemoteClearRetry(sessionId);
    }
  } else if (guardResult.kind === 'error') {
    const err = guardResult.err;
    log.warn('maker.input.clearSession failed:', err);
    if (remoteDeviceId) {
      noteRemoteClearDispatchError(sessionId, remoteDeviceId, clearedAt, err);
      scheduleRemoteClearRetry(sessionId);
    }
  } else {
    log.warn('maker.input.clearSession timed out; continuing local clear', { sessionId });
    if (remoteDeviceId) scheduleRemoteClearRetry(sessionId);
  }

  _lastViewedAt.delete(sessionId);
  discardPendingTextDelta(sessionId);
  // Close the CLI subprocess entirely (not just interrupt — we want a fresh context).
  // preserveWorkspace: /clear 后停留在同一会话,worktree / cwd 必须原样保留,
  // 否则 onClose 副作用会把活会话的工作区静默 stash+删除(2026-07 实报)。
  const closePromise = clearOperation.api
    .closeSession(sessionId, { preserveWorkspace: true })
    .catch((err) => log.warn('maker.closeSession failed:', err));

  // The remote guard may have been waiting while the user composed another
  // message. Those records belong to the post-clear generation: clear the old
  // transcript, but keep their local optimistic rows until the host accepts
  // them. Pre-clear records were already removed before the guard invoke.
  const postClearOptimisticClientIds = new Set(
    [...(remoteOptimisticSendRecords(sessionId)?.values() ?? [])]
      .filter(
        (record) =>
          isDataOwnerGenerationCurrent(record.dataOwner) &&
          record.clearGeneration === (rendererClearGenerationBySession.get(sessionId) ?? 0),
      )
      .map((record) => record.queued.clientId),
  );

  // Clear in-memory state; preserve isFirstMessage so the view stays in ChatView
  // with an empty message list (matches /clear semantics). The epoch was bumped
  // before the guard await above, so old history responses are already invalid.
  setState(sessionId, (s) => {
    return {
      ...s,
      messages: s.messages.filter(
        (message) => message.isPendingPersist && postClearOptimisticClientIds.has(message.clientId),
      ),
      taskUpdates: new Map(),
      pendingTaskWake: 0,
      pendingTaskWakeDuringTurn: 0,
      pendingTaskWakeStarted: false,
      turnStoppedByUser: false,
      streamingClientId: null,
      streamingText: '',
      isStreaming: false,
      // 窗口清空 → 按构造没有孤岛,模型必须一起清零(与 reloadMessages / trim / demote
      // 同规矩)。漏清的后果不是数据错而是永久降级:covered 刻意保留孤岛区间(到达本次
      // 目标不证明更早的洞都补上了),于是 /clear 之后这个会话永远被判为"不连续",
      // canFocusWithoutJumpLoad 拒绝每一次窗口内命中,每次搜索跳转都白跑一轮补齐
      // (#676 review)。
      historyWindowIslands: EMPTY_WINDOW_ISLANDS,
      // 分页锁归本次重置释放(与 reloadMessages / dropMessagesFromClientId 同规矩):
      // 上面刚 bump epoch 作废了 in-flight 的翻页 / 跳转补齐,而被作废的请求不会(也不该)
      // 代清这把锁 —— 它们分辨不出锁属于哪一代。漏清会让行首守卫把该会话的翻页永久
      // 卡住(#676 review)。
      isLoadingMore: false,
      error: null,
      usageLimitRecovery: null,
      errorReason: null,
      reconnectHandoff: undefined,
      toolLoop: null,
      outputLimit: null,
      recoverableError: null,
      activeTurnRetryText: null,
      errorRetryText: null,
      pendingPermission: null,
      pendingAppPermissions: [],
      pendingAskUser: null,
      pendingAskUserQueue: [],
      askUserDrafts: {},
      pendingPluginSetup: null,
      pendingPluginSetupQueue: [],
      pluginSetupViewerState: 'expanded',
      pluginSetupCommandInFlight: null,
      pluginSetupCommandError: null,
      // F-AUQ-MIN-5: Clear session — wipe viewer state too.
      askUserViewerState: 'expanded',
      // F-AUQ-DRAFT: Clear session also wipes any in-progress draft.
      askUserDraft: null,
      protectedAskUser: undefined,
      parkedProtectedAsks: undefined,
      pendingPlanReview: null,
      pendingIssueConfirm: null,
      pendingGhostGrantConfirm: null,
      pendingGhostGrantConfirmQueue: [],
      pendingInputHandoff: null,
      pendingRemoteDesktopConfirmation: null,
      pendingRemoteDesktopConfirmationQueue: [],
      pendingQueue: s.pendingQueue.filter((item) =>
        postClearOptimisticClientIds.has(item.clientId),
      ),
      steeringQueueClientIds: [],
      queuePaused: false,
      queueAbortPending: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      // F-QUEUE-DEFER: queue panel auto-collapses with the queue.
      queueExpanded: false,
      sdkSessionId: null,
      historyLoaded: true,
      hasMoreMessages: false,
      oldestMessageId: null,
      agentStatus: {
        status: '',
        tokenUsage: 0,
        costUsd: 0,
        contextTokens: 0,
        contextWindow: 0,
        isRunning: false,
        startedAt: null,
        lastStartedAt: null,
      },
    };
  });

  // Persist: null out sdkSessionId (fresh conversation) + set clearedAt
  // device-link 远程会话由被控端 maker:input:clear-session handler 权威落库并广播
  // sessions:patched；控制端本地 DB 没有该 row，不能在这里写。
  if (remoteDeviceId) {
    await closePromise;
    return;
  }
  sessionService
    .update(sessionId, { sdkSessionId: null, clearedAt })
    .then(() => {
      // clearSession 不改变列表成员、也不改变 _count.messages（物理 row 还在）
      // 只 patch 这两个字段同步到 sidebar，别再全量 refresh。
      emitPatch(sessionId, { sdkSessionId: null, clearedAt, updatedAt: clearedAt });
    })
    .catch((err) => log.error('clearSession failed:', err));
  await closePromise;
}

/**
 * F-CMD: Insert a local system card into the message stream.
 * Cindy Make cards are persisted below so the structured card survives reloads;
 * the other command cards remain local-only UI state.
 */
function insertSystemCard(
  sessionId: string,
  cardType:
    | 'help' | 'cost' | 'context' | 'pwd' | 'status' | 'compact' | 'cmd' | 'learn' | 'cindy-make-doctor' | 'cindy-make',
  data?: Record<string, unknown>,
): string | null {
  if (!sessionId) return null;
  const clientId = crypto.randomUUID();
  setState(sessionId, (s) => {
    // learn 卡按 runId 幂等:store 是模块级常驻的,SessionView 卸载重挂
    // (切去 SkillHub 再回来)会重跑恢复逻辑,若已有同 runId 的卡必须跳过,
    // 否则每次切页都多插一张重复卡。setState 内判重保证无竞态。
    if (cardType === 'learn' && data?.runId != null) {
      const exists = s.messages.some(
        (m) => m.systemCardType === 'learn' && m.systemCardData?.runId === data.runId,
      );
      if (exists) return s;
    }
    return {
      ...s,
      messages: [
        ...s.messages,
        {
          clientId,
          role: 'assistant' as const,
          content: '',
          isStreaming: false,
          systemCardType: cardType,
          systemCardData: data,
          isLocalSystemCard: cardType !== 'cindy-make' && cardType !== 'cindy-make-doctor',
          createdAt: new Date().toISOString(),
        },
      ],
    };
  });
  if (
    (cardType === 'cindy-make' || cardType === 'cindy-make-doctor') &&
    data?.modalOnly !== true
  ) {
    enqueueCindyMakeCardPersistence(sessionId, clientId, cardType, data ?? {}, true);
  }
  return clientId;
}

const CINDY_MAKE_CARD_MARKER = '__cindyMakeCard';
const cindyMakeCardQueues = new Map<string, Promise<void>>();
const cindyMakeNewCards = new Set<string>();

/** Persist Cindy Make's structured card in the same message row that renders it. */
function enqueueCindyMakeCardPersistence(
  sessionId: string,
  clientId: string,
  cardType: 'cindy-make' | 'cindy-make-doctor',
  data: Record<string, unknown>,
  creating = false,
): void {
  const key = `${sessionId}:${clientId}`;
  if (creating) cindyMakeNewCards.add(key);
  const previous = cindyMakeCardQueues.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const content = { [CINDY_MAKE_CARD_MARKER]: { type: cardType, data } };
      if (cindyMakeNewCards.has(key)) {
        await messageService.create(sessionId, {
          clientId,
          role: 'assistant',
          content,
        });
        cindyMakeNewCards.delete(key);
      } else {
        await messageService.updateContent(sessionId, clientId, content);
      }
    })
    .catch((error) => {
      log.warn('Failed to persist Cindy Make card:', error);
    })
    .finally(() => {
      if (cindyMakeCardQueues.get(key) === next) {
        cindyMakeCardQueues.delete(key);
      }
    });
  cindyMakeCardQueues.set(key, next);
}

/**
 * learn 卡移到消息流末尾 —— 提案就绪(及每轮修订刷新)时调用:卡片是在
 * /learn 发出时插入的,长叙述输出后它留在会话顶部,用户视线在底部,
 * 「查看提案」入口容易被错过、误以为已装好(Chris 实测反馈)。
 * 卡片保持同一条消息对象(clientId 不变),只调整位置;已在末尾则不动。
 */
function moveLearnCardToEnd(sessionId: string, runId: string): void {
  if (!sessionId || !runId) return;
  setState(sessionId, (s) => {
    const idx = s.messages.findIndex(
      (m) => m.systemCardType === 'learn' && m.systemCardData?.runId === runId,
    );
    if (idx < 0 || idx === s.messages.length - 1) return s;
    const messages = [...s.messages];
    const [card] = messages.splice(idx, 1);
    messages.push(card);
    return { ...s, messages };
  });
}

/**
 * F-CMD: Patch the latest message's `systemCardData` in place. Used by async
 * SystemCard fillers (e.g. /context's IPC roundtrip) — insert with a loading
 * sentinel first, then merge in the resolved payload here.
 *
 * No-op if the latest message is not a system card (defensive: another
 * message could have streamed in between insert + IPC return).
 */
function updateLastSystemCardData(sessionId: string, patch: Record<string, unknown>): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    if (s.messages.length === 0) return s;
    const lastIdx = s.messages.length - 1;
    const last = s.messages[lastIdx];
    if (!last?.systemCardType) return s;
    const messages = s.messages.slice();
    messages[lastIdx] = {
      ...last,
      systemCardData: { ...(last.systemCardData ?? {}), ...patch },
    };
    return { ...s, messages };
  });
}

function updateSystemCardData(
  sessionId: string,
  clientId: string,
  patch: Record<string, unknown>,
): void {
  if (!sessionId || !clientId) return;
  setState(sessionId, (s) => {
    const targetIdx = s.messages.findIndex((m) => m.clientId === clientId && !!m.systemCardType);
    if (targetIdx < 0) return s;
    const target = s.messages[targetIdx];
    const messages = s.messages.slice();
    messages[targetIdx] = {
      ...target,
      systemCardData: { ...(target.systemCardData ?? {}), ...patch },
    };
    return { ...s, messages };
  });
  const current = getSnapshot(sessionId).messages.find((message) => message.clientId === clientId);
  if (
    current?.systemCardType === 'cindy-make' ||
    current?.systemCardType === 'cindy-make-doctor'
  ) {
    if (current.systemCardData?.modalOnly !== true) {
      enqueueCindyMakeCardPersistence(
        sessionId,
        clientId,
        current.systemCardType,
        current.systemCardData ?? {},
      );
    }
  }
}

// Only an accepted Host receipt may commit a question/plan decision. A rejected
// or lost receipt rechecks Host state, keeping a still-pending card and draft.
const questionDecisionsInFlight = new Set<string>();

function submitQuestionDecision(
  sessionId: string,
  requestId: string,
  decision: Record<string, unknown>,
  onAccepted: () => void,
  targetDevice?: string,
  onSettled?: () => void,
): void {
  const key = JSON.stringify([sessionId, requestId]);
  if (questionDecisionsInFlight.has(key)) return;
  questionDecisionsInFlight.add(key);
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  const authority = _inputProjectionAuthorityEpoch.get(sessionId) ?? 0;
  const origin = remoteProjectsStore.getSessionDeviceId(sessionId);
  const isSameSession = () => isDataOwnerGenerationCurrent(owner) &&
    (_messagesEpoch.get(sessionId) ?? 0) === epoch &&
    (targetDevice
      ? getStickySessionDeviceId(sessionId) === targetDevice && !isRemoteTerminalSessionTombstoned(sessionId, targetDevice)
      : remoteProjectsStore.getSessionDeviceId(sessionId) === origin);
  const isCurrent = () => isSameSession() && (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === authority;
  bumpInteractionReconcileEpoch(sessionId);
  void (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const receipt = await Promise.race([
        (targetDevice ? makerApiForDevice(targetDevice) : makerApiFor(sessionId)).resolveInteraction(requestId, decision),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Interaction receipt timeout')), 15_000);
        }),
      ]);
      if (!isCurrent()) return;
      if (receipt?.accepted !== true) throw new Error('Interaction decision was not accepted');
      bumpInteractionReconcileEpoch(sessionId);
      onAccepted();
    } catch (error) {
      if (!isCurrent()) return;
      const state = sessions.get(sessionId);
      // A winning dismissal from another window/Stop remains authoritative.
      if (state?.pendingAskUser?.requestId !== requestId &&
        state?.pendingIssueConfirm?.requestId !== requestId &&
        state?.pendingGhostGrantConfirm?.requestId !== requestId &&
        state?.pendingPlanReview?.requestId !== requestId) return;
      log.warn('Question decision receipt unavailable', error);
      // A rejection may mean either an ended request or paused execution.
      // Read the authoritative snapshot; never infer completion or resend the
      // answer from a missing receipt. Bound this read just like the submission.
      if (timer) clearTimeout(timer);
      try {
        await Promise.race([
          reconcilePendingInteractions(sessionId, isCurrent),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Interaction reconciliation timeout')), 15_000);
          }),
        ]);
      } catch {
        // A disconnected Host cannot prove that the request has ended.
      }
      if (!isCurrent()) return;
      const current = sessions.get(sessionId);
      if (current?.pendingAskUser?.requestId !== requestId &&
        current?.pendingIssueConfirm?.requestId !== requestId &&
        current?.pendingGhostGrantConfirm?.requestId !== requestId &&
        current?.pendingPlanReview?.requestId !== requestId) return;
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    } finally {
      if (timer) clearTimeout(timer);
      questionDecisionsInFlight.delete(key);
      // A relay reset invalidates old receipts, but the same pending card must become retryable.
      if (isSameSession()) onSettled?.();
    }
  })();
}

function parseAskUserImages(raw: unknown): RenderImageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const images: RenderImageAttachment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : '';
    if (!mimeType) continue;
    const originalName = typeof item.originalName === 'string' && item.originalName
      ? item.originalName
      : typeof item.name === 'string' && item.name
        ? item.name
        : 'image';
    if (typeof item.url === 'string' && item.url) {
      const annotationSourceUrl = typeof item.annotationSourceUrl === 'string' && item.annotationSourceUrl
        ? item.annotationSourceUrl
        : undefined;
      const annotationStrokes = annotationSourceUrl && Array.isArray(item.annotationStrokes) && item.annotationStrokes.length > 0
        ? (item.annotationStrokes as ImageRef['annotationStrokes'])
        : undefined;
      images.push({
        url: item.url,
        mimeType,
        originalName,
        ...(annotationSourceUrl && annotationStrokes ? { annotationSourceUrl, annotationStrokes } : {}),
      });
    } else if (typeof item.base64 === 'string' && item.base64) {
      images.push({
        base64: item.base64,
        mimeType,
        ...(originalName ? { originalName } : {}),
      });
    }
  }
  return images.length > 0 ? images : undefined;
}

function syncAskUserDraftAttachmentUrls(): void {
  const key = [...new Set(collectAskUserDraftAttachmentUrls())].sort().join('\n');
  if (key === lastAskUserDraftAttachmentKey) return;
  lastAskUserDraftAttachmentKey = key;
  syncRemoteOptimisticAttachmentUrls();
}

function serializeAskUserImageAttachments(files: readonly AttachedFile[]): Array<Record<string, unknown>> {
  const payload = buildUserMessageAttachmentPayload(files);
  const serialized = payload.serializedFiles ?? [];
  return serialized.flatMap((file, index) => {
    if (file.category !== 'image') return [];
    const source = files[index];
    return [{
      ...file,
      ...(source?.annotated && source.annotationSourceUrl && source.annotationStrokes?.length
        ? {
            annotationSourceUrl: source.annotationSourceUrl,
            annotationStrokes: source.annotationStrokes,
          }
        : {}),
    }];
  });
}

function answerUserQuestion(
  sessionId: string,
  requestId: string,
  answers: Record<string, string>,
  optionsOrAttachments?: AttachedFile[] | { dismissed?: boolean; skippedKeys?: string[]; attachments?: AttachedFile[] },
): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  const options = Array.isArray(optionsOrAttachments)
    ? { attachments: optionsOrAttachments }
    : (optionsOrAttachments ?? {});
  const imageFiles = options.attachments?.filter((file) => file.category === 'image') ?? [];
  const skippedKeys = normalizeAskSkippedKeys(options.skippedKeys);
  const dismissed =
    options.dismissed === true ||
    (Object.keys(answers).length === 0 && !skippedKeys?.length && imageFiles.length === 0);
  if (state.protectedAskUser?.pending.requestId === requestId) {
    if (dismissed) {
      setState(sessionId, (s) => (
        s.protectedAskUser?.pending.requestId === requestId
          ? { ...s, ...removePendingQuestion(s, requestId, true) }
          : s
      ));
      syncAskUserDraftAttachmentUrls();
      return;
    }
    void sendProtectedQuestionSupplement(sessionId, requestId, answers, imageFiles.length ? imageFiles : undefined);
    return;
  }
  if (!allPendingQuestions(getOrCreateState(sessionId)).some((q) => q.requestId === requestId)) return;
  const submittedAnswers = dismissed ? {} : { ...answers };
  const replySummary = dismissed ? '' : formatAskUserReply(submittedAnswers);
  const applyAccepted = (answerImages?: RenderImageAttachment[]) => {
    setState(sessionId, (s) => ({
      ...s,
      protectedAskUser: s.protectedAskUser?.pending.requestId === requestId ? undefined : s.protectedAskUser,
      pendingAskUser: s.pendingAskUser?.requestId === requestId ? null : s.pendingAskUser,
      askUserViewerState: s.pendingAskUser?.requestId === requestId ? 'expanded' : s.askUserViewerState,
      askUserDraft: s.pendingAskUser?.requestId === requestId ? null : s.askUserDraft,
      ...removePendingQuestion(s, requestId, true),
      messages: s.messages.map((m) =>
        m.askUserRequestId === requestId && m.askUserStatus === 'pending'
          ? dismissed
            ? { ...m, askUserStatus: 'expired' as const }
            : {
                ...m,
                askUserStatus: 'answered' as const,
                askUserReply: replySummary,
                askUserAnswers: submittedAnswers,
                ...(skippedKeys?.length ? { askUserSkippedKeys: skippedKeys } : {}),
                ...(answerImages?.length ? { askUserImages: answerImages } : {}),
              }
          : m,
      ),
    }));
    syncAskUserDraftAttachmentUrls();
  };
  if (dismissed || imageFiles.length === 0) {
    submitQuestionDecision(
      sessionId,
      requestId,
      {
        kind: 'ask_user_question',
        answers: submittedAnswers,
        ...(dismissed ? { dismissed: true } : {}),
        ...(!dismissed && skippedKeys?.length ? { skippedKeys } : {}),
      },
      () => applyAccepted(),
    );
    return;
  }
  const materializeKey = `${sessionId}:${requestId}:materialize`;
  if (questionDecisionsInFlight.has(materializeKey)) return;
  questionDecisionsInFlight.add(materializeKey);
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  void (async () => {
    try {
      const materialized =
        (await materializeAnnotatedAttachmentsForSend(imageFiles, sessionId, { burnFailure: 'abort' })) ?? imageFiles;
      if (!isDataOwnerGenerationCurrent(owner) || (_messagesEpoch.get(sessionId) ?? 0) !== epoch) return;
      const latestSession = sessions.get(sessionId);
      if (!latestSession || !allPendingQuestions(latestSession).some((q) => q.requestId === requestId)) return;
      const decisionAttachments = serializeAskUserImageAttachments(materialized);
      const answerImages = buildUserMessageAttachmentPayload(materialized).imageAttachments;
      submitQuestionDecision(
        sessionId,
        requestId,
        {
          kind: 'ask_user_question',
          answers: submittedAnswers,
          ...(skippedKeys?.length ? { skippedKeys } : {}),
          ...(decisionAttachments.length ? { attachments: decisionAttachments } : {}),
        },
        () => applyAccepted(answerImages),
      );
    } catch (error) {
      log.warn('Question image attachment preparation failed', error);
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    } finally {
      questionDecisionsInFlight.delete(materializeKey);
    }
  })();
  // Persistence belongs exclusively to Main's onInteractionResolved, including
  // local sessions. A late renderer write must not overwrite a winning decision.
}

/**
 * Send a delayed answer to an expired/partially-unanswered `ask_user` history card
 * via the ordinary idempotent user-input path, carrying original question context.
 * Strictly for `ask_user` questions: never replays permissions or plan approvals
 * and never treats unanswered items as approved.
 */
async function followUpExpiredAskUser(
  sessionId: string,
  params: {
    requestId?: string;
    questions: AskUserQuestionItem[];
    answers: Record<string, string>;
  },
): Promise<boolean> {
  if (!sessionId || !params.questions.length) return false;
  const state = getOrCreateState(sessionId);
  // If this question is actually still live in the pending queue, focus it instead
  // of sending a duplicate follow-up message.
  if (params.requestId && allPendingQuestions(state).some((q) => q.requestId === params.requestId)) {
    selectAskUserQuestion(sessionId, params.requestId);
    setAskUserViewerState(sessionId, 'expanded');
    return true;
  }
  const modelText = formatAsyncQuestionSupplement(params.questions, params.answers, { late: true });
  const displayText = formatAsyncQuestionReplyDisplay(params.questions, params.answers);
  if (!modelText || !displayText) return false;
  const requestKey = params.requestId || 'history';
  const inflightKey = `${sessionId}:${requestKey}:expired-followup`;
  if (questionDecisionsInFlight.has(inflightKey)) return false;
  questionDecisionsInFlight.add(inflightKey);
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  const origin = getStickySessionDeviceId(sessionId);
  const current = () =>
    isDataOwnerGenerationCurrent(owner) &&
    (_messagesEpoch.get(sessionId) ?? 0) === epoch &&
    getStickySessionDeviceId(sessionId) === origin;
  try {
    const session = await getSessionFor(sessionId);
    if (!current()) return false;
    const answerText = formatAsyncQuestionSupplement(params.questions, params.answers);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(answerText));
    const answerId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (!current()) return false;
    const queued = buildQueuedMessage(
      sessionId,
      displayText,
      session.model,
      session.effort,
      session.permissionMode,
      session.workingDir ?? '',
      undefined,
      undefined,
      undefined,
      { clientId: `question-reply:followup:${requestKey}:${answerId}`, createdAt: new Date().toISOString() },
    );
    queued.text = modelText;
    queued.createOpts = {
      ...queued.createOpts,
      planMode: false,
      agentKind: dbAgentKindToMakerKind(session.agentKind, state.agentKind),
      ...(session.sdkSessionId ? { resumeSessionId: session.sdkSessionId } : {}),
      ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
    };
    const operation = beginInputProjectionOperation(sessionId, origin);
    const latestState = getOrCreateState(sessionId);
    if (latestState.agentStatus.isRunning && !latestState.turnStoppedByUser) {
      const steered = await operation.api.input.steer(sessionId, queued, {
        touchUserSend: true,
        ...getRemoteInputClearBoundaryOpts(sessionId),
      });
      if (steered === true) return true;
      if (steered !== false) throw new Error('Follow-up receipt unavailable');
    }
    if (!current()) return false;
    let projection = await operation.api.input.enqueue(sessionId, queued, {
      sendAtMs: Date.now(),
      ...getRemoteInputClearBoundaryOpts(sessionId),
    });
    if (!current()) return false;
    if (projection.queuePaused && (latestState.turnStoppedByUser || latestState.queuePaused)
        && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
      projection = await operation.api.input.resume(sessionId, { ...getRemoteInputClearBoundaryOpts(sessionId), resumeExecution: false });
    }
    if (!current()) return false;
    applyInputProjectionOperationResponse(sessionId, operation, projection);
    return true;
  } catch (error) {
    if (current()) {
      log.warn('Expired question follow-up was not confirmed', error);
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    }
    return false;
  } finally {
    questionDecisionsInFlight.delete(inflightKey);
  }
}

/** Expired async questions are submitted through the ordinary, idempotent user-input path. */
async function sendProtectedQuestionSupplement(
  sessionId: string,
  requestId: string,
  answers: Record<string, string>,
  attachments?: AttachedFile[],
): Promise<void> {
  const state = getOrCreateState(sessionId);
  const protectedQuestion = state.protectedAskUser;
  if (protectedQuestion?.pending.requestId !== requestId) return;
  const rawImageFiles = attachments?.filter((file) => file.category === 'image') ?? [];
  const hasAttachments = rawImageFiles.length > 0;
  const text = formatAsyncQuestionSupplement(protectedQuestion.pending.questions, answers,
    { late: !state.agentStatus.isRunning || state.turnStoppedByUser, hasAttachments });
  const clear = () => {
    setState(sessionId, (s) => s.protectedAskUser?.pending.requestId === requestId
      ? { ...s, ...removePendingQuestion(s, requestId, true) } : s);
    syncAskUserDraftAttachmentUrls();
  };
  const key = `${sessionId}:${requestId}:supplement`;
  if (questionDecisionsInFlight.has(key)) return;
  questionDecisionsInFlight.add(key);
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  const origin = getStickySessionDeviceId(sessionId);
  // A protected reply outlives the original turn. Terminal events invalidate
  // queue snapshots, not this draft; operation responses keep their own guard.
  const current = () => isDataOwnerGenerationCurrent(owner) &&
    (_messagesEpoch.get(sessionId) ?? 0) === epoch &&
    getStickySessionDeviceId(sessionId) === origin &&
    sessions.get(sessionId)?.protectedAskUser?.pending.requestId === requestId;
  try {
    const materializedAttachments = hasAttachments
      ? ((await materializeAnnotatedAttachmentsForSend(rawImageFiles, sessionId, { burnFailure: 'abort' })) ?? rawImageFiles)
      : undefined;
    if (!current()) return;
    const decisionAttachments = materializedAttachments?.length
      ? serializeAskUserImageAttachments(materializedAttachments)
      : undefined;
    const needsSupplement = await asyncQuestionNeedsSupplement(
      () => makerApiFor(sessionId).resolveInteraction(requestId, {
        kind: 'ask_user_question',
        answers,
        ...(decisionAttachments?.length ? { attachments: decisionAttachments } : {}),
      }),
      async () => {
        if (!current()) return undefined;
        const persistId = protectedQuestion.pending.persistId;
        if (!persistId) return undefined;
        const rows = origin
          ? await aroundMessagesByClientIdForDevice(origin, sessionId, persistId, { radius: 0 })
          : await aroundMessagesByClientIdFor(sessionId, persistId, { radius: 0 });
        return rows.find((row) => row.clientId === persistId && row.role === 'ask_user')?.content;
      }, requestId,
    );
    if (!current()) return;
    if (!needsSupplement) {
      setState(sessionId, (s) => ({ ...s, ...removePendingQuestion(s, requestId, true) }));
      syncAskUserDraftAttachmentUrls();
      return;
    }
    if (!text && !materializedAttachments?.length) { clear(); return; }
    const session = await getSessionFor(sessionId);
    // Exact retries share an ID; an edited answer is a new supplemental input.
    const answerText = formatAsyncQuestionSupplement(protectedQuestion.pending.questions, answers, { hasAttachments });
    const digestSource = materializedAttachments?.length
      ? `${answerText}\0${JSON.stringify(materializedAttachments.map((file) => [file.url ?? '', file.path, file.name, file.size, file.mimeType, file.annotated === true]))}`
      : answerText;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestSource));
    const answerId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (!current()) return;
    // History and the queue show the question and the answer; only the model's copy
    // carries the native reply format and the delayed-answer note.
    const queued = buildQueuedMessage(sessionId,
      formatAsyncQuestionReplyDisplay(protectedQuestion.pending.questions, answers, { hasAttachments }), session.model, session.effort,
      session.permissionMode, session.workingDir ?? '', materializedAttachments, undefined, undefined,
      { clientId: `question-reply:${requestId}:${answerId}`, createdAt: new Date().toISOString() });
    queued.text = text;
    queued.createOpts = { ...queued.createOpts, planMode: false,
      agentKind: dbAgentKindToMakerKind(session.agentKind, state.agentKind),
      ...(session.sdkSessionId ? { resumeSessionId: session.sdkSessionId } : {}),
      ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
    };
    const operation = beginInputProjectionOperation(sessionId, origin);
    // A false steer is a definite rejection. An exception/unknown receipt must
    // never cause a second delivery through enqueue.
    if (state.agentStatus.isRunning && !state.turnStoppedByUser) {
      const steered = await operation.api.input.steer(sessionId, queued, {
        touchUserSend: true, ...getRemoteInputClearBoundaryOpts(sessionId),
      });
      if (steered === true) {
        if (current()) clear();
        return;
      }
      if (steered !== false) throw new Error('Supplement receipt unavailable');
    }
    if (!current()) return;
    let projection = await operation.api.input.enqueue(sessionId, queued, {
      sendAtMs: Date.now(), ...getRemoteInputClearBoundaryOpts(sessionId),
    });
    if (!current()) return;
    if (projection.queuePaused && (state.turnStoppedByUser || state.queuePaused)
        && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
      projection = await operation.api.input.resume(sessionId, { ...getRemoteInputClearBoundaryOpts(sessionId), resumeExecution: false });
    }
    if (!current()) return;
    applyInputProjectionOperationResponse(sessionId, operation, projection);
    clear();
  } catch (error) {
    if (current()) {
      log.warn('Async question supplement was not confirmed', error);
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    }
  } finally {
    questionDecisionsInFlight.delete(key);
  }
}

function respondToPluginSetup(
  sessionId: string,
  requestId: string,
  action: 'run_action' | 'submit_form' | 'cancel',
  actionId?: string,
  values?: PluginSetupInlineFormValues,
): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  const pending = state.pendingPluginSetup;
  if (!pending || pending.requestId !== requestId) return;
  if (state.pluginSetupCommandInFlight && !(action === 'cancel' && isRemoteSession(sessionId) &&
    ((pending.remoteOauth && state.pluginSetupCommandInFlight.action === 'run_action') ||
      ((pending.remoteSecret || pending.remoteConnection) && state.pluginSetupCommandInFlight.action === 'submit_form')))) return;

  const owner = getDataOwnerGeneration();
  const recordRemoteFailure = (command: PluginSetupCommandInFlight, error: unknown) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    setState(sessionId, (current) => {
      if (current.pluginSetupCommandInFlight !== command ||
          current.pendingPluginSetup?.requestId !== requestId ||
          current.pendingPluginSetup.revision !== pending.revision) return current;
      return {
        ...current,
        pluginSetupCommandInFlight: null,
        pluginSetupCommandError: { requestId, revision: pending.revision, code: remotePluginSetupErrorCode(error) },
      };
    });
  };

  const selectedAction = actionId
    ? pending.steps.find((step) => step.action?.id === actionId)?.action
    : undefined;
  if (action === 'run_action') {
    if (!selectedAction || selectedAction.kind === 'inline_form') return;
    if (isRemoteSession(sessionId) && (!pending.remoteOauth || selectedAction.kind !== 'oauth_connect')) return;
  } else if (action === 'submit_form') {
    if (selectedAction?.kind === 'manage_connection' && isRemoteSession(sessionId) && pending.remoteConnection) {
      let value: import('@cindy/device-link').PluginConnectionInput;
      try { value = parsePluginConnectionInput({ host: values?.host, token: values?.value }); }
      catch { return; }
      const step = pending.steps.find(s => s.action?.id === selectedAction.id)!;
      if (pending.terminal || !['pending', 'failed'].includes(step.phase)) return;
      bumpInteractionReconcileEpoch(sessionId);
      const command: PluginSetupCommandInFlight = { requestId, action, actionId: selectedAction.id };
      setState(sessionId, s => ({ ...s, pluginSetupCommandInFlight: command, pluginSetupCommandError: null }));
      void submitRemotePluginConnection(sessionId, { requestId, actionId: selectedAction.id,
        expectedRevision: pending.revision, ghostId: pending.ghost.id, value,
        presentation: createPluginConnectionPresentation(pending, step) }).catch((error) => {
          // Never log the request, provider reply or IPC details from credential input.
          recordRemoteFailure(command, error);
        });
      return;
    }
    if (
      (isRemoteSession(sessionId) && !pending.remoteSecret) ||
      !selectedAction ||
      selectedAction.kind !== 'inline_form' ||
      typeof values?.value !== 'string'
    ) {
      return;
    }
    const value = values.value.trim();
    const field = selectedAction.form.fields[0];
    if (value.length === 0 || value.length > field.maxLength) return;

    bumpInteractionReconcileEpoch(sessionId);
    const command: PluginSetupCommandInFlight = {
      requestId,
      action,
      actionId: selectedAction.id,
    };
    setState(sessionId, (s) => ({ ...s, pluginSetupCommandInFlight: command, pluginSetupCommandError: null }));
    const step = pending.steps.find((s) => s.action?.id === selectedAction.id)!;
    const submission = {
      requestId,
      actionId: selectedAction.id,
      expectedRevision: pending.revision,
      value,
    };
    const operation = isRemoteSession(sessionId)
      ? submitRemotePluginSecret(sessionId, {
          ...submission,
          ghostId: pending.ghost.id,
          presentation: createPluginSecretPresentation(pending, step, field),
        })
      : window.electronAPI.maker.submitPluginSetupInline(submission);
    operation
      .catch((error) => {
        if (isRemoteSession(sessionId)) { recordRemoteFailure(command, error); return; }
        // Do not attach IPC error details here: this path carries a secret.
        log.error('Failed to submit plugin setup form');
        if (sessions.get(sessionId)?.pluginSetupCommandInFlight !== command) return;
        toast.warning(i18n.t('newChat.pluginSetup.error.ACTION_FAILED'));
        setState(sessionId, (s) =>
          s.pluginSetupCommandInFlight === command ? { ...s, pluginSetupCommandInFlight: null } : s,
        );
      });
    return;
  }

  bumpInteractionReconcileEpoch(sessionId);
  const command: PluginSetupCommandInFlight = {
    requestId,
    action,
    ...(actionId ? { actionId } : {}),
  };
  setState(sessionId, (s) => ({ ...s, pluginSetupCommandInFlight: command, pluginSetupCommandError: null }));

  const remoteOauth = isRemoteSession(sessionId) && action === 'run_action' && actionId;
  const operation = remoteOauth
    ? assistRemotePluginOauth(sessionId, { ghostId: pending.ghost.id, requestId, actionId, expectedRevision: pending.revision })
    : makerApiFor(sessionId).resolveInteraction(requestId, {
      kind: 'plugin_setup',
      action,
      ...(actionId ? { actionId } : {}),
      expectedRevision: pending.revision,
    });
  operation
    .catch((err) => {
      if (remoteOauth) { recordRemoteFailure(command, err); return; }
      log.error('Failed to respond to plugin setup:', err);
      setState(sessionId, (s) =>
        s.pluginSetupCommandInFlight === command ? { ...s, pluginSetupCommandInFlight: null } : s,
      );
    });
}

/**
 * Keep the card until the host acknowledges the decision (or dismisses it).
 */
function respondToPermission(sessionId: string, result: CCAgentPermissionResult, appRequestId?: string): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  const selected = (s: SessionChatState) => appRequestId
    ? s.pendingAppPermissions?.find(p => p.requestId === appRequestId) : s.pendingPermission;
  const permission = selected(state);
  if (!permission || permission.submitting) return;
  const { requestId } = permission;
  const update = (patch: Partial<PendingPermission> | null) => setState(sessionId, s => {
    if (appRequestId) return { ...s, pendingAppPermissions: s.pendingAppPermissions?.flatMap(p =>
      p.requestId === requestId ? patch ? [{ ...p, ...patch }] : [] : [p]) };
    return { ...s, pendingPermission: patch && s.pendingPermission ? { ...s.pendingPermission, ...patch } : null };
  });
  const owner = getDataOwnerGeneration();
  const messagesEpoch = _messagesEpoch.get(sessionId) ?? 0;
  const authorityEpoch = _inputProjectionAuthorityEpoch.get(sessionId) ?? 0;
  const origin = remoteProjectsStore.getSessionDeviceId(sessionId);
  const stickyDevice = getStickySessionDeviceId(sessionId);
  const isCurrent = () =>
    isDataOwnerGenerationCurrent(owner) &&
    (_messagesEpoch.get(sessionId) ?? 0) === messagesEpoch &&
    (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === authorityEpoch &&
    remoteProjectsStore.getSessionDeviceId(sessionId) === origin &&
    (!stickyDevice || !isRemoteTerminalSessionTombstoned(sessionId, stickyDevice));
  const hasCurrentCard = () => isCurrent() &&
    !!sessions.get(sessionId) && selected(sessions.get(sessionId)!)?.requestId === requestId;
  bumpInteractionReconcileEpoch(sessionId);

  update({ submitting: true, submissionFailed: false });

  // Bound both local IPC and remote delivery; a lost reply must not disable the
  // card forever. Never resend an allow automatically after an uncertain reply.
  const withReceiptTimeout = async <T>(operation: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Permission receipt timeout')), 15_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  void (async () => {
    try {
      const receipt = await withReceiptTimeout(() => makerApiFor(sessionId).resolveInteraction(requestId, {
        kind: 'permission',
        behavior: result.behavior,
        updatedInput: (result as { updatedInput?: Record<string, unknown> }).updatedInput,
        reason: (result as { message?: string }).message,
        permissionUpdates: Array.isArray(result.updatedPermissions)
          ? result.updatedPermissions
          : undefined,
      }));
      if (!hasCurrentCard()) return;
      if (receipt?.accepted === true) {
        bumpInteractionReconcileEpoch(sessionId);
        update(null);
        return;
      }
      if (receipt?.accepted === false) {
        bumpInteractionReconcileEpoch(sessionId);
        update(null);
        toast.warning(i18n.t('newChat.permissionPrompt.requestEnded'));
        return;
      }
      throw new Error('Missing permission receipt');
    } catch (err) {
      if (!hasCurrentCard()) return;
      log.warn('Permission decision receipt unavailable', err);
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
      try {
        await withReceiptTimeout(() => reconcilePendingInteractions(sessionId, isCurrent));
      } catch {
        // Leave the card retryable when the host cannot be reached at all.
      }
      if (!hasCurrentCard()) return;
      update({ submitting: false, submissionFailed: true });
    }
  })();
}

/**
 * issue_confirm: 把确认卡片结果回给 main(IssueConfirmBridge)并清 pendingIssueConfirm。
 * confirmed=true 时携带卡片当前的 title/body/type(用户编辑版,main 以此为准)、
 * 用户选择的提交身份、平台代发公开署名(publicName)和 renderer 界面语言(uiLanguage)。
 */
function respondToIssueConfirm(
  sessionId: string,
  result:
    | {
        confirmed: true;
        title: string;
        body: string;
        type: 'bug' | 'feature';
        submissionIdentity: IssueSubmissionIdentity;
        publicName?: string;
        uiLanguage: string;
      }
    | { confirmed: false },
): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  if (!state.pendingIssueConfirm || state.pendingIssueConfirm.submitting) return;

  const { requestId } = state.pendingIssueConfirm;
  const device = getStickySessionDeviceId(sessionId) ?? remoteProjectsStore.getSessionDeviceId(sessionId);
  if (device) {
    const setSubmitting = (submitting: boolean) => setState(sessionId, (current) =>
      current.pendingIssueConfirm?.requestId === requestId
        ? { ...current, pendingIssueConfirm: { ...current.pendingIssueConfirm, submitting } } : current);
    setSubmitting(true);
    submitQuestionDecision(sessionId, requestId, { kind: 'issue_confirm', ...result }, () =>
      setState(sessionId, (current) => current.pendingIssueConfirm?.requestId === requestId
        ? { ...current, pendingIssueConfirm: null } : current), device, () => setSubmitting(false));
    return;
  }
  bumpInteractionReconcileEpoch(sessionId);

  // 先清 UI,再回包(同 respondToPermission 的时序)。
  setState(sessionId, (s) => ({ ...s, pendingIssueConfirm: null }));

  makerApiFor(sessionId)
    .resolveInteraction(requestId, result)
    .catch((err) => log.error('Failed to respond to issue confirm:', err));
}

function parseRenameSessionsConfirmItem(
  raw: unknown,
): PendingRenameSessionsConfirm['changes'][number] | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.sessionId !== 'string' ||
    typeof obj.newTitle !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    sessionId: obj.sessionId,
    currentTitle: typeof obj.currentTitle === 'string' ? obj.currentTitle : null,
    newTitle: obj.newTitle,
    workingDir: typeof obj.workingDir === 'string' ? obj.workingDir : null,
    updatedAt: obj.updatedAt,
  };
}

/**
 * rename_sessions_confirm: 把确认卡片结果回给 main(RenameSessionsConfirmBridge)
 * 并清 pendingRenameSessionsConfirm。confirmed=true 不携带可编辑字段,main 以
 * 发起确认时重新 dry-run 得到的变更清单为准。
 */
function respondToRenameSessionsConfirm(
  sessionId: string,
  result: { confirmed: true } | { confirmed: false },
): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  if (!state.pendingRenameSessionsConfirm) return;

  const { requestId } = state.pendingRenameSessionsConfirm;
  bumpInteractionReconcileEpoch(sessionId);

  setState(sessionId, (s) => ({ ...s, pendingRenameSessionsConfirm: null }));

  makerApiFor(sessionId)
    .resolveInteraction(requestId, result)
    .catch((err) => log.error('Failed to respond to rename sessions confirm:', err));
}

/** ghost_grant_confirm 请求 payload 校验(shape 非法整条丢弃,不渲染半残卡)。 */
function parseGhostGrantConfirmRequest(request: {
  requestId: string;
  [k: string]: unknown;
}): PendingGhostGrantConfirm | null {
  const lane = request.lane;
  if (
    lane !== 'attachments' &&
    lane !== 'handoff' &&
    lane !== 'dir' &&
    lane !== 'save_dir' &&
    lane !== 'reveal_path' &&
    lane !== 'fs_write' &&
    lane !== 'workspace' &&
    lane !== 'forge_source' &&
    lane !== 'outside_workdir'
  )
    return null;
  if (typeof request.ghostId !== 'string' || typeof request.ghostName !== 'string') return null;
  const rawItems = Array.isArray(request.items) ? request.items : null;
  if (!rawItems || rawItems.length === 0) return null;
  const items: PendingGhostGrantConfirm['items'] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (
      typeof obj.name !== 'string' ||
      typeof obj.absPath !== 'string' ||
      typeof obj.size !== 'number'
    ) {
      return null;
    }
    items.push({
      name: obj.name,
      absPath: obj.absPath,
      size: obj.size,
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : undefined,
      previewDataUrl: typeof obj.previewDataUrl === 'string' ? obj.previewDataUrl : undefined,
      isDirectory: obj.isDirectory === true ? true : undefined,
      fileCount: typeof obj.fileCount === 'number' ? obj.fileCount : undefined,
    });
  }
  return {
    requestId: request.requestId,
    ghostId: request.ghostId,
    ghostName: request.ghostName,
    lane,
    ...(typeof request.sourceTool === 'string' ? { sourceTool: request.sourceTool } : {}),
    ...(request.operation === 'read' || request.operation === 'write'
      ? { operation: request.operation }
      : {}),
    items,
  };
}

function removePendingGhostGrantConfirm(
  state: SessionChatState,
  requestId: string,
): SessionChatState {
  if (state.pendingGhostGrantConfirm?.requestId === requestId) {
    const [next = null, ...remaining] = state.pendingGhostGrantConfirmQueue;
    return {
      ...state,
      pendingGhostGrantConfirm: next,
      pendingGhostGrantConfirmQueue: remaining,
    };
  }
  if (state.pendingGhostGrantConfirmQueue.some((item) => item.requestId === requestId)) {
    return {
      ...state,
      pendingGhostGrantConfirmQueue: state.pendingGhostGrantConfirmQueue.filter(
        (item) => item.requestId !== requestId,
      ),
    };
  }
  return state;
}

/**
 * ghost_grant_confirm: 把过户确认结果回给 main(GhostGrantConfirmBridge)并按队列
 * 推进下一张卡片。远程会话走 submitQuestionDecision 等宿主回执，失败时对账不丢卡。
 * confirmed=true 表示用户允许本次过户(按本次请求的文件清单整批生效,不可部分勾选——
 * 与 attachments 整批语义一致)。
 */
function respondToGhostGrantConfirm(
  sessionId: string,
  requestId: string,
  result: { confirmed: true; allowDirs?: boolean } | { confirmed: false },
): void {
  if (!sessionId || !requestId) return;
  const state = getOrCreateState(sessionId);
  if (
    state.pendingGhostGrantConfirm?.requestId !== requestId ||
    state.pendingGhostGrantConfirm.submitting
  ) {
    return;
  }

  const device = getStickySessionDeviceId(sessionId) ?? remoteProjectsStore.getSessionDeviceId(sessionId);
  if (device) {
    const setSubmitting = (submitting: boolean) =>
      setState(sessionId, (current) =>
        current.pendingGhostGrantConfirm?.requestId === requestId
          ? {
              ...current,
              pendingGhostGrantConfirm: { ...current.pendingGhostGrantConfirm, submitting },
            }
          : current,
      );
    setSubmitting(true);
    submitQuestionDecision(
      sessionId,
      requestId,
      { kind: 'ghost_grant_confirm', ...result },
      () => setState(sessionId, (current) => removePendingGhostGrantConfirm(current, requestId)),
      device,
      () => setSubmitting(false),
    );
    return;
  }

  bumpInteractionReconcileEpoch(sessionId);
  setState(sessionId, (s) => removePendingGhostGrantConfirm(s, requestId));

  makerApiFor(sessionId)
    .resolveInteraction(requestId, { kind: 'ghost_grant_confirm', ...result })
    .catch((err) => log.error('Failed to respond to ghost grant confirm:', err));
}

/**
 * FP-3: Send a plan-review decision to the main process and clear pendingPlanReview.
 * approved → agent exits plan mode and starts coding; plan_review message → 'approved'
 * feedback  → agent stays in plan mode and revises;     plan_review message → 'revised'
 */
function respondToPlanReview(
  sessionId: string,
  requestId: string,
  approved: boolean,
  feedback?: string,
): void {
  if (!sessionId) return;
  const pending = getOrCreateState(sessionId).pendingPlanReview;
  if (pending?.requestId !== requestId) return;
  const trimmedFeedback = feedback?.trim() || undefined;
  submitPlanReviewDecision(sessionId, requestId, {
    kind: 'plan_review',
    behavior: approved ? 'allow' : 'deny',
    editedPlan: approved ? pending.plan : undefined,
    reason: approved ? undefined : trimmedFeedback,
  }, approved ? 'approved' : 'revised', approved ? undefined : trimmedFeedback);
}

function cancelPlanReview(sessionId: string, requestId: string): void {
  if (!sessionId) return;
  if (getOrCreateState(sessionId).pendingPlanReview?.requestId !== requestId) return;
  submitPlanReviewDecision(sessionId, requestId, {
    kind: 'plan_review', behavior: 'deny', dismissed: true,
  }, 'cancelled');
}

function submitPlanReviewDecision(
  sessionId: string,
  requestId: string,
  decision: Record<string, unknown>,
  status: 'approved' | 'revised' | 'cancelled',
  feedback?: string,
): void {
  submitQuestionDecision(sessionId, requestId, decision, () => setState(sessionId, (s) => ({
    ...s,
    pendingPlanReview: s.pendingPlanReview?.requestId === requestId ? null : s.pendingPlanReview,
    planViewerState: s.pendingPlanReview?.requestId === requestId ? 'expanded' : s.planViewerState,
    lastExpandedPlanViewerState: s.pendingPlanReview?.requestId === requestId ? 'expanded' : s.lastExpandedPlanViewerState,
    messages: s.messages.map((m) =>
      m.role === 'plan_review' && m.planReviewRequestId === requestId && m.planReviewStatus === 'pending'
        ? { ...m, planReviewStatus: status, planReviewFeedback: feedback }
        : m,
    ),
  })));
}

/**
 * FP-edit: Update the in-memory pending plan content as the user types in
 * the Plan Viewer's edit mode. This is purely renderer-side state — the
 * actual disk write is debounced by the UI layer and goes through the
 * `cc-agent:plan-file-write` IPC. We also patch the matching pending
 * plan_review message so the chat history reflects the edited version.
 */
function updatePendingPlanReviewContent(
  sessionId: string,
  requestId: string,
  content: string,
): void {
  if (!sessionId) return;
  const state = getOrCreateState(sessionId);
  if (!state.pendingPlanReview) return;
  if (state.pendingPlanReview.requestId !== requestId) return;
  if (state.pendingPlanReview.plan === content) return;

  setState(sessionId, (s) => {
    if (!s.pendingPlanReview || s.pendingPlanReview.requestId !== requestId) {
      return s;
    }
    return {
      ...s,
      pendingPlanReview: { ...s.pendingPlanReview, plan: content },
      messages: s.messages.map((m) =>
        m.role === 'plan_review' &&
        m.planReviewRequestId === requestId &&
        m.planReviewStatus === 'pending'
          ? { ...m, planReviewPlan: content }
          : m,
      ),
    };
  });
}

/**
 * FP-3: Switch Plan Viewer Card display state. UI-only; does not touch IPC.
 * Tracks the last non-minimized state so the "+" button can restore correctly.
 */
/**
 * Toggle Fast Mode for a session.
 * Host-first: Main owns the runtime/DB or pending-intent commit, then update UI.
 */
async function setFastMode(
  sessionId: string,
  enabled: boolean | 'ultrafast',
  sourceRemoteDeviceId?: string,
): Promise<void> {
  if (!sessionId) return;
  // device-link 远程会话:控制端纯镜像 —— 只发运行时隧道 setX(被控端 set-fast-mode 仅 codex
  // 生效,非 codex 自动 no-op),被控端持久化后广播 sessions:patched 回流到分片(取代乐观覆盖)。
  // setState 是当前打开会话的 in-memory 即时反馈;sidebar 分片由回流更新。隧道失败必须 reject,
  // 让上层不要把 New Maker draft default 误同步到一个未实际保存的 Fast 值。显式 device ID
  // 来自操作开始时的稳定 scope，relay origin 短暂缺失时仍必须走同一被控端。
  const remoteDeviceId = sourceRemoteDeviceId ?? getStickySessionDeviceId(sessionId);
  if (remoteDeviceId) {
    const previousFastMode = getOrCreateState(sessionId).fastMode;
    setState(sessionId, (s) => (s.fastMode === enabled ? s : { ...s, fastMode: enabled }));
    try {
      const remoteMaker = makerApiForDevice(remoteDeviceId);
      await remoteMaker.setFastMode(sessionId, enabled);
    } catch (err) {
      setState(sessionId, (s) =>
        s.fastMode === enabled ? { ...s, fastMode: previousFastMode } : s,
      );
      log.warn('setFastMode IPC failed (remote):', err);
      throw err;
    }
    return;
  }
  try {
    await window.electronAPI.maker.setFastMode(sessionId, enabled);
    setState(sessionId, (s) => {
      if (s.fastMode === enabled) return s;
      return { ...s, fastMode: enabled };
    });
  } catch (err) {
    log.warn('setFastMode persist failed:', err);
    throw err;
  }
}

/**
 * 切换计划模式(与 permissionMode 正交)。
 * 与 setFastMode 同款双路径:
 *  - 远程会话:控制端纯镜像, 只发运行时隧道 setPlanMode, 被控端持久化后经
 *    sessions:patched 回流收敛; 失败回滚乐观值并 reject。
 *  - 本机会话:同步更新乐观 UI 并发送 IPC；Host 完成 runtime、落库和失败恢复。
 *    UI 不再另写数据库或发第二次回滚，以免覆盖后来的用户选择。
 */
async function setPlanMode(sessionId: string, enabled: boolean): Promise<void> {
  if (!sessionId) return;
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  if (remoteDeviceId) {
    const previous = getOrCreateState(sessionId).planModeEnabled;
    setState(sessionId, (s) =>
      s.planModeEnabled === enabled
        ? s
        : { ...s, planModeEnabled: enabled, planModeRev: s.planModeRev + 1 },
    );
    try {
      await makerApiForDevice(remoteDeviceId).setPlanMode(sessionId, enabled);
    } catch (err) {
      setState(sessionId, (s) =>
        s.planModeEnabled === enabled
          ? { ...s, planModeEnabled: previous, planModeRev: s.planModeRev + 1 }
          : s,
      );
      log.warn('setPlanMode IPC failed (remote):', err);
      throw err;
    }
    return;
  }
  // 乐观先行(bot review P2):store(下一次 createOpts / lazy-create 读)与 maker
  // 输入快照必须在任何 await 之前可见。同步 invoke 保持与后续发送 IPC 的顺序，
  // Host 的新输入入口在 send fence 外等待已有权限提交，内部续跑不等待。
  const previous = getOrCreateState(sessionId).planModeEnabled;
  setState(sessionId, (s) =>
    s.planModeEnabled === enabled
      ? s
      : { ...s, planModeEnabled: enabled, planModeRev: s.planModeRev + 1 },
  );
  try {
    // Host owns runtime, persistence and recovery as one permission commit.
    await window.electronAPI.maker.setPlanMode(sessionId, enabled);
  } catch (err) {
    setState(sessionId, (s) =>
      s.planModeEnabled === enabled
        ? { ...s, planModeEnabled: previous, planModeRev: s.planModeRev + 1 }
        : s,
    );
    log.warn('setPlanMode commit failed:', err);
    throw err;
  }
}

/**
 * Reset Fast Mode to OFF.
 * Main owns the same commit as an explicit Fast change.
 * Used when model changes automatically invalidate fast mode.
 */
async function resetFastMode(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  if (remoteDeviceId) {
    setState(sessionId, (s) => (!s.fastMode ? s : { ...s, fastMode: false }));
    await makerApiForDevice(remoteDeviceId)
      .setFastMode(sessionId, false)
      .catch((err: unknown) => {
        log.warn('resetFastMode IPC failed (remote):', err);
      });
    return;
  }
  try {
    await window.electronAPI.maker.setFastMode(sessionId, false);
    setState(sessionId, (s) => {
      if (!s.fastMode) return s;
      return { ...s, fastMode: false };
    });
  } catch (err) {
    log.warn('resetFastMode persist failed:', err);
  }
}

function setPlanViewerState(sessionId: string, next: PlanViewerState): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    if (s.planViewerState === next) return s;
    const lastExpanded: 'expanded' | 'half' | 'edit' =
      next === 'minimized' ? s.lastExpandedPlanViewerState : next;
    return {
      ...s,
      planViewerState: next,
      lastExpandedPlanViewerState: lastExpanded,
    };
  });
}

/**
 * F-AUQ-MIN-2 / F-AUQ-MIN-4: Switch the AskUserQuestion viewer state.
 * UI-only — does NOT touch the SDK / pendingAskUser. The pending question
 * stays exactly as it is; only the rendering toggles between full Prompt
 * card and 880×44 minimized bar. Safe to call when no pending question
 * exists (no-op via the equality short-circuit below).
 */
function setAskUserViewerState(sessionId: string, next: AskUserViewerState): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    if (s.askUserViewerState === next) return s;
    return { ...s, askUserViewerState: next };
  });
}

function setPluginSetupViewerState(sessionId: string, next: PluginSetupViewerState): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    if (s.pluginSetupViewerState === next) return s;
    return { ...s, pluginSetupViewerState: next };
  });
}

/**
 * F-AUQ-DRAFT: Persist the in-progress AskUserQuestion wizard state
 * (currentIndex + answers) per session so it survives the session-switch
 * remount of `AskUserQuestionPrompt`.
 *
 * Pass `null` to clear (e.g. caller decides the draft is no longer relevant).
 * The store also clears it autonomously whenever pendingAskUser transitions
 * (done / error / dismissed / stop / clear / answer / new question).
 *
 * Equality short-circuit avoids a re-render storm: the component writes back
 * after every keystroke / option click, but identical objects are deduped via
 * shallow comparison of (requestId, currentIndex, answers identity).
 */
const snoozingQuestions = new WeakSet<PendingAskUser>();

function setAskUserDraft(sessionId: string, next: AskUserDraft | null): void {
  if (!sessionId) return;
  const current = getOrCreateState(sessionId);
  const question = current.protectedAskUser?.pending ?? current.pendingAskUser;
  if (next?.started && question?.requestId === next.requestId && question.isBlocking === false && !snoozingQuestions.has(question)) {
    snoozingQuestions.add(question);
    void makerApiFor(sessionId).resolveInteraction(next.requestId, { kind: 'ask_user_question', answers: {}, inProgress: true })
      .catch(() => { snoozingQuestions.delete(question); });
  }
  setState(sessionId, (s) => {
    const prev = s.protectedAskUser?.draft ?? s.askUserDraft;
    if (prev === next) return s;
    if (
      prev &&
      next &&
      prev.requestId === next.requestId &&
      prev.currentIndex === next.currentIndex &&
      prev.answers === next.answers &&
      prev.started === next.started && prev.customInput === next.customInput &&
      prev.showCustomInput === next.showCustomInput &&
      prev.attachments === next.attachments &&
      JSON.stringify(prev.selectedLabels) === JSON.stringify(next.selectedLabels)
    ) {
      return s;
    }
    const pending = s.protectedAskUser?.pending ?? s.pendingAskUser;
    if (next && pending?.requestId === next.requestId && pending.delivery === 'async' && next.started) {
      return { ...s, protectedAskUser: { pending, draft: next } };
    }
    return { ...s, askUserDraft: next };
  });
  syncAskUserDraftAttachmentUrls();
}

/**
 * Close a session's SDK query entirely — kills the CLI subprocess.
 * Called on session delete/archive. Does NOT clear in-memory chat state
 * (the caller navigates away or refreshes the session list).
 */
function closeSessionQuery(
  sessionId: string,
  origin?: string | null,
  opts?: { onlyIfIdle?: boolean },
): void {
  if (!sessionId) return;
  const maker = origin === undefined ? makerApiFor(sessionId)
    : origin ? makerApiForDevice(origin) : window.electronAPI.maker;
  const pending = opts?.onlyIfIdle
    ? maker.closeSession(sessionId, { onlyIfIdle: true })
    : maker.closeSession(sessionId);
  pending.catch((err) => log.warn('maker.closeSession failed:', err));
}

/**
 * `[UI_ACTION_TRIGGER]` — magic prefix marking a renderer-synthesized user
 * message that should NEVER be rendered in the chat bubble list. mapServerMessages
 * filters these out so they stay invisible after a session reload too.
 *
 * Renderer-synthesized triggers (continue prompts) still reach the LLM with the
 * prefix (no filtering on the wire). Host-built internal messages such as task
 * receipts keep the prefix only on the persisted/queued text so they stay
 * hidden; main strips it from the model-facing wire text. Rationale
 * (历史,源自老 mivo 按钮链路,该链路已随 lizi_mivo MCP 退役,2026-07-13;
 * 现存使用方:隐藏续跑指令):
 *   - mivo MJ button clicks (U1/V1/Animate/...) need to flow through agent
 *     context so the resulting xdt-image:// URL is resolvable when the user
 *     later says "上面那张图". Pre-2026-05 these clicks went through a
 *     renderer-only broadcast that the LLM never saw.
 *   - We can't force tool_choice deterministically through either Claude
 *     Agent SDK or Codex turn/start protocol, so the trigger uses a strong
 *     imperative prompt format (`[UI_ACTION_TRIGGER]` tag + explicit JSON
 *     params + reverse bans on commentary/thinking/refusal). On Opus/Sonnet
 *     class models this is near-100% deterministic.
 */
// 唯一定义点在 shared/interruptedTurn.ts(main 侧 DB 派生消费也要用同一常量
// 排除合成行,review P2);此处 import + re-export 保持既有 renderer 调用点不变。
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  syntheticTriggerKind,
  UI_ACTION_TRIGGER_PREFIX,
} from '../../shared/interruptedTurn.js';
import { isContinuationMessage, parseInputHandoffEndRecord } from '@cindy/maker-shared/synthetic-trigger';
export { UI_ACTION_TRIGGER_PREFIX };

/**
 * Send a UI-triggered synthetic user message (hidden continue prompt / Mivo
 * image action) through the **normal coordinator enqueue path**(review P2:
 * 此前直调 maker:send 绕过 AgentInputCoordinator,合成续跑 turn 再次 terminal
 * error 时 coordinator 侧 active=null、不建 recovery,live ErrorBanner 的重试
 * 按钮点了没反应)。走 enqueue 后失败自然获得 active-turn recovery,重试语义
 * (零产出克隆重发 / 有产出续跑)与普通消息完全一致。
 *
 * 与 sendMessage 的差异:
 *   - 不 push 乐观气泡(UI_ACTION_TRIGGER 前缀文本,mapServerMessages 渲染时
 *     过滤;排队态由 pendingQueueRowPresentation 的 synthetic 变体展示);
 *   - 不消耗计划模式一次性勾选:createOpts.planMode 强制 false(合成指令显式
 *     普通执行);
 *   - createOpts 的水合敏感字段(agentKind/resume/fastMode/remoteHostId)从
 *     fetch 到的 DB session row 派生,store 态只兜底 —— 重启后 banner 可能在
 *     ensureInitialMessages 行播种落地前被点击(review P2);
 *   - session 行缺失时回退旧 direct-send(无 createOpts):已 spawn 的
 *     in-memory session 照常收,未 spawn 才 throw NOT_FOUND 让用户感知。
 *
 * Errors are reported via promise rejection; the caller (ChatImageActions /
 * error-tail banner) toasts or恢复红条。
 */

function sendUiTriggerCore(sessionId: string, prompt: string): Promise<void> {
  // 已拿到发送 token(Agent 切换在途时 sendUiTrigger 直接拒绝、走不到这里),之后一定发出:
  // 同 sendMessageCore,只在这里作废关闭错误的待补标意图。
  _disposedLiveErrorIntents.delete(sessionId);
  const state = getOrCreateState(sessionId);
  // UI triggers can be invoked from an error card while the mirror is being
  // reseeded. Pin every mutation in this attempt to the device that owned the
  // session when the action started.
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const triggerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  // Freeze the row the user acted on before session lookup / dispatch. A fast
  // continuation failure may append a new error before send resolves; that new
  // error must keep its retry banner.
  const continuedErrorTailClientId = syntheticTriggerKind(prompt) === 'continue'
    ? findErrorTailMessage(state.messages, state.disposedErrorPersistId)?.clientId
    : null;
  // device-link 远程会话:get/enqueue 都走传输层(getSessionFor 远程读被控 row,
  // makerApiFor(...) 远程隧道到被控端 coordinator)。
  return getSessionFor(sessionId)
    .catch((err) => {
      log.warn('sendUiTrigger: fetch session for createOpts failed', err);
      return null;
    })
    .then((session) => {
      if (!session?.workingDir) {
        // 行缺失兜底:direct send,行为与旧实现一致。
        // 无 pendingQueue 可取消，continue 在直发 accepted 后 durable ack；成功后再 dismiss
        // 尾部 error（主路径 enqueue 不能在排队阶段 dismiss，否则取消后续跑后入口丢失）。
        const sendDirect = (ackInterruptedTurnOnDispatch = false) =>
          triggerApi
            .send(sessionId, { type: 'user', content: prompt }, undefined, {
              userName: currentUserName ?? undefined,
              ...(ackInterruptedTurnOnDispatch ? { ackInterruptedTurnOnDispatch: true } : {}),
            })
            .then((result) => {
              if (result.accepted === false) {
                throw new Error(result.reason ?? 'Maker send was not accepted before dispatch');
              }
            });
        if (syntheticTriggerKind(prompt) !== 'continue') return sendDirect();
        // 执行端 maker:send 在进入 vendor 前冻结自己的时钟，并仅在 accepted 后
        // durable ack；device-link 控制端不再跨设备传时间戳。老执行端忽略该选项
        // 时安全降级为“不确认旧中断”，不会因时钟偏差抹掉新的中断。
        return sendDirect(true).then(() => {
          if (continuedErrorTailClientId) {
            dismissErrorTailMessage(sessionId, continuedErrorTailClientId);
          }
        });
      }
      const queued = buildQueuedMessage(
        sessionId,
        prompt,
        session.model,
        session.effort,
        session.permissionMode,
        session.workingDir,
      );
      queued.createOpts = {
        ...queued.createOpts,
        agentKind: dbAgentKindToMakerKind(session.agentKind, state.agentKind),
        fastMode: session.fastMode ?? state.fastMode,
        planMode: false,
        ...(session.providerId !== undefined ? { providerId: session.providerId } : {}),
        ...((session.sdkSessionId ?? state.sdkSessionId)
          ? { resumeSessionId: (session.sdkSessionId ?? state.sdkSessionId) as string }
          : {}),
        // SSH remote 与本地同语义: Maker Memory 跟随控制端全局开关 (scope 由
        // maker-core 按 remoteHostId+workingDir 隔离), 这里不再强制关闭;
        // device-link 仍由目标端自己的设置决定 (buildQueuedMessage 已省略)。
        // 远端 SSH 会话:重启后 lazy-create 缺它会把远端 workingDir 当本地路径。
        ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      };
      // #2194 (Codex review P1): 本地 UI 触发器（silent-stop「继续」/ 中断横幅
      // 「继续任务」/ Mivo 触发）是本端点击意图——合成行虽不渲染气泡，但点击后
      // 用户要看到续跑产出，必须按本端发送登记以触发强制回底；未读计数对
      // isSyntheticTrigger 行一律跳过，不会因此产生幻影未读。direct-send 兜底
      // 分支的 clientId 由执行端生成，renderer 无从登记（行缺失的稀有路径）。
      markLocalSentUserMessage(sessionId, queued.clientId);
      const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
      return operation.api.input
        .enqueue(sessionId, queued, { sendAtMs: Date.now() })
        .then((projection) => {
          applyInputProjectionOperationResponse(sessionId, operation, projection);
        });
    })
    .catch((err) => {
      log.warn('sendUiTrigger failed', err);
      throw err instanceof Error ? err : new Error(String(err));
    });
}

function sendUiTrigger(sessionId: string, prompt: string): Promise<void> {
  if (!sessionId) return Promise.reject(new Error('sendUiTrigger: empty sessionId'));
  return withAgentSendDispatch(
    sessionId,
    () => Promise.reject(new Error('Agent switch is still in progress')),
    () => sendUiTriggerCore(sessionId, prompt),
  );
}

/**
 * session-agent-switch:切换 IPC 成功后由 ChatInput 调用。翻转 in-memory
 * agentKind(事件 reducer 路由 + createOpts 派生都读它)并清掉旧引擎的
 * sdkSessionId——否则 buildCreateOpts 会把旧引擎的原生会话 id 当 resume 目标
 * (main 侧 reconcileCreateOptsWithDb 是兜底,这里是第一现场收敛)。
 */
function noteAgentSwitched(sessionId: string, agentKind: 'claude-code' | 'codex' | 'pi'): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    const nextProviderId = s.agentSwitchIntent ? s.agentSwitchIntent.providerId : s.sessionProviderId;
    if (
      s.agentKind === agentKind &&
      s.sdkSessionId === null &&
      s.agentSwitchIntent === null &&
      s.sessionProviderId === nextProviderId
    ) {
      return s;
    }
    return {
      ...s,
      agentKind,
      sdkSessionId: null,
      agentSwitchIntent: null,
      ...(s.agentSwitchIntent ? { sessionProviderId: s.agentSwitchIntent.providerId } : {}),
      // 意图被真实切换消费掉也是一次变更,在途读回据此作废。
      ...(s.agentSwitchIntent === null ? {} : { agentSwitchIntentRev: s.agentSwitchIntentRev + 1 }),
    };
  });
}

/**
 * session-agent-switch 意图制:main 侧只登记切换意图(deferred),真切换在下一条
 * 消息发送时刻执行。renderer 用本表把用户的选择**乐观**呈现出来(chip / 选择器 /
 * capabilities 立即跟随目标引擎),DB 与 reducer 路由保持旧值。意图属于 session
 * state,因此 setState 会驱动所有展示消费点重渲染；真切换 patched 到达时清意图。
 */
function noteAgentSwitchIntent(
  sessionId: string,
  target: 'claude-code' | 'codex' | 'pi',
  opts: {
    model: string;
    providerId: string | null;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    agentDeviceId?: string | null;
  },
): void {
  if (!sessionId) return;
  setState(sessionId, (s) => ({
    ...s,
    agentSwitchIntent: {
      target,
      model: opts.model,
      providerId: opts.providerId,
      effort: opts.effort,
      fastMode: opts.fastMode,
      ...(opts.agentDeviceId !== undefined ? { agentDeviceId: opts.agentDeviceId } : {}),
    },
    agentSwitchIntentRev: s.agentSwitchIntentRev + 1,
  }));
}

/** 用户选回当前引擎或 main 明确取消意图:只移除展示覆盖。 */
function clearAgentSwitchIntent(sessionId: string): void {
  if (!sessionId) return;
  setState(sessionId, (s) =>
    s.agentSwitchIntent === null
      ? s
      : { ...s, agentSwitchIntent: null, agentSwitchIntentRev: s.agentSwitchIntentRev + 1 },
  );
}

function getAgentSwitchIntent(sessionId: string): AgentSwitchIntentRecord | null {
  return sessions.get(sessionId)?.agentSwitchIntent ?? null;
}

/**
 * 意图的单调修订号(不存在的会话按 0)。异步读回的新鲜度判定读它——值比较会被 ABA
 * (null → 已登记 → null)骗过,修订号不会。
 */
function getAgentSwitchIntentRev(sessionId: string): number {
  return sessions.get(sessionId)?.agentSwitchIntentRev ?? 0;
}

/**
 * main 的 pending 意图投影(PublicAgentSwitchIntent,字段名 targetAgentKind)收窄成
 * store 记录(target)。形状不合法 / 非意图 → null,按「无意图」处理。
 */
function normalizeAgentSwitchIntent(value: unknown): AgentSwitchIntentRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  // 轮 42 P1(codex-connector):pi 遗漏 —— main 的 performSessionAgentSwitch 与
  // AgentSwitchIntentRecord.target 都支持 'pi', 这里收窄成 cc/codex 会把
  // 等待下轮的 Pi switch 意图归一化成 null, pending 状态在 renderer 丢失。
  if (
    item.targetAgentKind !== 'claude-code'
    && item.targetAgentKind !== 'codex'
    && item.targetAgentKind !== 'pi'
    && item.targetAgentKind !== 'acp'
  ) return null;
  if (typeof item.model !== 'string' || item.model.length === 0) return null;
  // 插件引擎意图必须指出是哪一个引擎，否则按「无意图」处理。
  if (item.targetAgentKind === 'acp'
    && !pluginEngineKeyFromProviderId(typeof item.providerId === 'string' ? item.providerId : null)) return null;
  // providerId 缺失按 null(与 main projectPendingAgentSwitchIntent 的 `?? null` 对齐);
  // 只有出现非 string / 非空值的脏值才判非法,避免协议演进时静默丢掉合法意图。
  if (item.providerId != null && typeof item.providerId !== 'string') return null;
  if (item.effort !== undefined && typeof item.effort !== 'string') return null;
  if (item.fastMode !== undefined && (typeof item.fastMode !== 'boolean' && item.fastMode !== 'ultrafast')) return null;
  // 位置字段只在换 Agent 所在电脑时出现;脏值按「位置不变」处理,不丢掉整份意图。
  const agentDeviceId =
    item.agentDeviceId === null || (typeof item.agentDeviceId === 'string' && item.agentDeviceId.length > 0)
      ? item.agentDeviceId
      : undefined;
  return {
    target: item.targetAgentKind,
    ...(item.preparation === 'preparing' || item.preparation === 'failed' ? { preparation: item.preparation } : {}),
    ...(typeof item.preparationError === 'string' ? { preparationError: item.preparationError.slice(0, 4000) } : {}),
    model: item.model,
    providerId: typeof item.providerId === 'string' ? item.providerId : null,
    ...(typeof item.effort === 'string' && item.effort.length > 0 ? { effort: item.effort } : {}),
    ...((typeof item.fastMode === 'boolean' || item.fastMode === 'ultrafast') ? { fastMode: item.fastMode } : {}),
    ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
  };
}

function agentSwitchIntentEquals(
  a: AgentSwitchIntentRecord | null,
  b: AgentSwitchIntentRecord | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.target === b.target &&
    a.model === b.model &&
    a.providerId === b.providerId &&
    a.effort === b.effort &&
    a.fastMode === b.fastMode &&
    a.agentDeviceId === b.agentDeviceId &&
    a.preparation === b.preparation &&
    a.preparationError === b.preparationError
  );
}

/**
 * 「意图的权威态在会话所在端」:被控端(或本机另一个窗口)登记 / 清除 pending 意图后,
 * main 经 sessions:patched 广播 agentSwitchIntent 字段;device-link 远程会话打开时
 * 控制端还会主动读回一次。两条 sink 都汇到这里。
 *
 * 幂等:值等价即 no-op —— 本端乐观登记后收到自己的回声不会重建对象、不触发多余重渲染,
 * 也不会与用户正在进行的选择打架。null / 非法值 = 无意图 → 清除。
 */
function mirrorAgentSwitchIntent(sessionId: string, value: unknown): void {
  if (!sessionId) return;
  const next = normalizeAgentSwitchIntent(value);
  if (agentSwitchIntentEquals(sessions.get(sessionId)?.agentSwitchIntent ?? null, next)) return;
  if (!next) {
    clearAgentSwitchIntent(sessionId);
    return;
  }
  setState(sessionId, (s) => ({
    ...s,
    agentSwitchIntent: next,
    agentSwitchIntentRev: s.agentSwitchIntentRev + 1,
  }));
}

function setSessionRuntime(
  sessionId: string,
  opts: {
    agentKind?: 'claude-code' | 'codex' | 'pi';
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    /** Seed before SessionView hydrates the DB row; sendMessage reads this for SSH routing. */
    remoteHostId?: string | null;
    /** Seed before hydration so a draft-route first send carries the chosen source in createOpts. */
    sessionProviderId?: string | null;
    /** Disable automatic first-message renaming for product-owned titled sessions. */
    autoTitleDisabled?: boolean;
  },
): void {
  if (!sessionId) return;
  setState(sessionId, (s) => {
    const nextAgentKind = opts.agentKind ?? s.agentKind;
    const nextFastMode = opts.fastMode ?? s.fastMode;
    const nextPlanMode = opts.planModeEnabled ?? s.planModeEnabled;
    const nextRemoteHostId = Object.hasOwn(opts, 'remoteHostId')
      ? (opts.remoteHostId ?? null)
      : s.remoteHostId;
    const nextSessionProviderId = Object.hasOwn(opts, 'sessionProviderId')
      ? (opts.sessionProviderId ?? null)
      : s.sessionProviderId;
    const nextAutoTitleDisabled = opts.autoTitleDisabled ?? s.autoTitleDisabled;
    if (
      s.agentKind === nextAgentKind &&
      s.fastMode === nextFastMode &&
      s.planModeEnabled === nextPlanMode &&
      s.remoteHostId === nextRemoteHostId &&
      s.sessionProviderId === nextSessionProviderId &&
      s.autoTitleDisabled === nextAutoTitleDisabled
    )
      return s;
    return {
      ...s,
      agentKind: nextAgentKind,
      fastMode: nextFastMode,
      planModeEnabled: nextPlanMode,
      remoteHostId: nextRemoteHostId,
      sessionProviderId: nextSessionProviderId,
      autoTitleDisabled: nextAutoTitleDisabled,
      ...(s.planModeEnabled !== nextPlanMode ? { planModeRev: s.planModeRev + 1 } : {}),
    };
  });
}

function setContextWindow(sessionId: string, contextWindow: number | undefined): void {
  if (
    !sessionId ||
    contextWindow === undefined ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  )
    return;
  const nextContextWindow = Math.floor(contextWindow);
  setState(sessionId, (s) => {
    // Model-selection metadata cannot relabel usage from an applied runtime budget.
    // Keep Codex unknown until its native total is read, even before its first turn.
    if (s.agentKind === 'codex' || s.agentStatus.contextWindowFromRuntime ||
        s.agentStatus.contextTokens > 0) return s;
    if (s.agentStatus.contextWindow === nextContextWindow) return s;
    return {
      ...s,
      agentStatus: {
        ...s.agentStatus,
        contextWindow: nextContextWindow,
      },
    };
  });
}

/**
 * device-link「以被控端为准」:被控端会话行变更(sessions:patched)回流时,把其中的 fastMode
 * 镜像进 chat in-memory(fast 开关读这里,见 useCCAgentChat)。只镜像 fastMode —— model/effort/
 * permission 的显示已走 serverSession / 远程分片(prop 驱动),无需在此重复镜像。
 *
 * 幂等:值未变即 no-op,绝不与用户本地乐观切换打架。本机会话同样安全(本机 setFastMode 的乐观
 * setState 已设好值,后续若有同值 patched 也是 no-op)。两个 sink 调用:控制端 onRemotePush 的
 * sessions:patched(远程会话回流)+ CCAgentSessionView 的本地 sessionsPush.onPatched(被控端本机)。
 */
function mirrorSessionFields(
  sessionId: string,
  patch:
    | {
        fastMode?: unknown;
        planModeEnabled?: unknown;
        agentKind?: unknown;
        runtimeEffective?: unknown;
        providerId?: unknown;
        agentSwitchIntent?: unknown;
        agentSwitchIntentCanceled?: unknown;
      }
    | null
    | undefined,
): void {
  if (!sessionId || !patch) return;
  if (patch.agentSwitchIntentCanceled === true) clearAgentSwitchIntent(sessionId);
  // 意图登记 / 覆盖 / 清除的回流(main onPendingSwitchChanged)。必须判字段存在性:
  // 不带该字段的普通 patch(标题、preview、token 计数…)不能被当成「意图已清空」,
  // 否则任何无关广播都会擦掉用户已登记的切换意图。
  if ('agentSwitchIntent' in patch) mirrorAgentSwitchIntent(sessionId, patch.agentSwitchIntent);
  // session-agent-switch:引擎翻转必须镜像进 chat in-memory——maker:event 的
  // reducer 按 state.agentKind 分流(Claude / Codex 两套),非发起窗口若停在旧值,
  // 新引擎的事件会被旧引擎 reducer 错误处理(2026-07-20 审计实锤)。随引擎翻转
  // 同步清 sdkSessionId(旧引擎的原生会话 id 对新引擎无意义,与 noteAgentSwitched
  // 口径一致)。幂等:发起窗口已 noteAgentSwitched → 同值 no-op。
  const pluginEngineFlip = isPluginEngineKind(patch.agentKind);
  if (patch.agentKind === 'cc' || patch.agentKind === 'codex' || patch.agentKind === 'pi' || pluginEngineFlip) {
    // 插件引擎任务的事件走 Claude Code 这套通用 reducer，与直接打开的插件引擎任务一致
    // (dbAgentKindToMakerKind 对 'acp' 回落 'claude-code')。
    const nextKind = pluginEngineFlip ? 'claude-code' : dbToMakerAgentKind(patch.agentKind as string);
    const intentTarget = pluginEngineFlip ? 'acp' : nextKind;
    setState(sessionId, (s) => {
      // New hosts publish the full runtime snapshot before explicitly clearing
      // the consumed intent with CAS. An agent-kind match alone may belong to
      // an older switch to the same engine, not the user's latest model choice.
      const intentApplied = !('runtimeEffective' in patch) &&
        !('agentSwitchIntent' in patch) && s.agentSwitchIntent?.target === intentTarget;
      if (s.agentKind === nextKind && !intentApplied) return s;
      return {
        ...s,
        agentKind: nextKind,
        sdkSessionId: null,
        // 意图被真实切换消费 = 一次意图变更,推进修订号让在途读回作废。
        // 同时把目标 provider 写进 createOpts 快照,避免后续排队项仍带旧来源。
        ...(intentApplied
          ? {
              agentSwitchIntent: null,
              agentSwitchIntentRev: s.agentSwitchIntentRev + 1,
              sessionProviderId: s.agentSwitchIntent?.providerId,
            }
          : {}),
      };
    });
  }
  if ('providerId' in patch) {
    const nextProviderId =
      typeof patch.providerId === 'string'
        ? patch.providerId
        : patch.providerId === null
          ? null
          : undefined;
    if (nextProviderId !== undefined) {
      setState(sessionId, (s) =>
        s.sessionProviderId === nextProviderId ? s : { ...s, sessionProviderId: nextProviderId },
      );
    }
  }
  if ((typeof patch.fastMode === 'boolean' || patch.fastMode === 'ultrafast')) {
    const next = patch.fastMode;
    setState(sessionId, (s) => (s.fastMode === next ? s : { ...s, fastMode: next }));
  }
  // 计划模式同 fastMode 语义镜像:承接「计划批准 → agent 自动退出」的 plan_mode_changed
  // 回流(persistSessionFields 广播), 让「+」菜单勾选与 chip 即时熄灭。
  if (typeof patch.planModeEnabled === 'boolean') {
    const next = patch.planModeEnabled;
    setState(sessionId, (s) =>
      s.planModeEnabled === next
        ? s
        : { ...s, planModeEnabled: next, planModeRev: s.planModeRev + 1 },
    );
  }
}

export const makerChatStore = {
  isInitialHistoryLoading: (sessionId: string) => _historyFetchInFlight.has(sessionId),
  initGlobalListeners,
  subscribe,
  subscribeToMessageRemovals,
  subscribeLight,
  getSnapshot,
  hasClearedHistory: (sessionId: string) => rendererClearBoundaryBySession.has(sessionId),
  acknowledgeSharedTaskRecovery(sessionId: string, episode: string) {
    setState(sessionId, state => ({ ...state, sharedTaskRecoveryAcknowledged: episode }));
  },
  getLightSnapshot,
  /** Non-creating read: session has a paused, non-empty pending queue (sidebar indicator). */
  hasPausedQueue,
  /**
   * Non-creating read: session still has undispatched queued input (not paused).
   * The sidebar row and the session status bar share this fact so a queued
   * message never renders as an idle session (#11299).
   */
  hasQueuedInput,
  /** Read only the presence of an existing feedback request, without creating chat state. */
  hasPendingIssueConfirm: (sessionId: string): boolean =>
    sessions.get(sessionId)?.pendingIssueConfirm != null,
  /** 查询会话是否有正在运行的 wake 型后台任务 (local_agent / local_workflow)。 */
  hasRunningWakeTask: (sessionId: string): boolean => {
    const state = sessions.get(sessionId);
    if (!state) return false;
    return hasRunningWakeTask(state);
  },
  /**
   * 查询会话是否有本地后台 agent 工作（wake 任务在跑 / 唤醒桥接 pending）。
   * 远程会话豁免（镜像事件有丢失窗口，终态 drop 后无自愈路径）。
   * 与 hasBackgroundAgentWork 内部函数同口径，但暴露为公共 API。
   */
  hasBackgroundAgentWork: (sessionId: string): boolean => {
    const state = sessions.get(sessionId);
    if (!state) return false;
    return hasBackgroundAgentWork(sessionId, state);
  },
  mirrorSessionFields,
  /** F-SB-7: Subscribe to all session changes (for Sidebar running indicators). */
  subscribeAll,
  /** F-SB-7: Get a snapshot of currently running session IDs. */
  getRunningSnapshot,
  /** F-SB-7: Authoritative terminal-error read, immune to snapshot-generation races. */
  hasSessionTerminalError,
  hasSessionRecoveryPending,
  wasLastStopSideTask,
  wasLastStopQuietCompletion: (sessionId: string): boolean => {
    const state = sessions.get(sessionId);
    return state?.lastStopWasPrivateReply === true
      || state?.lastStopWasIm === true
      || state?.lastStopWasSilentCompletion === true;
  },
  getLastGroupTaskReply: (sessionId: string) => {
    const state = sessions.get(sessionId);
    const source = state?.lastGroupTaskReply;
    const latest = state?.messages.at(-1);
    return source && latest?.clientId === source.answerId && latest.content === source.content
      && !latest.files?.length && !latest.images?.length ? source : undefined;
  },
  wasLastStopGroupLane: (sessionId: string): boolean =>
    sessions.get(sessionId)?.lastStopWasGroupLane === true,
  /** 输入框推荐后台完成配对用的 non-creating turn 起点。 */
  getPromptRecommendationRunStartedAt,
  /** 输入框推荐后台完成资格的 non-creating 终态快照。 */
  getPromptRecommendationCompletionStatus,
  hasGithubStarBlockingWork,
  ensureInitialMessages,
  prefetchRemoteHistories,
  reloadMessages,
  /** 消息菜单:本地移除一次删除动作覆盖的整轮记录。 */
  removeMessagesByClientIds,
  /** 旧调用点兼容:本地精确移除一条消息。 */
  removeMessageByClientId,
  /** edit-last-message: 本地裁掉从 clientId(含)开始的消息段(镜像 rewind 软删)。 */
  dropMessagesFromClientId,
  loadOlderMessages,
  loadAroundMessage,
  loadAroundMessageClientId,
  hasCompactedToolPayload,
  hydrateCompactedMessage,
  sendMessage,
  retryRemotePendingMessage,
  discardRemotePendingMessage,
  prewarmSession,
  /** #2194: MessageStream 强 pin 门控——区分本端发送与外部注入的 user 消息。 */
  isLocalSentUserMessage,
  beginRemoteOptimisticComposerTransition,
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  // /goal 从首页新建的会话不经普通发送路径,自动起名漏触发 —— 暴露此动作让调用方用目标文案补起名。
  autoNameSession: scheduleAutoName,
  compactSession,
  steerMessage,
  steerQueuedMessage,
  /** 订阅槽①:被意识钩子拦下的消息经编辑铅笔重发(普通重发,不 rewind、不 bypass)。 */
  resendBlockedMessage,
  /**
   * UI-trigger send path for renderer-synthesized agent prompts (currently:
   * mivo button clicks). Skips bubble + queue, prompt is filtered by
   * UI_ACTION_TRIGGER_PREFIX on display.
   */
  sendUiTrigger,
  stopSession,
  /** F-QUEUE-3: pop the most recent un-dispatched queued message. */
  popQueueTail,
  /** F-QUEUE-DEFER: toggle queue tail visibility; does not pause drain. */
  setQueueExpanded,
  /** Resume a paused queue and try dispatching the current head. */
  resumeQueue,
  /** Set (clientId) or clear (null) the queue stop point; held rows never auto-send. */
  setQueueHold,
  /** Move a queued row to a new insertion index. */
  moveQueueItem,
  /** Toggle a short-lived edit/drag lock that prevents auto-drain races. */
  setQueueInteractionLock,
  /** Toggle a head-only edit lock for a queued row. */
  setQueueEditLock,
  /** F-QUEUE-DEFER: remove a single queued message by clientId (✕ button). */
  removeFromQueue,
  mutateUnsentInput,
  /** F-QUEUE-DEFER: edit a single queued message's text (✏️ button). */
  updateQueueItem,
  updateQueueItemContent,
  clearSession,
  /** Dismiss the error banner without retrying. */
  clearError,
  cancelUsageLimitWait,
  /** Bind live error to persist row as already handled (retry/close). */
  disposeLiveErrorPersist,
  /** Retry the typed recovery target owned by main coordinator. */
  retryLastError,
  /** silent-stop 耗尽横幅「继续」:清横幅 + 隐藏续跑指令(见函数注释)。 */
  continueAfterSilentStop,
  /** error-tail-banner:忽略会话尾部错误行(乐观 + 持久化 dismissed)。 */
  dismissErrorTailMessage,
  /** Close a session's SDK query (for delete/archive cleanup). */
  closeSessionQuery,
  /**
   * MEM-1: Immediately free all in-memory state for a session.
   * Call this after a session is deleted or archived so the Map,
   * listeners, and any cached base64 images are garbage-collected.
   */
  purgeSession: _purgeSession,
  /** 远程恢复写库成功后释放归档墓碑(见函数注释)。 */
  releaseRemoteArchivedTombstone,
  /** Seed runtime-only state before a session view has mounted and loaded DB metadata. */
  setSessionRuntime,
  noteAgentSwitched,
  noteAgentSwitchIntent,
  clearAgentSwitchIntent,
  getAgentSwitchIntent,
  /** 意图的单调修订号;异步读回的新鲜度判定用它,值比较会被 ABA 骗过。 */
  getAgentSwitchIntentRev,
  /** 会话所在端(被控端 / 另一窗口)的权威 pending 意图回流镜像;幂等,值等价即 no-op。 */
  mirrorAgentSwitchIntent,
  /** Update the displayed context window immediately after local model switches. */
  setContextWindow,
  /** MEM-OPT-2: Mark a session view mounted; returns a disposer for unmount. */
  enterView,
  /** MEM-OPT-2: Mark a session view unmounted. */
  leaveView,
  /** MEM-OPT-3: 有别的可见界面正在消费这个会话的行时登记它（返回注销函数）。 */
  pinVisibleSurfaceSession,
  insertSystemCard,
  moveLearnCardToEnd,
  updateLastSystemCardData,
  updateSystemCardData,
  respondToPermission,
  respondToIssueConfirm,
  respondToRenameSessionsConfirm,
  respondToGhostGrantConfirm,
  answerUserQuestion,
  followUpExpiredAskUser,
  respondToPluginSetup,
  respondToPlanReview,
  cancelPlanReview,
  updatePendingPlanReviewContent,
  setFastMode,
  resetFastMode,
  setPlanMode,
  setPlanViewerState,
  /** F-AUQ-MIN-2/4: minimize/restore the AskUserQuestion prompt UI. */
  setAskUserViewerState,
  /** Minimize/restore the Host-owned plugin setup prompt UI. */
  setPluginSetupViewerState,
  /** F-AUQ-DRAFT: persist in-progress wizard state across session switch. */
  setAskUserDraft,
  selectAskUserQuestion,
  setTitleUpdateCallback,
  syncActiveTurnsFromMain,
  reconcileHostConnection,
  /**
   * 当前 running 的 claude-code 后台任务 taskId 集合(按 taskId 归一,别名键去重)。
   * 用途:快照对账的候选集捕获 —— 必须在发起 listSessionBackgroundTasks **之前**
   * 调用,请求在飞窗口内新启动的任务才不会被误收(见 reconcileStaleRunningTasks)。
   */
  captureRunningClaudeTaskIds: (sessionId: string): ReadonlySet<string> => {
    const tasks = sessions.get(sessionId)?.taskUpdates;
    const out = new Set<string>();
    if (!tasks) return out;
    for (const task of tasks.values()) {
      if (task.status === 'running' && task.provider === 'claude-code') out.add(task.taskId);
    }
    return out;
  },
  /**
   * 捕获该会话当前的唤醒桥接代际(计数 + 置位代次)。
   * 用途:活动熄灭延迟对账 —— ①粗筛放行:桥接泄漏时 taskUpdates 里往往已无
   * running 条目(迟到终态本身就是 completed),只看 running 候选会把桥接对账
   * 挡在门外;②桥接代际:必须在发起 listSessionBackgroundTasks **之前**捕获,
   * 收口只在「响应落地时计数与代际一致且置位代次未变」时发生 —— 请求在飞窗口
   * 内新置位 / 被 isTurnStart 消费过的桥接都不收;代次单调递增另挡「消费后又
   * 置位恰好回到原计数」的 ABA 碰撞(见 seedBackgroundTaskSnapshots)。
   */
  capturePendingWakeBridge: (sessionId: string): { count: number; gen: number } => {
    const s = sessions.get(sessionId);
    return { count: s?.pendingTaskWake ?? 0, gen: s?.pendingTaskWakeGen ?? 0 };
  },
  /**
   * 后台任务快照水合:把 main 的 listSessionBackgroundTasks 结果补进 taskUpdates。
   * 只补「store 里完全没见过」的任务 —— 事件流是唯一实时源,快照可能落后于刚到
   * 的终态事件,已存在的条目(无论何状态)绝不用快照的 running 覆盖复活。
   * 消费方:useBackgroundBashTasks(会话挂载 / reloadMessages 清空 taskUpdates 后)、
   * BackgroundTasksBody(面板挂载)、活动熄灭触发的延迟对账。
   *
   * opts.staleRunningCandidates(可选):对账收口 —— 调用方在**发起快照请求前**
   * 从 store 捕获的 running claude-code taskId 集合;seed 完成后,候选集内仍
   * running 且不在快照中的条目标 stopped(终态事件丢失的自愈,时序论证见
   * reconcileStaleRunningTasks)。仅本机会话可传:device-link 镜像会话的快照
   * 有降级空表窗口,不可当权威(与远程豁免 running 折算同口径)。
   *
   * opts.reconcileWakeBridge(可选):唤醒桥接对账收口 —— 仅活动熄灭延迟对账
   * 路径可传(同 staleRunningCandidates 的本机会话口径),值为**发起快照请求前**
   * 捕获的桥接代际(计数 + 置位代次)。快照落地后,同时满足以下全部条件才把
   * 桥接清零,否则(计数仍 > 0 时)重新调度下一轮对账、留待复查:
   *   1. 当前计数与代际捕获值完全一致 —— 在飞窗口内无新增置位、也无 isTurnStart
   *      消费,旧快照绝不清新桥接、也不吞多 wake 场景里尚待依次消费的合法计数;
   *   2. 置位代次未变 —— 单调代次挡「在飞窗口内先消费后置位、计数恰好回到捕获值」
   *      的 ABA 碰撞(bot review P1);
   *   3. 主 turn 不在跑;
   *   4. 距最近一次置位已超过 WAKE_BRIDGE_RECONCILE_MIN_AGE_MS —— 给慢机 /
   *      高负载下合法 wake turn 留足启动余量;
   *   5. main 权威表里没有任何 wake 型任务;
   *   6. opts.authorityPendingContinuations === 0 —— main 权威的「任务已终态、
   *      wake turn 尚未启动或仍在跑」continuation claim 数。这是收口的**决定性
   *      判据**:任务终态后立即从运行表出表,条件 5 的空表不能证明没有待启动的
   *      continuation(bot review P2 两条);信号缺失(null,旧 main)按不可用
   *      处理 —— 不收口,只重试。
   * 全部满足时,仍挂着的桥接只能是「不会再有 wake turn 跟进」的迟到 / 误投终态
   * 留下的泄漏(fork 会话收到父会话任务终态、重连重放等)—— 不清会永久撑住
   * running 快照(spinner 永转)。wake turn 真要启动时 isTurnStart 本来就会消费
   * 桥接,收口只影响空窗显示,不改变任何 turn 语义。
   */
  seedBackgroundTaskSnapshots: (
    sessionId: string,
    tasks: Array<{
      taskId: string;
      taskType?: string;
      toolUseId?: string;
      title?: string;
      provider?: 'pi' | 'claude-code';
      backgroundCommandKind?: 'work' | 'service';
    }>,
    opts?: {
      staleRunningCandidates?: ReadonlySet<string>;
      reconcileWakeBridge?: { count: number; gen: number };
      authorityPendingContinuations?: number | null;
    },
  ): void => {
    const candidates = opts?.staleRunningCandidates;
    if (!tasks.length && !(candidates && candidates.size > 0) && !opts?.reconcileWakeBridge?.count)
      return;
    setState(sessionId, (s) => {
      let next = s;
      for (const t of tasks) {
        if (!t || typeof t.taskId !== 'string' || !t.taskId) continue;
        const seen =
          next.taskUpdates?.has(t.taskId) ||
          (t.toolUseId ? next.taskUpdates?.has(t.toolUseId) : false);
        if (seen) continue;
        const provider = t.provider === 'pi' ? 'pi' : 'claude-code';
        next = handleStreamEvent(next, {
          sessionId,
          type: 'agent_task_update',
          source: provider,
          data: {
            provider,
            taskId: t.taskId,
            status: 'running',
            ...(t.taskType ? { taskType: t.taskType } : {}),
            ...(t.toolUseId ? { parentToolUseId: t.toolUseId } : {}),
            ...(t.title ? { title: t.title } : {}),
            ...(t.backgroundCommandKind ? { backgroundCommandKind: t.backgroundCommandKind } : {}),
          },
        } as CCAgentStreamEvent);
      }
      if (candidates && candidates.size > 0) {
        next = reconcileStaleRunningTasks(next, tasks, candidates);
      }
      // 唤醒桥接对账收口(六条件语义见方法头注释的 reconcileWakeBridge 段)。
      const capturedWakeBridge = opts?.reconcileWakeBridge;
      if (capturedWakeBridge && capturedWakeBridge.count > 0 && next.pendingTaskWake > 0) {
        const bridgeSettled =
          next.pendingTaskWake === capturedWakeBridge.count &&
          next.pendingTaskWakeGen === capturedWakeBridge.gen;
        const bridgeAgedOut =
          next.pendingTaskWakeArmedAt !== null &&
          Date.now() - next.pendingTaskWakeArmedAt >= WAKE_BRIDGE_RECONCILE_MIN_AGE_MS;
        const authorityHasWakeTask = tasks.some(
          (t) => typeof t.taskType === 'string' && WAKE_AGENT_TASK_TYPES.has(t.taskType),
        );
        // 决定性判据:main 权威 continuation 计数明确为 0 才允许收口。
        const authorityConfirmsNoContinuation = opts?.authorityPendingContinuations === 0;
        if (
          bridgeSettled &&
          bridgeAgedOut &&
          !next.agentStatus.isRunning &&
          !authorityHasWakeTask &&
          authorityConfirmsNoContinuation
        ) {
          next = {
            ...next,
            pendingTaskWake: 0,
            pendingTaskWakeDuringTurn: 0,
            pendingTaskWakeStarted: false,
            pendingTaskWakeArmedAt: null,
          };
        } else {
          // 条件未齐(在飞变动 / 年龄不足 / turn 在跑 / 权威表仍有 wake 任务):
          // 本轮不动,重新调度下一轮对账复查。真泄漏最终会静止、超龄、表空,
          // 收口收敛;合法 wake 则会经 isTurnStart 消费计数,后续对账自然空转。
          scheduleBackgroundTaskReconcile(sessionId);
        }
      }
      return next;
    });
  },
  /** Exposed for tests only. */
  __teardownGlobalListeners,
  /** Exposed for tests only: unlike getSnapshot, this probe never creates a session slice. */
  __hasSessionForTest: (sessionId: string): boolean => sessions.has(sessionId),
  /** Exposed for tests only: isolate remote terminal lifecycle tombstones. */
  __resetRemoteTerminalTombstonesForTest: (): void => {
    remoteTerminalSessionTombstones.clear();
  },
  /** Exposed for tests only: 非首条消息的补起名(纯附件首条 / fork 占位)。 */
  __autoNameUnnamedSessionForTest: maybeAutoNameUnnamedSession,
  /** Exposed for tests only: 清空「已确认无需起名」缓存,隔离用例间状态。 */
  __resetAutoNameStateForTest: (): void => {
    autoNameSettled.clear();
    autoNameAttempts.clear();
  },
  /** Exposed for tests only: 把 stream event 打进真实 store(驱动 getRunningSnapshot 等)。 */
  __applyStreamEventForTest: (sessionId: string, event: CCAgentStreamEvent): void => {
    supersedeInputProjectionOnTerminalEvent(sessionId, event);
    setState(sessionId, (s) => handleStreamEvent(s, event));
    scheduleWakeBridgeReconciliation(sessionId);
  },
  /** Exposed for tests only: use the same request path as the live interaction handler. */
  __applyInputHandoffRequestForTest: applyInputHandoffInteractionRequest,
  /** Exposed for tests only: 把 status update 打进真实 store。 */
  __applyStatusUpdateForTest: (sessionId: string, update: CCAgentStatusUpdate): void => {
    if (!isTurnContinuationBoundaryEvent(update) && !update.skipTurnReset && !update.isRunning) {
      supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    }
    setState(sessionId, (s) => handleStatusUpdate(s, update));
    scheduleWakeBridgeReconciliation(sessionId);
  },
  /** Exposed for tests only: apply a main input projection without IPC wiring. */
  __applyInputProjectionForTest: (projection: AgentInputProjection): void => {
    applyInputProjection(projection);
  },
  /** Exposed for tests only. */
  __hydratePersistedMessageForTest: hydratePersistedMessage,
  /** Exposed for tests only. */
  __mapServerMessagesForTest: mapServerMessages,
  /** Exposed for tests only: 历史初始页 backfill 的"无可见锚点"判定。 */
  __isNonAnchorHistoryRowForTest: isNonAnchorHistoryRow,
  /** Exposed for tests only. */
  __mergeMessagesForTest: mergeMessages,
  /** Exposed for tests only. */
  __serverMessagePageHasMoreForTest: serverMessagePageHasMore,
  /** Exposed for tests only. */
  __shouldStopRemoteReconciliationAtOverlapForTest: shouldStopRemoteReconciliationAtOverlap,
  /** Exposed for tests only. */
  __getRemoteReconciliationOverlapDecisionForTest: getRemoteReconciliationOverlapDecision,
  /** Exposed for tests only. */
  __oldestMessageRowForTest: oldestMessageRow,
  /**
   * device-link:remote-projects 来源解析后重载已打开会话的历史。生产路径由
   * initGlobalListeners 里的 remoteProjectsStore.subscribe 自动驱动;导出供单测直接调用,
   * 免去整套 initGlobalListeners 的 electronAPI mock。
   */
  reconcileOpenSessionOrigins,
  /**
   * device-link:对账打开的远程会话消息(重拉最近一页 + 合并去重,补回 push 丢失的消息)。
   * 由 useRemoteSessionSync 在重连 / 被控端回在线 / turn 结束 / 聚焦 / 手动同步时调用。
   * `opts.force` 仅供 stall 看门狗在确认被控端 not-running 后放行 isStreaming 守卫；
   * `opts.repair` 仅供 durable message push 丢失后的限频补读，streaming 时只追加缺失行。
   */
  reconcileRemoteMessages,
  /** stall 看门狗:读某 session 最近入站事件时刻(ms),判「卡死 Generating 但久未收 push」。 */
  getLastInboundEventAt,
  /** stall 看门狗:确认被控端 turn 已结束后,强制收尾控制端卡死的远程 turn(幂等)。 */
  finalizeStuckRemoteTurn,
  /**
   * 打开/重连/刷新会话时重建当前挂起的交互面板(permission/ask/plan)。pending 状态原本
   * 只由实时 push 设置,中途加入的窗口靠这个快照查询补回。ensureInitialMessages 自动调用;
   * useRemoteSessionSync 在重连 / 聚焦时也调,补回断连期间产生的交互。
   */
  reconcilePendingInteractions,
  __activeViewTest: {
    getActiveSessionIds: () => [..._activeViewSessions.keys()],
    getLastViewedAt: (sessionId: string) => _lastViewedAt.get(sessionId),
    // 单测注入 busy 态（isStreaming）：trim 依赖 _isSessionBusy，生产入口是 IPC 流
    // 事件链，测试里直接置位避免整条 mock；断言仍是可观察的窗口行数。
    setStreamingForTest: (sessionId: string, isStreaming: boolean) => {
      setState(sessionId, (s) => ({ ...s, isStreaming }));
    },
    setSoftEvictionBudget: (budget: { messages: number; characters: number } | null) => {
      softEvictionBudget = budget ?? SOFT_EVICTION_DEFAULT_BUDGET;
    },
  },
};

// ---------------------------------------------------------------------------
// Helpers (verbatim from old hook)
// ---------------------------------------------------------------------------

type RemoteRowsOrder = 'newest-first' | 'oldest-first';

/** 自愈活动行的两种卡型（ephemeral 进行中 + 落库记录）。 */
const AUTO_RESUME_CARD_TYPES = new Set(['auto-resume', 'auto-resume-pending']);

/**
 * 这一行对用户是不是"实质内容"（用来切分自愈事件的边界）。
 *
 * **必须与 main 的产出判据同语义**（`interruptedTurnAutoResume.isSubstantiveProgressEvent`：
 * 用户看得见的文本、或工具调用）。不一致的后果是两边对"还在不在同一次中断里"的判断分叉：
 * 开了 reasoning 的重连只吐 thinking 就再次失败时，main 仍把它算在同一段（attempt 2/5），
 * 而这里若把 thinking 行当成边界，卡片就不再折叠——一次中断在流里堆出多行，正是「连续重连
 * 原地更新同一行」要避免的（codex P1）。
 *
 * 「看得见」不自己判：与 main 共用 `shared/visibleText.ts` 的 `hasUserVisibleText`（纯空白与
 * 零宽字符都算看不见）。各写一份必然漂移 —— `trim()` 挡不住 U+200B 这类零宽字符就是实例
 * （greptile P2）。
 */
function isSubstantiveChatRow(message: ChatMessage): boolean {
  // 其它系统卡（compact / goal 分隔条等）算边界:它们之后的重连属于新一段。
  if (message.systemCardType && !AUTO_RESUME_CARD_TYPES.has(message.systemCardType)) return true;
  // 隐藏的合成指令行（含我们自己补发的续跑指令）不算内容。
  if (message.isSyntheticTrigger === true) return false;
  // thinking 不算产出（与 main 一致）：用户没看到任何回答，那次重连也就没成功。
  if (message.role === 'thinking') return false;
  return typeof message.content === 'string'
    ? hasUserVisibleText(message.content)
    : message.content != null;
}

/**
 * 把**同一次中断事件**的多条自愈行折叠成一行。
 *
 * 一次中断可能连续重连多次（1/5 → 2/5 → …），每次都会真的补发一条续跑消息、因此每次
 * 都在 DB 里留一行。但那是同一个事件的推进过程，不是 5 件事——流里堆 5 条「重新连接」
 * 既吵又读不出"还在同一次重连里"。所以只保留**最后一条**（它带最新计数与最终结果），
 * 前面的退回隐藏占位（去掉 systemCardType 后就是普通合成指令行，渲染 null）。
 *
 * 边界是"实质内容"：模型一旦产出过东西，后面的中断就是新一段，不再折叠进来——这与
 * main 侧「有产出就重置连续计数」的判据是同一条线。
 */
function collapseConsecutiveAutoResumeRows(messages: ChatMessage[]): ChatMessage[] {
  let sawCardSinceContent = false;
  let changed = false;
  let out: ChatMessage[] | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    const cardType = message.systemCardType;
    if (cardType && AUTO_RESUME_CARD_TYPES.has(cardType)) {
      if (sawCardSinceContent) {
        if (!out) out = messages.slice();
        // 去掉卡型后就是普通合成指令行(渲染 null),仍留在流里参与时序判定。
        const stripped: ChatMessage = { ...message };
        delete stripped.systemCardType;
        delete stripped.systemCardData;
        out[i] = stripped;
        changed = true;
      } else {
        sawCardSinceContent = true;
      }
      continue;
    }
    // Without a later resume card there is no boundary to resolve. In particular,
    // refreshing input projection for cached history must not rescan old tool text.
    if (sawCardSinceContent && isSubstantiveChatRow(message)) sawCardSinceContent = false;
  }
  return changed && out ? out : messages;
}

function mergeMessages(
  serverMsgs: ChatMessage[],
  existing: ChatMessage[],
  /**
   * addOnly:只补窗口里缺的行,**不**用 server 快照去 hydrate 已有的行。
   *
   * 给"取回来很久之后才发布"的来源用(跳转补齐的多页循环:第一页可能在几秒前就取到了,
   * 期间 local-db:messages:created 可能已经把某行更新过)。默认的 hydrate 是
   * `{...existing, ...persisted}`,persisted 赢 —— 那时旧快照会把 live 更新盖回去
   * (#676 review codex P1)。彻底解法需要每条消息的修订号,而 messages 表没有 updatedAt,
   * 属于跨层改动;这里先把"发布延迟最长"的那个来源摘出去。
   */
  options: HydratePersistedMessageOptions & {
    addOnly?: boolean;
    /** addOnly 的白名单:这些 clientId 仍然照常 hydrate。 */
    addOnlyExcept?: ReadonlySet<string>;
  } = {},
  rowsOrder: RemoteRowsOrder = 'oldest-first',
): ChatMessage[] {
  const serverOrder = new Map(serverMsgs.map((message, index) => [message.clientId, index]));
  const serverByClientId = new Map(serverMsgs.map((message) => [message.clientId, message]));
  if (existing.length === 0) {
    return collapseConsecutiveAutoResumeRows(
      sortMessagesChronologically([...serverByClientId.values()], serverOrder, rowsOrder),
    );
  }
  // Repair already-duplicated in-memory rows as well as duplicates within a
  // fetched batch. Keep the first slot and merge later metadata/content before
  // applying the authoritative snapshot (or the addOnly live-state guard).
  const existingByClientId = new Map<string, ChatMessage>();
  for (const message of existing) {
    const previous = existingByClientId.get(message.clientId);
    existingByClientId.set(
      message.clientId,
      previous ? hydratePersistedMessage(previous, message, options) : message,
    );
  }
  let changed = existingByClientId.size !== existing.length;
  const hydratedExisting = Array.from(existingByClientId.values(), (message) => {
    const persisted = serverByClientId.get(message.clientId);
    if (!persisted) return message;
    if (options.addOnly === true && options.addOnlyExcept?.has(message.clientId) !== true) {
      return message;
    }
    const hydrated = hydratePersistedMessage(message, persisted, options);
    if (hydrated !== message) changed = true;
    return hydrated;
  });
  const filtered = [...serverByClientId.values()].filter((m) => !existingByClientId.has(m.clientId));
  if (filtered.length > 0) changed = true;
  const sorted = sortMessagesChronologically(
    [...hydratedExisting, ...filtered],
    serverOrder,
    rowsOrder,
  );
  const sameOrder =
    sorted.length === existing.length &&
    sorted.every((message, index) => message === existing[index]);
  return !changed && sameOrder ? existing : collapseConsecutiveAutoResumeRows(sorted);
}

/** 对账找不到重叠时,用远端权威窗口替换旧缓存窗口,只保留对账期间新到的消息。 */
function mergeAuthoritativeRemoteWindow(
  serverMsgs: ChatMessage[],
  lateArrivals: ChatMessage[],
  rowsOrder: RemoteRowsOrder,
): ChatMessage[] {
  if (serverMsgs.length === 0) return lateArrivals;
  // addOnly:lateArrivals 全是"快照之后才到"的行,它们比 serverMsgs 更新,不能被旧快照 hydrate
  // (#676 review codex P1)。权威行本身是新增,不受影响。
  return mergeMessages(serverMsgs, lateArrivals, { addOnly: true }, rowsOrder);
}

function sortMessagesChronologically(
  messages: ChatMessage[],
  serverOrder: Map<string, number> = new Map(),
  rowsOrder: RemoteRowsOrder = 'oldest-first',
): ChatMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const timeDiff = messageTime(a.message.createdAt) - messageTime(b.message.createdAt);
      if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
      const rowidDiff = messageRowid(a.message) - messageRowid(b.message);
      if (!Number.isNaN(rowidDiff) && rowidDiff !== 0) return rowidDiff;
      const aServerOrder = serverOrder.get(a.message.clientId);
      const bServerOrder = serverOrder.get(b.message.clientId);
      if (
        aServerOrder !== undefined &&
        bServerOrder !== undefined &&
        aServerOrder !== bServerOrder
      ) {
        return rowsOrder === 'oldest-first'
          ? aServerOrder - bServerOrder
          : bServerOrder - aServerOrder;
      }
      return a.index - b.index;
    })
    .map((item) => item.message);
}

function oldestServerMessageIdForWindow(
  rows: Message[],
  existingMessages: ChatMessage[],
  previousOldestId: string | null,
  rowsOrder: RemoteRowsOrder,
): string | null {
  const oldestRow = oldestMessageRow(rows, rowsOrder);
  if (!oldestRow) return previousOldestId;
  if (!previousOldestId) return oldestRow.id;

  const existingOldest = oldestChatMessage(existingMessages);
  if (!existingOldest) {
    return previousOldestId;
  }
  return compareMessageTimeline(oldestRow, existingOldest) < 0 ? oldestRow.id : previousOldestId;
}

/**
 * 把一条窗口内消息换算回"落库那条时间线"上的可比对象(与原始 DB 行同口径)。
 *
 * thinking 的锚点是块的开始时刻(`finishedAt - durationMs`):mapServerMessages 按它改写
 * createdAt,main 落库也按它写 createdAt,两条时间线已经重合。换算不出来(没有
 * thinkingFinishedAtMs)时返回 null,调用方按"无法判定 ⇒ 保守判脱离"处理。
 *
 * 存量行(锚点仍是 finishedAt)用开始时刻比会偏早:只会多判一次脱离、多做一次补齐,
 * 不会把有损通道造成的缺口当成连续。
 */
function thinkingSafeTimelineRow(
  message: ChatMessage,
): { createdAt?: string; rowid?: number } | null {
  if (message.role !== 'thinking') return message;
  if (typeof message.thinkingFinishedAtMs !== 'number') return null;
  if (!Number.isFinite(message.thinkingFinishedAtMs)) return null;
  return { createdAt: message.createdAt, rowid: message.rowid };
}

/**
 * 权威窗口里最新的一行(判"晚到的行是否落在权威范围内"用)。
 *
 * 用 compareMessageTimeline 取最大,而不是只比毫秒:同毫秒的多行靠 rowid 定序,只比毫秒可能
 * 挑到 rowid 更小的那行当"最新边界",于是把同毫秒、rowid 更大的**范围内**晚到行误判成脱离
 * (#676 review copilot)。与 oldestMessageRow 同口径。
 */
function newestMessageRowForWindow(rows: Message[]): Message | null {
  let newest: Message | null = null;
  for (const row of rows) {
    if (!Number.isFinite(messageTime(row.createdAt))) continue;
    if (newest === null || compareMessageTimeline(row, newest) > 0) newest = row;
  }
  return newest;
}

function oldestMessageRow(
  rows: Message[],
  rowsOrder: RemoteRowsOrder = 'oldest-first',
): Message | null {
  if (rows.length === 0) return null;
  return (
    rows
      .map((message, index) => ({ message, index }))
      .sort((a, b) => {
        const timeDiff = messageTime(a.message.createdAt) - messageTime(b.message.createdAt);
        if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
        const rowidDiff = messageRowid(a.message) - messageRowid(b.message);
        if (!Number.isNaN(rowidDiff) && rowidDiff !== 0) return rowidDiff;
        return rowsOrder === 'oldest-first' ? a.index - b.index : b.index - a.index;
      })[0]?.message ?? null
  );
}

function oldestChatMessage(rows: ChatMessage[]): ChatMessage | null {
  return (
    rows
      .filter((message) => Number.isFinite(messageTime(message.createdAt)))
      .sort(compareMessageTimeline)[0] ?? null
  );
}

function serverMessagePageHasMore(rows: Message[], pageSize = 50): boolean {
  return rows.length >= pageSize || rows.some((row) => row.agentMeta?.remoteRowsTrimmed === true);
}

function historyRowsPlanBackfillState(
  rows: Message[],
  taskHistoryMayBeIncomplete: boolean,
): {
  hasPlanEvent: boolean;
  isResolved: boolean;
} {
  const state = getLatestMessageTodoState(mapServerMessages(rows), {
    taskHistoryMayBeIncomplete,
  });
  return {
    hasPlanEvent: state.hasPlanEvent,
    isResolved: state.isResolved,
  };
}

function shouldStopRemoteReconciliationAtOverlap(
  rows: Message[],
  hasKnownOverlap: boolean,
): boolean {
  if (!hasKnownOverlap) return false;
  // device-link row-trimmed pages are only a partial window. Even if they overlap
  // with live-pushed messages, we still need to page older rows to fill the gap.
  return !rows.some((row) => row.agentMeta?.remoteRowsTrimmed === true);
}

function getRemoteReconciliationOverlapDecision(
  rows: Message[],
  hasKnownOverlap: boolean,
): { reachedKnownWindow: boolean; shouldStop: boolean } {
  return {
    reachedKnownWindow: hasKnownOverlap,
    shouldStop: shouldStopRemoteReconciliationAtOverlap(rows, hasKnownOverlap),
  };
}

function messageTime(value: string | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

function messageRowid(message: { rowid?: number }): number {
  return typeof message.rowid === 'number' && Number.isFinite(message.rowid)
    ? message.rowid
    : Number.NaN;
}

function compareMessageTimeline(
  a: { createdAt?: string; rowid?: number },
  b: { createdAt?: string; rowid?: number },
): number {
  const timeDiff = messageTime(a.createdAt) - messageTime(b.createdAt);
  if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
  const rowidDiff = messageRowid(a) - messageRowid(b);
  if (!Number.isNaN(rowidDiff) && rowidDiff !== 0) return rowidDiff;
  return 0;
}

function mapServerCreatedAt(
  cm: ChatMessage,
  rawCreatedAt: string | number | undefined,
): string | undefined {
  const persistedMs =
    cm.role === 'thinking' && typeof cm.thinkingFinishedAtMs === 'number'
      ? cm.thinkingFinishedAtMs
      : rawCreatedAt === undefined
        ? Number.NaN
        : new Date(rawCreatedAt).getTime();
  if (!Number.isFinite(persistedMs)) return undefined;
  if (cm.role === 'thinking') {
    // Thinking rows are persisted at final/redacted time; prefer the event time
    // stored in content because DB insert can run later behind the write queue.
    // ChatMessage.createdAt is consumed as the block start time by work-group
    // duration calculation.
    const durationMs =
      typeof cm.thinkingDurationMs === 'number' && Number.isFinite(cm.thinkingDurationMs)
        ? Math.max(0, cm.thinkingDurationMs)
        : 0;
    return new Date(persistedMs - durationMs).toISOString();
  }
  return new Date(persistedMs).toISOString();
}

/**
 * Synthetic UI-trigger user rows(隐藏续跑 / Mivo 按钮指令)不再被过滤丢弃,
 * 而是保留 + 打标 isSyntheticTrigger(review P2):它们经 coordinator enqueue
 * 正常落库,是时序的一部分 —— 过滤掉会让 error-tail banner 的「尾部」判定在
 * 续跑已被接受、可见产出未到达(排队/立即重载)时仍把旧 error 行当最后一条
 * 可见消息,banner 重现并允许重复发送续跑。打标行由 MessageStream 渲染 null、
 * content 置空,视觉上与从前的过滤等价。判定同时覆盖 raw-string 与 JSON 包裹
 * 的 `{text, ...}` 两种 content 形态。
 * (模块级共享:mapServerMessages 打标用,loadOlderMessages 的可见锚点判定
 * 也用它排除"渲染 null 的 user 行"。)
 */
function readInputHandoffEndRecord(m: Message) {
  const c = m.content;
  const text = typeof c === 'string' ? c : c && typeof c === 'object' ? (c as { text?: unknown }).text : undefined;
  return typeof text === 'string' ? parseInputHandoffEndRecord(text) : null;
}

function isSyntheticTriggerRow(m: Message): boolean {
  if (m.role !== 'user') return false;
  // The question card already shows this answer: the row keeps its place in the timeline
  // without a bubble, so it is no visible anchor for history paging either.
  if (isAnsweredAsyncQuestionClientId(m.clientId)) return true;
  const c = m.content;
  if (typeof c === 'string') return c.startsWith(UI_ACTION_TRIGGER_PREFIX);
  if (c && typeof c === 'object') {
    const text = (c as { text?: unknown }).text;
    return typeof text === 'string' && text.startsWith(UI_ACTION_TRIGGER_PREFIX);
  }
  return false;
}

/**
 * 该 thinking 服务端行是否**不进渲染列表**(DB 行照旧保留,只是不展示)。
 *
 * 三类:
 *   - `isRedacted` 加密推理:没有任何明文可读,卡片只能显示"无法显示的思考过程",对用户是
 *     纯噪音;上游开服务端工具后一轮能出十几条,会淹掉真实产出。与 live 路径
 *     (handleStreamEvent 的 stage==='redacted')同判定。
 *   - pi 旧版 translator 丢失 redacted 标记后落下的精确 `[Reasoning redacted]` 占位:
 *     无需改库,历史恢复时按同一语义隐藏。
 *   - omitted-display 占位行(空文本 + 0 时长,非 redacted):不复原成 "Thought for 1s" 卡片。
 *     上游恢复明文下发后新数据自然不再命中。
 *
 * 单一来源:mapServerMessages 的过滤与 `isNonAnchorHistoryRow` 的 backfill 判定都用它,
 * 避免"过滤掉了却没触发补页"这类漂移。将来要恢复展示某一类,只改这里。
 */
function isHiddenThinkingRow(m: Message): boolean {
  if (m.role !== 'thinking' || !m.content || typeof m.content !== 'object') return false;
  const c = m.content as Record<string, unknown>;
  if (c.isRedacted === true) return true;
  const text = typeof c.text === 'string' ? c.text : '';
  if (isLegacyRedactedThinkingPlaceholder(m, text)) return true;
  const durationMs = typeof c.durationMs === 'number' ? c.durationMs : 0;
  return isOmittedThinkingPlaceholder(text, durationMs);
}

/**
 * 该服务端行**渲染后不会留下可见锚点**(初始页全是这类行时必须继续往前翻页)。
 *
 * 五类:
 *   - `tool_result`:配对的 tool_use 父消息可能在更老的页里,MessageStream 会丢弃 orphan;
 *   - 被 `isHiddenThinkingRow` 过滤掉的行:直接不进渲染列表;
 *   - 计划工具调用:MessageStream 会吞掉,只更新 composer 上方的计划胶囊;
 *   - 合成指令行(`isSyntheticTriggerRow`):MessageStream 渲染 null、content 置空,
 *     与 `loadOlderMessages` 的可见锚点判定同口径(见该处「合成指令行渲染 null,不算可见
 *     锚点」)。少了这一类,一页里只要混进一条合成 user 行就会被当成锚点提前停止回填,
 *     而它映射后同样不产生可见内容 —— 症状与完全不回填一样;
 *   - 子代理内部行(`isSubagentInternalHistoryRow`):`buildRenderItems` 在入口整体剔除,
 *     一条都不进渲染列表。子代理密集的会话最新一页可能**全部**是这类行(实测本机库里
 *     单会话可达上万条),漏登记就会重现上面那种「DB 里有几千条、重开渲染 0 项」的症状。
 *
 * 任何组合占满整页,都会让映射结果为空,而 MessageStream 在 `visibleRenderItems.length === 0`
 * 时不触发自动翻页 —— 结果是 DB 里有几千条消息、重开会话却渲染 0 项,更老的用户/助手消息
 * 再也拉不回来。
 */
function isNonAnchorHistoryRow(m: Message): boolean {
  return (
    m.role === 'tool_result' ||
    isHiddenThinkingRow(m) ||
    isAgentPlanHistoryToolUseRow(m) ||
    isSyntheticTriggerRow(m) ||
    isSubagentInternalHistoryRow(m)
  );
}

/**
 * 服务端行是子代理内部消息(`buildRenderItems` 会整体剔除,见该处 Pass -1)。
 *
 * 判据与渲染侧共用同一个形态函数:只认 SDK tool-parent 形态,legacy Claude 导入存在
 * 同一字段上的普通 transcript 链边不算 —— 否则父会话自己的正文会被当成无锚点行。
 */
function isSubagentInternalHistoryRow(m: Message): boolean {
  const parent = m.agentMeta?.parentUuid;
  return typeof parent === 'string' && parent.length > 0 && isSubagentParentToolUseId(parent);
}

function isAgentPlanHistoryToolUseRow(m: Message): boolean {
  if (m.role !== 'tool_use') return false;
  return isAgentPlanToolName(historyToolName(m));
}

function historyToolName(m: Message): string | undefined {
  if (!m.content || typeof m.content !== 'object') return undefined;
  const toolName = (m.content as Record<string, unknown>).toolName;
  return typeof toolName === 'string' ? toolName : undefined;
}

export function mapServerMessages(serverMsgs: Message[]): ChatMessage[] {
  // Build per-clientId createdAt lookup so we can patch it onto every
  // mapped ChatMessage uniformly (each branch below builds a different
  // shape, easier to attach the timestamp once at the end).
  const createdAtById = new Map(serverMsgs.map((m) => [m.clientId, m.createdAt]));
  const serverIdByClientId = new Map(serverMsgs.map((m) => [m.clientId, m.id]));
  const rowidById = new Map(serverMsgs.map((m) => [m.clientId, m.rowid]));
  const receiptById = new Map(serverMsgs.map((m) => [m.clientId, m.cacheReceipt]));
  const remoteContentTruncatedById = new Map(
    serverMsgs.map((m) => [m.clientId, m.agentMeta?.remoteContentTruncated === true]),
  );
  const remoteRowsTrimmedById = new Map(
    serverMsgs.map((m) => [m.clientId, m.agentMeta?.remoteRowsTrimmed === true]),
  );
  const filtered = serverMsgs.filter((m) => !isHiddenThinkingRow(m));
  const ordered = filtered.sort(compareMessageTimeline);
  // 被隐藏的 thinking 行(redacted / omitted 占位)仍是活动边界:主进程
  // `canonicalReplyVisibility` 把 thinking 行算作「后续活动」,而这里它已经不在渲染
  // 序列里。把边界挂到时间线上相邻的可见消息,供收尾回复判定使用(#8655 P2)。
  const hiddenThinkingBefore = new Set<string>();
  const hiddenThinkingAfter = new Set<string>();
  {
    const timeline = [...serverMsgs].sort(compareMessageTimeline);
    timeline.forEach((row, index) => {
      if (!isHiddenThinkingRow(row)) return;
      const next = timeline.slice(index + 1).find((candidate) => !isHiddenThinkingRow(candidate));
      if (next) {
        hiddenThinkingBefore.add(next.clientId);
        return;
      }
      const previous = [...timeline.slice(0, index)].reverse()
        .find((candidate) => !isHiddenThinkingRow(candidate));
      if (previous) hiddenThinkingAfter.add(previous.clientId);
    });
  }
  const legacyUserTurnCosts = projectLegacyUserTurnCosts(ordered);
  const mapped = ordered.map((m) => {
    const replyToFields = typeof m.agentMeta?.replyToClientId === 'string' && m.agentMeta.replyToClientId
      ? { replyToClientId: m.agentMeta.replyToClientId } : {};
    if (m.role === 'assistant' && m.agentMeta?.voiceCall?.version === 1) return {
      clientId: m.clientId, role: 'assistant' as const, content: '', isStreaming: false,
      systemCardType: 'voice-call' as const, systemCardData: { record: m.agentMeta.voiceCall },
      createdAt: new Date(m.createdAt).toISOString(),
    };
    const mcpApp = m.role === 'assistant' && m.agentMeta?.mcpApp === true ? parseMcpAppHistory(m.content) : undefined;
    if (mcpApp) return {
      clientId: m.clientId, role: 'assistant' as const, content: '', isStreaming: false,
      systemCardType: 'mcp-app' as const,
      systemCardData: { title: mcpApp.title, fallbackText: mcpApp.text, plugin: mcpApp.plugin, customMcp: mcpApp.customMcp, initialHeight: mcpApp.initialHeight },
      mcpAppClientId: m.clientId,
    };
    const persistedCindyCard =
      m.role === 'assistant' && m.content && typeof m.content === 'object'
        ? (m.content as Record<string, unknown>)[CINDY_MAKE_CARD_MARKER]
        : undefined;
    if (persistedCindyCard && typeof persistedCindyCard === 'object') {
      const card = persistedCindyCard as Record<string, unknown>;
      const type: 'cindy-make' | 'cindy-make-doctor' =
        card.type === 'cindy-make' ? 'cindy-make' : 'cindy-make-doctor';
      const data =
        card.data && typeof card.data === 'object'
          ? (card.data as Record<string, unknown>)
          : {};
      return {
        clientId: m.clientId,
        role: 'assistant' as const,
        content: '',
        isStreaming: false,
        systemCardType: type,
        systemCardData: data,
      };
    }
    if (m.role === 'tool_use' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const { toolName, input: toolInput, toolUseId, acp } = parseMessageToolUse(m);
      const agentTaskStatus = normalizeAgentTaskTerminalStatus(m.agentMeta?.agentTaskStatus);
      // toolUseId 来源:DB 列(新数据) → fallback 旧数据存在 content.toolUseId 里
      return {
        clientId: m.clientId,
        role: m.role,
        content: formatToolUseSummary(toolName, toolInput),
        toolUseId,
        toolName,
        ...(typeof c.mcpToolName === 'string' ? { mcpToolName: c.mcpToolName } : {}),
        toolInput,
        acp,
        ...replyToFields,
        ...(agentTaskStatus ? { agentTaskStatus } : {}),
        ...(toolName === 'update_plan' && c.terminalPlanSnapshot === true
          ? {
              terminalPlanSnapshot: true,
              ...(typeof c.terminalPlanAtMs === 'number'
                ? { terminalPlanAtMs: c.terminalPlanAtMs }
                : {}),
            }
          : {}),
        ...(toolName === 'update_plan' && c.turnCompleted === false
          ? { turnCompleted: false }
          : {}),
        isStreaming: false,
        // subagent-model-chip: 从持久化 agentMeta 复原 model / parentUuid,
        // 让历史重载后 Agent/Task 行也能显示子代理模型 chip(透传点 B)。
        ...(typeof m.agentMeta?.model === 'string' && m.agentMeta.model
          ? { model: m.agentMeta.model }
          : {}),
        // 只提升 SDK tool-parent 形态(toolu_ / call_):legacy Claude 导入把
        // transcript 链边(preceding-user-uuid 这类非 RFC 串)也存在 parentUuid 上,
        // 无条件提升会让顶层计划行被判成子代理、普通 user 行被当成合成边界,而
        // 保留裸字段的 mobile / main 不会——同一份历史两端分组分叉(review P2)。
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
    // F7.6: Restore ask_user messages from server
    if (m.role === 'ask_user' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const status = c.status as string | undefined;

      // v2 format: questions[] + answers Record
      const questions = Array.isArray(c.questions)
        ? (c.questions as AskUserQuestionItem[])
        : undefined;
      const answers =
        c.answers && typeof c.answers === 'object'
          ? (c.answers as Record<string, string>)
          : undefined;
      const skippedKeys = normalizeAskSkippedKeys(c.skippedKeys);
      const answeredBy = normalizeAskQuestionResponder(c.answeredBy);
      const hasLegacyReply = typeof c.reply === 'string' && c.reply.trim().length > 0;
      const hasAnswerOrSkip = Boolean(
        (answers && Object.keys(answers).length > 0) ||
        (skippedKeys && skippedKeys.length > 0) ||
        hasLegacyReply,
      );
      // On restart, pending messages become expired (session is gone);
      // empty answered rows with no keys and no skips also surface as unanswered/expired.
      const resolvedStatus = status === 'answered' && hasAnswerOrSkip ? 'answered' : 'expired';

      // Build display content from questions or legacy question field
      const displayContent = questions
        ? questions.map((q) => q.question).join(' / ')
        : typeof c.question === 'string'
          ? c.question
          : '';

      // Build reply summary from answers or legacy reply field
      const replySummary = answers
        ? formatAskUserReply(answers)
        : typeof c.reply === 'string'
          ? c.reply
          : null;

      const askUserImages = resolvedStatus === 'answered' ? parseAskUserImages(c.images) : undefined;

      return {
        clientId: m.clientId,
        role: m.role,
        content: displayContent,
        isStreaming: false,
        askUserStatus: resolvedStatus as 'answered' | 'expired',
        askUserWithdrawalReason: typeof c.withdrawalReason === 'string' ? c.withdrawalReason : undefined,
        askUserRequestId: typeof c.requestId === 'string' ? c.requestId : undefined,
        askUserReply: replySummary,
        askUserQuestions: questions,
        askUserAnswers: answers,
        askUserSkippedKeys: skippedKeys,
        askUserAnsweredBy: answeredBy,
        ...(askUserImages ? { askUserImages } : {}),
        // Legacy compat fields
        askUserOptions: c.options as Array<{ label: string; description?: string }> | undefined,
        askUserPageIndicator: typeof c.pageIndicator === 'string' ? c.pageIndicator : undefined,
      };
    }
    // Restore thinking messages from server (write-once at final, see
    // 'thinking' case in handleStreamEvent for the persisted content shape).
    if (m.role === 'thinking' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const text = typeof c.text === 'string' ? c.text : '';
      const durationMs = typeof c.durationMs === 'number' ? c.durationMs : 0;
      const isRedacted = c.isRedacted === true;
      const finishedAt =
        typeof c.finishedAt === 'number'
          ? c.finishedAt
          : typeof c.finishedAt === 'string'
            ? new Date(c.finishedAt).getTime()
            : undefined;
      return {
        clientId: m.clientId,
        role: m.role,
        content: text,
        isStreaming: false,
        thinkingDurationMs: durationMs,
        thinkingRedacted: isRedacted,
        ...(typeof finishedAt === 'number' && Number.isFinite(finishedAt)
          ? { thinkingFinishedAtMs: finishedAt }
          : {}),
        // No thinkingStartedAt on restore — the live elapsed counter only
        // matters for the in-progress state; restored cards are always final.
        // subagent-model-chip: 该分支在默认分支(下方投影 model/parentUuid)之前 return,
        // 所以这里要单独补 —— 否则纯 thinking 子代理重载后 buildSubagentModelMap 收不到。
        ...(typeof m.agentMeta?.model === 'string' && m.agentMeta.model
          ? { model: m.agentMeta.model }
          : {}),
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
    // FP-3: Restore plan_review messages from server
    if (m.role === 'plan_review' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const rawStatus = typeof c.status === 'string' ? c.status : undefined;
      // On restart, pending messages become expired (session is gone)
      const resolvedStatus: 'approved' | 'revised' | 'expired' | 'cancelled' =
        rawStatus === 'approved'
          ? 'approved'
          : rawStatus === 'revised'
            ? 'revised'
            : rawStatus === 'cancelled'
              ? 'cancelled'
              : 'expired';
      const plan = typeof c.plan === 'string' ? c.plan : '';
      const planFilePath = typeof c.planFilePath === 'string' ? c.planFilePath : '';
      const feedback = typeof c.feedback === 'string' ? c.feedback : undefined;

      return {
        clientId: m.clientId,
        role: m.role,
        // content is display-only; the Markdown source of truth is
        // planReviewPlan (mirrors the event-side fix above).
        content: '',
        isStreaming: false,
        planReviewStatus: resolvedStatus,
        planReviewRequestId: typeof c.requestId === 'string' ? c.requestId : undefined,
        planReviewPlan: plan,
        planReviewFilePath: planFilePath,
        planReviewFeedback: feedback,
      };
    }
    // terminal error 持久化行(main 的 onTurnErrorEvent 落库,不广播):历史加载
    // 时还原成静态错误卡。content = { message, reason?, sdkError? };message 是
    // 兜底文案,reason 是稳定 key,ErrorMessageCard 渲染时按 reason 走 i18n。
    if (m.role === 'error') {
      if (typeof m.content === 'string') {
        return {
          clientId: m.clientId,
          role: m.role,
          content: m.content,
          isStreaming: false,
          ...replyToFields,
        };
      }
      const c = (m.content && typeof m.content === 'object' ? m.content : {}) as Record<
        string,
        unknown
      >;
      const message = typeof c.message === 'string' ? c.message : '';
      const reason = typeof c.reason === 'string' ? c.reason : undefined;
      const reconnectHandoff = parseReconnectHandoff(reason, c.reconnectHandoff);
      const toolLoop = parseToolLoopErrorDetails(c.toolLoop);
      const outputLimit = parseOutputLimitDetails(c.outputLimit);
      const errorProviderId =
        typeof c.providerId === 'string' && c.providerId ? c.providerId : undefined;
      return {
        clientId: m.clientId,
        role: m.role,
        content: message,
        isStreaming: false,
        ...replyToFields,
        ...(reason ? { errorReason: reason } : {}),
        ...(reconnectHandoff ? { reconnectHandoff } : {}),
        ...(toolLoop ? { toolLoop } : {}),
        ...(outputLimit ? { outputLimit } : {}),
        // 错误发生时的 provider 快照:恢复后的分类按它走,不用当前 session.providerId。
        ...(errorProviderId ? { errorProviderId } : {}),
        // interrupted-turn-resume:「忽略」的持久化标记(updateContent 写入)。
        ...(c.dismissed === true ? { errorDismissed: true } : {}),
      };
    }
    if (m.role === 'assistant' && m.agentMeta?.modelChange) {
      return {
        clientId: m.clientId, role: 'assistant' as const, content: '', isStreaming: false,
        systemCardType: 'agent-switch' as const, systemCardData: { ...m.agentMeta.modelChange },
      };
    }
    const taskMove = m.role === 'assistant' ? m.agentMeta?.taskMove : undefined;
    if (taskMove && typeof taskMove === 'object') {
      return {
        clientId: m.clientId,
        role: 'assistant' as const,
        content: '',
        isStreaming: false,
        systemCardType: 'task-move' as const,
        systemCardData: { ...taskMove },
      };
    }
    const sessionImport =
      m.role === 'assistant' && m.agentMeta && typeof m.agentMeta === 'object'
        ? (m.agentMeta as { sessionImport?: unknown }).sessionImport
        : undefined;
    if (sessionImport && typeof sessionImport === 'object') {
      return {
        clientId: m.clientId,
        role: 'assistant' as const,
        content: '',
        isStreaming: false,
        systemCardType: 'session-import' as const,
        systemCardData: { ...(sessionImport as Record<string, unknown>) },
      };
    }
    // 同一引擎换干净原生会话：展开查看发给新窗口的交接内容。
    const contextRebuild = m.role === 'assistant' ? m.agentMeta?.contextRebuild : undefined;
    if (contextRebuild && typeof contextRebuild === 'object') {
      const c = contextRebuild;
      return {
        clientId: m.clientId,
        role: 'assistant' as const,
        content: '',
        isStreaming: false,
        systemCardType: 'context-rebuild' as const,
        systemCardData: {
          reason: typeof c.reason === 'string' ? c.reason : 'context-overflow',
          handoff: typeof c.handoff === 'string' ? c.handoff : '',
          ...(c.handoffCoverage === 'complete' || c.handoffCoverage === 'condensed'
            ? { handoffCoverage: c.handoffCoverage } : {}),
        },
      };
    }
    // session-agent-switch:引擎切换边界行 → 'agent-switch' system card(与
    // compact 分隔同视觉语言)。role 投影成 'assistant' 走 SystemCard 渲染管线
    // (工作组分组守卫天然排除 systemCardType 消息,无需改 MessageStream);
    // 交接全文放 systemCardData.handoff,由卡片展开入口按需查看,不进对话正文。
    if (m.role === 'agent_switch') {
      const c = (m.content && typeof m.content === 'object' ? m.content : {}) as Record<
        string,
        unknown
      >;
      return {
        clientId: m.clientId,
        role: 'assistant' as const,
        content: '',
        isStreaming: false,
        systemCardType: 'agent-switch' as const,
        systemCardData: {
          fromAgentKind: typeof c.fromAgentKind === 'string' ? c.fromAgentKind : '',
          toAgentKind: typeof c.toAgentKind === 'string' ? c.toAgentKind : '',
          fromModel: typeof c.fromModel === 'string' ? c.fromModel : null,
          toModel: typeof c.toModel === 'string' ? c.toModel : null,
          ...(c.fromProviderId === null || typeof c.fromProviderId === 'string'
            ? { fromProviderId: c.fromProviderId } : {}),
          ...(c.toProviderId === null || typeof c.toProviderId === 'string'
            ? { toProviderId: c.toProviderId } : {}),
          ...(typeof c.fromEngineName === 'string' ? { fromEngineName: c.fromEngineName } : {}),
          ...(typeof c.toEngineName === 'string' ? { toEngineName: c.toEngineName } : {}),
          ...(c.attribution && typeof c.attribution === 'object' && !Array.isArray(c.attribution)
            ? { attribution: c.attribution } : {}),
          handoff: typeof c.handoff === 'string' ? c.handoff : '',
          ...(c.handoffCoverage === 'complete' || c.handoffCoverage === 'condensed'
            ? { handoffCoverage: c.handoffCoverage } : {}),
          resumed: c.resumed === true,
          ...(c.nativeHistory === 'restored' || c.nativeHistory === 'fallback'
            ? { nativeHistory: c.nativeHistory } : {}),
          ...(c.fromAgentDeviceId === null || typeof c.fromAgentDeviceId === 'string'
            ? { fromAgentDeviceId: c.fromAgentDeviceId } : {}),
          ...(typeof c.fromAgentDeviceName === 'string'
            ? { fromAgentDeviceName: c.fromAgentDeviceName } : {}),
          ...(c.toAgentDeviceId === null || typeof c.toAgentDeviceId === 'string'
            ? { toAgentDeviceId: c.toAgentDeviceId } : {}),
          ...(typeof c.toAgentDeviceName === 'string'
            ? { toAgentDeviceName: c.toAgentDeviceName } : {}),
          ...(c.switchReason === 'quota-rebalance' ? { switchReason: c.switchReason } : {}),
        },
      };
    }
    // 后台任务锚点与补充消息留痕共享历史 metadata。只投影当前仍会生成的父任务
    // 锚点和补充消息；旧的目标侧镜像不再生成，也不再重复画第二张任务卡。
    const collaboration = readBotCollaborationMeta(m.agentMeta?.botCollaboration);
    if (
      m.role === 'assistant'
      && (
        collaboration?.role === 'delegation-request'
        || collaboration?.role === 'delegation-result'
        || collaboration?.role === 'interjection')
    ) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType:
          collaboration.role === 'delegation-result'
            ? ('bot-session-task-result' as const)
            : collaboration.role === 'interjection'
            ? ('bot-session-task-message' as const)
            : ('bot-session-task' as const),
        systemCardData: {
          ...collaboration,
          // 旧记录可能含完整执行指令；实时与历史都只投影任务状态，不修改原记录。
          text: '',
        },
      };
    }
    const authorization = readBotAuthorizationCard(m.agentMeta?.botAuthorization);
    if (m.role === 'assistant' && authorization) return {
      clientId: m.clientId, role: m.role, content: '', isStreaming: false,
      systemCardType: 'bot-authorization' as const, systemCardData: { ...authorization },
    };
    const directMessage = readBotDirectMessageMeta(m.agentMeta?.botDirectMessage);
    if (m.role === 'assistant' && directMessage) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'bot-direct-message' as const,
        systemCardData: { ...directMessage },
      };
    }
    // image-local-cache: user role messages may have JSON-shaped content
    // ({ text, images: ImageRef[], files: FileRef[] }) — pull text + images
    // + files out, keep all three. Older plain-text messages fall through
    // unchanged (parsed.images / parsed.files default to []).
    if (m.role === 'user') {
      if (isSyntheticTriggerRow(m)) {
        // 合成指令行:占位参与时序,不渲染、不外泄原文。
        const handoffRecord = m.agentMeta?.autoResume === true ? null : readInputHandoffEndRecord(m);
        if (handoffRecord) {
          return {
            clientId: m.clientId,
            role: m.role,
            content: '',
            isStreaming: false,
            isSyntheticTrigger: true,
            isContinuationTrigger: isContinuationMessage(m),
            systemCardType: 'input-handoff' as const,
            systemCardData: { ...handoffRecord },
          };
        }
        return {
          clientId: m.clientId,
          role: m.role,
          content: '',
          isStreaming: false,
          isSyntheticTrigger: true,
          isContinuationTrigger: isContinuationMessage(m),
          // 中断自动续跑补发的续跑指令带 [UI_ACTION_TRIGGER] 前缀(复用人工「继续」
          // 那条常量),会先命中本分支 —— 但它同样是**自动**动作,必须渲染「已自动
          // 继续」分隔线(MessageStream 对 systemCardType 的处理刻意优先于 synthetic
          // early-return)。少这一句,用户看到的是任务自己接着跑了、没有任何交代。
          ...(m.agentMeta?.autoResume === true
            ? {
                systemCardType: 'auto-resume' as const,
                systemCardData: {
                  ...(m.agentMeta.autoResumeInfo ?? {}),
                  ...(m.agentMeta.autoResumeOutcome
                    ? { outcome: m.agentMeta.autoResumeOutcome }
                    : {}),
                },
              }
            : {}),
        };
      }
      // silent-stop 自动续跑注入的「继续」(agentMeta.autoResume,main 守卫落库):
      // 不渲染用户气泡,渲染「已自动继续」分隔线(SystemCard,与 compact 分隔同
      // 语言)。历史加载与 messages:created 直推两条路径都经过这里,live/重开一致。
      if (m.agentMeta?.autoResume === true) {
        return {
          clientId: m.clientId,
          role: m.role,
          content: '',
          isStreaming: false,
          isSyntheticTrigger: true,
          systemCardType: 'auto-resume' as const,
          isContinuationTrigger: true,
          // 展示信息只有「中断自愈」那条路径带(silent-stop 本身没有 error / 次数)。
          // SystemCard 据此二选一:带信息 → 三态重连行;不带 → silent-stop 原来的
          // 「已自动继续」分隔条(见 hasInterruptionContext)。
          systemCardData: {
            ...(m.agentMeta.autoResumeInfo ?? {}),
            ...(m.agentMeta.autoResumeOutcome ? { outcome: m.agentMeta.autoResumeOutcome } : {}),
          },
        };
      }
      const parsed = parseUserContent(m.content);
      // Replies saved before the readable copy existed hold the text sent to the model.
      if (isAsyncQuestionReplyClientId(m.clientId)) parsed.text = asyncQuestionReplyDisplayText(parsed.text);
      // scheduler / 工具 / Orca 注入的消息带 agentMeta.origin(历史加载与
      // messages:created 直推两条路径都经过这里),投影后透传给 UserMessage 渲染来源标签。
      const automationOrigin = toMessageAutomationOrigin(m.agentMeta?.origin);
      const delivery = m.agentMeta?.delivery;
      const goalObjective = m.agentMeta?.goalObjective;
      // 发送设备 / 插件来源:宽容读取(平台未知等不完整数据不出标签)。
      const sourceDevice = readMessageSourceDevice(m.agentMeta);
      const sourcePlugin = readMessageSourcePlugin(m.agentMeta);
      const dispatchRoute = readMessageDispatchRoute(m.agentMeta);
      // Both ingress paths share the Desktop card, but local IM must not opt
      // older Mobile clients into legacy Hook/system-card semantics.
      // 插件转发的 IM 消息(sourcePlugin.relay)只在这里派生同一张卡片,不落库成 imSource;
      // 插件来源标签照常显示在卡片上方。
      const hookSource = m.agentMeta?.imSource ?? m.agentMeta?.hookSource
        ?? (sourcePlugin?.relay
          ? createPluginRelayImSource(sourcePlugin.relay, splitPluginMessage(parsed.text, parsed.pastedTextRanges))
          : undefined);
      return {
        sharedAuthorName: sharedTaskAuthorName(m.agentMeta),
        ...(dispatchRoute ? { dispatchRoute } : {}),
        sharedAuthorMemberId: sharedTaskAuthorMemberId(m.agentMeta),
        clientId: m.clientId,
        role: m.role,
        content: parsed.text,
        isStreaming: false,
        ...(isVoiceCallTaskMessage(m.clientId, m.sessionId, parsed.text, m.agentMeta?.autoReviewUserText)
          ? { systemCardType: 'voice-call-task' as const, systemCardData: { text: parsed.text } }
          : {}),
        ...(m.agentMeta?.autoResumeInfo?.reason === 'usage-limit-reset'
          ? { usageLimitAutoResumeInfo: { ...m.agentMeta.autoResumeInfo } }
          : {}),
        ...(m.agentMeta?.inputNotice === 'oversized-input-skipped'
          ? { inputNotice: m.agentMeta.inputNotice } : {}),
        ...(parsed.images.length > 0 && { images: parsed.images }),
        ...(parsed.files.length > 0 && { files: parsed.files }),
        ...(parsed.quotesEncoded === true && { quotesEncoded: true }),
        ...(parsed.replyQuote && { replyQuote: parsed.replyQuote }),
        ...(parsed.agentReferences?.length && {
          agentReferences: parsed.agentReferences,
        }),
        ...(parsed.pastedTextRanges?.length && {
          pastedTextRanges: parsed.pastedTextRanges,
        }),
        ...(parsed.slashCommandRanges !== undefined && {
          slashCommandRanges: parsed.slashCommandRanges,
        }),
        ...(parsed.sessionReferences && parsed.sessionReferences.length > 0
          ? { sessionReferences: parsed.sessionReferences }
          : {}),
        ...(automationOrigin && { automationOrigin }),
        ...(sourceDevice && { sourceDevice }),
        ...(sourcePlugin && { sourcePlugin }),
        ...(delivery === 'turn' || delivery === 'steer' ? { delivery } : {}),
        ...(typeof m.agentMeta?.queuedBatchHeadClientId === 'string' ? { queuedBatchHeadClientId: m.agentMeta.queuedBatchHeadClientId } : {}),
        ...(goalObjective ? { goalBadge: goalObjective } : {}),
        ...(hookSource ? { hookSource } : {}),
        // 子代理内部的 user 行(SDK parent_tool_use_id):投影给计划归属判定,
        // 否则 maker-shared 会把它当成"用户开新话题"切断主线程计划 session。
        // 只提升 SDK tool-parent 形态:legacy Claude 导入把 transcript 链边
        // (preceding-user-uuid 这类非 RFC 串)也存在 parentUuid 上,无条件提升会
        // 反过来把**普通 user 行**当成子代理内部消息,新计划继续复用旧 session/key、
        // 跨话题合并计划卡(review P1)。
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
    // /goal 达成记录:持久消息(role:'assistant' + 空 content + agentMeta.goalCompletion)
    // → 派生成一张 'goal-complete' system card(走 SystemCard 渲染管线,与 compact/fork
    // divider 同源:从持久数据每次重新派生,重开会话仍在)。复用 systemCardType 通道,
    // 工作组分组守卫已天然排除 systemCardType 消息,无需改 MessageStream。
    if (m.role === 'assistant' && m.agentMeta?.goalCompletion) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'goal-complete' as const,
        systemCardData: { ...m.agentMeta.goalCompletion },
      };
    }
    // 个人版制作任务完成记录:同 goal-complete,从持久 agentMeta 派生成完成卡片。
    if (m.role === 'assistant' && m.agentMeta?.cindyMakeCompletion) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'cindy-make-complete' as const,
        systemCardData: { ...m.agentMeta.cindyMakeCompletion },
      };
    }
    // 新任务「让插件选」的结果 → 第一条消息下方的一行说明。
    if (m.role === 'assistant' && m.agentMeta?.pluginModelRoute) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'plugin-model-route' as const,
        systemCardData: { ...m.agentMeta.pluginModelRoute },
      };
    }
    // /goal 提示记录(usageLimited 到点自动续跑)→ 'goal-resumed' system card,同上派生。
    if (m.role === 'assistant' && m.agentMeta?.goalNotice) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'goal-resumed' as const,
        systemCardData: { kind: m.agentMeta.goalNotice },
      };
    }
    const reviewRun = m.role === 'assistant' ? readReviewRunMeta(m.agentMeta?.reviewRun) : null;
    if (reviewRun) {
      return {
        clientId: m.clientId,
        role: m.role,
        content: '',
        isStreaming: false,
        systemCardType: 'review' as const,
        systemCardData: {
          ...reviewRun,
          result: typeof m.content === 'string' ? m.content : '',
        },
      };
    }
    const agentMeta = m.agentMeta;
    const turnUsageDetails =
      m.role === 'assistant' ? normalizeTurnUsageDetails(agentMeta?.turnUsageDetails) : undefined;
    const normalizedTurnMoney =
      m.role === 'assistant' ? normalizeRegionalMoney(agentMeta?.turnCost) : undefined;
    const legacyTurnCostUsd =
      m.role === 'assistant' &&
      typeof agentMeta?.turnCostUsd === 'number' &&
      agentMeta.turnCostUsd > 0
        ? resolveEstimatedTurnCostUsd(
            agentMeta.turnCostUsd,
            agentMeta.turnCostIsEstimate === true,
            turnUsageDetails,
            agentMeta.model,
          )
        : undefined;
    const persistedTurnMoney =
      m.role === 'assistant'
        ? (normalizedTurnMoney ??
          (legacyTurnCostUsd !== undefined ? legacyUsdMoney(legacyTurnCostUsd) : undefined))
        : undefined;
    // 用户轮累计与当前 segment 费用各自独立读(不变量正本见 shared/turnCostPayload.ts):
    // 收尾 segment 缺报价的轮次只落了 userTurnCost + turnUsageDetails,若把它嵌在
    // persistedTurnMoney > 0 的分支里,重开会话后整轮已花的钱会被 token 顶掉。
    const persistedUserTurnMoney =
      m.role === 'assistant' && agentMeta
        ? (normalizeRegionalMoney(agentMeta.userTurnCost) ??
          (typeof agentMeta.userTurnCostUsd === 'number' && agentMeta.userTurnCostUsd > 0
            ? legacyUsdMoney(agentMeta.userTurnCostUsd)
            : undefined))
        : undefined;
    const persistedUserTurnCostPatch =
      agentMeta && persistedUserTurnMoney
        ? {
            userTurnMoney: persistedUserTurnMoney,
            ...(typeof agentMeta.userTurnCostUsd === 'number' && agentMeta.userTurnCostUsd > 0
              ? { userTurnCostUsd: agentMeta.userTurnCostUsd }
              : {}),
            userTurnCostIsEstimate: agentMeta.userTurnCostIsEstimate === true,
          }
        : {};
    // 新数据的显式 turn seal 权威高于旧历史兜底：失败/中断轮也可能带 usage 或费用，
    // `false` 不能因此被重新推成成功。只有 seal 缺失的存量行才用收尾费用/明细补 true。
    const persistedTurnCompleted =
      m.role !== 'assistant'
        ? undefined
        : typeof agentMeta?.turnCompleted === 'boolean'
          ? agentMeta.turnCompleted
          : (persistedTurnMoney?.amount ?? 0) > 0 || turnUsageDetails !== undefined
            ? true
            : undefined;
    const botStarterOptions = m.role === 'assistant' ? readBotStarterOptions(m.agentMeta?.botStarterOptions) : [];
    return {
      clientId: m.clientId,
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      ...(m.role === 'assistant' ? { sourceGroup: readMessageSourceGroup(m.agentMeta) } : {}),
      ...(m.role === 'assistant' && typeof m.agentMeta?.assistantPhase === 'string' ? { assistantPhase: m.agentMeta.assistantPhase } : {}),
      ...(m.role === 'assistant' && m.agentMeta?.failedSamplingAttempt ? { failedSamplingAttempt: true } : {}),
      // 与主进程 canonicalReplyVisibility 同源的 pending 判据:运行时关闭后遗留的
      // 未确认输出不能当成正式回复(#8655 review)。
      // `false` 必须显式映射出来:确认广播只带 `samplingAttemptPending: false`,
      // 若这里省略,`hydratePersistedMessage` 的 `{ ...existing, ...persisted }`
      // 会让内存里旧的 `true` 永远残留,已接受的收尾回复一直藏在折叠里。
      ...(m.role === 'assistant' && typeof m.agentMeta?.samplingAttemptPending !== 'undefined'
        ? { samplingAttemptPending: m.agentMeta.samplingAttemptPending !== false }
        : {}),
      ...(m.role === 'assistant' && m.agentMeta?.explicitDelivery === true ? { explicitDelivery: true } : {}),
      ...(botStarterOptions.length ? { botStarterOptions } : {}),
      ...(m.role === 'assistant' ? { botLearning: m.agentMeta?.botLearning } : {}),
      ...(m.agentMeta?.botPrivateReply === true ? { botPrivateReply: true } : {}),
      ...(m.role === 'assistant' && typeof m.agentMeta?.replyToClientId === 'string' && m.agentMeta.replyToClientId
        ? { replyToClientId: m.agentMeta.replyToClientId } : {}),
      ...(m.role === 'assistant' && m.agentMeta?.turnCompleted === true
        ? { botTaskResults: readBotTaskResults(m.agentMeta.botTaskResults) } : {}),
      // tool_result 消息也带 toolUseId(DB 列),让 MessageStream 能按 id 配对
      ...(m.role === 'tool_result' && typeof m.toolUseId === 'string' && m.toolUseId.length > 0
        ? { toolUseId: m.toolUseId }
        : {}),
      // SDK done turn seal；存量会话 seal 缺失时才用 turn 费用/明细补成功边界。
      ...(persistedTurnCompleted !== undefined ? { turnCompleted: persistedTurnCompleted } : {}),
      // 本轮 token 明细独立于金额挂载:Pi/新模型算不出报价的轮次只有它，
      // UI 据此退回显示 token，历史加载不能把它绑在 money 分支。
      ...(m.role === 'assistant' && turnUsageDetails ? { turnUsageDetails } : {}),
      // 整轮累计费用同样独立挂载:无价收尾轮只有它,没有 turnCost。
      ...persistedUserTurnCostPatch,
      // assistant 上挂的 per-turn 费用(main turn 结束时 patch 进 agent_meta)
      ...(m.role === 'assistant' && agentMeta && persistedTurnMoney && persistedTurnMoney.amount > 0
        ? (() => {
            const turnCostUsd =
              persistedTurnMoney.currency === 'USD' ? persistedTurnMoney.amount : undefined;
            return {
              turnMoney: persistedTurnMoney,
              ...(turnCostUsd !== undefined ? { turnCostUsd } : {}),
              turnCostIsEstimate: agentMeta.turnCostIsEstimate === true,
            };
          })()
        : {}),
      // assistant 上挂的模型改派标记(main turn 结束检测命中时 patch 进 agent_meta)
      ...(m.role === 'assistant' &&
      typeof m.agentMeta?.modelMismatch?.selected === 'string' &&
      m.agentMeta.modelMismatch.selected &&
      typeof m.agentMeta.modelMismatch.actual === 'string' &&
      m.agentMeta.modelMismatch.actual
        ? {
            modelMismatch: {
              selected: m.agentMeta.modelMismatch.selected,
              actual: m.agentMeta.modelMismatch.actual,
              ...(typeof m.agentMeta.modelMismatch.providerName === 'string' &&
              m.agentMeta.modelMismatch.providerName.trim()
                ? { providerName: m.agentMeta.modelMismatch.providerName.trim() }
                : {}),
            },
          }
        : {}),
      // subagent-model-chip: 历史重载时,纯文本子代理(全程不调工具)的子消息是
      // assistant/thinking 而非 tool_use,模型只在它们的 agentMeta 上。这里和
      // tool_use 分支同款投影 model / parentUuid,让 buildSubagentModelMap 也能从
      // 这类消息反查出子代理模型(实时态由 update.model 兜底,本处补"重载"缺口)。
      // 主线程 assistant 只有 model 无 parentUuid → 不会进 map,无副作用。
      ...(typeof m.agentMeta?.model === 'string' && m.agentMeta.model
        ? { model: m.agentMeta.model }
        : {}),
      ...(typeof m.agentMeta?.parentUuid === 'string' &&
      isSubagentParentToolUseId(m.agentMeta.parentUuid)
        ? { parentToolUseId: m.agentMeta.parentUuid }
        : {}),
      isStreaming: false,
    };
  });
  return mapped.map((cm): ChatMessage => {
    const ts = createdAtById.get(cm.clientId);
    const iso = mapServerCreatedAt(cm, ts);
    const serverId = serverIdByClientId.get(cm.clientId);
    const rowid = rowidById.get(cm.clientId);
    const cacheReceipt = receiptById.get(cm.clientId);
    const remoteContentTruncated = remoteContentTruncatedById.get(cm.clientId) === true;
    const remoteRowsTrimmed = remoteRowsTrimmedById.get(cm.clientId) === true;
    const legacyUserTurnCost = legacyUserTurnCosts.get(cm.clientId);
    const hiddenBefore = hiddenThinkingBefore.has(cm.clientId);
    const hiddenAfter = hiddenThinkingAfter.has(cm.clientId);
    if (
      !iso &&
      rowid === undefined &&
      !remoteContentTruncated &&
      !remoteRowsTrimmed &&
      !legacyUserTurnCost &&
      !serverId &&
      !hiddenBefore &&
      !hiddenAfter
    ) {
      return cm;
    }
    return {
      ...cm,
      ...(hiddenBefore ? { hiddenThinkingBefore: true } : {}),
      ...(hiddenAfter ? { hiddenThinkingAfter: true } : {}),
      ...(legacyUserTurnCost ?? {}),
      ...(iso ? { createdAt: iso } : {}),
      ...(typeof serverId === 'string' && serverId.length > 0 ? { id: serverId } : {}),
      ...(rowid !== undefined ? { rowid } : {}),
      ...(cacheReceipt !== undefined ? { cacheReceipt } : {}),
      ...(remoteContentTruncated ? { remoteContentTruncated: true } : {}),
      ...(remoteRowsTrimmed ? { remoteRowsTrimmed: true } : {}),
    };
  });
}

/**
 * Device-link can load history from a peer that predates persisted
 * userTurnCost. Rebuild only those missing display totals from the ordered
 * rows returned by that peer; raw per-segment values remain untouched.
 */
function projectLegacyUserTurnCosts(
  serverMsgs: Message[],
): Map<string, Pick<ChatMessage, 'userTurnMoney' | 'userTurnCostUsd' | 'userTurnCostIsEstimate'>> {
  const projected = new Map<
    string,
    Pick<ChatMessage, 'userTurnMoney' | 'userTurnCostUsd' | 'userTurnCostIsEstimate'>
  >();
  let hasRealUserBoundary = false;
  let costUsd = 0;
  let hasEstimatedValue = false;
  for (const message of serverMsgs) {
    if (message.role === 'user' && message.agentMeta?.autoResume !== true) {
      hasRealUserBoundary = true;
      costUsd = 0;
      hasEstimatedValue = false;
      continue;
    }
    if (message.role !== 'assistant' || !hasRealUserBoundary) continue;
    const meta = message.agentMeta;
    if (
      typeof meta?.turnCostUsd !== 'number' ||
      !Number.isFinite(meta.turnCostUsd) ||
      meta.turnCostUsd <= 0
    ) {
      continue;
    }
    costUsd += meta.turnCostUsd;
    hasEstimatedValue ||= meta.turnCostIsEstimate === true;
    if (
      !normalizeRegionalMoney(meta.userTurnCost) &&
      (typeof meta.userTurnCostUsd !== 'number' || !(meta.userTurnCostUsd > 0))
    ) {
      projected.set(message.clientId, {
        userTurnMoney: legacyUsdMoney(costUsd),
        userTurnCostUsd: costUsd,
        userTurnCostIsEstimate: hasEstimatedValue,
      });
    }
  }
  return projected;
}

function formatToolUseSummary(toolName: string, input: unknown): string {
  const inp = input as Record<string, unknown> | null;
  if (!inp) return `${toolName}()`;

  const keyParamMap: Record<string, string[]> = {
    Read: ['file_path', 'path'],
    Edit: ['file_path'],
    Write: ['file_path'],
    Bash: ['command'],
    Glob: ['pattern'],
    Grep: ['pattern'],
  };

  const paramKeys = keyParamMap[toolName];
  if (paramKeys) {
    for (const key of paramKeys) {
      if (inp[key]) {
        const val = String(inp[key]);
        const display = val.length > 60 ? `${val.slice(0, 57)}...` : val;
        return `${toolName}(${display})`;
      }
    }
  }

  return `${toolName}()`;
}

// ---------------------------------------------------------------------------
// HMR teardown — ensure old listeners are disposed before the module reloads
// ---------------------------------------------------------------------------
// 双保险:
// 1. accept(noop) 让 vite 把本模块当成 HMR 边界, 不冒泡触发上层 full reload 之外
//    的未控路径; dispose 钩子在新模块加载前一定跑。
// 2. dispose 里先调 preload 的 __resetMakerFanOuts() 强制清零 maker.* 4 个 fanOut
//    的 listeners Set —— bindIpc(line 1318-1335) 拿到的 unsubscribe 是跨 contextBridge
//    proxy, 不保证可调; 旧模块的 unsub 调不到 → 旧 callback 残留在 fanOut Set →
//    新模块注册新 callback 后同 IPC event 被分发两次, 在两份独立 sessions Map 上
//    各跑一次 reducer, 用 randomUUID 的 case (tool_use/tool_result/text:isFinal)
//    全部落库 2 条。reset 不依赖 unsub 是否能跨 context 调用。
// 3. 然后再调 __teardownGlobalListeners 把本模块的 ipcUnsubscribers 抽空, 兜底
//    未来本模块若接非 maker.* 的 fanOut(reset 不覆盖) 也能正常清理。
if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(() => {
    try {
      window.electronAPI?.maker?.__resetMakerFanOuts?.();
    } catch {
      /* preload 未暴露(老版本) / window 被销毁 — swallow, 退回 unsub 路径 */
    }
    __teardownGlobalListeners();
  });
}
