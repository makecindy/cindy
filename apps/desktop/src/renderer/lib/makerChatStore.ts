import type { TurnStopTrigger } from '@cindy/maker-shared/turn-end';
import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { LocalHistoryPageRead } from './localHistoryPageRead';
import {
  parsePermissionAttachmentSummary,
  type PermissionAttachmentSummary,
} from './permissionAttachmentSummary';
import type { PlanAnnotation } from '@/components/new-chat/planAnnotations';
import { omittedImageName } from './omittedImageName';
import { isCompactingWorkingStatus } from '../../shared/workingStatus';
import { hostRemoteTargetErrorI18nKey } from '../../shared/hostRemoteTargets';
import { readSucceededBackgroundCommandIds } from './backgroundCommandWakeup';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, TURN_OUTCOME_UNKNOWN_REASON, readAcpActionRequiredDetails, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { isBotGroupInTaskClientId } from '../../shared/botGroupChat';
import { recordSingleIndexReplacement } from './streamingArrayLineage';
import { recordGithubStarPromptSend, recordGithubStarPromptCompletion } from './githubStarPrompt';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { pendingGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import { isExecutionPausedLocks, isHiddenPendingQueueClientId, isQueueEffectivelyPaused, queueMoveAnchor } from '@cindy/maker-shared/queue';
import { beginQueueChange, clearQueueChanges, holdQueueRows, moveQueueRow, removeQueueRow, replayQueueChanges, resumeQueueRows, steerQueueRow } from '@/lib/pendingQueueChanges';
import { applySessionRebalancePreferencePatch } from '@/features/provider-group/sessionRebalanceCache';
import {
  hasUnpausedQueuedInput,
  resolveWorkdirBlockedQueueHeadClientId,
} from '@/features/cc-agent/lib/queuedInputStatus';
import { releaseRejectedLeadInputRequirement } from '@/features/cc-agent/deferredUiAssignment';
import { isVoiceCallTaskMessage } from '../../shared/voiceConversation';
import { isMemberTokenLimitPaused } from '../../shared/providerShareBudget';
import { remoteAgentLimitErrorKey } from '../../shared/remoteAgentLimits';
import { chatRemoteErrorGuidanceKey } from './autoReviewUnavailableGuidance';
import { sharedTaskRecoveryI18nKey } from '../../shared/sharedTaskRecovery';
import { readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import {
  isRestoredQuestionAlreadyAnswered,
  asyncQuestionNeedsSupplement, asyncQuestionReplyDisplayText, codexImportUserContentForDisplay, formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId,
  normalizeAskQuestionResponder, normalizeAskSkippedKeys, remoteInteractionHandling,
  type AskQuestionResponder,
} from '@cindy/maker-shared/interaction';
import { clearComposerTypingActivity, isComposerTypingRecently } from './composerTypingActivity';
import { readModelGroupRecoveryStop, type ModelGroupRecoveryStop } from '../../shared/modelGroupRecoveryStop';
import { findErrorTailMessage } from './errorTailMessage';
import { receiveTokenSpeedSnapshot, type TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { remotePluginSetupErrorCode, type PluginSetupCommandError } from './pluginSetupCommandError';
export type { PluginSetupCommandError } from './pluginSetupCommandError';
import { emitTaskTagCatalog } from '@/features/task-tags/taskTagEvents';
import { normalizeTaskTags } from '@cindy/maker-shared';
import { createPluginRelayImSource, type ImMessageSource } from '../../shared/imMessageSource';
import { splitPluginMessage } from '../../shared/pluginMessage';
import { sharedTaskAuthorAccountId, sharedTaskAuthorMemberId, sharedTaskAuthorName } from '@cindy/maker-shared';
import { readBotAuthorizationCard } from '../../shared/botAuthorization';
import { readBotStarterOptions } from '../../shared/botStarterOptions';
import { applyCindyMakeCardAttention } from './cindyMakeAttention';
import { confirmRemoteUsers, reserveRemoteUser } from './remoteUserHandoff';
import { readRemoteHistoryCache, remoteHistoryCacheWriter } from './remoteHistoryCache';
import { encodeRemoteHistory, fitsRemoteHistoryCache } from '../../shared/remoteHistoryCache';
import { createPluginSecretPresentation, createPluginConnectionPresentation } from '../../shared/pluginOauth';
import { TOOL_RESULT_PERSIST_CONTENT_LIMIT } from '../../shared/toolResultPersistCap';
import { parsePluginConnectionInput, type InputHandoffSnapshot } from '@cindy/device-link';

import {
  HISTORY_VIEW_MAX_RETAINED_ITEMS,
  HISTORY_VIEW_PAGE_ITEMS,
  HISTORY_VIEW_VERSION,
  HISTORY_WORK_PATCH_CHANNEL,
  HistoryViewController,
  classifyHistoryPrefetchError,
  createHistoryPrefetchNegativeCache,
  displayedHistorySnapshot,
  extractRemoteHistoryError,
  historyAfter,
  historyDetailRevision,
  historyLoadedItems,
  historyViewErrorCode,
  isHistoryViewUnavailable,
  mapHistoryViewMessages,
  historyViewLeaves,
  historyWorkSummaries,
  historyPrefetchVersion,
  historySnapshotCovers,
  historySnapshotForCache,
  selectHistoryPrefetchSessions,
  type HistoryViewItem,
  type HistoryViewPage,
  type HistoryDetailPage,
  type HistoryWorkDetailState,
  type HistoryWorkPatch,
  type HistoryWorkSummary,
} from '@cindy/maker-shared/message-window';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import { nextHistoryCacheReceipt, isHistoryCacheReceipt, historyCacheReceiptFollows, mergeHistoryPrefetchRequest, readContinuousHistoryPage, type HistoryCacheReceipt, type HistoryPrefetchRequest } from '@cindy/maker-shared/message-window';
import { isHistoryDetailTool, hasVisibleHistoryResult, historyViewEndMs } from '@cindy/maker-shared/message-window';
import { PEER_NOT_REACHED_UNSENT_MESSAGE, PLUGIN_PREVIEW_OPEN_CHANNEL, SESSION_SYNC_CHANNEL, isScopedPeer, projectionContainsInput, remoteInputRefusal, type UnsentInputMutation } from '@cindy/device-link';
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
import { captureRemoteInteractionRemovals } from './remoteInteractionRemovals';
import { isPluginInstanceKey } from '../../shared/pluginIdentity';
import { isPluginEngineKind, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines';
import {
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isCindyGatewayProviderId,
  isGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
  redactSensitiveText,
  parseAgentErrorCode,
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
  mergeAgentTaskUpdate,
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
import { handleRemotePreviewPush } from '@/cindy-brain/remoteComputerPreview';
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
import { carriesSilentTurnMark, isProblemReport } from '@cindy/maker-shared/silent-turn-fold';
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
import { followingQueueSeparator, manualQueueEditApproval, resolveManualQueueEdit } from '../../shared/manualQueueEdit';
import {
  getAgentInputAttachmentBlockType,
  normalizeAgentInputClearBoundaryMs,
  queueDispatchRow,
  queueRowAtFront,
} from '../../shared/agentInputQueue';
import { isModelImageInputUnsupportedError } from '../../shared/inputError';
import { hasUserVisibleText } from '../../shared/visibleText';
import { readReviewRunMeta } from '../../shared/reviewRun';
import { sharedProviderCredentialTrustInfo, type SharedProviderCredentialTrustInfo } from '../../shared/providerShareCredentialConsent';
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
  requestRemoteSessionActivityReplay,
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
  remoteActionableActivityKey,
  removeRemoteSessionActivityEntry,
} from '@/features/device-link/remoteSessionActivityStore';
import { setMirrorEffort, setMirrorFast } from '@/state/deviceLinkModelMirror';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared, emitPatch } from '@/lib/sessionsBus';
import { questionDecisionInFlightKey, questionDecisionsInFlight } from '@/lib/questionDecisionsInFlight';
import { clearSessionStarting, getStartingInputClientId, getStartingSessionIds, markSessionStarting, noteStartingTerminal } from '@/lib/sessionStartingStore';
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
import { parseLocalSourceMissing, safeAttachmentDisplayName } from '../../shared/attachmentSafety';
import { createIpcError } from '../../shared/ipc-errors';
import { tryBeginAgentSendDispatch } from '@/lib/agentSwitchCoordinator';
import { getUserPrompt } from '@/lib/userPromptStore';
import { getMakerMemoryEnabled } from '@/lib/memorySettingsStore';
import {
  isRemoteDataOwnerPushCurrent,
  resetRemoteDataOwnerPushFence,
} from '@/lib/remoteDataOwnerPushFence';
import {
  buildUserMessageAttachmentPayload,
  countPathsFromOtherDevice,
  type RenderImageAttachment,
} from '@/lib/messageAttachmentPayload';
import {
  fromOutboxAttachments,
  isRemoteCreationBlockingSend,
  hasPersistedRemoteOutboxMessage,
  hasPersistedRemoteOutboxSession,
  isDesktopRemoteOutboxHydrated,
  persistRemoteDispatchState,
  persistRemoteOutboxMessage,
  removeRemoteOutboxMessage,
  removeRemoteOutboxSession,
  toOutboxAttachments,
  trackPersistedRemoteOutboxMessage,
  updateRemoteOutboxMessageAttachments,
} from '@/lib/desktopRemoteOutbox';
import type { DesktopRemoteOutboxMessageRecord } from '../../main/maker-host/remoteOutboxStoreCore';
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
import { mediaValueEstimates } from '../../shared/mediaValueEstimates';
import {
  legacyUsdMoney,
  normalizeRegionalMoney,
  type RegionalMoney,
} from '../../shared/regionalMoney';
import { isValidPluginPreviewSlot } from '../../shared/rightSidebarWindow';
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
  readAcpUsageLimitAttribution,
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
  worktreeRestoreRecheckKey,
} from '@cindy/maker-shared/agent-input-projection';

import {
  isAnnotationBurnInError,
  materializeAnnotatedAttachmentsForSend,
  needsAnnotationMaterialize,
} from '@/lib/annotationBurnIn';
import {
  persistAnnotationMarks,
  readPersistedAnnotationMarks,
} from '@cindy/maker-shared/image-annotation-marks';
import {
  annotationStrokesEqual,
  queuedAnnotationEditMeta,
  toEditableAnnotatedAttachment,
} from '@/lib/annotationRestore';

const log = createLogger('CcAgentChatStore');
const perfLog = createLogger('perf/session-switch');
export const EMPTY_TASK_UPDATES: ReadonlyMap<string, AgentTaskUpdate> = new Map();
const MAX_REMOTE_AUTH_RETRIES = 2;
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
  sessionId: string;
  status: 'deleted' | 'archived';
  missedAttention?: { owner: DataOwnerGeneration; lifecycleEpoch: number };
};

const remoteTerminalSessionTombstones = new Map<string, RemoteTerminalSessionTombstone>();

function markRemoteTerminalSessionTombstone(
  deviceId: string,
  sessionId: string,
  status: 'deleted' | 'archived',
): void {
  const key = remoteActionableActivityKey(sessionId, deviceId);
  const previous = remoteTerminalSessionTombstones.get(key);
  if (previous?.status === 'deleted') return;
  remoteTerminalSessionTombstones.set(key, { deviceId, sessionId, status });
}

function isRemoteTerminalSessionTombstoned(sessionId: string, deviceId: string): boolean {
  return remoteTerminalSessionTombstones.size > 0 &&
    remoteTerminalSessionTombstones.has(remoteActionableActivityKey(sessionId, deviceId));
}

function isRemoteDeletedSessionSendBlocked(sessionId: string): boolean {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return false;
  return remoteTerminalSessionTombstones.get(remoteActionableActivityKey(sessionId, deviceId))?.status === 'deleted';
}

function takeArchivedRemoteTombstone(sessionId: string, deviceId: string): boolean {
  const key = remoteActionableActivityKey(sessionId, deviceId);
  const tombstone = remoteTerminalSessionTombstones.get(key);
  if (tombstone?.status !== 'archived') return false;
  remoteTerminalSessionTombstones.delete(key);
  const missed = tombstone.missedAttention;
  return !!missed && isDataOwnerGenerationCurrent(missed.owner) &&
    remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) === missed.lifecycleEpoch;
}

function releaseArchivedRemoteTerminalTombstones(): void {
  if (remoteTerminalSessionTombstones.size === 0) return;
  const replayDevices = new Set<string>();
  for (const tombstone of remoteTerminalSessionTombstones.values()) {
    if (tombstone.status !== 'archived') continue;
    const { sessionId, deviceId } = tombstone;
    const active = remoteProjectsStore
      .getDeviceSessions(deviceId)
      .some(
        (session) =>
          session.id === sessionId &&
          session.status !== 'archived' &&
          session.status !== 'deleted',
      );
    if (active && takeArchivedRemoteTombstone(sessionId, deviceId)) replayDevices.add(deviceId);
  }
  for (const deviceId of replayDevices) requestRemoteSessionActivityReplay(deviceId);
}

function releaseRemoteArchivedTombstone(sessionId: string, deviceId: string): void {
  if (takeArchivedRemoteTombstone(sessionId, deviceId)) requestRemoteSessionActivityReplay(deviceId);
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

export function remoteErrorI18nKey(msg: string): string | undefined {
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return held;
  const recoveryKey = sharedTaskRecoveryI18nKey(msg);
  if (recoveryKey) return recoveryKey;
  const limitKey = remoteAgentLimitErrorKey(msg);
  if (limitKey) return limitKey;
  const remoteTargetKey = hostRemoteTargetErrorI18nKey(msg);
  if (remoteTargetKey) return remoteTargetKey;
  const parsed = parseAgentErrorCode(msg);
  return chatRemoteErrorGuidanceKey(parsed?.code, null, msg);
}

export function decodeRemoteErrorMessage(msg: string): string {
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return i18n.t(held);
  const routeGuidance = localizeUnavailableModelGroup(msg, i18n.t);
  if (routeGuidance) return routeGuidance;
  const subscriptionGuidance = localizeSubscriptionSelectionError(msg, i18n.t, i18n.resolvedLanguage ?? i18n.language);
  if (subscriptionGuidance) return subscriptionGuidance;
  const recoveryKey = sharedTaskRecoveryI18nKey(msg);
  if (recoveryKey) return i18n.t(recoveryKey);
  const limitKey = remoteAgentLimitErrorKey(msg);
  if (limitKey) return i18n.t(limitKey);
  const remoteTargetKey = hostRemoteTargetErrorI18nKey(msg);
  if (remoteTargetKey) return i18n.t(remoteTargetKey);
  const parsed = parseAgentErrorCode(msg);
  const guidanceKey = chatRemoteErrorGuidanceKey(parsed?.code, null, msg);
  return guidanceKey ? i18n.t(guidanceKey, { defaultValue: parsed?.fallback ?? msg }) : msg;
}

function remoteInputRefusalForError(error: unknown) {
  const ipcError = extractIpcError(error);
  const message = ipcError
    ? ipcError.message.startsWith(`[${ipcError.code}]`) ? ipcError.message : `[${ipcError.code}] ${ipcError.message}`
    : formatRemoteError(error).replace(/^Error invoking remote method .*?: Error: /, '');
  return remoteInputRefusal(message.replace(/^\[DEVICE_LINK_CHANNEL_NOT_ALLOWED\]/, '[CHANNEL_NOT_ALLOWED]'));
}

function missingAttachmentNames(error: unknown, queued: QueuedMessage): string[] | null {
  const names = parseLocalSourceMissing(extractIpcError(error))
    ?.map((index) => safeAttachmentDisplayName(queued.files?.[index]?.originalName ?? queued.files?.[index]?.name));
  if (!names) return null;
  const known = names.filter((name) => name !== undefined);
  return known.length === names.length ? known : [];
}

function maintenanceInputRefused(error: unknown): boolean {
  return remoteInputRefusalForError(error) === 'maintenanceRetry';
}

export function remoteErrorMessageForBanner(error: unknown): string {
  if (isAnnotationBurnInError(error)) return i18n.t('chat.media.annotateBurnFailedNotSent');
  const msg = error instanceof Error ? error.message : String(error);
  if (extractIpcError(error)?.code === 'ATTACHMENT_SOURCE_UNAVAILABLE') return msg;
  if (maintenanceInputRefused(error)) return i18n.t('newChat.remoteOutbox.maintenanceRetry');
  const held = hostProfileHoldI18nKey(msg, 'send');
  if (held) return i18n.t(held);
  if (localizeSubscriptionSelectionError(msg, i18n.t, i18n.resolvedLanguage ?? i18n.language)) return msg;
  if (isMemberTokenLimitPaused(msg)) return msg;
  const key = remoteErrorI18nKey(msg);
  return key && i18n.exists(key) ? msg : decodeRemoteErrorMessage(msg);
}

function liveErrorBannerText(message: string, reason: string | undefined): string {
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON || hasProviderErrorDetails(message)) return message;
  if (reason === PROVIDER_SAFETY_REFUSAL_REASON || isProviderSafetyRefusalError(message, reason)) {
    return message;
  }
  if (reason === 'unexecuted-tool-markup') return i18n.t('logic.errors.unexecutedToolMarkup');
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
const bannerErrLog = createLogger('maker/error-banner');
import {
  type ImageRef,
  type PastedTextRange,
  type SlashCommandRange,
  parseUserContent,
  stringifyUserContent,
} from '@/lib/imageRef';
import * as composerDraftStore from '@/lib/composerDraftStore';
import {
  clearIssueConfirmDraft,
  clearIssueConfirmDraftsForSession,
  type IssueConfirmDraft,
} from '@/lib/issueConfirmDraftStore';
import { registerUnsentWork } from '@/lib/unsentWork';
import { clearUserMessageEditDrafts } from '@/lib/userMessageEditDrafts';
import {
  discardQueueComposerEditSession,
  getQueueComposerEdit,
  reconcileQueueComposerEditWithProjection,
} from '@/lib/queueComposerEditStore';
import {
  canStartComposerSteer,
  canStartQueuedSteer,
  deriveErrorRetryText,
  isQueuePausedWithPending,
  isSendBusyForQueue,
  popQueueTailState,
} from '@/lib/makerQueueState';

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
  persistedAgentKind?: Message['agentKind'];
  acp?: AcpToolPresentation;
  unsentInputReceivedAt?: number;
  cacheReceipt?: HistoryCacheReceipt;
  remoteToolReceipt?: HistoryCacheReceipt & { workRevision?: string; readReceipt?: HistoryCacheReceipt };
  botPrivateReply?: boolean;
  replyToClientId?: string;
  replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
  botLearning?: import('@cindy/maker-shared/bot-learning').BotLearningReceipt[];
  memoryReads?: import('@cindy/maker-shared/memory-reads').MemoryReadReceipt[];
  botTaskResults?: import('@cindy/maker-shared/botCollaboration').BotCollaborationMeta[];
  botStartedTasks?: { sessionId: string; title: string | null; created: boolean; orcaDispatch?: true; orcaWorkerRef?: true; orcaWorkerId?: string }[];
  replyAccess?: readonly { block: 'remote-control' | 'controller-revoked'; deviceId: string | null; delivered: boolean }[];
  clientId: string;
  id?: string;
  quotesEncoded?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  rowid?: number;
  role: MessageRole;
  content: string;
  sessionReferences?: PersistedSessionReferenceMetadata[];
  toolUseId?: string;
  mcpToolName?: string;
  toolName?: string;
  toolInput?: unknown;
  payloadCompacted?: true;
  agentTaskStatus?: AgentTaskTerminalStatus;
  backgroundBashResult?: AgentMeta['backgroundBashResult'];
  observedThinking?: string | null;
  piToolResultUnconfirmed?: true;
  toolResultIsError?: boolean;
  planUpdatedAtMs?: number;
  terminalPlanSnapshot?: boolean;
  terminalPlanAtMs?: number;
  model?: string;
  turnCompleted?: boolean;
  parentToolUseId?: string;
  isStreaming?: boolean;
  isPendingPersist?: boolean;
  localSendPrecedingClientIds?: readonly string[];
  awaitingPrecedingAssistantIds?: readonly string[];
  blockedByGhost?: { ghostId: string; ghostName: string; reason: string };
  ghostReplyPending?: boolean;
  automationOrigin?: MessageAutomationOrigin;
  turnSilenced?: boolean;
  problemReport?: boolean;
  sharedAuthorName?: string;
  sharedAuthorMemberId?: string;
  sharedAuthorAccountId?: string;
  sourceDevice?: MessageSourceDevice;
  dispatchRoute?: import('@cindy/maker-shared/message-source').MessageDispatchRoute;
  sourcePlugin?: MessageSourcePlugin;
  sourceGroup?: MessageSourceGroup;
  explicitDelivery?: boolean;
  botStarterOptions?: string[];
  assistantPhase?: string;
  failedSamplingAttempt?: boolean;
  samplingAttemptPending?: boolean;
  hiddenThinkingBefore?: boolean;
  hiddenThinkingAfter?: boolean;
  delivery?: 'turn' | 'steer';
  queuedBatchHeadClientId?: string;
  hookSource?: ImMessageSource;
  goalBadge?: { updated: boolean };
  askUserStatus?: 'pending' | 'answered' | 'expired';
  askUserWithdrawalReason?: string;
  askUserRequestId?: string;
  askUserReply?: string | null;
  askUserQuestions?: AskUserQuestionItem[];
  askUserAnswers?: Record<string, string>;
  askUserSkippedKeys?: string[];
  askUserAnsweredBy?: AskQuestionResponder;
  askUserImages?: RenderImageAttachment[];
  askUserOptions?: Array<{ label: string; description?: string }>;
  askUserPageIndicator?: string;
  syntheticPendingSnapshot?: boolean;
  isLocalSystemCard?: boolean;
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
    | 'orca-team-enable'
    | 'cindy-make-complete'
    | 'learn'
    | 'review'
    | 'auto-resume'
    | 'auto-resume-pending'
    | 'agent-switch'
    | 'bot-session-task-message'
    | 'bot-session-task'
    | 'bot-session-task-result'
    | 'bot-direct-message'
    | 'bot-authorization'
    | 'input-handoff'
    | 'context-rebuild'
    | 'session-import'
    | 'task-move'
    | 'mcp-app';
  mcpAppClientId?: string;
  systemCardData?: Record<string, unknown>;
  usageLimitAutoResumeInfo?: Record<string, unknown>;
  inputNotice?: AgentMeta['inputNotice'];
  planReviewStatus?: 'pending' | 'approved' | 'revised' | 'expired' | 'cancelled';
  planReviewRequestId?: string;
  planReviewPlan?: string;
  planReviewFilePath?: string;
  planReviewFeedback?: string;
  errorReason?: string;
  modelGroupRecoveryStop?: ModelGroupRecoveryStop;
  reconnectHandoff?: ReconnectHandoff;
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  errorProviderId?: string;
  errorUsageResetAt?: number;
  actionRequired?: AcpActionRequiredDetails;
  errorDismissed?: boolean;
  diagnosticOnly?: boolean;
  isSyntheticTrigger?: boolean;
  isContinuationTrigger?: boolean;
  succeededBackgroundCommandIds?: string;
  images?: Array<ImageRef | { base64: string; mimeType: string; originalName?: string }>;
  files?: Array<{ name: string; path: string }>;
  retryFiles?: AttachedFile[];
  retryMentions?: MentionedResource[];
  retryPlanMode?: boolean;
  thinkingDurationMs?: number;
  thinkingStartedAt?: number;
  thinkingRedacted?: boolean;
  thinkingFinishedAtMs?: number;
  createdAt?: string;
  turnCostUsd?: number;
  turnMoney?: RegionalMoney;
  turnCostIsEstimate?: boolean;
  userTurnCostUsd?: number;
  userTurnMoney?: RegionalMoney;
  userTurnCostIsEstimate?: boolean;
  turnUsageDetails?: TurnUsageDetails;
  mediaValueEstimates?: RegionalMoney[];
  modelMismatch?: { selected: string; actual: string; providerName?: string };
  remoteContentTruncated?: boolean;
  remoteRowsTrimmed?: boolean;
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
  backgroundCommandKind?: 'work' | 'service';
  workflowName?: string;
  model?: string | null;
  reasoningEffort?: string;
  observedThinking?: string | null;
  receiverThreadIds?: string[];
  workflowProgress?: WorkflowProgressEntry[];
  createdAt?: string;
  runStartedAt?: string;
  updatedAt?: string;
}

export interface AgentStatus {
  status: string;
  tokenUsage: number;
  costUsd: number;
  contextTokens: number;
  contextWindow: number;
  contextWindowFromRuntime?: boolean;
  isRunning: boolean;
  manualCompact?: boolean;
  startedAt: number | null;
  lastStartedAt?: number | null;
  outputTokens?: number;
  generationDurationMs?: number;
  generationActive?: boolean;
  generationReliable?: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
  sideTaskRunning?: boolean;
}

export type { PermissionAttachmentSummary };

export interface PendingPermission {
  sourceDescription?: string;
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  suggestions?: unknown[];
  sharedProviderTrust?: SharedProviderCredentialTrustInfo;
  attachmentSummary?: PermissionAttachmentSummary;
  autoReviewUnavailable?: boolean;
  autoReviewQuotaExhausted?: boolean;
  autoReviewReason?: string;
  submitting?: boolean;
  submissionFailed?: boolean;
}

export interface PendingAppPermission extends PendingPermission {
  mcpApp: { clientId: string; serverId: string; title: string; scope: string };
}

export type InteractionOutcome = 'accepted' | 'ended' | 'retry' | 'unconfirmed';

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
    errorCode?: GhostSetupErrorCode;
    errorMessage?: string;
  }>;
}

function isPluginSetupInteractionPending(setup: PendingPluginSetup | null): boolean {
  return setup !== null && setup.terminal !== true;
}

export function hasPendingPluginSetupInteraction(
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

export interface PendingPlanReview {
  submitting?: boolean;
  annotations?: PlanAnnotation[];
  requestId: string;
  plan: string;
  planFilePath: string;
}

export interface PendingIssueConfirm {
  submitting?: boolean;
  requestId: string;
  draft: IssueConfirmDraft;
  env: {
    appVersion: string;
    platform: string;
    arch: string;
    osVersion: string;
    harness?: IssueHarness;
    modelId?: string;
    region?: CindyRegion;
  };
  submissionIdentity: IssueSubmissionIdentity;
  githubUserIdentity?: Extract<IssueSubmissionIdentity, { kind: 'github-user' }>;
  suggestedPublicName?: string;
}

export interface PendingGhostGrantConfirm {
  requestId: string;
  submitting?: boolean;
  ghostId: string;
  ghostName: string;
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

export interface PendingRemoteDesktopConfirmation {
  requestId: string;
  kind: 'issue_confirm' | 'rename_sessions_confirm' | 'ghost_grant_confirm';
}

export type PlanViewerState = 'expanded' | 'half' | 'minimized' | 'edit';

export type AskUserViewerState = 'expanded' | 'minimized';

export interface QueuedMessage extends Omit<
  AgentInputQueuedMessage,
  'chatMessage' | 'files' | 'mentions'
> {
  files?: SerializedAttachedFile[];
  mentions?: MentionedResource[];
  chatMessage: ChatMessage & { role: 'user' };
  isPendingEnqueue?: boolean;
  remoteDelivery?: RemoteQueueDelivery | { state: 'waiting' };
}

export type RemoteQueueDelivery = {
  state: 'failed' | 'unconfirmed';
  refusal?: Exclude<ReturnType<typeof remoteInputRefusal>, undefined> | 'attachmentMissing';
  missingAttachments?: string[];
  checking?: boolean;
};

interface StopSessionOpts {
  keepQueue?: boolean;
  pauseQueue?: boolean;
  expectedClearBoundaryMs?: number | null;
  stopTrigger?: TurnStopTrigger;
}

interface LocalEnqueue {
  clientId: string;
  stopOnArrival?: StopSessionOpts;
}

const localEnqueuesInFlight = new Map<string, Set<LocalEnqueue>>();

const queueResumeCounts = new Map<string, number>();

interface RemoteOptimisticSendRecord {
  queued: QueuedMessage;
  recoverySequence: number;
  dataOwner: DataOwnerGeneration;
  deviceId: string;
  expectedClearBoundaryMs: number | null | undefined;
  clearGeneration: number;
  clearBoundaryProbeInFlight: boolean;
  clearBoundaryProbeCompleted: boolean;
  timeoutRecovery?: 'ready' | 'stopped' | 'released';
  clearBoundaryRecoveryAttempted: boolean;
  forceClearBoundaryProbe: boolean;
  deliveryMode: MessageDeliveryMode;
  accepted: boolean;
  currentlyQueued: boolean;
  absentFromHostQueue?: symbol;
  settlingAttempt?: number;
  stopOnArrival?: StopSessionOpts;
  reconcileImmediatelyOnAbsence?: boolean;
  reconciledAfterLaterUser?: boolean;
  phase: 'preflight' | 'dispatching' | 'waiting-for-connection' | 'accepted';
  dispatching: boolean;
  nextRetryDelayMs?: number;
  localDelivery?: RemoteQueueDelivery;
  retrySafe?: boolean;
  autoRecheckUntil?: number;
  autoCheckDelivery?: RemoteQueueDelivery;
  needsDeliveryProof?: boolean;
  retryProofCurrent?: () => boolean;
  receiptEpoch?: number;
  messageRemoval?: symbol;
  beforeEnqueue?: () => Promise<boolean>;
  preflightCompleted: boolean;
  materializationPending: boolean;
  outboxPersistence?: Promise<boolean>;
  steerDispatchUncertain: boolean;
  authRetryPersistOnProjectionError?: SendMessageOpts['authRetryPersistOnProjectionError'];
  onRemoteAccepted?: SendMessageOpts['onRemoteAccepted'];
  onRemoteCleared?: SendMessageOpts['onRemoteCleared'];
  onRemoteInputRejected?: SendMessageOpts['onRemoteInputRejected'];
  onRemoteOptimisticFailure?: SendMessageOpts['onRemoteOptimisticFailure'];
  recoveryFiles?: readonly AttachedFile[];
  attachmentUrls: string[];
  onMaterializationReady?: (queued: QueuedMessage) => void;
  onPlanModeRestore?: () => void;
  composerResolvedOptimistically: boolean;
}

interface RemoteOptimisticSendScope {
  deviceId: string;
  companionImageDeviceId?: string;
  dataOwner: DataOwnerGeneration;
  recoverySequence: number;
  clearGeneration: number;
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
      companionImageDeviceId: transition.companionImageDeviceId,
      dataOwner: transition.dataOwner,
      recoverySequence: transition.recoverySequence,
      clearGeneration: transition.clearGeneration,
      expectedClearBoundaryMs: transition.expectedClearBoundaryMs,
    };
  }
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return null;
  const privateCompanion = !isScopedPeer(deviceId)
    && remoteProjectsStore.hasRemoteCompanionSessionOrigin(sessionId, deviceId);
  return {
    deviceId,
    companionImageDeviceId: privateCompanion ? deviceId : undefined,
    dataOwner: getDataOwnerGeneration(),
    recoverySequence: nextRemoteOptimisticRecoverySequence++,
    clearGeneration: rendererClearGenerationBySession.get(sessionId) ?? 0,
    expectedClearBoundaryMs: getKnownRemoteInputClearBoundary(sessionId),
  };
}

interface RemoteOptimisticMaterializationRecovery {
  clientId: string;
  sessionId: string;
  deviceId: string;
  companionImageDeviceId?: string;
  dataOwner: DataOwnerGeneration;
  recoverySequence: number;
  clearGeneration: number;
  expectedClearBoundaryMs: number | null | undefined;
  attachmentUrls: string[];
  kind: 'composer-transition' | 'materialization';
  invalidatedByPurge: boolean;
  callback?: NonNullable<SendMessageOpts['onRemoteOptimisticFailure']>;
}

const remoteOptimisticSends = new Map<string, Map<string, RemoteOptimisticSendRecord>>();
const remoteInputClearBoundaryBySession = new Map<string, {
  deviceId: string | undefined;
  dataOwner: DataOwnerGeneration;
  boundary: number | null;
}>();
type RemoteInputProjectionProbeState = {
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearGeneration: number;
  status: 'ready' | 'blocked';
  inputDeliveryVersion?: 1;
  boundary: number | null | undefined;
  error?: unknown;
};

type RemoteInputProjectionRequest = {
  interrupted?: boolean;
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

const remoteInputProjectionProbeStateBySession = new Map<string, RemoteInputProjectionProbeState>();
const remoteInputProjectionRequests = new Map<string, RemoteInputProjectionRequest>();
const remoteOptimisticMaterializationRecoveries = new Map<
  string,
  RemoteOptimisticMaterializationRecovery
>();
const remoteOptimisticLocallyRemoved = new Map<string, Set<string>>();
const remoteOptimisticSettlingTimers = new Map<
  string,
  Map<string, { timer: ReturnType<typeof setTimeout>; dueAt: number }>
>();
const remoteOptimisticSettlingChecks = new Set<string>();
const REMOTE_SETTLING_FIRST_DELAY_MS = 10_000;
const REMOTE_SETTLING_MAX_DELAY_MS = 300_000;
const REMOTE_SETTLING_DELAYS_MS = [REMOTE_SETTLING_FIRST_DELAY_MS, 10_000, 20_000, 40_000, 80_000, 160_000];
const REMOTE_OUTBOX_RETRY_DELAY_MS = 1_500;
const REMOTE_OUTBOX_MAX_RETRY_DELAY_MS = 30_000;
const REMOTE_OUTBOX_RECHECK_WINDOW_MS = 5 * 60_000;
const remoteOptimisticPumps = new Map<string, Promise<void>>();
const remoteOptimisticRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const remotePresenceOnlineByDevice = new Map<string, boolean>();
let remoteOutboxRelayUnavailable = false;
let remoteOutboxDirectDevices = new Set<string>();

function isRemoteOutboxTransportDown(deviceId: string): boolean {
  return remoteOutboxRelayUnavailable && !remoteOutboxDirectDevices.has(deviceId) && !isScopedPeer(deviceId);
}
const remoteClearInFlight = new Set<string>();
type RemoteClearRollbackSnapshot = Pick<
  SessionChatState,
  | 'messages'
  | 'taskUpdates'
  | 'historyWindowIslands'
  | 'hasMoreMessages'
  | 'oldestMessageId'
  | 'historyLoaded'
  | 'sdkSessionId'
  | 'agentStatus'
  | 'pendingQueue'
> & {
  pendingUserPositions: ReadonlyMap<string, readonly string[] | undefined>;
};

interface RemoteClearFence {
  sessionId: string;
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearedAt: string;
  previousBoundary: number | undefined;
  clearBoundaryBeforeRequest: number | null | undefined;
  clearGeneration: number;
  deadlineAt: number;
  deliveryUncertain: boolean;
  dispatching: boolean;
  previousWindowSystemCards?: Map<string, ChatMessage>;
  rollbackSnapshot?: RemoteClearRollbackSnapshot;
}

interface ExpiredUncertainRemoteClearAck {
  sessionId: string;
  deviceId: string;
  dataOwner: DataOwnerGeneration;
  clearBoundaryBeforeRequest: number | null | undefined;
  clearGeneration: number;
}

const remoteClearFences = new Map<string, RemoteClearFence>();
const expiredUncertainRemoteClearAcks = new Map<string, ExpiredUncertainRemoteClearAck>();
const remoteClearRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const REMOTE_CLEAR_RETRY_DELAY_MS = 1_500;
const REMOTE_CLEAR_RETRY_TIMEOUT_MS = 30_000;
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

function isExpiredUncertainRemoteClearAckCurrent(
  sessionId: string,
  ack?: ExpiredUncertainRemoteClearAck,
): boolean {
  const current = ack ?? expiredUncertainRemoteClearAcks.get(sessionId);
  return Boolean(
    current &&
    expiredUncertainRemoteClearAcks.get(sessionId) === current &&
    isDataOwnerGenerationCurrent(current.dataOwner) &&
    getStickySessionDeviceId(sessionId) === current.deviceId &&
    (rendererClearGenerationBySession.get(sessionId) ?? 0) === current.clearGeneration,
  );
}

function hasCurrentExpiredUncertainRemoteClearAck(sessionId: string): boolean {
  const ack = expiredUncertainRemoteClearAcks.get(sessionId);
  if (!ack) return false;
  if (!isExpiredUncertainRemoteClearAckCurrent(sessionId, ack)) {
    expiredUncertainRemoteClearAcks.delete(sessionId);
    return false;
  }
  return true;
}

function probeExpiredUncertainRemoteClearAcks(deviceId?: string): void {
  for (const [sessionId, ack] of [...expiredUncertainRemoteClearAcks]) {
    if (!isExpiredUncertainRemoteClearAckCurrent(sessionId, ack)) {
      expiredUncertainRemoteClearAcks.delete(sessionId);
      continue;
    }
    if (deviceId && ack.deviceId !== deviceId) continue;
    if (
      isRemoteDeviceMarkedDisconnected(ack.deviceId) ||
      isRemoteOutboxTransportDown(ack.deviceId)
    ) {
      continue;
    }
    void requestInputProjection(sessionId, ack.deviceId).catch(() => undefined);
  }
}

function isRemoteClearFenceExpired(fence: RemoteClearFence): boolean {
  return Date.now() >= fence.deadlineAt;
}

function captureRemoteClearRollbackSnapshot(
  state: SessionChatState,
  preClearState: SessionChatState | undefined,
): RemoteClearRollbackSnapshot {
  const pendingUserPositions = new Map<string, ChatMessage['localSendPrecedingClientIds']>();
  for (const item of preClearState?.pendingQueue ?? []) {
    pendingUserPositions.set(item.clientId, undefined);
  }
  for (const message of preClearState?.messages ?? []) {
    if (message.role === 'user' && message.isPendingPersist) {
      pendingUserPositions.set(message.clientId, message.localSendPrecedingClientIds);
    }
  }
  return {
    messages: state.messages.filter((message) => !message.isPendingPersist),
    pendingUserPositions,
    taskUpdates: new Map(state.taskUpdates),
    historyWindowIslands: state.historyWindowIslands,
    hasMoreMessages: state.hasMoreMessages,
    oldestMessageId: state.oldestMessageId,
    historyLoaded: state.historyLoaded,
    sdkSessionId: state.sdkSessionId,
    agentStatus: {
      ...state.agentStatus,
      status: '',
      isRunning: false,
      startedAt: null,
    },
    pendingQueue: state.pendingQueue.filter(
      (item) => !item.isPendingEnqueue && !item.remoteDelivery,
    ),
  };
}

function abandonExpiredRemoteClearFence(
  sessionId: string,
  fence: RemoteClearFence,
): void {
  if (!isRemoteClearFenceCurrent(sessionId, fence)) return;
  clearRemoteClearRetryTimer(sessionId);
  if (!remoteClearFences.delete(sessionId)) return;

  if (fence.deliveryUncertain) {
    expiredUncertainRemoteClearAcks.set(sessionId, {
      sessionId,
      deviceId: fence.deviceId,
      dataOwner: fence.dataOwner,
      clearBoundaryBeforeRequest: fence.clearBoundaryBeforeRequest,
      clearGeneration: fence.clearGeneration,
    });
    supersedeInputProjectionRequests(sessionId);
    remoteInputProjectionRequests.delete(sessionId);
    remoteInputProjectionProbeStateBySession.delete(sessionId);
    for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
      if (
        !record.accepted &&
        record.deviceId === fence.deviceId &&
        record.dataOwner === fence.dataOwner &&
        record.clearGeneration === fence.clearGeneration
      ) {
        record.expectedClearBoundaryMs = undefined;
        record.clearBoundaryProbeCompleted = false;
        record.forceClearBoundaryProbe = true;
      }
    }
  } else {
    expiredUncertainRemoteClearAcks.delete(sessionId);
  }

  const clearedAtMs = Date.parse(fence.clearedAt);
  if (rendererClearBoundaryBySession.get(sessionId) === clearedAtMs) {
    if (fence.previousBoundary === undefined) rendererClearBoundaryBySession.delete(sessionId);
    else rendererClearBoundaryBySession.set(sessionId, fence.previousBoundary);
  }
  settleCacheHydration(sessionId);

  if (fence.previousWindowSystemCards && fence.previousWindowSystemCards.size > 0) {
    const currentCards = windowSystemCards.get(sessionId);
    const mergedCards = new Map<string, ChatMessage>(fence.previousWindowSystemCards);
    if (currentCards) {
      for (const [id, card] of currentCards) mergedCards.set(id, card);
    }
    windowSystemCards.set(sessionId, mergedCards);
  }

  if (fence.rollbackSnapshot && sessions.has(sessionId)) {
    const snapshot = fence.rollbackSnapshot;
    setState(sessionId, (s) => {
      let messages = s.messages;
      if (snapshot.messages.length > 0) {
        const beforeClear = new Map(snapshot.pendingUserPositions);
        for (const message of snapshot.messages) {
          beforeClear.set(message.clientId, message.localSendPrecedingClientIds);
        }
        messages = messages.map((message) => {
          const preceding = message.localSendPrecedingClientIds;
          if (!preceding) return message;
          const restoredPreceding = beforeClear.has(message.clientId)
            ? beforeClear.get(message.clientId)
            : [...new Set([...beforeClear.keys(), ...preceding])];
          return restoredPreceding === preceding
            ? message
            : { ...message, localSendPrecedingClientIds: restoredPreceding };
        });
        messages = mergeMessages(snapshot.messages, messages, { addOnly: true });
      }
      const existingQueueIds = new Set(s.pendingQueue.map((item) => item.clientId));
      const echoedUserIds = new Set(s.messages
        .filter((message) => message.role === 'user' && !message.isPendingPersist)
        .map((message) => message.clientId));
      const restoredQueue = snapshot.pendingQueue.filter(
        (item) => !existingQueueIds.has(item.clientId)
          && (item.pendingBatchDispatch || !echoedUserIds.has(item.clientId)),
      );
      const pendingQueue =
        restoredQueue.length > 0 ? [...restoredQueue, ...s.pendingQueue] : s.pendingQueue;
      const taskUpdates =
        (s.taskUpdates?.size ?? 0) === 0 && (snapshot.taskUpdates?.size ?? 0) > 0
          ? new Map(snapshot.taskUpdates)
          : s.taskUpdates;
      const historyWindowIslands =
        s.historyWindowIslands === EMPTY_WINDOW_ISLANDS &&
        snapshot.historyWindowIslands !== EMPTY_WINDOW_ISLANDS
          ? snapshot.historyWindowIslands
          : s.historyWindowIslands;
      const agentStatusIdleZero =
        !s.agentStatus.isRunning &&
        s.agentStatus.status === '' &&
        s.agentStatus.tokenUsage === 0 &&
        s.agentStatus.contextTokens === 0 &&
        s.agentStatus.costUsd === 0;
      return {
        ...s,
        messages,
        pendingQueue,
        taskUpdates,
        historyWindowIslands,
        hasMoreMessages: s.hasMoreMessages || snapshot.hasMoreMessages,
        oldestMessageId: s.oldestMessageId ?? snapshot.oldestMessageId,
        historyLoaded: s.historyLoaded || snapshot.historyLoaded,
        sdkSessionId: s.sdkSessionId ?? snapshot.sdkSessionId,
        agentStatus: agentStatusIdleZero ? { ...snapshot.agentStatus } : s.agentStatus,
      };
    });
  }

  toast.warning(i18n.t('newChat.chatInput.clearNotDelivered'));
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);

  if (sessions.has(sessionId) && !isRemoteDeviceMarkedDisconnected(fence.deviceId)) {
    requestInputProjection(sessionId);
    if (!remoteHistoryViews.get(sessionId)?.mirrorPaused) {
      void reconcileRemoteMessages(sessionId, { force: true, freshHistory: true }).catch(
        () => undefined,
      );
    }
  }
}

function hasPendingRemoteClearFence(sessionId: string): boolean {
  const fence = remoteClearFences.get(sessionId);
  if (!fence) return false;
  if (!isRemoteClearFenceCurrent(sessionId, fence)) {
    clearRemoteClearRetryTimer(sessionId);
    remoteClearFences.delete(sessionId);
    return false;
  }
  if (!fence.dispatching && isRemoteClearFenceExpired(fence)) {
    abandonExpiredRemoteClearFence(sessionId, fence);
    return false;
  }
  return true;
}

function scheduleRemoteClearRetry(sessionId: string): void {
  const fence = remoteClearFences.get(sessionId);
  if (!fence) return;
  if (!isRemoteClearFenceCurrent(sessionId, fence)) {
    clearRemoteClearRetryTimer(sessionId);
    remoteClearFences.delete(sessionId);
    return;
  }
  if (fence.dispatching) return;
  const remainingMs = fence.deadlineAt - Date.now();
  if (remainingMs <= 0) {
    abandonExpiredRemoteClearFence(sessionId, fence);
    return;
  }
  if (remoteClearRetryTimers.has(sessionId)) return;
  const delayMs = Math.min(REMOTE_CLEAR_RETRY_DELAY_MS, remainingMs);
  const timer = setTimeout(() => {
    remoteClearRetryTimers.delete(sessionId);
    void retryRemoteClearFence(sessionId);
  }, delayMs);
  remoteClearRetryTimers.set(sessionId, timer);
}

function armRemoteClearFence(
  sessionId: string,
  deviceId: string,
  clearedAt: string,
  rollback: {
    previousBoundary: number | undefined;
    previousWindowSystemCards?: Map<string, ChatMessage>;
    rollbackSnapshot?: RemoteClearRollbackSnapshot;
  },
): void {
  const dataOwner = getDataOwnerGeneration();
  const clearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
  clearRemoteClearRetryTimer(sessionId);
  expiredUncertainRemoteClearAcks.delete(sessionId);
  remoteClearFences.set(sessionId, {
    sessionId,
    deviceId,
    dataOwner,
    clearedAt,
    previousBoundary: rollback.previousBoundary,
    clearBoundaryBeforeRequest: getKnownRemoteInputClearBoundary(sessionId),
    clearGeneration,
    deadlineAt: Date.now() + REMOTE_CLEAR_RETRY_TIMEOUT_MS,
    deliveryUncertain: true,
    dispatching: true,
    previousWindowSystemCards: rollback.previousWindowSystemCards,
    rollbackSnapshot: rollback.rollbackSnapshot,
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
  expiredUncertainRemoteClearAcks.delete(sessionId);
  if (!remoteClearFences.delete(sessionId)) return;
  if (opts.pump !== false) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

type RemoteClearProbeAssessment = 'applied' | 'not-applied' | 'inconclusive';

function assessRemoteClearProbe(
  fence: RemoteClearFence,
  projection: AgentInputProjection,
): RemoteClearProbeAssessment {
  if (!Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')) {
    return 'not-applied';
  }
  const observed = normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs);
  if (observed === undefined) return 'inconclusive';
  const baseline = fence.clearBoundaryBeforeRequest;
  if (baseline === undefined) {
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
    const known = observedRemoteInputClearBoundary(sessionId);
    if (
      observed === undefined ||
      (typeof known === 'number' &&
        (observed === null || (typeof observed === 'number' && observed < known)))
    ) {
      return false;
    }
  }
  if (hasAuthoritativeBoundary) {
    observeRemoteInputClearBoundary(sessionId, projection.clearBoundaryMs, {
      acknowledgePendingFence: true,
    });
  } else {
    clearRemoteClearFence(sessionId, opts);
  }
  return true;
}

type ClearOperationResult<T> =
  { kind: 'value'; value: T } | { kind: 'error'; error: unknown } | { kind: 'timeout' };

async function awaitClearOperation<T>(
  promise: Promise<T>,
): Promise<ClearOperationResult<T>> {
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
  if (isRemoteClearFenceExpired(current)) {
    abandonExpiredRemoteClearFence(sessionId, current);
    return;
  }
  current.dispatching = true;
  let shouldReschedule = false;
  try {
    if (current.deliveryUncertain) {
      const probeOperation = beginInputProjectionOperation(sessionId, current.deviceId);
      const probeResult = await awaitClearOperation(
        probeOperation.api.input.getProjection(sessionId),
      );
      if (!isRemoteClearFenceCurrent(sessionId, current)) return;
      if (probeResult.kind !== 'value') {
        shouldReschedule = true;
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
        else shouldReschedule = true;
        return;
      }
      const applied = applyInputProjectionOperationResponse(
        sessionId,
        probeOperation,
        probeResult.value,
      );
      if (!applied || assessment === 'inconclusive') {
        shouldReschedule = true;
        return;
      }
      current.deliveryUncertain = false;
    }

    if (!isRemoteClearFenceCurrent(sessionId, current)) return;
    if (isRemoteClearFenceExpired(current)) {
      shouldReschedule = true;
      return;
    }
    const operation = beginInputProjectionOperation(sessionId, current.deviceId);
    current.deliveryUncertain = true;
    const result = await awaitClearOperation(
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
      else shouldReschedule = true;
    } else {
      if (result.kind === 'error') {
        current.deliveryUncertain = !isDefinitelyUndeliveredRemoteMutationError(result.error);
      }
      shouldReschedule = true;
    }
  } catch (error) {
    if (isRemoteClearFenceCurrent(sessionId, current)) {
      log.warn('remote clear retry failed; keeping clear fence:', error);
      shouldReschedule = true;
    }
  } finally {
    if (remoteClearFences.get(sessionId) === current) current.dispatching = false;
    if (shouldReschedule && isRemoteClearFenceCurrent(sessionId, current)) {
      scheduleRemoteClearRetry(sessionId);
    }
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
  composerDraftStore.setRemoteOptimisticAttachmentUrls([...urls]);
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
  skipOutboxPersist = false,
): RemoteOptimisticSendRecord {
  const existingMap = remoteOptimisticSendRecords(sessionId, true)!;
  let effectiveRecoverySequence = recoverySequence;
  if (opts?.firstMessageIdentity && existingMap.size > 0 && !existingMap.has(queued.clientId)) {
    let minSeq = recoverySequence;
    for (const existing of existingMap.values()) {
      if (existing.recoverySequence < minSeq) minSeq = existing.recoverySequence;
    }
    effectiveRecoverySequence = minSeq - 1;
  }
  const record: RemoteOptimisticSendRecord = {
    queued,
    recoverySequence: effectiveRecoverySequence,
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
    beforeEnqueue: opts?.beforeEnqueue,
    preflightCompleted: opts?.beforeEnqueue === undefined,
    materializationPending,
    steerDispatchUncertain: false,
    authRetryPersistOnProjectionError: opts?.authRetryPersistOnProjectionError,
    onRemoteAccepted: opts?.onRemoteAccepted,
    onRemoteCleared: opts?.onRemoteCleared,
    onRemoteInputRejected: opts?.onRemoteInputRejected,
    onRemoteOptimisticFailure: opts?.onRemoteOptimisticFailure,
    recoveryFiles: recoveryFiles ? [...recoveryFiles] : queued.chatMessage.retryFiles,
    attachmentUrls: [
      ...new Set([
        ...collectRemoteOptimisticAttachmentUrls(queued.files),
        ...collectRemoteOptimisticAttachmentUrls(recoveryFiles),
      ]),
    ],
    composerResolvedOptimistically: false,
  };
  existingMap.set(queued.clientId, record);
  if (!skipOutboxPersist) {
    record.outboxPersistence = persistRemoteOutboxMessage({
      deviceId,
      companionId: isScopedPeer(deviceId) ? undefined : remoteProjectsStore.getRemoteCompanionId(sessionId, deviceId),
      sessionId,
      clientId: queued.clientId,
      deliveryMode,
      expectedClearBoundaryMs,
      queued: {
        clientId: queued.clientId,
        content: queued.text,
        createdAt: queued.chatMessage.createdAt ?? new Date().toISOString(),
        model: queued.model,
        effort: queued.effort,
        workingDir: queued.workingDir,
        attachments: toOutboxAttachments(recoveryFiles ?? queued.chatMessage.retryFiles),
        ...(queued.mentions?.length ? { mentions: queued.mentions } : {}),
        ...(queued.chatMessage.quotesEncoded ? { quotesEncoded: true } : {}),
        ...(queued.chatMessage.agentReferences?.length
          ? { agentReferences: queued.chatMessage.agentReferences }
          : {}),
        ...(queued.chatMessage.pastedTextRanges?.length
          ? { pastedTextRanges: queued.chatMessage.pastedTextRanges }
          : {}),
        ...(queued.chatMessage.slashCommandRanges !== undefined
          ? { slashCommandRanges: queued.chatMessage.slashCommandRanges }
          : {}),
        permissionModeAtSend: queued.permissionMode,
        ...(typeof queued.createOpts.planMode === 'boolean'
          ? { planModeAtSend: queued.createOpts.planMode }
          : {}),
        ...(opts?.annotationBurnFailure === 'abort'
          ? { annotationBurnFailure: 'abort' as const }
          : {}),
      },
    });
  }
  traceRemoteSendRegistered(queued.clientId);
  const composerTransition = findRemoteOptimisticComposerTransition(
    sessionId,
    opts?.onRemoteOptimisticFailure,
  );
  if (
    composerTransition?.recoverySequence === recoverySequence &&
    composerTransition.deviceId === deviceId
  ) {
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
    companionImageDeviceId: scope.companionImageDeviceId,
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
  record.timeoutRecovery = undefined;
  record.preflightCompleted = true;
  if (queued) record.queued = queued;
  remoteProjectsStore.settleOutboxOrigin(sessionId, clientId);
  removeRemoteOutboxMessage(sessionId, clientId);
  record.onRemoteCleared = undefined;
  const onAccepted = record.onRemoteAccepted;
  record.onRemoteAccepted = undefined;
  onAccepted?.();
  const stopOpts = record.stopOnArrival;
  record.stopOnArrival = undefined;
  const resumesAtAcceptance = queueResumeCounts.get(sessionId) ?? 0;
  if (stopOpts) queueMicrotask(() => {
    if (
      isDataOwnerGenerationCurrent(record.dataOwner) &&
      (queueResumeCounts.get(sessionId) ?? 0) === resumesAtAcceptance
    ) {
      stopArrivedSend(sessionId, clientId, stopOpts);
    }
  });
}

function markRemoteOptimisticSendWaiting(sessionId: string, clientId: string): void {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || record.accepted) return;
  record.phase = 'waiting-for-connection';
  record.dispatching = false;
  scheduleRemoteOptimisticRetry(sessionId, record);
}

function isDeferredRemoteSendError(error: unknown): boolean {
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

function isDefinitelyUndeliveredRemoteMutationError(error: unknown): boolean {
  const formatted = formatRemoteError(error);
  return DEFINITELY_UNDELIVERED_REMOTE_STEER_MARKERS.some((marker) => formatted.includes(marker)) || isNeverWrittenRemoteError(error);
}

function isNeverWrittenRemoteError(error: unknown): boolean {
  const ipc = extractIpcError(error);
  return ipc?.code === 'DEVICE_LINK_NOT_CONNECTED'
    && ipc.message.replace(/^\[DEVICE_LINK_NOT_CONNECTED\] /, '') === PEER_NOT_REACHED_UNSENT_MESSAGE;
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

function isTerminalRemoteInputError(error: unknown): boolean {
  if (extractIpcError(error)?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED') return true;
  const formatted = formatRemoteError(error);
  return formatted.includes('NOT_FOUND') || formatted.includes('REMOTE_OPTIMISTIC_SESSION_PURGED');
}

function clearRemoteOptimisticRetryTimer(sessionId: string): void {
  const timer = remoteOptimisticRetryTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  remoteOptimisticRetryTimers.delete(sessionId);
}

function scheduleRemoteOptimisticRetry(sessionId: string, record?: RemoteOptimisticSendRecord): void {
  if (remoteOptimisticRetryTimers.has(sessionId)) return;
  const delay = record?.nextRetryDelayMs ?? REMOTE_OUTBOX_RETRY_DELAY_MS;
  if (record) record.nextRetryDelayMs = Math.min(delay * 2, REMOTE_OUTBOX_MAX_RETRY_DELAY_MS);
  const timer = setTimeout(() => {
    remoteOptimisticRetryTimers.delete(sessionId);
    void pumpRemoteOptimisticSends(sessionId);
  }, delay);
  remoteOptimisticRetryTimers.set(sessionId, timer);
}

function firstUnacceptedRemoteOptimisticSend(
  sessionId: string,
): RemoteOptimisticSendRecord | undefined {
  const records = remoteOptimisticSendRecords(sessionId);
  let first: RemoteOptimisticSendRecord | undefined;
  for (const record of records?.values() ?? []) {
    if (!isDataOwnerGenerationCurrent(record.dataOwner)) {
      clearRemoteOptimisticSend(sessionId, record.queued.clientId, { keepPersisted: true });
      continue;
    }
    if (
      !record.accepted &&
      (first === undefined || record.recoverySequence < first.recoverySequence)
    ) {
      first = record;
    }
  }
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

function scheduleRemoteOptimisticSettlingRetirement(
  sessionId: string,
  clientId: string,
  delayMs = REMOTE_SETTLING_DELAYS_MS[
    remoteOptimisticSendRecords(sessionId)?.get(clientId)?.settlingAttempt ?? 0
  ] ?? REMOTE_SETTLING_MAX_DELAY_MS,
): void {
  const dueAt = performance.now() + delayMs;
  const scheduled = remoteOptimisticSettlingTimers.get(sessionId)?.get(clientId);
  if (scheduled && scheduled.dueAt <= dueAt) return;
  cancelRemoteOptimisticSettlingRetirement(sessionId, clientId);
  const timers = remoteOptimisticSettlingTimers.get(sessionId) ?? new Map();
  remoteOptimisticSettlingTimers.set(sessionId, timers);
  const timer = setTimeout(() => {
    cancelRemoteOptimisticSettlingRetirement(sessionId, clientId);
    const checkKey = `${sessionId}\u0000${clientId}`;
    if (remoteOptimisticSettlingChecks.has(checkKey)) {
      scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId, REMOTE_SETTLING_FIRST_DELAY_MS);
      return;
    }
    remoteOptimisticSettlingChecks.add(checkKey);
    void reconcileRemoteOptimisticSettling(sessionId, clientId).finally(() => {
      remoteOptimisticSettlingChecks.delete(checkKey);
    });
  }, delayMs);
  timers.set(clientId, { timer, dueAt });
}

function isRemoteSettlingDeviceReachable(deviceId: string): boolean {
  return !isRemoteOutboxTransportDown(deviceId) && remotePresenceOnlineByDevice.get(deviceId) !== false;
}

function captureUnreachableRemoteSettling(): () => void {
  const unreachable = [...remoteOptimisticSends].flatMap(([sessionId, records]) =>
    [...records.values()]
      .filter((record) => record.accepted && record.settlingAttempt && !isRemoteSettlingDeviceReachable(record.deviceId))
      .map((record) => ({ sessionId, record })));
  return () => {
    for (const { sessionId, record } of unreachable) {
      if (isRemoteSettlingDeviceReachable(record.deviceId) && isRemoteOptimisticSendRegistered(sessionId, record)) {
        scheduleRemoteOptimisticSettlingRetirement(sessionId, record.queued.clientId, REMOTE_SETTLING_FIRST_DELAY_MS);
      }
    }
  };
}

async function reconcileRemoteOptimisticSettling(
  sessionId: string,
  clientId: string,
): Promise<void> {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || !record.accepted || !isDataOwnerGenerationCurrent(record.dataOwner)) return;

  record.settlingAttempt = (record.settlingAttempt ?? 0) + 1;
  const absentAtStart = record.absentFromHostQueue;
  if (absentAtStart) record.reconcileImmediatelyOnAbsence = false;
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
      const immediate = Boolean(record.reconcileImmediatelyOnAbsence && record.absentFromHostQueue);
      scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId, immediate ? 0 : undefined);
    }
  }
}

function settleRemoteOptimisticHistory(sessionId: string, clientId: string, persisted: Message): void {
  const [mapped] = mapServerMessages([persisted]);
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
  clearRemoteOptimisticSend(sessionId, clientId, { delivered: persisted.role === 'user' });
  markSessionHasUserMessage(sessionId);
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

function cancelRemoteOptimisticSettlingRetirement(sessionId: string, clientId: string): void {
  const timers = remoteOptimisticSettlingTimers.get(sessionId);
  clearTimeout(timers?.get(clientId)?.timer);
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

function clearRemoteOptimisticSend(
  sessionId: string,
  clientId: string,
  opts?: { keepPersisted?: boolean; forceRemovePersisted?: boolean; delivered?: boolean },
): void {
  const records = remoteOptimisticSends.get(sessionId);
  const record = records?.get(clientId);
  const deleted = records?.delete(clientId) === true;
  record?.onRemoteCleared?.(opts?.delivered === true);
  if (records?.size === 0) remoteOptimisticSends.delete(sessionId);
  cancelRemoteOptimisticSettlingRetirement(sessionId, clientId);
  const removed = remoteOptimisticLocallyRemoved.get(sessionId);
  removed?.delete(clientId);
  if (removed?.size === 0) remoteOptimisticLocallyRemoved.delete(sessionId);
  remoteOptimisticSettlingChecks.delete(`${sessionId}\u0000${clientId}`);
  if (
    !opts?.keepPersisted &&
    (deleted || opts?.forceRemovePersisted || hasPersistedRemoteOutboxMessage(sessionId, clientId))
  ) {
    remoteProjectsStore.settleOutboxOrigin(sessionId, clientId);
    removeRemoteOutboxMessage(
      sessionId,
      clientId,
      opts?.forceRemovePersisted ? { force: true } : undefined,
    );
  }
  if (deleted) syncRemoteOptimisticAttachmentUrls();
}

function clearRemoteOptimisticSendsForSession(
  sessionId: string,
  opts?: { keepPersisted?: boolean; forceRemovePersisted?: boolean },
): void {
  const records = remoteOptimisticSends.get(sessionId);
  const deleted = remoteOptimisticSends.delete(sessionId);
  records?.forEach(record => record.onRemoteCleared?.(false));
  remoteInputProjectionRequests.delete(sessionId);
  remoteInputProjectionProbeStateBySession.delete(sessionId);
  clearRemoteOptimisticRetryTimer(sessionId);
  remoteOptimisticPumps.delete(sessionId);
  const timers = remoteOptimisticSettlingTimers.get(sessionId);
  if (timers) {
    for (const { timer } of timers.values()) clearTimeout(timer);
    remoteOptimisticSettlingTimers.delete(sessionId);
  }
  for (const key of remoteOptimisticSettlingChecks) {
    if (key.startsWith(`${sessionId}\u0000`)) remoteOptimisticSettlingChecks.delete(key);
  }
  remoteOptimisticLocallyRemoved.delete(sessionId);
  clearQueueChanges(sessionId);
  if (
    !opts?.keepPersisted &&
    (deleted || opts?.forceRemovePersisted || hasPersistedRemoteOutboxSession(sessionId))
  ) {
    remoteProjectsStore.settleOutboxOrigin(sessionId, null);
    removeRemoteOutboxSession(
      sessionId,
      opts?.forceRemovePersisted ? { force: true } : undefined,
    );
  }
  if (deleted) syncRemoteOptimisticAttachmentUrls();
}

export function cancelRemoteOptimisticSendsForDataOwnerBoundary(
  options: { finalizeSessions?: boolean } = {},
): void {
  invalidateLiveIngressForDataOwnerBoundary();
  if (options.finalizeSessions !== false) finalizeSessionsForDataOwnerBoundary();
  invalidateInputProjectionRequestsForDataOwnerBoundary();
  for (const sessionId of remoteClearFences.keys()) {
    clearRemoteClearFence(sessionId, { pump: false });
  }
  expiredUncertainRemoteClearAcks.clear();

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

  for (const [clientId, recovery] of remoteOptimisticMaterializationRecoveries) {
    if (
      recovery.kind === 'composer-transition' &&
      isDataOwnerGenerationCurrent(recovery.dataOwner)
    ) {
      recovery.attachmentUrls = [];
      continue;
    }
    remoteOptimisticMaterializationRecoveries.delete(clientId);
  }
  syncRemoteOptimisticAttachmentUrls();
  for (const [sessionId, clientIds] of clientIdsBySession) {
    clearRemoteOptimisticSendsForSession(sessionId, { keepPersisted: true });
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

function finalizeSessionsForDataOwnerBoundary(): void {
  for (const sessionId of sessions.keys()) {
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

export function invalidateLiveIngressForDataOwnerBoundary(): void {
  resetIdlePlanDiscovery();
  releaseAllRemoteHistoryViews();
  clearTextDeltaFlushTimer();
  pendingTextDeltaBatches.clear();
  pendingThinkingDeltaBatches.clear();
  clearAllRemoteMessageRepairTimers();
  steerImageNames.clear();
  remoteHistoryPrefetchedAt.clear();
  remoteHistoryPrefetchNegativeCache.clear();
  clearDeferredStateNotificationTimer();
  pendingDeferredStateNotifications.clear();
  pendingDeferredLightSessions.clear();
  remotePresenceOnlineByDevice.clear();
  remoteOutboxRelayUnavailable = false;
  remoteOutboxDirectDevices = new Set();
  resetRemoteDataOwnerPushFence();
}

function cancelRemoteOptimisticSendsForSessionPurge(
  sessionId: string,
  opts?: { keepPersisted?: boolean; remoteSession?: boolean },
): void {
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

  clearRemoteOptimisticSendsForSession(sessionId, {
    keepPersisted: opts?.keepPersisted,
    forceRemovePersisted:
      !opts?.keepPersisted &&
      (opts?.remoteSession === true || getStickySessionDeviceId(sessionId) !== undefined),
  });
}

function cancelRemoteOptimisticSendsForRemoteClear(
  sessionId: string,
  clearBoundaryMs: number,
  opts: { historicalHydration?: boolean } = {},
): void {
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
      const awaitingProofForCurrentClear =
        record.deliveryMode === 'queue' &&
        record.needsDeliveryProof &&
        !record.accepted &&
        record.expectedClearBoundaryMs === clearBoundaryMs &&
        record.deviceId === pinnedDeviceId &&
        isRemoteOptimisticSendScopeActive(sessionId, record);
      return !awaitingProofForCurrentClear;
    }
    if (record.clearGeneration < currentClearGeneration) return true;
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

export interface AgentSwitchIntentRecord {
  withdrawalToken?: string;
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
  target: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
}

export type BuiltinAgentSwitchIntentRecord = AgentSwitchIntentRecord & { target: 'claude-code' | 'codex' | 'pi' };

export function builtinAgentSwitchIntent(
  intent: AgentSwitchIntentRecord | null | undefined,
): BuiltinAgentSwitchIntentRecord | null {
  return intent && intent.target !== 'acp' ? (intent as BuiltinAgentSwitchIntentRecord) : null;
}

export function isSameEngineNonPiModelIntent(
  intent: BuiltinAgentSwitchIntentRecord | null,
  agentKind: AgentSwitchIntentRecord['target'],
): boolean {
  return !!intent && (agentKind === 'claude-code' || agentKind === 'codex') &&
    intent.target === agentKind && intent.agentDeviceId === undefined;
}

export function pluginEngineAgentSwitchIntent(
  intent: AgentSwitchIntentRecord | null | undefined,
): AgentSwitchIntentRecord | null {
  return intent?.target === 'acp' ? intent : null;
}

export type ContinuationInFlightProjectionCapability = 'unknown' | 'supported' | 'legacy';

type HiddenFailure = Pick<AgentInputProjection,
  | 'error' | 'errorReason' | 'actionRequired' | 'reconnectHandoff' | 'toolLoop' | 'outputLimit'
  | 'errorRetryText' | 'errorCanContinue' | 'errorPersistId'>;

export interface SessionChatState {
  remoteQueueSnapshot?: AgentInputProjection['queueSnapshot'];
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  agentSwitchIntent: AgentSwitchIntentRecord | null;
  agentSwitchIntentRev: number;
  remoteHostId: string | null;
  sessionProviderId?: string | null;
  _authRetryInFlight?: boolean;
  _authRetryAttemptedClientId?: string;
  _authRetryPersistOnProjectionError?: {
    clientId: string;
    data: Record<string, unknown> | null;
    agentMeta: Record<string, unknown> | null;
  };
  _gatewayProxyTokenRetriedRootClientId?: string;
  _authRetryCount?: number;
  messages: ChatMessage[];
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
  agentStatus: AgentStatus;
  autoTitleDisabled?: boolean;
  error: string | null;
  sharedTaskRecoveryAcknowledged?: string;
  usageLimitRecovery?: UsageLimitRecoveryHint | null;
  errorSourceProviderId?: string;
  errorReason?: string | null;
  actionRequired?: AcpActionRequiredDetails;
  reconnectHandoff?: ReconnectHandoff;
  toolLoop?: ToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  recoverableError: string | null;
  inputRecovery: AgentInputRecovery;
  activeTurnRetryText: string | null;
  errorRetryText: string | null;
  errorCanContinue?: boolean;
  hostProjectionVersion?: AgentInputProjection['hostProjectionVersion'];
  hostErrorTailRecoveryId?: string;
  errorInstanceId?: string;
  errorPersistId: string | null;
  liveErrorPersistedRow: ChatMessage | null;
  liveErrorPersistedRowPending?: boolean;
  disposedErrorPersistId: string | null;
  credentialSwitchWait: { clientId?: string; blockedBySessionIds: string[] } | null;
  usageLimitWait: { resumeAt: number } | null;
  networkRecoveryWait: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
  continuationInFlightClientId: string | null;
  continuationTurnClientId: string | null;
  continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability;
  isLoadingMore: boolean;
  hasMoreMessages: boolean;
  historyWindowIslands: readonly LoadedWindowIsland[];
  isFirstMessage: boolean;
  streamingClientId: string | null;
  streamingText: string;
  oldestMessageId: string | null;
  historyLoaded: boolean;
  historyReadSource?: HistoryReadSource;
  sdkSessionId: string | null;
  pendingPermission: PendingPermission | null;
  pendingPermissionQueue: PendingPermission[];
  pendingAppPermissions?: PendingAppPermission[];
  pendingAskUser: PendingAskUser | null;
  pendingAskUserQueue?: PendingAskUser[];
  askUserDrafts?: Record<string, AskUserDraft>;
  pendingPluginSetup: PendingPluginSetup | null;
  pendingPluginSetupQueue: PendingPluginSetup[];
  pluginSetupViewerState: PluginSetupViewerState;
  pluginSetupCommandInFlight: PluginSetupCommandInFlight | null;
  pluginSetupCommandError: PluginSetupCommandError | null;
  askUserViewerState: AskUserViewerState;
  askUserDraft: AskUserDraft | null;
  protectedAskUser?: { pending: PendingAskUser; draft: AskUserDraft };
  parkedProtectedAsks?: Array<{ pending: PendingAskUser; draft: AskUserDraft }>;
  pendingPlanReview: PendingPlanReview | null;
  pendingIssueConfirm: PendingIssueConfirm | null;
  pendingInputHandoff: InputHandoffSnapshot | null;
  pendingRenameSessionsConfirm: PendingRenameSessionsConfirm | null;
  pendingGhostGrantConfirm: PendingGhostGrantConfirm | null;
  pendingGhostGrantConfirmQueue: PendingGhostGrantConfirm[];
  pendingRemoteDesktopConfirmation: PendingRemoteDesktopConfirmation | null;
  pendingRemoteDesktopConfirmationQueue: PendingRemoteDesktopConfirmation[];
  planViewerState: PlanViewerState;
  lastExpandedPlanViewerState: 'expanded' | 'half' | 'edit';
  pendingQueue: QueuedMessage[];
  unsentInputs?: AgentInputProjection['unsentInputs'];
  steeringQueueClientIds: string[];
  steerUnsupported: boolean;
  queueHoldPerMessage: boolean;
  queuePaused: boolean;
  queueInteractionLocks: string[];
  queueEditLocks: string[];
  queueAbortPending: boolean;
  queueExpanded: boolean;
  fastMode: boolean | 'ultrafast';
  planModeEnabled: boolean;
  planModeRev: number;
  contextReadingRevision?: number;
  lastStopWasSideTask: boolean;
  lastStopWasPrivateReply?: boolean;
  lastStopWasIm?: boolean;
  lastStopWasGroupLane?: boolean;
  lastStopWasSilentCompletion?: boolean;
  incompleteGroupInput?: string;
  lastGroupTaskReply?: { clientId: string; content: string; answerId: string };
  pendingTaskWake: number;
  pendingTaskWakeDuringTurn: number;
  pendingTaskWakeStarted: boolean;
  awaitingContinuationStart?: boolean;
  claudeContinuationActive?: boolean;
  pendingTaskWakeArmedAt: number | null;
  pendingTaskWakeGen: number;
  turnStoppedByUser: boolean;
  lastAgentMeta: import('@/lib/ccAgent.types').AgentMeta | null;
  lastHostTurn?: CCAgentStreamEvent['hostTurn'];
  projectedFailureId?: string;
  hiddenFailure?: HiddenFailure;
}

export type SessionChatLightState = Pick<
  SessionChatState,
  | 'agentStatus'
  | 'isStreaming'
  | 'error'
  | 'usageLimitRecovery'
  | 'errorSourceProviderId'
  | 'errorReason'
  | 'actionRequired'
  | 'reconnectHandoff'
  | 'toolLoop'
  | 'outputLimit'
  | 'recoverableError'
  | 'errorRetryText'
  | 'errorCanContinue'
  | 'errorInstanceId'
  | 'errorPersistId'
  | 'liveErrorPersistedRow'
  | 'liveErrorPersistedRowPending'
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
  | 'pendingPluginSetupQueue'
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
  | 'queueHoldPerMessage'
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
  historyWindowHasIsland: boolean;
  activeTurnRecovery: boolean;
  queueHeadRetry: boolean;
  inputNotDispatched: boolean;
  blockedQueueHeadClientId: string | null;
  failedLocalCodexProviderId?: string;
  worktreeRestoreRecheckKey: string | null;
};

const EMPTY_WINDOW_ISLANDS: readonly LoadedWindowIsland[] = [];

const windowSystemCards = new Map<string, Map<string, ChatMessage>>();

function projectWindowSystemCards(
  sessionId: string,
  messages: ChatMessage[],
  rows: readonly { createdAt?: string }[],
  { atBeginning, atEnd, before, replace, work = [] }: {
    atBeginning?: boolean;
    atEnd?: boolean;
    before?: string;
    replace?: boolean;
    work?: readonly { startedAtMs: number; endedAtMs: number }[];
  } = {},
): ChatMessage[] {
  const cards = windowSystemCards.get(sessionId);
  if (!cards?.size) return messages;
  const boundary = Date.parse(before ?? '');
  let start = atBeginning ? -Infinity : Infinity;
  let end = atEnd ? Infinity : Number.isFinite(boundary) ? boundary : -Infinity;
  for (const row of rows) {
    const time = Date.parse(row.createdAt ?? '');
    if (!Number.isFinite(time)) continue;
    start = Math.min(start, time);
    end = Math.max(end, time);
  }
  for (const summary of work) {
    start = Math.min(start, summary.startedAtMs);
    end = Math.max(end, summary.endedAtMs);
  }
  const eligible = new Map<string, ChatMessage>();
  for (const [id, card] of cards) {
    const time = Date.parse(card.createdAt ?? '');
    if (time >= start && time <= end) eligible.set(id, card);
  }
  const outsideRange = (message: ChatMessage) => cards.has(message.clientId) && !eligible.has(message.clientId);
  const retained = replace && messages.some(outsideRange) ? messages.filter(message => !outsideRange(message)) : messages;
  for (const message of retained) eligible.delete(message.clientId);
  return eligible.size > 0
    ? mergeMessages([...eligible.values()], retained)
    : retained;
}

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
    liveErrorPersistedRow: null,
    liveErrorPersistedRowPending: false,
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
    ...permissionCards([]),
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
    queueHoldPerMessage: false,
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
    lastHostTurn: undefined,
  };
}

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
  liveErrorPersistedRow: null,
  liveErrorPersistedRowPending: false,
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
  ...permissionCards([]),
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
  queueHoldPerMessage: false,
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
  lastHostTurn: undefined,
}) as SessionChatState;

export type SessionLiveTelemetry = Pick<
  AgentStatus,
  | 'tokenUsage'
  | 'costUsd'
  | 'outputTokens'
  | 'generationDurationMs'
  | 'generationActive'
  | 'generationReliable'
  | 'tokenSpeed'
>;

export const EMPTY_LIVE_TELEMETRY: SessionLiveTelemetry = Object.freeze({
  tokenUsage: 0,
  costUsd: 0,
  outputTokens: undefined,
  generationDurationMs: undefined,
  generationActive: undefined,
  generationReliable: undefined,
  tokenSpeed: undefined,
});

export const EMPTY_LIGHT_STATE: SessionChatLightState = Object.freeze({
  ...EMPTY_SESSION_STATE,
  historyWindowHasIsland: false,
  activeTurnRecovery: false,
  queueHeadRetry: false,
  inputNotDispatched: false,
  blockedQueueHeadClientId: null,
  worktreeRestoreRecheckKey: null,
});

const sessions = new Map<string, SessionChatState>();
const EMPTY_PENDING_ISSUE_CONFIRM_SESSION_IDS: ReadonlySet<string> = new Set();
let pendingIssueConfirmSessionIds: ReadonlySet<string> = EMPTY_PENDING_ISSUE_CONFIRM_SESSION_IDS;
const pendingIssueConfirmListeners = new Set<() => void>();

function syncPendingIssueConfirmSession(sessionId: string, hasPending: boolean): void {
  if (pendingIssueConfirmSessionIds.has(sessionId) === hasPending) return;
  const next = new Set(pendingIssueConfirmSessionIds);
  if (hasPending) next.add(sessionId);
  else next.delete(sessionId);
  pendingIssueConfirmSessionIds = next.size === 0 ? EMPTY_PENDING_ISSUE_CONFIRM_SESSION_IDS : next;
  for (const listener of pendingIssueConfirmListeners) listener();
}

function subscribePendingIssueConfirmSessionIds(listener: () => void): () => void {
  pendingIssueConfirmListeners.add(listener);
  return () => {
    pendingIssueConfirmListeners.delete(listener);
  };
}

function getPendingIssueConfirmSessionIds(): ReadonlySet<string> {
  return pendingIssueConfirmSessionIds;
}
let nextSessionIncarnation = 1;
const sessionIncarnations = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
type LightListenerEntry = { cb: () => void; last: SessionChatLightState };
const lightListeners = new Map<string, Set<LightListenerEntry>>();
type MessageRemovalListener = (clientIds: Iterable<string>) => void;
const messageRemovalListeners = new Map<string, Set<MessageRemovalListener>>();
const pendingInteractionListeners = new Set<() => void>();
const lightSnapshotCache = new Map<string, { source: SessionChatState; snapshot: SessionChatLightState }>();
const shellLightSnapshotCache = new Map<string, { source: SessionChatState; snapshot: SessionChatLightState }>();
const liveTelemetrySnapshotCache = new Map<string, { source: SessionChatState; snapshot: SessionLiveTelemetry }>();

const localSentUserMessageIds = new Map<string, Set<string>>();
const LOCAL_SENT_IDS_CAP = 200;

function markLocalSentUserMessage(sessionId: string, clientId: string): void {
  let ids = localSentUserMessageIds.get(sessionId);
  if (!ids) {
    ids = new Set();
    localSentUserMessageIds.set(sessionId, ids);
  }
  if (ids.has(clientId)) return;
  if (ids.size >= LOCAL_SENT_IDS_CAP) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.add(clientId);
}

function unmarkLocalSentUserMessage(sessionId: string, clientId: string): void {
  localSentUserMessageIds.get(sessionId)?.delete(clientId);
}

function isLocalSentUserMessage(sessionId: string, clientId: string): boolean {
  return localSentUserMessageIds.get(sessionId)?.has(clientId) ?? false;
}

const sentMessagePlanModeBySession = new Map<string, Map<string, boolean>>();

function rememberSentMessagePlanMode(
  sessionId: string,
  clientId: string,
  planMode: boolean,
): void {
  let modes = sentMessagePlanModeBySession.get(sessionId);
  if (!modes) {
    modes = new Map();
    sentMessagePlanModeBySession.set(sessionId, modes);
  }
  if (!modes.has(clientId) && modes.size >= LOCAL_SENT_IDS_CAP) {
    const oldest = modes.keys().next().value;
    if (oldest !== undefined) modes.delete(oldest);
  }
  modes.set(clientId, planMode);
}

function getSentMessagePlanMode(sessionId: string, clientId: string): boolean | undefined {
  return sentMessagePlanModeBySession.get(sessionId)?.get(clientId);
}

function resolveMessageRetryPlanMode(
  sessionId: string,
  message?: Pick<ChatMessage, 'clientId' | 'retryPlanMode'>,
  recovery?: AgentInputRecovery | null,
): boolean | undefined {
  if (typeof message?.retryPlanMode === 'boolean') return message.retryPlanMode;
  if (message?.clientId) {
    const remembered = getSentMessagePlanMode(sessionId, message.clientId);
    if (typeof remembered === 'boolean') return remembered;
  }
  if (
    recovery?.kind === 'active-turn' &&
    (!message?.clientId || recovery.item.clientId === message.clientId) &&
    typeof recovery.item.createOpts?.planMode === 'boolean'
  ) {
    return recovery.item.createOpts.planMode;
  }
  return undefined;
}

function resolveActiveTurnPlanMode(
  sessionId: string,
  excludeClientId?: string,
): boolean | undefined {
  const state = getOrCreateState(sessionId);
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const candidate = state.messages[i];
    if (candidate.role === 'plan_review' && candidate.planReviewStatus === 'approved') {
      return false;
    }
    if (candidate.role !== 'user' || candidate.clientId === excludeClientId) continue;
    const mode = resolveMessageRetryPlanMode(sessionId, candidate, state.inputRecovery);
    if (typeof mode === 'boolean') return mode;
    break;
  }
  if (
    state.inputRecovery?.kind === 'active-turn' &&
    state.inputRecovery.item.clientId !== excludeClientId &&
    typeof state.inputRecovery.item.createOpts?.planMode === 'boolean'
  ) {
    return state.inputRecovery.item.createOpts.planMode;
  }
  return undefined;
}

type SteerPlanModeIntent = {
  requestedPlanMode: boolean | undefined;
  owningTurnPlanMode: boolean | undefined;
  fromQueue: boolean;
  sawSteeringMarker: boolean;
  confirmedSameTurnSteer: boolean;
  steerSettled: boolean;
  fellBackToTurn: boolean;
};

const steerPlanModeIntentsBySession = new Map<string, Map<string, SteerPlanModeIntent>>();

function applyPlanModeToSessionCache(
  sessionId: string,
  clientId: string,
  planMode: boolean | undefined,
): void {
  if (typeof planMode === 'boolean') {
    rememberSentMessagePlanMode(sessionId, clientId, planMode);
  } else {
    sentMessagePlanModeBySession.get(sessionId)?.delete(clientId);
  }
}

function applyPlanModeToChatMessage(
  message: ChatMessage,
  planMode: boolean | undefined,
): ChatMessage {
  if (typeof planMode === 'boolean') {
    if (message.retryPlanMode === planMode) return message;
    return { ...message, retryPlanMode: planMode };
  }
  if (!('retryPlanMode' in message)) return message;
  const next = { ...message };
  delete next.retryPlanMode;
  return next;
}

function recordSteerPlanModeIntent(
  sessionId: string,
  clientId: string,
  requestedPlanMode: boolean | undefined,
  owningTurnPlanMode: boolean | undefined,
  fromQueue: boolean,
): SteerPlanModeIntent {
  let intents = steerPlanModeIntentsBySession.get(sessionId);
  if (!intents) {
    intents = new Map();
    steerPlanModeIntentsBySession.set(sessionId, intents);
  }
  if (!intents.has(clientId) && intents.size >= LOCAL_SENT_IDS_CAP) {
    const oldest = intents.keys().next().value;
    if (oldest !== undefined) intents.delete(oldest);
  }
  const intent: SteerPlanModeIntent = {
    requestedPlanMode,
    owningTurnPlanMode,
    fromQueue,
    sawSteeringMarker: false,
    confirmedSameTurnSteer: false,
    steerSettled: false,
    fellBackToTurn: false,
  };
  intents.set(clientId, intent);
  return intent;
}

function getSteerPlanModeIntent(
  sessionId: string,
  clientId: string,
): SteerPlanModeIntent | undefined {
  return steerPlanModeIntentsBySession.get(sessionId)?.get(clientId);
}

function clearSteerPlanModeIntent(sessionId: string, clientId: string): void {
  const intents = steerPlanModeIntentsBySession.get(sessionId);
  if (!intents) return;
  intents.delete(clientId);
  if (intents.size === 0) steerPlanModeIntentsBySession.delete(sessionId);
}

function resolveSettlingQueuedMessagePlanMode(
  sessionId: string,
  item: QueuedMessage,
): boolean | undefined {
  const steerIntent = getSteerPlanModeIntent(sessionId, item.clientId);
  if (steerIntent?.confirmedSameTurnSteer) {
    return steerIntent.owningTurnPlanMode;
  }
  if (typeof item.createOpts?.planMode === 'boolean') {
    return item.createOpts.planMode;
  }
  return item.chatMessage.retryPlanMode;
}

function reconcileSteerPlanModesFromProjection(
  projection: AgentInputProjection,
  projectedQueue: readonly QueuedMessage[],
  projectedIds: ReadonlySet<string>,
): Map<string, boolean | undefined> | null {
  const intents = steerPlanModeIntentsBySession.get(projection.sessionId);
  if (!intents || intents.size === 0) return null;
  const steeringIds = new Set(projection.steeringQueueClientIds);
  const dispatchClientId = projection.queueSnapshot?.dispatchClientId ?? null;
  const dispatchDelivery = projection.queueSnapshot?.dispatchDelivery;
  const activeRecoveryItem =
    projection.recovery?.kind === 'active-turn' ? projection.recovery.item : undefined;
  let reconciledModes: Map<string, boolean | undefined> | null = null;
  for (const [clientId, intent] of intents) {
    const inSteering = steeringIds.has(clientId);
    if (inSteering) intent.sawSteeringMarker = true;
    if (dispatchClientId === clientId && dispatchDelivery === 'steer') {
      intent.confirmedSameTurnSteer = true;
      applyPlanModeToSessionCache(projection.sessionId, clientId, intent.owningTurnPlanMode);
      reconciledModes ??= new Map();
      reconciledModes.set(clientId, intent.owningTurnPlanMode);
      continue;
    }
    if (intent.confirmedSameTurnSteer) continue;
    const inPendingQueueWithoutSteer = projectedIds.has(clientId) && !inSteering;
    const dispatchedAsOwnTurn = dispatchClientId === clientId && dispatchDelivery === 'turn';
    const activeTurnRecoveryMatches =
      !intent.sawSteeringMarker && activeRecoveryItem?.clientId === clientId;
    const fellBackNow =
      dispatchedAsOwnTurn ||
      activeTurnRecoveryMatches ||
      (inPendingQueueWithoutSteer &&
        (!intent.fromQueue || intent.sawSteeringMarker || intent.steerSettled));
    if (!fellBackNow) continue;
    intent.fellBackToTurn = true;
    const queuedItem = inPendingQueueWithoutSteer
      ? projectedQueue.find((item) => item.clientId === clientId)
      : undefined;
    const fallbackPlanMode =
      typeof queuedItem?.createOpts?.planMode === 'boolean'
        ? queuedItem.createOpts.planMode
        : activeTurnRecoveryMatches && typeof activeRecoveryItem?.createOpts?.planMode === 'boolean'
          ? activeRecoveryItem.createOpts.planMode
          : intent.requestedPlanMode;
    applyPlanModeToSessionCache(projection.sessionId, clientId, fallbackPlanMode);
    reconciledModes ??= new Map();
    reconciledModes.set(clientId, fallbackPlanMode);
  }
  return reconciledModes;
}

function syncSteeredMessagePlanMode(
  sessionId: string,
  clientId: string,
  planMode: boolean | undefined,
): void {
  applyPlanModeToSessionCache(sessionId, clientId, planMode);
  setState(sessionId, (s) => {
    let changed = false;
    const messages = s.messages.map((message) => {
      if (message.clientId !== clientId) return message;
      const next = applyPlanModeToChatMessage(message, planMode);
      if (next !== message) changed = true;
      return next;
    });
    return changed ? { ...s, messages } : s;
  });
}

const pendingLocalRetryIntents = new Map<string, { queueIds: Set<string> }>();

function claimLocalRetryProductFromProjection(projection: AgentInputProjection): void {
  const intent = pendingLocalRetryIntents.get(projection.sessionId);
  if (!intent) return;
  if (projection.error !== null || projection.recovery !== null) return;
  pendingLocalRetryIntents.delete(projection.sessionId);
  if (!sessions.has(projection.sessionId)) return;
  const headClientId = queueDispatchRow(projection.pendingQueue, projection.queueHoldPerMessage)?.clientId;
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

const globalListeners = new Set<() => void>();

const HIGH_FREQUENCY_NOTIFY_INTERVAL_MS = 32;
const TYPING_PRIORITY_NOTIFY_INTERVAL_MS = 250;
const HIGH_FREQUENCY_NOTIFY_MAX_SESSIONS_PER_TICK = 8;
const pendingDeferredStateNotifications = new Set<string>();
const pendingDeferredLightSessions = new Set<string>();
const pendingDeferredGlobalSessions = new Set<string>();
let deferredStateNotificationTimer: ReturnType<typeof setTimeout> | null = null;

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a === b || (a.length === b.length && a.every((item, index) => item === b[index]));
}

function didLightStateFieldsChange(prev: SessionChatState, next: SessionChatState): boolean {
  return (
    prev.agentSwitchIntent !== next.agentSwitchIntent ||
    prev.agentStatus !== next.agentStatus ||
    prev.isStreaming !== next.isStreaming ||
    prev.error !== next.error ||
    prev.usageLimitRecovery !== next.usageLimitRecovery ||
    prev.errorReason !== next.errorReason ||
    prev.actionRequired !== next.actionRequired ||
    prev.reconnectHandoff !== next.reconnectHandoff ||
    prev.toolLoop !== next.toolLoop ||
    prev.outputLimit !== next.outputLimit ||
    prev.recoverableError !== next.recoverableError ||
    prev.errorRetryText !== next.errorRetryText ||
    prev.inputRecovery !== next.inputRecovery ||
    prev.errorCanContinue !== next.errorCanContinue ||
    prev.errorInstanceId !== next.errorInstanceId ||
    prev.errorPersistId !== next.errorPersistId ||
    prev.liveErrorPersistedRow !== next.liveErrorPersistedRow ||
    prev.liveErrorPersistedRowPending !== next.liveErrorPersistedRowPending ||
    prev.disposedErrorPersistId !== next.disposedErrorPersistId ||
    prev.credentialSwitchWait !== next.credentialSwitchWait ||
    prev.usageLimitWait !== next.usageLimitWait ||
    prev.networkRecoveryWait !== next.networkRecoveryWait ||
    prev.continuationInFlightClientId !== next.continuationInFlightClientId ||
    prev.continuationTurnClientId !== next.continuationTurnClientId ||
    prev.continuationInFlightProjectionCapability !== next.continuationInFlightProjectionCapability ||
    prev.isLoadingMore !== next.isLoadingMore ||
    prev.hasMoreMessages !== next.hasMoreMessages ||
    prev.historyWindowIslands !== next.historyWindowIslands ||
    prev.isFirstMessage !== next.isFirstMessage ||
    prev.historyLoaded !== next.historyLoaded ||
    prev.pendingPermission !== next.pendingPermission ||
    !sameItems(prev.pendingPermissionQueue, next.pendingPermissionQueue) ||
    prev.pendingAskUser !== next.pendingAskUser ||
    prev.protectedAskUser !== next.protectedAskUser ||
    prev.pendingAskUserQueue !== next.pendingAskUserQueue ||
    prev.pendingPluginSetup !== next.pendingPluginSetup ||
    prev.pendingPluginSetupQueue !== next.pendingPluginSetupQueue ||
    prev.pluginSetupViewerState !== next.pluginSetupViewerState ||
    prev.pluginSetupCommandInFlight !== next.pluginSetupCommandInFlight ||
    prev.pluginSetupCommandError !== next.pluginSetupCommandError ||
    prev.askUserViewerState !== next.askUserViewerState ||
    prev.askUserDraft !== next.askUserDraft ||
    prev.pendingPlanReview !== next.pendingPlanReview ||
    prev.pendingIssueConfirm !== next.pendingIssueConfirm ||
    prev.pendingInputHandoff !== next.pendingInputHandoff ||
    prev.pendingRenameSessionsConfirm !== next.pendingRenameSessionsConfirm ||
    prev.pendingGhostGrantConfirm !== next.pendingGhostGrantConfirm ||
    prev.pendingGhostGrantConfirmQueue !== next.pendingGhostGrantConfirmQueue ||
    prev.pendingRemoteDesktopConfirmation !== next.pendingRemoteDesktopConfirmation ||
    prev.pendingRemoteDesktopConfirmationQueue !== next.pendingRemoteDesktopConfirmationQueue ||
    prev.pendingAppPermissions !== next.pendingAppPermissions ||
    prev.planViewerState !== next.planViewerState ||
    prev.lastExpandedPlanViewerState !== next.lastExpandedPlanViewerState ||
    prev.pendingQueue !== next.pendingQueue ||
    prev.unsentInputs !== next.unsentInputs ||
    prev.steeringQueueClientIds !== next.steeringQueueClientIds ||
    prev.steerUnsupported !== next.steerUnsupported ||
    prev.queueHoldPerMessage !== next.queueHoldPerMessage ||
    prev.queuePaused !== next.queuePaused ||
    prev.queueEditLocks !== next.queueEditLocks ||
    prev.queueInteractionLocks !== next.queueInteractionLocks ||
    prev.queueAbortPending !== next.queueAbortPending ||
    prev.queueExpanded !== next.queueExpanded ||
    prev.fastMode !== next.fastMode ||
    prev.planModeEnabled !== next.planModeEnabled ||
    prev.pendingTaskWake !== next.pendingTaskWake ||
    prev.pendingTaskWakeStarted !== next.pendingTaskWakeStarted ||
    prev.turnStoppedByUser !== next.turnStoppedByUser
  );
}

function agentStatusGlobalFieldsEqual(prev: AgentStatus, next: AgentStatus): boolean {
  return (
    prev === next ||
    (prev.isRunning === next.isRunning &&
      prev.startedAt === next.startedAt &&
      prev.lastStartedAt === next.lastStartedAt &&
      prev.sideTaskRunning === next.sideTaskRunning)
  );
}

function agentStatusShellFieldsEqual(prev: AgentStatus, next: AgentStatus): boolean {
  return (
    prev === next ||
    (prev.status === next.status &&
      prev.contextTokens === next.contextTokens &&
      prev.contextWindow === next.contextWindow &&
      prev.contextWindowFromRuntime === next.contextWindowFromRuntime &&
      prev.isRunning === next.isRunning &&
      prev.manualCompact === next.manualCompact &&
      prev.startedAt === next.startedAt &&
      prev.lastStartedAt === next.lastStartedAt &&
      prev.sideTaskRunning === next.sideTaskRunning)
  );
}

function didGlobalStatusFieldsChange(prev: SessionChatState, next: SessionChatState): boolean {
  return (
    !agentStatusGlobalFieldsEqual(prev.agentStatus, next.agentStatus) ||
    prev.isStreaming !== next.isStreaming ||
    prev.error !== next.error ||
    prev.recoverableError !== next.recoverableError ||
    prev.lastStopWasSideTask !== next.lastStopWasSideTask ||
    prev.turnStoppedByUser !== next.turnStoppedByUser ||
    prev.pendingAskUser !== next.pendingAskUser ||
    prev.pendingAskUserQueue !== next.pendingAskUserQueue ||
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
    prev.agentSwitchIntent !== next.agentSwitchIntent ||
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

function emitLightStateNotifications(sessionId: string): void {
  pendingInteractionListeners.forEach((listener) => listener());
  const subs = lightListeners.get(sessionId);
  if (!subs || subs.size === 0) return;
  const next = getLightSnapshot(sessionId);
  subs.forEach((entry) => {
    if (entry.last === next) return;
    entry.last = next;
    entry.cb();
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
      let shouldNotifyLight = pendingDeferredLightSessions.delete(sessionId);
      if (pendingDeferredGlobalSessions.delete(sessionId)) {
        shouldNotifyGlobal = true;
      }
      flushPendingTextDelta(sessionId, true);
      pendingDeferredStateNotifications.delete(sessionId);
      if (pendingDeferredLightSessions.delete(sessionId)) {
        shouldNotifyLight = true;
      }
      if (pendingDeferredGlobalSessions.delete(sessionId)) {
        shouldNotifyGlobal = true;
      }
      emitStateNotifications(sessionId);
      if (shouldNotifyLight) {
        emitLightStateNotifications(sessionId);
      }
    }
  }
  if (shouldNotifyGlobal) {
    globalListeners.forEach((cb) => {
      cb();
    });
  }
  if (hasDeferredStateWork()) scheduleDeferredStateNotifications();
}

function queueDeferredStateNotification(
  sessionId: string,
  globalStatusChanged = true,
  lightStateChanged = true,
): void {
  pendingDeferredStateNotifications.add(sessionId);
  if (lightStateChanged) pendingDeferredLightSessions.add(sessionId);
  if (globalStatusChanged) pendingDeferredGlobalSessions.add(sessionId);
  scheduleDeferredStateNotifications();
}

function discardDeferredStateWork(sessionId: string): void {
  pendingDeferredStateNotifications.delete(sessionId);
  pendingDeferredLightSessions.delete(sessionId);
  pendingDeferredGlobalSessions.delete(sessionId);
  if (!hasDeferredStateWork()) {
    clearDeferredStateNotificationTimer();
  }
}

const titleUpdateCallbacks = new Map<string, () => void>();

let currentUserName: string | undefined;
export function setCurrentUserName(name: string | null | undefined): void {
  currentUserName = name?.trim() || undefined;
}

const MAX_CACHED_SESSIONS = 20;

const _accessOrder: string[] = [];

function _touchSession(sessionId: string): void {
  if (_accessOrder.length > 0 && _accessOrder[_accessOrder.length - 1] === sessionId) return;
  const idx = _accessOrder.indexOf(sessionId);
  if (idx !== -1) _accessOrder.splice(idx, 1);
  _accessOrder.push(sessionId);
}

const _lastInboundEventAt = new Map<string, number>();
const rendererClearBoundaryBySession = new Map<string, number>();
const rendererClearGenerationBySession = new Map<string, number>();

interface LocalHistoryClear {
  pending: boolean;
  boundary: number;
  deferredPatch?: string;
  received: Set<string>;
  finishedTaskKeys?: Map<string, number>;
  finishedPiRuns?: Set<string>;
  taskSnapshot?: 'queued' | 'read';
  owner: DataOwnerGeneration;
}

const localHistoryClears = new Map<string, LocalHistoryClear>();

function currentLocalHistoryClear(sessionId: string): LocalHistoryClear | undefined {
  const clear = localHistoryClears.get(sessionId);
  return clear && isDataOwnerGenerationCurrent(clear.owner) && !getStickySessionDeviceId(sessionId)
    ? clear : undefined;
}

const MAX_CLEARED_TASK_KEYS = 512;

let clearedTaskFinishSequence = 0;

function rememberFinishedTask(keys: Map<string, number>, key: string, sequence = ++clearedTaskFinishSequence): void {
  keys.delete(key);
  keys.set(key, sequence);
  if (keys.size > MAX_CLEARED_TASK_KEYS) keys.delete(keys.keys().next().value!);
}

function piRunKey(taskKey: string, startedAt: string): string {
  return JSON.stringify([taskKey, Date.parse(startedAt)]);
}

function rememberFinishedPiRun(clear: LocalHistoryClear, key: string, startedAt: string): void {
  const runs = clear.finishedPiRuns ??= new Set();
  const runKey = piRunKey(key, startedAt);
  runs.delete(runKey);
  runs.add(runKey);
  if (runs.size > MAX_CLEARED_TASK_KEYS) runs.delete(runs.values().next().value!);
}

function appliedClearBoundary(sessionId: string): number | undefined {
  const clear = currentLocalHistoryClear(sessionId);
  return clear && !clear.pending ? clear.boundary : undefined;
}

function dropEndedClearedTasks(sessionId: string, state: SessionChatState): SessionChatState {
  const clear = currentLocalHistoryClear(sessionId);
  if (!clear || clear.pending || !state.taskUpdates?.size) return state;
  const kept = [...state.taskUpdates].filter(([key, task]) => {
    if (task.status === 'running' || Date.parse(task.createdAt ?? '') > clear.boundary) return true;
    clear.finishedTaskKeys ??= new Map();
    rememberFinishedTask(clear.finishedTaskKeys, key);
    if (task.runStartedAt) rememberFinishedPiRun(clear, key, task.runStartedAt);
    return false;
  });
  return kept.length === state.taskUpdates.size ? state : { ...state, taskUpdates: new Map(kept) };
}

function visibleHistoryRows(sessionId: string, rows: Message[]): Message[] {
  const clear = currentLocalHistoryClear(sessionId);
  if (!clear) return rows;
  return rows.filter(row => Date.parse(row.createdAt) > clear.boundary);
}

function applyLocalHistoryClearPatch(sessionId: string, clearedAt: string): void {
  const boundary = normalizeAgentInputClearBoundaryMs(clearedAt);
  if (typeof boundary !== 'number' || !sessions.has(sessionId) || getStickySessionDeviceId(sessionId)) return;
  const current = currentLocalHistoryClear(sessionId);
  if (current?.pending) {
    if (!current.deferredPatch || boundary > Date.parse(current.deferredPatch)) current.deferredPatch = clearedAt;
    return;
  }
  if (current && boundary <= current.boundary) return;

  const afterClear = (row: { createdAt?: string }) => Date.parse(row.createdAt ?? '') > boundary;
  localHistoryClears.set(sessionId, {
    pending: false, boundary, owner: getDataOwnerGeneration(), received: new Set(),
    finishedTaskKeys: current?.finishedTaskKeys,
    finishedPiRuns: current?.finishedPiRuns,
    taskSnapshot: current?.taskSnapshot === 'queued' && backgroundTaskReconcileTimers.has(sessionId) ? 'queued' : undefined,
  });
  noteRendererClearBoundary(sessionId, clearedAt);
  const cards = windowSystemCards.get(sessionId);
  if (cards) {
    for (const [id, card] of cards) if (!afterClear(card)) cards.delete(id);
    if (!cards.size) windowSystemCards.delete(sessionId);
  }
  invalidateMessageHistoryWindow(sessionId);
  _historyFetchToken.delete(sessionId);
  _historyFetchInFlight.delete(sessionId);
  const view = getRemoteHistoryView(sessionId);
  setState(sessionId, state => ({
    ...state,
    messages: state.messages.filter(afterClear),
    taskUpdates: new Map(state.taskUpdates),
    historyWindowIslands: EMPTY_WINDOW_ISLANDS,
    isLoadingMore: false,
    hasMoreMessages: false,
    oldestMessageId: null,
    historyLoaded: !!view && state.historyLoaded,
  }));
  if (!view && _activeViewSessions.has(sessionId)) ensureInitialMessages(sessionId);
}

type RemoteInputClearBoundary = number | null | undefined;

function observedRemoteInputClearBoundary(sessionId: string): RemoteInputClearBoundary {
  const entry = remoteInputClearBoundaryBySession.get(sessionId);
  if (!entry || !isDataOwnerGenerationCurrent(entry.dataOwner) ||
      entry.deviceId !== getStickySessionDeviceId(sessionId)) return undefined;
  return entry.boundary;
}

function observeRemoteInputClearBoundary(
  sessionId: string,
  rawBoundary: unknown,
  opts: { acknowledgePendingFence?: boolean; authoritativeProjection?: boolean } = {},
): RemoteInputClearBoundary {
  const normalized = normalizeAgentInputClearBoundaryMs(rawBoundary);
  const previous = observedRemoteInputClearBoundary(sessionId);
  if (normalized === undefined) return previous;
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
  const expiredAck = expiredUncertainRemoteClearAcks.get(sessionId);
  const expiredAckIsCurrent = Boolean(
    expiredAck && isExpiredUncertainRemoteClearAckCurrent(sessionId, expiredAck),
  );
  if (expiredAck && !expiredAckIsCurrent) {
    expiredUncertainRemoteClearAcks.delete(sessionId);
  }
  const acknowledgesExpiredUncertainClear = Boolean(
    !acknowledgesPendingFence &&
    expiredAckIsCurrent &&
    typeof normalized === 'number' &&
    (expiredAck!.clearBoundaryBeforeRequest === undefined ||
      expiredAck!.clearBoundaryBeforeRequest === null ||
      (typeof expiredAck!.clearBoundaryBeforeRequest === 'number' &&
        normalized > expiredAck!.clearBoundaryBeforeRequest)),
  );
  const confirmsExpiredUncertainClearNotApplied = Boolean(
    opts.authoritativeProjection === true &&
    expiredAckIsCurrent &&
    !acknowledgesExpiredUncertainClear &&
    (expiredAck!.clearBoundaryBeforeRequest === undefined ||
    expiredAck!.clearBoundaryBeforeRequest === null
      ? normalized === null
      : normalized === expiredAck!.clearBoundaryBeforeRequest),
  );
  const acknowledgesOwnClear = acknowledgesPendingFence || acknowledgesExpiredUncertainClear;
  const advanced = previous !== undefined && typeof normalized === 'number' &&
    (previous === null || normalized > previous);
  if (previous === undefined || advanced) {
    remoteInputClearBoundaryBySession.set(sessionId, {
      deviceId: getStickySessionDeviceId(sessionId),
      dataOwner: getDataOwnerGeneration(),
      boundary: normalized,
    });
  }
  if (previous === undefined) {
    if (typeof normalized === 'number' && !acknowledgesOwnClear && !pendingFenceIsCurrent) {
      cancelRemoteOptimisticSendsForRemoteClear(sessionId, normalized, {
        historicalHydration: true,
      });
    }
  }

  if (typeof normalized === 'number') {
    const rendererBoundary = rendererClearBoundaryBySession.get(sessionId);
    if (rendererBoundary === undefined || normalized > rendererBoundary) {
      rendererClearBoundaryBySession.set(sessionId, normalized);
    }
  }

  if (acknowledgesPendingFence) {
    clearRemoteClearFence(sessionId, { pump: false });
  } else if (acknowledgesExpiredUncertainClear) {
    expiredUncertainRemoteClearAcks.delete(sessionId);
    if (typeof normalized === 'number') {
      for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
        if (
          !record.accepted &&
          record.deviceId === expiredAck!.deviceId &&
          record.dataOwner === expiredAck!.dataOwner &&
          record.clearGeneration === expiredAck!.clearGeneration
        ) {
          record.expectedClearBoundaryMs = normalized;
          record.clearBoundaryProbeCompleted = true;
          record.forceClearBoundaryProbe = false;
        }
      }
      const cards = windowSystemCards.get(sessionId);
      if (cards) {
        for (const [cardId, card] of cards) {
          const createdAtMs = Date.parse(card.createdAt ?? '');
          if (Number.isFinite(createdAtMs) && createdAtMs <= normalized) {
            cards.delete(cardId);
          }
        }
        if (cards.size === 0) windowSystemCards.delete(sessionId);
      }
      if (sessions.has(sessionId)) {
        setState(sessionId, (s) => {
          const filtered = s.messages.filter((message) => {
            if (message.isPendingPersist) return true;
            const createdAtMs = Date.parse(message.createdAt ?? '');
            return !Number.isFinite(createdAtMs) || createdAtMs > normalized;
          });
          return filtered.length === s.messages.length ? s : { ...s, messages: filtered };
        });
      }
    }
  } else if (confirmsExpiredUncertainClearNotApplied) {
    expiredUncertainRemoteClearAcks.delete(sessionId);
  }

  if (advanced && typeof normalized === 'number' && !acknowledgesOwnClear) {
    remoteInputProjectionProbeStateBySession.delete(sessionId);
    remoteInputProjectionRequests.delete(sessionId);
    bumpRendererClearGeneration(sessionId);
    cancelRemoteOptimisticSendsForRemoteClear(sessionId, normalized);
  }
  return observedRemoteInputClearBoundary(sessionId);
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
  const known = observedRemoteInputClearBoundary(sessionId);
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

function setTimeoutRecoveryState(sessionId: string, next: 'ready' | 'stopped' | 'released'): void {
  let pauseChanged = false;
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (!record.timeoutRecovery) continue;
    pauseChanged ||= (record.timeoutRecovery === 'stopped') !== (next === 'stopped');
    record.timeoutRecovery = next;
    if (next !== 'stopped') record.stopOnArrival = undefined;
  }
  if (!pauseChanged) return;
  lightSnapshotCache.delete(sessionId);
  shellLightSnapshotCache.delete(sessionId);
  emitStateNotifications(sessionId);
  emitLightStateNotifications(sessionId);
  markStatusSnapshotDirty();
  globalListeners.forEach(listener => listener());
}

function markTimeoutRecovery(sessionId: string, deviceId: string, skipSaving = false): void {
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (skipSaving && record.outboxPersistence) continue;
    if (!record.accepted && !record.needsDeliveryProof && record.deviceId === deviceId && !record.clearBoundaryProbeCompleted) {
      record.timeoutRecovery ??= 'ready';
    }
  }
}

function withTimeoutRecoveryPause(sessionId: string, state: SessionChatState): SessionChatState {
  if (state.queuePaused) return state;
  const records = remoteOptimisticSendRecords(sessionId);
  return records && state.pendingQueue.some(item => records.get(item.clientId)?.timeoutRecovery === 'stopped')
    ? { ...state, queuePaused: true }
    : state;
}

function markInterruptedInputQueries(deviceId?: string): void {
  for (const request of remoteInputProjectionRequests.values()) {
    if (!deviceId || request.deviceId === deviceId) request.interrupted = true;
  }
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
  const request = remoteInputProjectionRequests.get(sessionId);
  if (request?.interrupted && request.epoch === _inputProjectionEpoch.get(sessionId)
    && !isRemoteOutboxTransportDown(deviceId) && remotePresenceOnlineByDevice.get(deviceId) !== false
    && /\b(?:DEVICE_LINK_TIMEOUT|(?:DEVICE_LINK_)?INVOKE_TIMEOUT|REQUEST_TIMEOUT)\b/.test(formatRemoteError(error))) {
    markTimeoutRecovery(sessionId, deviceId);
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
  const observed = observedRemoteInputClearBoundary(sessionId);
  if (observed !== undefined) return observed;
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
    if (session.deviceLinkDeviceId !== remoteProjectsStore.getSessionDeviceId(session.id)) continue;
    observeRemoteInputClearBoundary(session.id, session.clearedAt);
  }
}

function _markInboundEvent(sessionId: string): void {
  _lastInboundEventAt.set(sessionId, Date.now());
}

function isRemoteHeavyInboundChannel(channel: string): boolean {
  return REMOTE_HEAVY_INBOUND_CHANNELS.has(channel);
}

function getLastInboundEventAt(sessionId: string): number | undefined {
  return _lastInboundEventAt.get(sessionId);
}

function bumpRendererClearGeneration(sessionId: string): void {
  _disposedLiveErrorIntents.delete(sessionId);
  forgetSteerImageNames(sessionId);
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

function _purgeSession(
  sessionId: string,
  opts?: { keepPersistedOutbox?: boolean; remoteSession?: boolean; keepWindowCards?: boolean },
): void {
  if (!opts?.keepWindowCards) {
    windowSystemCards.delete(sessionId);
    clearUserMessageEditDrafts(sessionId);
    discardQueueComposerEditSession(sessionId, { ignoreSaving: true, releaseLock: true });
  }
  localHistoryClears.delete(sessionId);
  discardPendingTextDelta(sessionId);
  discardDeferredStateWork(sessionId);
  clearIssueConfirmDraftsForSession(sessionId);
  invalidateBackgroundTaskReconcile(sessionId);
  cancelBackgroundTaskReconcile(sessionId);
  backgroundTaskStaleRetrySessions.delete(sessionId);
  lastPrewarmRequest.delete(sessionId);
  if (lastPrewarmedSessionId === sessionId) lastPrewarmedSessionId = null;
  releaseRemoteHistoryView(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  invalidateInputProjectionRequests(sessionId);
  bumpRendererClearGeneration(sessionId);
  cancelRemoteOptimisticSendsForSessionPurge(sessionId, {
    keepPersisted: opts?.keepPersistedOutbox,
    remoteSession: opts?.remoteSession,
  });
  clearWakeBridgeReconcileTimer(sessionId);
  cancelRemoteMessageRepair(sessionId);
  sessions.delete(sessionId);
  syncPendingIssueConfirmSession(sessionId, false);
  syncAskUserDraftAttachmentUrls();
  _locallyEngagedSessions.delete(sessionId);
  localSentUserMessageIds.delete(sessionId);
  sentMessagePlanModeBySession.delete(sessionId);
  steerPlanModeIntentsBySession.delete(sessionId);
  pendingLocalRetryIntents.delete(sessionId);
  _stopTransitions.delete(sessionId);
  markStatusSnapshotDirty();
  listeners.delete(sessionId);
  lightListeners.delete(sessionId);
  lightSnapshotCache.delete(sessionId);
  shellLightSnapshotCache.delete(sessionId);
  liveTelemetrySnapshotCache.delete(sessionId);
  titleUpdateCallbacks.delete(sessionId);
  _historyFetchInFlight.delete(sessionId);
  _historyFetchToken.delete(sessionId);
  _activeInteractionReconcile.delete(sessionId);
  _lastAppliedInteractionReconcileEpoch.delete(sessionId);
  _historyLoadOrigin.delete(sessionId);
  _cacheHydrateStarted.delete(sessionId);
  _cacheHydrateSuppressed.delete(sessionId);
  _viewedSessions.delete(sessionId);
  _lastViewedAt.delete(sessionId);
  _lastInboundEventAt.delete(sessionId);
  _pendingErrorClearOnLeave.delete(sessionId);
  _activeErrorReads.delete(sessionId);
  _deferredTurnErrorPersist.delete(sessionId);
  _liveErrorEpoch.delete(sessionId);
  _staleDeferredErrorPersistIds.delete(sessionId);
  lastLiveTurnStatusSeq.delete(sessionId);
  const i = _accessOrder.indexOf(sessionId);
  if (i !== -1) _accessOrder.splice(i, 1);
}

function _evictLruIfNeeded(protectSessionId?: string): void {
  while (sessions.size > MAX_CACHED_SESSIONS) {
    const candidate = _accessOrder.find((id) => {
      if (id === protectSessionId) return false;
      const s = sessions.get(id);
      return (
        s &&
        !_isSessionBusy(id, s) &&
        !_activeViewSessions.has(id) &&
        !getQueueComposerEdit(id)
      );
    });
    if (!candidate) break;
    _purgeSession(candidate, { keepPersistedOutbox: true, keepWindowCards: true });
  }
}

const TRIM_THRESHOLD = 300;
const TRIM_TARGET = 200;

function _isSessionBusy(sessionId: string, s: SessionChatState): boolean {
  return !!(
    s.isStreaming ||
    s.agentStatus.isRunning ||
    remoteOptimisticSends.has(sessionId) ||
    [...remoteOptimisticMaterializationRecoveries.values()].some(
      (recovery) =>
        recovery.sessionId === sessionId &&
        isRemoteOptimisticMaterializationRecoveryActive(recovery),
    ) ||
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

function messageIndexByClientId(
  messages: readonly { clientId: string }[],
  clientId: string,
): number {
  return messages.findIndex((message) => message.clientId === clientId);
}

function oldestMessageOfMainContiguousRun(
  messages: ChatMessage[],
  islands: readonly LoadedWindowIsland[],
): ChatMessage | null {
  return messages[mainContiguousRunStartIndex(messages, islands)] ?? null;
}

function historyPageBoundaryTime(state: SessionChatState): string | undefined {
  const cursor = state.oldestMessageId;
  const boundary = cursor ? state.messages.find(row => messageMatchesHistoryCursor(row, cursor))
    : oldestMessageOfMainContiguousRun(state.messages, state.historyWindowIslands);
  return boundary?.createdAt;
}

function absorbIslandsCrossedByPaging(
  islands: readonly LoadedWindowIsland[],
  messages: ChatMessage[],
  newOldestBoundaryId: string | null,
): readonly LoadedWindowIsland[] {
  if (islands.length === 0 || !newOldestBoundaryId) return islands;
  const boundaryIdx = messages.findIndex((message) =>
    messageMatchesHistoryCursor(message, newOldestBoundaryId),
  );
  if (boundaryIdx < 0) return islands;
  const next: LoadedWindowIsland[] = [];
  for (const island of islands) {
    const oldestIdx = messageIndexByClientId(messages, island.oldestClientId);
    const newestIdx = messageIndexByClientId(messages, island.newestClientId);
    if (oldestIdx >= boundaryIdx) continue;
    if (newestIdx >= boundaryIdx) {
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

function updateIslandsAfterAroundMerge(
  islands: readonly LoadedWindowIsland[],
  prevMessages: ChatMessage[],
  messages: ChatMessage[],
  aroundRows: readonly Message[],
): readonly LoadedWindowIsland[] {
  if (aroundRows.length === 0) return islands;
  let blockStart = -1;
  let blockEnd = -1;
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
  if (touchesPrevMainRun) return islands;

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
  next.sort(
    (a, b) =>
      messageIndexByClientId(messages, a.oldestClientId) -
      messageIndexByClientId(messages, b.oldestClientId),
  );
  return next;
}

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

function conservativeIslandsFor(messages: ChatMessage[]): readonly LoadedWindowIsland[] {
  const newest = messages[messages.length - 1];
  if (!newest) return EMPTY_WINDOW_ISLANDS;
  return [{ oldestClientId: newest.clientId, newestClientId: newest.clientId }];
}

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

const WARM_READING_WINDOWS = 2;
const WARM_READING_MAX_MESSAGES = 1000;
const WARM_READING_MAX_CHARACTERS = 32 * 1024 * 1024;

function _trimMessagesIfNeeded(): void {
  const retained = new Set<string>();
  let characters = 0;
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
    const size = state.messages.reduce((sum, message) => sum + _messageCharacters(message), 0);
    if (characters + size > WARM_READING_MAX_CHARACTERS) continue;
    characters += size;
    retained.add(id);
  }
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

function compactToolInputForMemory(input: unknown, toolName: string, acp?: AcpToolPresentation): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  const slim: Record<string, unknown> = acp ? compactAcpToolInput(toolName, input, acp) : {};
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
        ? structuredClone(obj.command.slice(0, LONG_TURN_COMPACT_COMMAND_PREVIEW_CHARS))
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

function _compactLongTurnToolPayloads(
  sessionId: string,
  maxCompactEnd?: number,
  minCompactStart = 0,
): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  const recentLimit = state.messages.length - LONG_TURN_RECENT_WINDOW;
  const startIdx = Math.max(0, minCompactStart);
  const compactableEnd =
    maxCompactEnd === undefined ? recentLimit : Math.min(recentLimit, maxCompactEnd);
  if (compactableEnd <= startIdx) return;
  if (state.messages.length <= TRIM_THRESHOLD) {
    let prefixCharacters = 0;
    for (let i = startIdx; i < compactableEnd; i += 1) {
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
  for (let i = startIdx; i < compactableEnd; i += 1) {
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
        content: structuredClone(row.content.slice(0, LONG_TURN_COMPACT_RESULT_PREFIX_CHARS)),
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
        const scroll = readSessionScroll(sessionScrollKey(sessionId, getStickySessionDeviceId(sessionId)));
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
  const floors: number[] = [];
  if (_activeViewSessions.has(sessionId)) {
    const activeViewCount = _activeViewSessions.get(sessionId) ?? 0;
    const scroll = readSessionScroll(sessionScrollKey(sessionId, getStickySessionDeviceId(sessionId)));
    const floorIds = scroll?.renderFloorsByView
      ? Object.values(scroll.renderFloorsByView)
      : scroll?.windowFloorClientId
        ? [scroll.windowFloorClientId]
        : [];
    const floorIdxs = floorIds
      .map((id) => messageIndexByClientId(state.messages, id))
      .filter((idx) => idx >= 0);
    if (floorIdxs.length === 0) {
      if (_isSessionBusy(sessionId, state)) _compactLongTurnToolPayloads(sessionId);
      return;
    }
    const deepestFloorIdx = Math.min(...floorIdxs);
    const allViewsReported = floorIds.length >= activeViewCount && floorIdxs.length === floorIds.length;
    let deepReadingProtected: { deepestFloorIdx: number } | null = null;
    if (
      scroll?.isNearBottom === false &&
      state.messages.length - deepestFloorIdx > WARM_READING_MAX_MESSAGES
    ) {
      if (allViewsReported) {
        deepReadingProtected = { deepestFloorIdx };
      }
      if (
        !allViewsReported ||
        deepestFloorIdx <= WARM_READING_MAX_MESSAGES ||
        !_rowsAreReloadable(sessionId, { allowUnopenedRemote: true })
      ) {
        if (allViewsReported && deepestFloorIdx > 0) {
          _compactLongTurnToolPayloads(sessionId, deepestFloorIdx, 0);
        }
        return;
      }
      floors.push(deepestFloorIdx - WARM_READING_MAX_MESSAGES);
    } else {
      floors.push(...floorIdxs);
    }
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
        if (deepReadingProtected) {
          if (deepReadingProtected.deepestFloorIdx > 0) {
            _compactLongTurnToolPayloads(sessionId, deepReadingProtected.deepestFloorIdx, 0);
          }
        } else {
          _compactLongTurnToolPayloads(sessionId);
        }
        return;
      }
      floors.push(turnStart);
    }
    const start = Math.min(
      state.messages.length - TRIM_TARGET,
      ...floors,
    );
    if (deepReadingProtected && deepReadingProtected.deepestFloorIdx > Math.max(0, start)) {
      _compactLongTurnToolPayloads(
        sessionId,
        deepReadingProtected.deepestFloorIdx,
        Math.max(0, start),
      );
    }
    if (start <= 0) {
      if (!deepReadingProtected) _compactLongTurnToolPayloads(sessionId);
      return;
    }
  } else {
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
  }

  bumpMessagesEpoch(sessionId);
  setState(sessionId, (s) => {
    if (s.messages.length <= TRIM_THRESHOLD) {
      return s.isLoadingMore ? { ...s, isLoadingMore: false } : s;
    }
    const windowStart = Math.min(
      s.messages.length - TRIM_TARGET,
      ...floors,
    );
    const retained = windowStart > 0 ? s.messages.slice(windowStart) : s.messages;
    const keepGapCursor =
      s.historyWindowIslands.length > 0 &&
      retainedWindowKeepsGapCursor(retained, s.oldestMessageId);
    return {
      ...s,
      messages: retained,
      hasMoreMessages: true,
      oldestMessageId: keepGapCursor ? s.oldestMessageId : null,
      isLoadingMore: false,
      historyWindowIslands: pruneIslandsForTrimmedWindow(s.historyWindowIslands, retained),
    };
  });
}

const SOFT_EVICTION_DEFAULT_BUDGET = { messages: 4000, characters: 32 * 1024 * 1024 };
let softEvictionBudget = SOFT_EVICTION_DEFAULT_BUDGET;
const SOFT_EVICTION_CHECK_INTERVAL_MS = 30_000;
const REMOTE_TASK_SELF_HEAL_IDLE_MS = 5 * 60_000;

const _lastViewedAt = new Map<string, number>();
const _viewedSessions = new Set<string>();

export type HistoryReadSource = 'outline' | 'raw' | { readonly kind: 'retained' };

function captureRawHistoryConfirmation(sessionId: string) {
  const atStart = sessions.get(sessionId)?.historyReadSource;
  const inView = !isRemoteSession(sessionId) || _activeViewSessions.has(sessionId);
  return (current: HistoryReadSource | undefined): HistoryReadSource => {
    if (typeof current === 'object') return inView && current === atStart ? 'raw' : current;
    return inView ? 'raw' : { kind: 'retained' };
  };
}
let _softEvictionTimerHandle: ReturnType<typeof setInterval> | null = null;

const _locallyEngagedSessions = new Set<string>();

const _activeViewSessions = new Map<string, number>();

const _pendingErrorClearOnLeave = new Set<string>();
const _activeErrorReads = new Map<string, { isCurrent(): boolean; persisted: boolean }>();
const _deferredTurnErrorPersist = new Map<string, {
  epoch: number;
  promise: Promise<string | undefined>;
}>();
const _liveErrorEpoch = new Map<string, number>();
const _staleDeferredErrorPersistIds = new Map<string, Set<string>>();
interface DisposedLiveErrorIntent {
  text: string;
  queueIds: Set<string>;
}
const _disposedLiveErrorIntents = new Map<string, DisposedLiveErrorIntent>();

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
  const pausedForClear = currentLocalHistoryClear(sessionId)?.pending;
  const resumingHistory = view && !view.isActive() && !pausedForClear;
  if (!pausedForClear) view?.setActive(true);
  _viewedSessions.add(sessionId);
  _activeViewSessions.set(sessionId, (_activeViewSessions.get(sessionId) ?? 0) + 1);
  _lastViewedAt.delete(sessionId);
  _ensureSoftEvictionTimer();
  const activeState = sessions.get(sessionId);
  if (activeState?.error && activeState.errorPersistId) {
    loadActivePersistedErrorRow(sessionId, activeState.errorPersistId);
  }
  if (resumingHistory) {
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

function hostErrorReceiptRequired(sessionId: string): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostClientMode === true && !isRemoteSessionSticky(sessionId);
}

function markStaleDeferredErrorPersistId(sessionId: string, persistId: string | null | undefined): void {
  if (!persistId) return;
  const stale = _staleDeferredErrorPersistIds.get(sessionId) ?? new Set();
  stale.add(persistId);
  _staleDeferredErrorPersistIds.set(sessionId, stale);
}

function persistTurnErrorDeferredTracked(
  sessionId: string,
  errData: Record<string, unknown> | null,
  agentMeta: AgentMeta | null = null,
): void {
  const hostReceipt = hostErrorReceiptRequired(sessionId);
  const instance = errData?.errorInstanceId;
  const state = sessions.get(sessionId);
  const matchesRequestedError = !hostReceipt || (typeof instance === 'string' && instance.length > 0 &&
    state?.errorInstanceId === instance);
  const dataOwner = getDataOwnerGeneration();
  const incarnation = sessionIncarnations.get(sessionId);
  const epoch = _liveErrorEpoch.get(sessionId) ?? 0;
  const pending: Promise<string | undefined> = makerApiFor(sessionId)
    .input.persistTurnErrorDeferred(sessionId, errData, agentMeta)
    .then((persistId) => {
      const scopeCurrent = !hostReceipt || (isDataOwnerGenerationCurrent(dataOwner) &&
        sessions.has(sessionId) && sessionIncarnations.get(sessionId) === incarnation);
      const id = scopeCurrent && matchesRequestedError && typeof persistId === 'string' && persistId ? persistId : undefined;
      if (id && (!hostReceipt || sessions.get(sessionId)?.errorInstanceId === instance)) {
        if ((_liveErrorEpoch.get(sessionId) ?? 0) !== epoch) {
          markStaleDeferredErrorPersistId(sessionId, id);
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

function applyErrorPersistedDirtySignal(sessionId: string, persistId?: string, instance?: unknown): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  if (hostErrorReceiptRequired(sessionId)) {
    if (state.errorInstanceId && instance === state.errorInstanceId && persistId) bindLiveErrorPersistId(sessionId, persistId);
    else if (state.historyLoaded) setState(sessionId, s => ({ ...s, historyLoaded: false }));
    return;
  }
  const staleIds = _staleDeferredErrorPersistIds.get(sessionId);
  const isStale = Boolean(persistId && staleIds?.has(persistId));
  if (
    persistId &&
    !state.errorPersistId &&
    state.error &&
    !_deferredTurnErrorPersist.has(sessionId) &&
    !isStale &&
    !disposedIntentCoversLiveError(sessionId, state)
  ) {
    bindLiveErrorPersistId(sessionId, persistId);
  }
  const latest = sessions.get(sessionId) ?? state;
  if (persistId && latest.errorPersistId !== persistId) {
    if (!_activeViewSessions.has(sessionId) && latest.historyLoaded) {
      setState(sessionId, (s) => (s.historyLoaded ? { ...s, historyLoaded: false } : s));
    }
    if (!isStale) {
      claimDisposedLiveErrorRow(sessionId, persistId);
    }
    if (isStale && staleIds) {
      staleIds.delete(persistId);
      if (staleIds.size === 0) _staleDeferredErrorPersistIds.delete(sessionId);
    }
    return;
  }
  if (_activeViewSessions.has(sessionId)) {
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

function loadActivePersistedErrorRow(sessionId: string, persistId: string, persisted = false): void {
  const state = sessions.get(sessionId);
  if (!state || state.remoteHostId || getStickySessionDeviceId(sessionId) || !state.error) return;
  if (state.errorPersistId !== persistId) {
    const pending = _deferredTurnErrorPersist.get(sessionId);
    if (pending && !state.errorPersistId) {
      void pending.promise.then(id => {
        if (id === persistId) loadActivePersistedErrorRow(sessionId, persistId, persisted);
      });
    }
    return;
  }
  if (state.liveErrorPersistedRow?.clientId === persistId) return;
  if (!_activeViewSessions.has(sessionId)) {
    setState(sessionId, s => s.errorPersistId === persistId
      && s.liveErrorPersistedRow?.clientId !== persistId && !s.liveErrorPersistedRowPending
      ? { ...s, liveErrorPersistedRowPending: true } : s);
    return;
  }
  const pending = _activeErrorReads.get(sessionId);
  if (pending?.isCurrent()) {
    pending.persisted ||= persisted;
    return;
  }
  const owner = getDataOwnerGeneration();
  const incarnation = sessionIncarnations.get(sessionId);
  const epoch = _liveErrorEpoch.get(sessionId) ?? 0;
  const isCurrent = () => {
    const current = sessions.get(sessionId);
    return isDataOwnerGenerationCurrent(owner) && sessionIncarnations.get(sessionId) === incarnation
      && (_liveErrorEpoch.get(sessionId) ?? 0) === epoch && _activeViewSessions.has(sessionId)
      && current?.agentKind === state.agentKind && !current.remoteHostId && !getStickySessionDeviceId(sessionId)
      && !!current.error && current.errorPersistId === persistId;
  };
  const read = { isCurrent, persisted };
  _activeErrorReads.set(sessionId, read);
  setState(sessionId, s => s.errorPersistId === persistId
    && s.liveErrorPersistedRow?.clientId !== persistId && !s.liveErrorPersistedRowPending
    ? { ...s, liveErrorPersistedRowPending: true } : s);
  void messageService.aroundClientId(sessionId, persistId, { radius: 0 }).then(rows => {
    if (_activeErrorReads.get(sessionId) !== read || !isCurrent()) return;
    const row = rows.find(item => item.sessionId === sessionId && item.clientId === persistId && item.role === 'error');
    const mapped = row ? mapServerMessages([row])[0] : undefined;
    setState(sessionId, s => {
      if (s.errorPersistId !== persistId) return s;
      if (!mapped || mapped.role !== 'error') return s;
      return { ...s, liveErrorPersistedRow: mapped, liveErrorPersistedRowPending: false };
    });
  }).catch((err: unknown) => log.warn('read active persisted error row failed:', err)).finally(() => {
    if (_activeErrorReads.get(sessionId) !== read) return;
    _activeErrorReads.delete(sessionId);
    if (!persisted && read.persisted && isCurrent()) loadActivePersistedErrorRow(sessionId, persistId, true);
  });
}

function leaveView(sessionId: string): void {
  const count = _activeViewSessions.get(sessionId);
  if (!count) return;
  if (count > 1) {
    _activeViewSessions.set(sessionId, count - 1);
    return;
  }
  _activeViewSessions.delete(sessionId);
  _activeErrorReads.delete(sessionId);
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
      hiddenFailure: undefined,
      ...(s.historyLoaded ? { historyLoaded: false } : {}),
      ...(s.error
        ? { error: null, usageLimitRecovery: null, errorRetryText: null, errorPersistId: null }
        : {}),
    }));
  }
  _trimMessagesIfNeeded();
  _softEvictIdleSessions();
}

const UNOPENED_SESSION_MESSAGE_CAP = 10;
const UNOPENED_SESSION_CHARACTER_BUDGET = 128 * 1024;

const _visibleSurfaceSessions = new Set<string>();

function pinVisibleSurfaceSession(sessionId: string): () => void {
  _visibleSurfaceSessions.add(sessionId);
  return () => {
    _visibleSurfaceSessions.delete(sessionId);
  };
}

function _isBackgroundOnlySession(sessionId: string): boolean {
  if (_activeViewSessions.has(sessionId)) return false;
  if (_viewedSessions.has(sessionId)) return false;
  if (_visibleSurfaceSessions.has(sessionId)) return false;
  if (_locallyEngagedSessions.has(sessionId)) return false;
  return true;
}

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
  return opts?.allowUnopenedRemote === true && isRemoteDeviceOnline(deviceId);
}

function _capUnopenedSessionMessages(sessionId: string, state: SessionChatState): void {
  if (!_isBackgroundOnlySession(sessionId)) return;
  if (state.historyLoaded) return;
  if (state.messages.some((message) => message.isPendingPersist === true)) return;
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
    !state.messages.some((message) => message.isPendingPersist === true)
  );
}

function _needsRemoteTaskSelfHeal(sessionId: string, state: SessionChatState, now: number): boolean {
  if (state.pendingTaskWake === 0 && !hasRunningWakeTask(state)) return false;
  if (!isRemoteSessionSticky(sessionId) && !state.remoteHostId) return false;
  return now - (_lastViewedAt.get(sessionId) ?? now) >= REMOTE_TASK_SELF_HEAL_IDLE_MS;
}

const _messageCharacterEstimates = new WeakMap<ChatMessage, number>();
const durableToolRows = new WeakSet<ChatMessage>();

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
  for (const [sessionId, state] of [...sessions]) {
    _capUnopenedSessionMessages(sessionId, state);
  }
  for (const [sessionId, state] of sessions) {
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
    const cards = windowSystemCards.get(sessionId);
    let count = 0;
    let size = 0;
    for (const message of state.messages) {
      if (cards?.has(message.clientId)) continue;
      count++;
      size += _messageCharacters(message);
    }
    messageCount += count;
    characters += size;
    if (count === 0 || !_isSoftEvictionCandidate(sessionId, state)) continue;
    const candidate = {
      sessionId,
      lastViewed: _lastViewedAt.get(sessionId) ?? now,
      messages: count,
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
  releaseRemoteHistoryView(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  invalidateHistoryFetch(sessionId);
  _historyFetchInFlight.delete(sessionId);
  _historyFetchToken.delete(sessionId);
  _cacheHydrateStarted.delete(sessionId);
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

function transientBannerErrorPatch(message: string): Partial<SessionChatState> {
  return {
    error: message,
    usageLimitRecovery: null,
    errorSourceProviderId: undefined,
    errorReason: null,
    actionRequired: undefined,
    reconnectHandoff: undefined,
    toolLoop: null,
    outputLimit: null,
    recoverableError: null,
    hiddenFailure: undefined,
    projectedFailureId: undefined,
    errorRetryText: null,
    errorPersistId: null,
    errorInstanceId: undefined,
    hostErrorTailRecoveryId: undefined,
    usageLimitWait: null,
    networkRecoveryWait: null,
  };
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
  if (next.taskUpdates !== prev.taskUpdates) next = dropEndedClearedTasks(sessionId, next);
  if (next.hiddenFailure && !next.recoverableError) next = { ...next, hiddenFailure: undefined };
  if (next.errorCanContinue && (!next.error || (!opts.fromInputProjection
    && prev.hiddenFailure?.error !== next.error
    && (!prev.errorCanContinue || !prev.error
      || !liveErrorTextMatchesRow(next.error, prev.error, next.errorReason ?? undefined))))) {
    next = { ...next, errorCanContinue: false };
  }
  if (!next.error) {
    if (
      next.errorInstanceId !== undefined ||
      next.hostErrorTailRecoveryId !== undefined ||
      next.errorSourceProviderId !== undefined ||
      next.actionRequired !== undefined ||
      next.reconnectHandoff !== undefined ||
      next.toolLoop !== null ||
      next.outputLimit !== null ||
      next.errorPersistId !== null
    ) {
      next = {
        ...next,
        errorInstanceId: undefined,
        hostErrorTailRecoveryId: undefined,
        errorSourceProviderId: undefined,
        actionRequired: undefined,
        reconnectHandoff: undefined,
        toolLoop: null,
        outputLimit: null,
        errorPersistId: null,
      };
    }
    if (!next.recoverableError && (next.errorReason !== null || next.usageLimitRecovery !== null)) {
      next = {
        ...next,
        errorReason: null,
        usageLimitRecovery: null,
      };
    }
  }
  if (prev.error !== next.error || prev.errorInstanceId !== next.errorInstanceId) {
    if (next.error) next = { ...next, sharedTaskRecoveryAcknowledged: undefined };
    _liveErrorEpoch.set(sessionId, (_liveErrorEpoch.get(sessionId) ?? 0) + 1);
  }
  let disposedTailOnHistoryLoad: string | null = null;
  if ((prev.error !== next.error || prev.errorPersistId !== next.errorPersistId
    || prev.errorInstanceId !== next.errorInstanceId)
    && (next.liveErrorPersistedRow || next.liveErrorPersistedRowPending)) {
    next = { ...next, liveErrorPersistedRow: null, liveErrorPersistedRowPending: false };
  }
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
  syncPendingIssueConfirmSession(sessionId, next.pendingIssueConfirm != null);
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
  const lightStateChanged = !existing || didLightStateFieldsChange(prev, next);
  if (!lightStateChanged) {
    const cachedLight = lightSnapshotCache.get(sessionId);
    if (cachedLight && cachedLight.source === prev) cachedLight.source = next;
    const cachedShellLight = shellLightSnapshotCache.get(sessionId);
    if (cachedShellLight && cachedShellLight.source === prev) cachedShellLight.source = next;
    const cachedTelemetry = liveTelemetrySnapshotCache.get(sessionId);
    if (cachedTelemetry && cachedTelemetry.source === prev) cachedTelemetry.source = next;
  }
  const globalStatusChanged = !existing || didGlobalStatusFieldsChange(prev, next);
  if (globalStatusChanged) {
    markStatusSnapshotDirty();
  }
  if (opts.deferNotification) {
    queueDeferredStateNotification(sessionId, globalStatusChanged, lightStateChanged);
    return;
  }
  pendingDeferredStateNotifications.delete(sessionId);
  const hadDeferredLightForSession = pendingDeferredLightSessions.delete(sessionId);
  const hadDeferredGlobalForSession = pendingDeferredGlobalSessions.delete(sessionId);
  if (!hasDeferredStateWork()) {
    clearDeferredStateNotificationTimer();
  }
  emitStateNotifications(sessionId);
  if (lightStateChanged || hadDeferredLightForSession) {
    emitLightStateNotifications(sessionId);
  }
  if (globalStatusChanged || hadDeferredGlobalForSession) {
    globalListeners.forEach((cb) => {
      cb();
    });
  }
}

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
  if (wakeBridgeReconcileTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    wakeBridgeReconcileTimers.delete(sessionId);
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
const CODEX_RECONNECT_PENDING_CLIENT_ID = '__codex_reconnect_pending__';

interface MessageArrayMeta {
  hasCodexReconnectCard: boolean;
  hasAutoResumeCard: boolean;
  sortedUnique: boolean;
  lastStreamingIndex: number;
  lastStreamingClientId: string | undefined;
}

const messageArrayMetaCache = new WeakMap<readonly ChatMessage[], MessageArrayMeta>();

function isAutoResumeSystemCard(message: ChatMessage): boolean {
  return (
    message.systemCardType === 'auto-resume' ||
    message.systemCardType === 'auto-resume-pending'
  );
}

function getMessageArrayMeta(messages: readonly ChatMessage[]): MessageArrayMeta {
  const cached = messageArrayMetaCache.get(messages);
  if (cached) return cached;
  let hasCodexReconnectCard = false;
  let hasAutoResumeCard = false;
  let lastStreamingIndex = -1;
  let lastStreamingClientId: string | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID) hasCodexReconnectCard = true;
    if (isAutoResumeSystemCard(m)) hasAutoResumeCard = true;
    if (m.isStreaming === true) {
      lastStreamingIndex = i;
      lastStreamingClientId = m.clientId;
    }
  }
  const meta: MessageArrayMeta = {
    hasCodexReconnectCard,
    hasAutoResumeCard,
    sortedUnique: messages.length <= 1,
    lastStreamingIndex,
    lastStreamingClientId,
  };
  messageArrayMetaCache.set(messages, meta);
  return meta;
}

function setMessageArrayMeta(
  messages: readonly ChatMessage[],
  meta: MessageArrayMeta,
): void {
  messageArrayMetaCache.set(messages, meta);
}

function hasCodexReconnectPendingCard(messages: readonly ChatMessage[]): boolean {
  if (messages.length === 0) return false;
  return getMessageArrayMeta(messages).hasCodexReconnectCard;
}

function appendMessage(messages: ChatMessage[], row: ChatMessage): ChatMessage[] {
  const prevMeta = messageArrayMetaCache.get(messages);
  const next = [...messages, row];
  if (prevMeta) {
    setMessageArrayMeta(next, {
      hasCodexReconnectCard:
        prevMeta.hasCodexReconnectCard || row.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
      hasAutoResumeCard: prevMeta.hasAutoResumeCard || isAutoResumeSystemCard(row),
      sortedUnique: false,
      lastStreamingIndex: row.isStreaming === true ? next.length - 1 : prevMeta.lastStreamingIndex,
      lastStreamingClientId:
        row.isStreaming === true ? row.clientId : prevMeta.lastStreamingClientId,
    });
  }
  return next;
}

function removeCodexReconnectPendingCard(messages: ChatMessage[]): ChatMessage[] {
  if (!hasCodexReconnectPendingCard(messages)) {
    return messages;
  }
  const prevMeta = messageArrayMetaCache.get(messages);
  const next = messages.filter((message) => message.clientId !== CODEX_RECONNECT_PENDING_CLIENT_ID);
  if (next.length === messages.length) {
    if (prevMeta) prevMeta.hasCodexReconnectCard = false;
    return messages;
  }
  setMessageArrayMeta(next, {
    hasCodexReconnectCard: false,
    hasAutoResumeCard: prevMeta ? prevMeta.hasAutoResumeCard : false,
    sortedUnique: false,
    lastStreamingIndex: -1,
    lastStreamingClientId: undefined,
  });
  return next;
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
    const next = messages.slice();
    next[existingIndex] = { ...existing, ...card, createdAt: existing.createdAt ?? card.createdAt };
    setMessageArrayMeta(next, {
      hasCodexReconnectCard: true,
      hasAutoResumeCard: true,
      sortedUnique: false,
      lastStreamingIndex: -1,
      lastStreamingClientId: undefined,
    });
    return next;
  }
  const next = collapseConsecutiveAutoResumeRows([...messages, card]);
  setMessageArrayMeta(next, {
    hasCodexReconnectCard: true,
    hasAutoResumeCard: true,
    sortedUnique: false,
    lastStreamingIndex: -1,
    lastStreamingClientId: undefined,
  });
  return next;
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
    !hasCodexReconnectPendingCard(messages)
  )
    return false;

  const block = messages.find((message) => message.clientId === data.blockId);
  if (data.stage === 'delta') {
    return block?.role === 'thinking' && block.isStreaming === true;
  }
  if (!block) return true;
  if (block.role !== 'thinking' || block.thinkingRedacted) return false;
  const newText = data.text.startsWith(block.content)
    ? data.text.slice(block.content.length)
    : data.text;
  return hasUserVisibleText(newText);
}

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

function hasRoutedRecoveryPendingCard(messages: ChatMessage[]): boolean {
  return messages.some(
    (item) =>
      item.clientId === AUTO_RESUME_PENDING_CLIENT_ID &&
      Boolean(item.systemCardData?.groupSwitchPending || readModelRecoveryAction(item.systemCardData?.recoveryAction)),
  );
}

function trackQueueSnapshot(remote: boolean): boolean {
  return remote || globalThis.window?.electronAPI?.hostClientMode === true;
}

function withoutSettledFailure(
  projection: AgentInputProjection,
  state: SessionChatState | undefined,
): AgentInputProjection {
  const failureId = projection.error ? projection.tailRecovery?.id : undefined;
  if (
    !failureId || failureId !== state?.projectedFailureId || !state.recoverableError
    || projection.turnInProgress !== true || hostErrorReceiptRequired(projection.sessionId)
    || projection.recovery?.kind === 'queue-head'
    || projection.autoResumePending || projection.credentialSwitchWait
    || projection.usageLimitWait || projection.networkRecoveryWait
  ) return projection;
  return {
    ...projection,
    error: null,
    errorReason: null,
    errorRetryText: null,
    errorCanContinue: false,
    toolLoop: null,
    outputLimit: null,
  };
}

function toHiddenFailure(projection: AgentInputProjection): HiddenFailure {
  const {
    error, errorReason, actionRequired, reconnectHandoff, toolLoop, outputLimit,
    errorRetryText, errorCanContinue, errorPersistId,
  } = projection;
  return {
    error, errorReason, actionRequired, reconnectHandoff, toolLoop, outputLimit,
    errorRetryText, errorCanContinue, errorPersistId,
  };
}

function restoreHiddenFailure(state: SessionChatState): SessionChatState {
  const failure = state.hiddenFailure;
  if (!failure?.error) return state;
  const reason = failure.errorReason || null;
  return {
    ...state,
    hiddenFailure: undefined,
    error: failure.error,
    usageLimitRecovery: extractUsageLimitRecoveryHint({ message: failure.error, ...(reason ? { reason } : {}) }),
    errorReason: reason,
    actionRequired: reason === ACP_ACTION_REQUIRED_REASON && failure.actionRequired
      ? readAcpActionRequiredDetails(failure.actionRequired) : undefined,
    reconnectHandoff: parseReconnectHandoff(reason, failure.reconnectHandoff),
    toolLoop: parseToolLoopErrorDetails(failure.toolLoop) ?? null,
    outputLimit: parseOutputLimitDetails(failure.outputLimit) ?? null,
    errorRetryText: reason === ACP_POLICY_REFUSAL_REASON ? null : failure.errorRetryText,
    errorCanContinue: reason === ACP_POLICY_REFUSAL_REASON ? false : failure.errorCanContinue === true,
    errorPersistId: failure.errorPersistId || null,
  };
}

function applyInputProjection(
  projection: AgentInputProjection,
  opts: { supersedeQueries?: boolean } = {},
): void {
  if (!projection.sessionId) return;
  const tracksHostErrorReceipt = hostErrorReceiptRequired(projection.sessionId);
  if (tracksHostErrorReceipt) {
    const current = sessions.get(projection.sessionId);
    const previous = current?.hostProjectionVersion;
    const next = projection.hostProjectionVersion;
    if (next && previous?.host === next.host && next.sequence <= previous.sequence) return;
    const hostRestarted = next && previous && next.host !== previous.host;
    const unversionedConflict = !next && current?.errorInstanceId && projection.error &&
      current.errorInstanceId !== projection.errorInstanceId;
    if (opts.supersedeQueries !== false && (hostRestarted || unversionedConflict)) {
      void requestInputProjection(projection.sessionId).catch(() => undefined);
      return;
    }
  }
  const snapshot = trackQueueSnapshot(isRemoteSessionSticky(projection.sessionId)) ? projection.queueSnapshot : undefined;
  const previous = sessions.get(projection.sessionId)?.remoteQueueSnapshot;
  if (snapshot && previous?.host === snapshot.host && previous.sequence >= snapshot.sequence) return;
  if (snapshot && previous && previous.host !== snapshot.host && opts.supersedeQueries !== false) {
    void requestInputProjection(projection.sessionId, undefined, { restartHost: snapshot.host }).catch(() => undefined);
    return;
  }
  const knownClearBoundary = observedRemoteInputClearBoundary(projection.sessionId);
  if (typeof knownClearBoundary === 'number') {
    const hasBoundary = Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs');
    const incomingBoundary = hasBoundary
      ? normalizeAgentInputClearBoundaryMs(projection.clearBoundaryMs)
      : undefined;
    if (
      hasBoundary &&
      (typeof incomingBoundary !== 'number' || incomingBoundary < knownClearBoundary)
    ) {
      return;
    }
  }
  if (Object.prototype.hasOwnProperty.call(projection, 'clearBoundaryMs')) {
    observeRemoteInputClearBoundary(projection.sessionId, projection.clearBoundaryMs, {
      authoritativeProjection: true,
    });
  }
  if (opts.supersedeQueries !== false) {
    supersedeInputProjectionRequests(projection.sessionId);
  }
  claimLocalRetryProductFromProjection(projection);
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
  const projectedFailureId = projection.error ? projection.tailRecovery?.id : undefined;
  const receivedProjection = projection;
  projection = withoutSettledFailure(projection, sessions.get(projection.sessionId));
  const hiddenFailure = projection === receivedProjection ? undefined : toHiddenFailure(receivedProjection);
  const continuationInFlightProjectionCapability: ContinuationInFlightProjectionCapability =
    Object.prototype.hasOwnProperty.call(projection, 'continuationTurnClientId')
      ? 'supported'
      : 'legacy';
  const projectedContinuationTurnClientId = projection.continuationTurnClientId ?? null;
  const remoteProjection = isRemoteSessionSticky(projection.sessionId);
  const optimisticRecords = remoteOptimisticSendRecords(projection.sessionId);
  const withdrawnIds = new Set(projection.withdrawnQueueClientIds);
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
    if (typeof queued.createOpts?.planMode === 'boolean') {
      rememberSentMessagePlanMode(projection.sessionId, queued.clientId, queued.createOpts.planMode);
    }
    markRemoteOptimisticSendAccepted(projection.sessionId, queued.clientId, queued);
    cancelRemoteOptimisticSettlingRetirement(projection.sessionId, queued.clientId);
  }
  const reconciledSteerModes = reconcileSteerPlanModesFromProjection(
    projection,
    projectedQueue,
    projectedIds,
  );
  if (
    projection.recovery?.kind === 'active-turn' &&
    typeof projection.recovery.item.createOpts?.planMode === 'boolean' &&
    !getSteerPlanModeIntent(projection.sessionId, projection.recovery.item.clientId)
      ?.confirmedSameTurnSteer
  ) {
    rememberSentMessagePlanMode(
      projection.sessionId,
      projection.recovery.item.clientId,
      projection.recovery.item.createOpts.planMode,
    );
  }
  if (optimisticRecords) {
    for (const record of optimisticRecords.values()) {
      const wasQueued = record.currentlyQueued;
      record.currentlyQueued = projectedIds.has(record.queued.clientId);
      if (wasQueued && !record.currentlyQueued) record.settlingAttempt = undefined;
      const id = record.queued.clientId;
      if (record.accepted && !record.currentlyQueued && snapshot?.dispatchClientId !== undefined
        && snapshot.dispatchClientId !== id && !projection.steeringQueueClientIds.includes(id)
        && !snapshot.pendingSteerClientIds?.includes(id)) {
        if (!record.absentFromHostQueue) record.settlingAttempt = undefined;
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
  const beforeProjection = sessions.get(projection.sessionId);
  const persistedMessageIds = new Set<string>();
  setState(projection.sessionId, (s) => {
    for (const message of s.messages) {
      if (message.isPendingPersist) continue;
      const record = optimisticRecords?.get(message.clientId);
      if (record?.needsDeliveryProof && !record.accepted) {
        if (!remoteProjection || message.role !== 'user' || !message.id || message.cacheHydrated
          || record.deviceId !== getStickySessionDeviceId(projection.sessionId)
          || !isRemoteOptimisticSendRegistered(projection.sessionId, record)) continue;
      }
      persistedMessageIds.add(message.clientId);
    }
    const authoritativeQueue = projectedQueue.filter(
      (item) => item.pendingBatchDispatch || !persistedMessageIds.has(item.clientId),
    );
    const authoritativeIds = new Set(authoritativeQueue.map((item) => item.clientId));
    const pendingQueue = [...authoritativeQueue];
    if (optimisticRecords) {
      const head = firstUnacceptedRemoteOptimisticSend(projection.sessionId);
      for (const record of optimisticRecords.values()) {
        const clientId = record.queued.clientId;
        if (record.outboxPersistence || record.accepted || authoritativeIds.has(clientId) || persistedMessageIds.has(clientId)) continue;
        const waiting = record.deliveryMode === 'queue' && head !== record;
        if (!waiting && !record.localDelivery && s.messages.some((message) => message.clientId === clientId)) continue;
        pendingQueue.push(remoteQueueEntry(record, waiting));
      }
    }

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
    const vanishedUnheldIds = new Set<string>();
    if (projection.queueHoldPerMessage === true) {
      for (const item of s.pendingQueue) {
        if (item.held === true) continue;
        if (currentQueueIds.has(item.clientId)) break;
        vanishedUnheldIds.add(item.clientId);
      }
    }
    const locallyRemoved = remoteOptimisticLocallyRemoved.get(projection.sessionId);
    const previousSteeringIds = new Set(s.steeringQueueClientIds);
    const currentSteeringIds = new Set(projection.steeringQueueClientIds);
    const settlingQueueItems = s.pendingQueue.filter((item, index) => {
      if (!remoteProjection) return false;
      if (!optimisticRecords?.has(item.clientId)) return false;
      if (persistedMessageIds.has(item.clientId)) return false;
      if (currentQueueIds.has(item.clientId)) return false;
      if (locallyRemoved?.has(item.clientId)) return false;
      return (
        index < vanishedPrefixEnd ||
        vanishedUnheldIds.has(item.clientId) ||
        previousSteeringIds.has(item.clientId) ||
        currentSteeringIds.has(item.clientId)
      );
    });
    settlingClientIds = settlingQueueItems.map((item) => item.clientId);
    locallyDispatchedQueueItems = s.pendingQueue.filter(
      (item) =>
        item.isPendingEnqueue === true &&
        !withdrawnIds.has(item.clientId) &&
        !unsentClientIds.has(item.clientId) &&
        !currentQueueIds.has(item.clientId) &&
        !persistedMessageIds.has(item.clientId),
    );
    const authRetryProjectionError =
      s._authRetryPersistOnProjectionError &&
      projection.error &&
      !(projection.queuePaused && projection.error === '[REMOTE_COMPAT_MODE_UNSUPPORTED]') &&
      projection.pendingQueue.some(
        (q) => q.clientId === s._authRetryPersistOnProjectionError!.clientId,
      )
        ? s._authRetryPersistOnProjectionError
        : null;
    if (authRetryProjectionError) {
      deferredPersistFromProjection.payload = {
        data: authRetryProjectionError.data,
        agentMeta: authRetryProjectionError.agentMeta,
      };
    }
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
      const row = applyPlanModeToChatMessage(
        {
          ...item.chatMessage,
          isPendingPersist: true,
        },
        resolveSettlingQueuedMessagePlanMode(projection.sessionId, item),
      );
      return [...messages, remoteProjection ? reserveRemoteUser(row, messages) : row];
    }, dedupedMessages);
    const projectionSettledCodexReconnect = Boolean(
      projection.autoResumePending || projection.error || projection.credentialSwitchWait,
    );
    const messagesBeforeAutoResume = projectionSettledCodexReconnect
      ? removeCodexReconnectPendingCard(withSettlingMessages)
      : withSettlingMessages;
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
        ?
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
    const collapsedMessages = collapseConsecutiveAutoResumeRows(withPendingCard);
    const messages = reconciledSteerModes
      ? collapsedMessages.map((message) =>
          reconciledSteerModes.has(message.clientId)
            ? applyPlanModeToChatMessage(message, reconciledSteerModes.get(message.clientId))
            : message,
        )
      : collapsedMessages;
    const projectionErrorReason =
      projection.error && typeof projection.errorReason === 'string' && projection.errorReason.length > 0
        ? projection.errorReason
        : null;
    const sameErrorInstance = tracksHostErrorReceipt && !!projection.error && !!projection.errorInstanceId
      && projection.errorInstanceId === s.errorInstanceId;
    const sameAcpQuotaReceipt = sameErrorInstance && s.errorReason === 'acp-usage-limit';
    const sameProjectedError = sameAcpQuotaReceipt || (projection.error === s.error
      && projectionErrorReason === s.errorReason
      && (!tracksHostErrorReceipt || !projection.errorInstanceId || sameErrorInstance));
    const usageLimitRecovery = projection.error
      ? sameProjectedError
        ? s.usageLimitRecovery
        : extractUsageLimitRecoveryHint({
            message: projection.error,
            ...(projectionErrorReason ? { reason: projectionErrorReason } : {}),
          })
      : recoverableError
        ? s.usageLimitRecovery
        : null;
    const projectionToolLoop = parseToolLoopErrorDetails(projection.toolLoop) ?? null;
    const projectionOutputLimit = parseOutputLimitDetails(projection.outputLimit) ?? null;
    return replayQueueChanges(projection.sessionId, {
      ...s,
      remoteQueueSnapshot: snapshot,
      messages,
      pendingQueue,
      unsentInputs: projection.unsentInputs,
      steeringQueueClientIds: projection.steeringQueueClientIds,
      steerUnsupported: projection.steerUnsupported === true,
      queueHoldPerMessage: projection.queueHoldPerMessage === true,
      queuePaused: projection.queuePaused,
      queueExpanded: projection.queueExpanded,
      queueInteractionLocks: projection.queueInteractionLocks,
      queueEditLocks: projection.queueEditLocks,
      queueAbortPending: projection.queueAbortPending,
      error: projection.error,
      usageLimitRecovery,
      errorSourceProviderId: sameProjectedError ? s.errorSourceProviderId : undefined,
      errorReason: recoverableError || (sameAcpQuotaReceipt && !projectionErrorReason)
        ? s.errorReason : projectionErrorReason,
      actionRequired: !recoverableError && projectionErrorReason === ACP_ACTION_REQUIRED_REASON
        ? projection.actionRequired
          ? readAcpActionRequiredDetails(projection.actionRequired)
          : projection.error === s.error && s.errorReason === ACP_ACTION_REQUIRED_REASON ? s.actionRequired : undefined
        : undefined,
      reconnectHandoff: parseReconnectHandoff(projectionErrorReason, projection.reconnectHandoff),
      toolLoop: projectionToolLoop,
      outputLimit: projectionOutputLimit,
      recoverableError,
      projectedFailureId,
      hiddenFailure,
      errorRetryText: projectionErrorReason === ACP_POLICY_REFUSAL_REASON ? null : projection.errorRetryText,
      errorCanContinue: projectionErrorReason === ACP_POLICY_REFUSAL_REASON ? false : projection.errorCanContinue === true,
      ...(tracksHostErrorReceipt ? {
        errorInstanceId: projection.errorInstanceId,
        hostProjectionVersion: projection.hostProjectionVersion,
        hostErrorTailRecoveryId: projection.tailRecovery?.id,
      } : {}),
      errorPersistId: tracksHostErrorReceipt
        ? (projection.error && projection.errorInstanceId
          ? projection.errorPersistId ?? (s.errorInstanceId === projection.errorInstanceId ? s.errorPersistId : null) : null)
        : !projection.error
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
      inputRecovery: projection.recovery ?? null,
      ...(authRetryProjectionError ? { _authRetryPersistOnProjectionError: undefined } : {}),
    });
  }, { fromInputProjection: true });
  const projectedState = sessions.get(projection.sessionId);
  syncProjectedSteerImageNames(projection.sessionId, projectedState);
  if (projectedState?.error && projectedState.errorPersistId) {
    loadActivePersistedErrorRow(projection.sessionId, projectedState.errorPersistId);
  }
  if (projectedState) {
    reconcileQueueComposerEditWithProjection(
      projection.sessionId,
      projectedState.pendingQueue,
      projectedState.queueEditLocks,
    );
  }
  logAutoResumeHandoffBanner(projection.sessionId, beforeProjection, sessions.get(projection.sessionId));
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
      const confirmed = record.needsDeliveryProof && persistedMessageIds.has(clientId);
      if (confirmed) {
        record.onRemoteCleared?.(true);
        record.onRemoteCleared = undefined;
      }
      if (record.currentlyQueued) {
        record.reconcileImmediatelyOnAbsence = false;
        continue;
      }
      if (!record.accepted && !confirmed) continue;
      const hasPendingMessage = current.messages.some(
        (message) => message.clientId === clientId && message.isPendingPersist,
      );
      if (hasPendingMessage) {
        const immediate = Boolean(record.reconcileImmediatelyOnAbsence && record.absentFromHostQueue);
        scheduleRemoteOptimisticSettlingRetirement(
          projection.sessionId,
          clientId,
          immediate ? 0 : undefined,
        );
      } else {
        clearRemoteOptimisticSend(projection.sessionId, clientId);
      }
    }
  }
  if (remoteProjection) void pumpRemoteOptimisticSends(projection.sessionId);
}

function markSessionHasUserMessage(sessionId: string): void {
  if (!sessions.has(sessionId)) return;
  setState(sessionId, (s) => {
    if (!s.isFirstMessage) return s;
    return { ...s, isFirstMessage: false };
  });
}

function requestInputProjection(
  sessionId: string,
  pinnedDeviceId?: string,
  options: {
    hostRecovery?: { isCurrent: () => boolean };
    restartHost?: string;
    queueRefreshOnly?: boolean;
    requireCurrentEpoch?: boolean;
  } = {},
): Promise<InputProjectionRequestResult | undefined> {
  if (!sessionId) return Promise.resolve(undefined);
  const { hostRecovery, restartHost, requireCurrentEpoch } = options;
  const origin = pinnedDeviceId ?? getStickySessionDeviceId(sessionId);
  if (origin) {
    const existing = remoteInputProjectionRequests.get(sessionId);
    if (
      existing &&
      !existing.settled &&
      existing.deviceId === origin &&
      (!restartHost || (existing.restartHost === restartHost && existing.epoch === _inputProjectionEpoch.get(sessionId))) &&
      (!requireCurrentEpoch || existing.epoch === _inputProjectionEpoch.get(sessionId)) &&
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
  const noteFailure = (error: unknown) => {
    if (!origin || !isCurrentInputProjectionRequest(sessionId, origin, epoch, dataOwner)) return;
    if (options.queueRefreshOnly) {
      const probe = remoteInputProjectionProbeStateBySession.get(sessionId);
      if (probe?.status === 'ready' && isRemoteInputProjectionProbeStateCurrent(sessionId, probe, origin)) return;
    }
    noteRemoteInputProjectionFailure(sessionId, origin, dataOwner, clearGeneration, error);
  };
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
          if (hostRecovery && projection.turnInProgress === false) {
            flushPendingTextDelta(sessionId);
            setState(sessionId, forceFinalizeOnSessionClosed);
          } else if (hostRecovery && projection.turnInProgress === true) {
            setState(sessionId, s => ({
              ...s, isStreaming: true,
              agentStatus: {
                ...s.agentStatus,
                isRunning: true,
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
        noteFailure(error);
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
    noteFailure(error);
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

function replaceMessage(
  messages: ChatMessage[],
  predicate: (m: ChatMessage) => boolean,
  updater: (m: ChatMessage) => ChatMessage,
): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (predicate(messages[i])) {
      const prev = messages[i];
      const updated = updater(prev);
      const next = messages.slice();
      next[i] = updated;
      const prevMeta = messageArrayMetaCache.get(messages);
      if (prevMeta) {
        const preservesTimeline =
          updated.clientId === prev.clientId &&
          updated.createdAt === prev.createdAt &&
          updated.rowid === prev.rowid;
        setMessageArrayMeta(next, {
          hasCodexReconnectCard:
            prevMeta.hasCodexReconnectCard ||
            updated.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
          hasAutoResumeCard: prevMeta.hasAutoResumeCard || isAutoResumeSystemCard(updated),
          sortedUnique: prevMeta.sortedUnique && preservesTimeline,
          lastStreamingIndex:
            updated.isStreaming === true
              ? i
              : prevMeta.lastStreamingIndex === i
                ? -1
                : prevMeta.lastStreamingIndex,
          lastStreamingClientId:
            updated.isStreaming === true
              ? updated.clientId
              : prevMeta.lastStreamingIndex === i
                ? undefined
                : prevMeta.lastStreamingClientId,
        });
      }
      return next;
    }
  }
  return messages;
}

function replaceMessageByClientId(
  messages: ChatMessage[],
  clientId: string,
  updater: (m: ChatMessage) => ChatMessage,
  opts?: {
    matches?: (m: ChatMessage) => boolean;
    recordStreamingDelta?: boolean;
  },
): ChatMessage[] {
  const prevMeta = messageArrayMetaCache.get(messages);
  let targetIdx = -1;
  if (
    prevMeta &&
    prevMeta.lastStreamingClientId === clientId &&
    prevMeta.lastStreamingIndex >= 0 &&
    prevMeta.lastStreamingIndex < messages.length
  ) {
    const candidate = messages[prevMeta.lastStreamingIndex];
    if (
      candidate.clientId === clientId &&
      (!opts?.matches || opts.matches(candidate))
    ) {
      targetIdx = prevMeta.lastStreamingIndex;
    }
  }
  if (targetIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const candidate = messages[i];
      if (
        candidate.clientId === clientId &&
        (!opts?.matches || opts.matches(candidate))
      ) {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) return messages;
  const prev = messages[targetIdx];
  const updated = updater(prev);
  if (updated === prev) return messages;
  const next = messages.slice();
  next[targetIdx] = updated;
  if (opts?.recordStreamingDelta) {
    recordSingleIndexReplacement(messages, next, targetIdx);
  }
  if (prevMeta) {
    const preservesTimeline =
      updated.clientId === prev.clientId &&
      updated.createdAt === prev.createdAt &&
      updated.rowid === prev.rowid;
    setMessageArrayMeta(next, {
      hasCodexReconnectCard:
        prevMeta.hasCodexReconnectCard || updated.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
      hasAutoResumeCard: prevMeta.hasAutoResumeCard || isAutoResumeSystemCard(updated),
      sortedUnique: prevMeta.sortedUnique && preservesTimeline,
      lastStreamingIndex:
        updated.isStreaming === true
          ? targetIdx
          : prevMeta.lastStreamingIndex === targetIdx
            ? -1
            : prevMeta.lastStreamingIndex,
      lastStreamingClientId:
        updated.isStreaming === true
          ? updated.clientId
          : prevMeta.lastStreamingIndex === targetIdx
            ? undefined
            : prevMeta.lastStreamingClientId,
    });
  }
  return next;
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
    ...(typeof existing.retryPlanMode === 'boolean'
      ? { retryPlanMode: existing.retryPlanMode }
      : {}),
  };
  for (const field of [
    'automationOrigin', 'sourceDevice', 'sourcePlugin', 'sourceGroup', 'dispatchRoute',
    'hookSource', 'sharedAuthorName', 'sharedAuthorMemberId', 'sharedAuthorAccountId',
    'succeededBackgroundCommandIds',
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

function hasToolResultForOccurrenceAfter(
  messages: readonly ChatMessage[],
  toolUseIdx: number,
  toolUseId: string,
  parentToolUseId: string | undefined,
): boolean {
  for (let i = toolUseIdx + 1; i < messages.length; i += 1) {
    const row = messages[i];
    if (
      row.role === 'tool_result' &&
      row.toolUseId === toolUseId &&
      (!row.parentToolUseId || row.parentToolUseId === parentToolUseId)
    ) {
      return true;
    }
  }
  return false;
}

function upsertToolResultMessage(
  state: SessionChatState,
  persistId: string,
  content: string,
  toolUseId: string | undefined,
  toolResultIsError?: boolean,
  createdAt?: string,
): SessionChatState {
  const idx = state.messages.findIndex((m) => m.clientId === persistId && m.role === 'tool_result');
  if (idx >= 0) {
    const existing = state.messages[idx];
    const nextStatus = toolResultIsError !== undefined ? toolResultIsError : existing.toolResultIsError;
    const statusChanged = toolResultIsError !== undefined && existing.toolResultIsError !== toolResultIsError;
    if (existing.content === content && !statusChanged) return state;
    const next = state.messages.slice();
    next[idx] = {
      ...existing,
      content,
      ...(nextStatus !== undefined ? { toolResultIsError: nextStatus } : {}),
    };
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
        ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
        isStreaming: false,
        createdAt: createdAt ?? new Date().toISOString(),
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

function isOlderHostTurn(
  previous: CCAgentStreamEvent['hostTurn'],
  current: CCAgentStreamEvent['hostTurn'],
): boolean {
  return Boolean(
    previous && current && previous.runtime === current.runtime && current.seq < previous.seq,
  );
}

function recordHostTurn(
  state: SessionChatState,
  hostTurn: CCAgentStreamEvent['hostTurn'],
): SessionChatState {
  if (!hostTurn || isOlderHostTurn(state.lastHostTurn, hostTurn)) return state;
  if (state.lastHostTurn?.runtime === hostTurn.runtime && state.lastHostTurn.seq === hostTurn.seq) {
    return state;
  }
  return { ...state, lastHostTurn: hostTurn };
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
  const reportsRunStart = provider === 'pi' && raw.taskType === 'pi_subagent' &&
    typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt));
  return {
    provider,
    ...(reportsRunStart ? { runStartedAt: raw.createdAt as string } : {}),
    ...(provider === 'acp' ? { reportedActivity: reportedSubagentActivity(raw.reportedActivity) } : {}),
    taskId: taskId ?? parentToolUseId!,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' && raw.description
      ? { description: raw.description }
      : {}),
    ...(typeof raw.summary === 'string' && (raw.summary || provider === 'acp') ? { summary: raw.summary } : {}),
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
    ...(raw.observedThinking === null || typeof raw.observedThinking === 'string'
      ? { observedThinking: raw.observedThinking } : {}),
    ...(typeof raw.reasoningEffort === 'string' && (raw.reasoningEffort || provider === 'acp')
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

const WAKE_AGENT_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'local_workflow']);

function isWakeAgentTask(task: AgentTaskUpdate): boolean {
  return (
    task.provider === 'claude-code' &&
    typeof task.taskType === 'string' &&
    WAKE_AGENT_TASK_TYPES.has(task.taskType)
  );
}

function isFinishedAgentTask(task: AgentTaskUpdate): boolean {
  return task.status === 'completed' || task.status === 'failed';
}

function hasRunningWakeTask(state: SessionChatState): boolean {
  const tasks = state.taskUpdates;
  if (!tasks || tasks.size === 0) return false;
  for (const task of tasks.values()) {
    if (task.status === 'running' && isWakeAgentTask(task)) return true;
  }
  return false;
}

function hasBackgroundAgentWork(sessionId: string, state: SessionChatState): boolean {
  if (state.pendingTaskWake === 0 && !hasRunningWakeTask(state)) return false;
  return !isRemoteSessionSticky(sessionId) && !state.remoteHostId;
}

function hasRunningBackgroundTask(state: SessionChatState): boolean {
  return [...(state.taskUpdates?.values() ?? [])].some((task) => task.status === 'running');
}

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

function formatAskUserReply(answers: Record<string, string>): string {
  return Object.entries(answers)
    .map(([q, a]) => `${q}: ${a || '(skipped)'}`)
    .join('\n');
}

export function isOmittedThinkingPlaceholder(text: string, durationMs: number): boolean {
  return text === '' && durationMs === 0;
}

function isLegacyRedactedThinkingPlaceholder(m: Message, text: string): boolean {
  return m.agentKind === 'pi' && text.trim() === '[Reasoning redacted]';
}

type SteerImageNames = {
  owner: DataOwnerGeneration;
  images: Array<[string, string | null]>;
  fromProjection?: true;
};
const steerImageNames = new Map<string, Map<string, SteerImageNames> | 'overflow'>();
const STEER_IMAGE_NAMES_CAP = 8;

function extractSteerImageNames(message: ChatMessage | undefined): Array<[string, string | null]> {
  if (!message?.images?.length) return [];
  return message.images.flatMap((image): Array<[string, string | null]> => 'url' in image
    ? [[image.url.split('/').pop() ?? '', image.originalName?.split(/[\\/]/).pop() || null]]
    : []);
}

function withSteerImageNames(
  sessionId: string,
  message: ChatMessage | undefined,
  dispatch: () => Promise<boolean>,
): Promise<boolean> {
  const pending = steerImageNames.get(sessionId);
  if (pending === 'overflow') return dispatch();
  const images = extractSteerImageNames(message);
  if (images.length === 0 || !message) return dispatch();
  const entries = pending ?? new Map<string, SteerImageNames>();
  const { clientId } = message;
  if (entries.size >= STEER_IMAGE_NAMES_CAP && !entries.has(clientId)) {
    steerImageNames.set(sessionId, 'overflow');
    return dispatch();
  }
  const entry = { owner: getDataOwnerGeneration(), images };
  entries.set(clientId, entry);
  steerImageNames.set(sessionId, entries);
  const discard = () => {
    if (steerImageNames.get(sessionId) === entries && entries.get(clientId) === entry) forgetSteerImageNames(sessionId, clientId);
  };
  try {
    const sent = dispatch();
    void sent.then(ok => { if (!ok) discard(); }, discard);
    return sent;
  } catch (error) {
    discard();
    throw error;
  }
}

function syncProjectedSteerImageNames(
  sessionId: string,
  state: SessionChatState | undefined,
): void {
  if (!state) return;
  const currentSteering = new Set(state.steeringQueueClientIds);
  const existing = steerImageNames.get(sessionId);
  if (existing && existing !== 'overflow') {
    for (const [clientId, entry] of existing) {
      if (!isDataOwnerGenerationCurrent(entry.owner)) {
        forgetSteerImageNames(sessionId, clientId);
        continue;
      }
      if (entry.fromProjection && (
        !currentSteering.has(clientId) ||
        state.messages.some(item => item.clientId === clientId)
      )) {
        forgetSteerImageNames(sessionId, clientId);
      }
    }
  }
  if (!currentSteering.size) return;
  for (const clientId of currentSteering) {
    const pending = steerImageNames.get(sessionId);
    if (pending === 'overflow') return;
    if (pending?.has(clientId)) continue;
    if (state.messages.some(item => item.clientId === clientId)) continue;
    const queued = state.pendingQueue.find(item => item.clientId === clientId);
    const images = extractSteerImageNames(queued?.chatMessage);
    if (images.length === 0) continue;
    const entries = pending ?? new Map<string, SteerImageNames>();
    if (entries.size >= STEER_IMAGE_NAMES_CAP) {
      steerImageNames.set(sessionId, 'overflow');
      return;
    }
    entries.set(clientId, { owner: getDataOwnerGeneration(), images, fromProjection: true });
    steerImageNames.set(sessionId, entries);
  }
}

function forgetSteerImageNames(sessionId: string, clientId?: string): void {
  const entries = steerImageNames.get(sessionId);
  if (clientId === undefined) {
    steerImageNames.delete(sessionId);
  } else if (entries && entries !== 'overflow') {
    entries.delete(clientId);
    if (!entries.size) steerImageNames.delete(sessionId);
  }
}

function omittedImageNotice(message: string, messages: readonly ChatMessage[], sessionId: string): string | null {
  const name = omittedImageName(message);
  if (name === null) return null;
  const entries = steerImageNames.get(sessionId);
  if (entries === 'overflow') return message;
  const images = messages.findLast(item => item.role === 'user')?.images;
  const candidates = [(images ?? []).flatMap(image => 'url' in image && image.url.split('/').pop() === name
    ? [image.originalName?.split(/[\\/]/).pop() || null] : [])];
  for (const [clientId, entry] of entries ?? []) {
    if (!isDataOwnerGenerationCurrent(entry.owner) || messages.some(item => item.clientId === clientId)) {
      forgetSteerImageNames(sessionId, clientId);
    } else {
      candidates.push(entry.images.flatMap(([hash, originalName]) => hash === name ? [originalName] : []));
    }
  }
  const names = new Set(candidates.flat());
  const [only] = names;
  const original = candidates.every(found => found.length <= 1) && names.size === 1 && only;
  return original ? message.replace(/^Image "(?:[^"\\]|\\.)*"/, () => `Image ${JSON.stringify(original)}`) : message;
}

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
  if (isOlderHostTurn(inputState.lastHostTurn, event.hostTurn)) return inputState;
  const stateAtIngress = recordHostTurn(inputState, event.hostTurn);
  const errorData = event.type === 'error' ? event.data as Record<string, unknown> | null : null;
  let eventVersion: AgentInputProjection['hostProjectionVersion'] | undefined;
  const previousVersion = inputState.hostProjectionVersion;
  if (errorData) {
    eventVersion = hostErrorReceiptRequired(event.sessionId)
      ? errorData.hostProjectionVersion as AgentInputProjection['hostProjectionVersion'] : undefined;
    if (eventVersion && previousVersion?.host === eventVersion.host && eventVersion.sequence < previousVersion.sequence
        && errorData.errorInstanceId !== inputState.errorInstanceId) return inputState;
  }
  let counts: ReturnType<typeof modelRetryCounts> = null;
  let legacyRateLimit: ReturnType<typeof parseTerminalRateLimitRetryProgress> = null;
  let rateLimitRetry: unknown = false;
  let usageLimitRetry = false;
  let usageLimitRecovery: UsageLimitRecoveryHint | null = null;
  let overloadRetry: unknown = false;
  let nativeRetryCard:
    | ReturnType<typeof parseReconnectAttemptMessage>
    | ({ recoveryAction: 'retry' } & NonNullable<ReturnType<typeof readModelRequestRetry>>)
    | null = null;
  if (errorData) {
    const retryMessage = typeof errorData.message === 'string' ? errorData.message : '';
    const retryReason = typeof errorData.reason === 'string' ? errorData.reason : undefined;
    const nativeRetry = readModelRequestRetry(errorData, event.source);
    const legacyReconnect = !isTerminalErrorData(errorData) ? parseReconnectAttemptMessage(retryMessage) : null;
    const actionableReconnect = !!legacyReconnect && isCodexUserActionableRetryError(errorData);
    const reconnectAttempt = legacyReconnect
      && (nativeRetry || event.source === 'codex' || event.source === 'pi')
      && !actionableReconnect ? legacyReconnect : null;
    const status = typeof errorData.errorStatus === 'number' ? errorData.errorStatus : undefined;
    counts = modelRetryCounts(nativeRetry?.attempt, nativeRetry?.maxAttempts);
    usageLimitRecovery = extractUsageLimitRecoveryHint(errorData);
    usageLimitRetry = Boolean(nativeRetry && usageLimitRecovery !== null);
    legacyRateLimit = parseTerminalRateLimitRetryProgress(retryMessage, retryReason);
    rateLimitRetry = nativeRetry && (
      legacyRateLimit ||
      (retryReason === TERMINAL_RATE_LIMIT_RETRY_REASON && counts)
    );
    overloadRetry = nativeRetry && isOverloadErrorMessage(retryMessage, status, retryReason);
    const genericRetry = nativeRetry && !overloadRetry && !rateLimitRetry && !actionableReconnect;
    nativeRetryCard = reconnectAttempt ?? (genericRetry ? { recoveryAction: 'retry', ...nativeRetry } : null);
  }
  const shouldSurfaceRateLimitRetry =
    Boolean(event.hostTurn) && (Boolean(rateLimitRetry) || usageLimitRetry) && usageLimitRecovery !== null;
  const hasCodexReconnectRecoveryOutput = isCodexReconnectRecoveryOutput(event);
  const hasCodexReconnectVisibleProgress =
    hasCodexReconnectRecoveryOutput ||
    isCodexReconnectVisibleThinkingProgress(stateAtIngress.messages, event);
  const shouldClearCodexReconnectPendingCard =
    event.type === 'error' ? !nativeRetryCard || shouldSurfaceRateLimitRetry : hasCodexReconnectVisibleProgress;
  const stateBeforeReconnectCleanup =
    !hasCodexReconnectRecoveryOutput || stateAtIngress.recoverableError == null
      ? stateAtIngress
      : { ...(event.type === 'done' ? restoreHiddenFailure(stateAtIngress) : stateAtIngress), recoverableError: null };
  const messagesAfterReconnectCleanup = shouldClearCodexReconnectPendingCard
    ? removeCodexReconnectPendingCard(stateBeforeReconnectCleanup.messages)
    : stateBeforeReconnectCleanup.messages;
  const state =
    messagesAfterReconnectCleanup === stateBeforeReconnectCleanup.messages
      ? stateBeforeReconnectCleanup
      : { ...stateBeforeReconnectCleanup, messages: messagesAfterReconnectCleanup };
  const incomingMeta = event.agentMeta ?? null;
  const isSubagentProgressEvent =
    typeof incomingMeta?.parentUuid === 'string' && incomingMeta.parentUuid.length > 0;
  const isSubagentStream = typeof incomingMeta?.parentUuid === 'string' &&
    isSubagentParentToolUseId(incomingMeta.parentUuid);
  const compactingFallbackStatus =
    isSubagentProgressEvent
      ? null
      : event.type === 'compact_boundary'
        ? 'Thinking...'
        : event.turnScope === 'background'
          ? null
          : event.type === 'text'
            ? 'Generating...'
            : event.type === 'thinking'
              ? 'Thinking...'
              : event.type === 'tool_use'
                ? 'Working...'
                : null;
  const phaseData = event.data as { phase?: unknown; runtimeRecovery?: boolean } | undefined;
  const assistantPhase = phaseData?.runtimeRecovery === true
    ? 'commentary'
    : typeof phaseData?.phase === 'string' ? phaseData.phase : incomingMeta?.assistantPhase;
  const buildAssistantMetaFields = (): {
    botPrivateReply?: boolean;
    replyToClientId?: string;
    assistantPhase?: string;
    model?: string;
    parentToolUseId?: string;
    turnCompleted?: boolean;
  } => ({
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
  });
  let cachedAssistantMetaFields: ReturnType<typeof buildAssistantMetaFields> | undefined;
  const getAssistantMetaFields = () => (cachedAssistantMetaFields ??= buildAssistantMetaFields());
  let skipCompactingFallback = false;
  const reduced = ((): SessionChatState => {
  switch (event.type) {
    case 'text': {
      const { text, isFinal, isFullText } = event.data as {
        text: string;
        isFinal: boolean;
        isFullText?: boolean;
      };
      const snapshot = readRemoteTextSnapshot(event);
      if (snapshot?.truncated) return state;
      if (isSubagentStream && !event.persistId && isFinal && !text) return state;
      if (snapshot && event.persistId && state.messages.some((message) =>
        message.clientId === event.persistId && message.role === 'assistant' && !message.isStreaming)) return state;

      if (
        !isFinal &&
        isFullText === true &&
        event.persistId &&
        event.persistId === state.streamingClientId &&
        typeof text === 'string'
      ) {
        const id = state.streamingClientId;
        const assistantMetaFields = getAssistantMetaFields();
        const hasExtraFields =
          snapshot?.createdAt !== undefined || Object.keys(assistantMetaFields).length > 0;
        return {
          ...state,
          streamingText: text,
          lastAgentMeta: incomingMeta ?? state.lastAgentMeta,
          messages: replaceMessageByClientId(
            state.messages,
            id,
            (message) => ({
              ...message,
              content: text,
              ...assistantMetaFields,
              ...(snapshot?.createdAt ? { createdAt: snapshot.createdAt } : {}),
            }),
            { recordStreamingDelta: !hasExtraFields },
          ),
        };
      }

      if (event.persistId && event.persistId !== state.streamingClientId) {
        const existing = state.messages.find(
          (message) => message.clientId === event.persistId && message.role === 'assistant',
        );
        if (isSubagentStream && (!existing || existing.isStreaming)) {
          if (!existing && !text) return state;
          const current = existing?.content ?? '';
          const content = isFinal
            ? (text && (isFullText || text.startsWith(current)) ? text : current)
            : reconcileRemoteText(current, text, { snapshot: snapshot !== undefined, durable: false });
          const message: ChatMessage = {
            ...existing,
            clientId: event.persistId,
            role: 'assistant',
            content,
            isStreaming: !isFinal || (existing?.isStreaming === true && !isFullText),
            createdAt: snapshot?.createdAt ?? existing?.createdAt ?? resolveRemoteLiveCreatedAt(event.sessionId, state.messages),
            ...getAssistantMetaFields(),
          };
          return {
            ...state,
            messages: existing
              ? replaceMessageByClientId(state.messages, event.persistId, () => message)
              : appendMessage(state.messages, message),
          };
        }
        if (existing) {
          const assistantMetaFields = getAssistantMetaFields();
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

      const itemBoundary = Boolean(
        event.persistId &&
        state.streamingClientId &&
        event.persistId !== state.streamingClientId,
      );
      const textState = itemBoundary ? finalizeStreamingInState(state) : state;

      if (isFinal) {
        const assistantMetaFields = getAssistantMetaFields();
        if (!textState.streamingClientId && text) {
          const last = textState.messages[textState.messages.length - 1];
          if (
            last &&
            last.role === 'assistant' &&
            last.content === text &&
            !last.isStreaming &&
            (!event.persistId || last.clientId === event.persistId)
          ) {
            skipCompactingFallback = true;
            return textState;
          }

          const clientId = event.persistId ?? crypto.randomUUID();

          return {
            ...textState,
            lastAgentMeta: incomingMeta ?? textState.lastAgentMeta,
            messages: appendMessage(textState.messages, {
              clientId,
              role: 'assistant',
              content: text,
              isStreaming: false,
              createdAt: resolveRemoteLiveCreatedAt(event.sessionId, textState.messages),
              ...assistantMetaFields,
            }),
          };
        }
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
                messages: replaceMessageByClientId(
                  textState.messages,
                  textState.streamingClientId,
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

      if (!textState.streamingClientId) {
        const clientId = event.persistId ?? crypto.randomUUID();
        return {
          ...textState,
          streamingClientId: clientId,
          streamingText: text,
          messages: appendMessage(textState.messages, {
            clientId,
            role: 'assistant',
            content: text,
            isStreaming: true,
            createdAt: snapshot?.createdAt ?? resolveRemoteLiveCreatedAt(event.sessionId, textState.messages),
            ...getAssistantMetaFields(),
          }),
        };
      }

      const nextText = reconcileRemoteText(textState.streamingText, text, {
        snapshot: snapshot !== undefined, durable: false,
        truncated: (event as unknown as Record<string, unknown>).__deviceLinkTruncated === true
          || (event.data as Record<string, unknown>).__deviceLinkTruncated === true,
      });
      const id = textState.streamingClientId;
      const snapshotCreatedAt = snapshot?.createdAt;
      const nextMessages = replaceMessageByClientId(
        textState.messages,
        id,
        (m) => ({
          ...m,
          content: nextText,
          ...(snapshotCreatedAt ? { createdAt: snapshotCreatedAt } : {}),
        }),
        { recordStreamingDelta: !snapshotCreatedAt },
      );
      return {
        ...textState,
        streamingText: nextText,
        messages: nextMessages,
      };
    }

    case 'thinking': {
      const data = event.data as
        | { stage: 'start'; blockId: string; startedAt: number }
        | { stage: 'delta'; blockId: string; text: string }
        | { stage: 'final'; blockId: string; text: string; durationMs: number }
        | { stage: 'redacted'; blockId: string };

      if (data.stage === 'start') {
        if (state.messages.some((message) => message.clientId === data.blockId)) return state;
        return {
          ...state,
          messages: appendMessage(state.messages, {
            clientId: data.blockId,
            role: 'thinking',
            content: '',
            isStreaming: true,
            thinkingStartedAt: data.startedAt,
            createdAt: isoFromEpochMs(data.startedAt, resolveRemoteLiveCreatedAtMs(event.sessionId, state.messages)),
            ...getAssistantMetaFields(),
          }),
        };
      }

      if (data.stage === 'delta') {
        const nextMessages = replaceMessageByClientId(
          state.messages,
          data.blockId,
          (m) => ({ ...m, content: m.content + data.text }),
          {
            matches: (m) => m.role === 'thinking' && m.isStreaming === true,
            recordStreamingDelta: true,
          },
        );
        if (nextMessages === state.messages) return state;
        return {
          ...state,
          messages: nextMessages,
        };
      }

      if (data.stage === 'final') {
        const assistantMetaFields = getAssistantMetaFields();
        const existingIdx = state.messages.findLastIndex((m) => m.clientId === data.blockId);
        if (existingIdx < 0) {
          if (isOmittedThinkingPlaceholder(data.text, data.durationMs)) {
            return state;
          }
          const thinkingCreatedAtMs = resolveRemoteLiveCreatedAtMs(event.sessionId, state.messages);
          return {
            ...state,
            messages: appendMessage(state.messages, {
              clientId: data.blockId,
              role: 'thinking',
              content: data.text,
              isStreaming: false,
              thinkingDurationMs: data.durationMs,
              thinkingStartedAt: thinkingCreatedAtMs - data.durationMs,
              createdAt: new Date(thinkingCreatedAtMs).toISOString(),
              ...assistantMetaFields,
            }),
          };
        }
        return {
          ...state,
          messages: replaceMessageByClientId(
            state.messages,
            data.blockId,
            (m) => ({
              ...m,
              content: data.text,
              isStreaming: false,
              thinkingDurationMs: data.durationMs,
              ...assistantMetaFields,
            }),
            { matches: (m) => m.role === 'thinking' },
          ),
        };
      }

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
      const runStartDelta = Date.parse(update.runStartedAt ?? '') - Date.parse(existing?.runStartedAt ?? '');
      if (runStartDelta < 0) return incomingMeta ? { ...state, lastAgentMeta: incomingMeta } : state;
      const clear = currentLocalHistoryClear(event.sessionId);
      const clearBoundary = appliedClearBoundary(event.sessionId);
      const reportedRunStart = update.runStartedAt;
      const finishedPiRun = reportedRunStart && clearBoundary !== undefined &&
        [...keys].some((key) => clear?.finishedPiRuns?.has(piRunKey(key, reportedRunStart)));
      if (finishedPiRun && (update.status === 'running' ||
          (existing?.status === 'running' && existing.provider === 'pi' &&
            existing.taskType === 'pi_subagent' && !existing.runStartedAt))) {
        return incomingMeta ? { ...state, lastAgentMeta: incomingMeta } : state;
      }
      if (!existing && update.status !== 'running' && (update.createdAt
        ? clearBoundary !== undefined && Date.parse(update.createdAt) <= clearBoundary
        : [...keys].some((key) => clear?.finishedTaskKeys?.has(key)))) {
        if (clear && update.createdAt) {
          const finished = clear.finishedTaskKeys ??= new Map();
          const newPiCompletion = reportedRunStart && !finishedPiRun;
          const previousSequence = Math.max(0, ...[...keys].map(key => finished.get(key) ?? 0));
          const sequence = newPiCompletion || !previousSequence
            ? ++clearedTaskFinishSequence
            : previousSequence;
          for (const key of keys) {
            if ((finished.get(key) ?? 0) < sequence) rememberFinishedTask(finished, key, sequence);
            if (reportedRunStart) rememberFinishedPiRun(clear, key, reportedRunStart);
          }
        }
        return incomingMeta ? { ...state, lastAgentMeta: incomingMeta } : state;
      }
      const now = new Date().toISOString();
      const timedUpdate: AgentTaskUpdate = {
        ...update,
        createdAt: update.createdAt ?? existing?.createdAt ?? now,
        updatedAt: update.updatedAt ?? now,
      };
      let merged: AgentTaskUpdate | undefined;
      for (const key of keys) {
        merged = mergeAgentTaskUpdate(runStartDelta > 0 ? undefined : nextMap.get(key), merged ?? timedUpdate);
      }
      if (!merged) merged = timedUpdate;
      if (update.runStartedAt) merged = { ...merged, createdAt: update.runStartedAt };
      if (clearBoundary !== undefined && Date.parse(merged.createdAt ?? '') <= clearBoundary &&
          Date.parse(update.createdAt ?? '') > clearBoundary)
        merged = { ...merged, createdAt: update.createdAt };
      for (const key of keys) nextMap.set(key, merged);
      const wasAlreadyTerminal = existing !== undefined && isFinishedAgentTask(existing);
      const wakesAfterTerminal =
        !wasAlreadyTerminal &&
        !state.turnStoppedByUser &&
        isFinishedAgentTask(merged) &&
        isWakeAgentTask(merged);
      const nextWake = state.pendingTaskWake + (wakesAfterTerminal ? 1 : 0);
      const mainTurnDoneNotCrossed =
        !state.turnStoppedByUser &&
        (state.agentStatus.isRunning ||
          (state.agentStatus.status !== 'Done' && state.agentStatus.status !== ''));
      if (wakesAfterTerminal && !mainTurnDoneNotCrossed) {
        scheduleBackgroundTaskReconcile(event.sessionId);
      }
      return {
        ...state,
        lastAgentMeta: incomingMeta ?? state.lastAgentMeta,
        taskUpdates: nextMap,
        pendingTaskWake: nextWake,
        pendingTaskWakeDuringTurn:
          nextWake > 0
          ? state.pendingTaskWakeDuringTurn + (wakesAfterTerminal && mainTurnDoneNotCrossed ? 1 : 0)
            : 0,
        pendingTaskWakeArmedAt: wakesAfterTerminal ? Date.now() : state.pendingTaskWakeArmedAt,
        pendingTaskWakeGen: state.pendingTaskWakeGen + (wakesAfterTerminal ? 1 : 0),
      };
    }

    case 'tool_use': {
      const { toolUseId, toolName, input, acp } = parseMessageToolUse({
        role: 'tool_use', content: event.data,
      });

      const eventData = (event.data ?? {}) as {
        mcpToolName?: unknown;
        runtimeActivity?: unknown;
        acpInputPatch?: unknown;
      };
      const { mcpToolName } = eventData;
      const isSnapshot = eventData.runtimeActivity === 'snapshot';
      const isAcpInputPatch = eventData.acpInputPatch === true;
      const parentToolUseId =
        typeof incomingMeta?.parentUuid === 'string' && incomingMeta.parentUuid
          ? incomingMeta.parentUuid
          : undefined;
      const finalized = isSubagentStream ? state : finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

      if (isAcpInputPatch) {
        const patchIdx = toolUseId
          ? finalized.messages.findLastIndex(
              (m) =>
                m.role === 'tool_use' &&
                m.toolUseId === toolUseId &&
                (m.parentToolUseId ?? undefined) === parentToolUseId,
            )
          : -1;
        if (
          patchIdx < 0 ||
          (event.persistId && finalized.messages[patchIdx].clientId !== event.persistId) ||
          hasToolResultForOccurrenceAfter(finalized.messages, patchIdx, toolUseId!, parentToolUseId)
        ) {
          return finalized;
        }
        const assistantMetaFields = getAssistantMetaFields();
        const messages = finalized.messages.slice();
        messages[patchIdx] = {
          ...messages[patchIdx],
          content: formatToolUseSummary(toolName, input),
          toolName,
          ...(typeof mcpToolName === 'string' ? { mcpToolName } : {}),
          toolInput: input,
          acp,
          ...(assistantMetaFields.replyToClientId ? { replyToClientId: assistantMetaFields.replyToClientId } : {}),
        };
        return {
          ...finalized,
          messages,
        };
      }

      const candidateUpdatableIdx =
        toolUseId && (toolName === 'update_plan' || toolName === 'web_search' || toolName === 'sleep')
          ? finalized.messages.findLastIndex(
              (m) =>
                m.role === 'tool_use' &&
                m.toolName === toolName &&
                m.toolUseId === toolUseId &&
                (m.parentToolUseId ?? undefined) === parentToolUseId,
            )
          : -1;
      const existingUpdatableToolIdx =
        candidateUpdatableIdx >= 0 &&
        (isSnapshot ||
          (Boolean(event.source) &&
            !acp &&
            (!event.persistId || finalized.messages[candidateUpdatableIdx].clientId === event.persistId) &&
            !hasToolResultForOccurrenceAfter(
              finalized.messages,
              candidateUpdatableIdx,
              toolUseId!,
              parentToolUseId,
            )))
          ? candidateUpdatableIdx
          : -1;
      if (existingUpdatableToolIdx >= 0) {
        const previous = finalized.messages[existingUpdatableToolIdx];
        if (toolName === 'update_plan' && !event.source &&
            isSnapshot &&
            (previous.terminalPlanSnapshot === true || previous.turnCompleted === false)) {
          skipCompactingFallback = true;
          return finalized;
        }
        const assistantMetaFields = getAssistantMetaFields();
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

      const assistantMetaFields = getAssistantMetaFields();
      const remoteView = !incomingMeta?.parentUuid && isHistoryDetailTool(toolName, input) && isRemoteSession(event.sessionId)
        ? getRemoteHistoryView(event.sessionId) : undefined;
      const remoteSnapshot = remoteView?.getSnapshot();
      const tail = remoteSnapshot?.items.at(-1);
      return {
        ...finalized,
        messages: appendMessage(finalized.messages, {
          clientId,
          role: 'tool_use',
          ...(!event.source ? { persistedAgentKind: 'acp' } : {}),
          ...(remoteView && { remoteToolReceipt: {
            ...nextHistoryCacheReceipt(),
            workRevision: tail?.type === 'work' ? tail.summary.revision : undefined,
            readReceipt: remoteSnapshot?.readReceipt,
          } }),
          content: formatToolUseSummary(toolName, input),
          toolUseId,
          toolName,
          ...(typeof mcpToolName === 'string' ? { mcpToolName } : {}),
          toolInput: input,
          acp,
          ...(assistantMetaFields.replyToClientId ? { replyToClientId: assistantMetaFields.replyToClientId } : {}),
          ...(toolName === 'update_plan' ? { planUpdatedAtMs: Date.now() } : {}),
          isStreaming: false,
          createdAt: resolveRemoteLiveCreatedAt(event.sessionId, finalized.messages),
          ...(typeof incomingMeta?.model === 'string' && incomingMeta.model
            ? { model: incomingMeta.model }
            : {}),
          ...(parentToolUseId ? { parentToolUseId } : {}),
        }),
      };
    }

    case 'tool_result': {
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
        typeof event.toolResultIsError === 'boolean' ? event.toolResultIsError : undefined,
        resolveRemoteLiveCreatedAt(event.sessionId, state.messages),
      );
    }

    case 'tool_result_full': {
      if (!event.persistId) return state;
      const data = event.data as { toolUseId?: unknown; isError?: unknown };
      const toolResultIsError = typeof event.toolResultIsError === 'boolean'
        ? event.toolResultIsError
        : typeof data.isError === 'boolean' ? data.isError : undefined;
      return upsertToolResultMessage(
        state,
        event.persistId,
        typeof event.resolvedContent === 'string' ? event.resolvedContent : '',
        typeof data.toolUseId === 'string' ? data.toolUseId : undefined,
        toolResultIsError,
        resolveRemoteLiveCreatedAt(event.sessionId, state.messages),
      );
    }

    case 'done': {
      if ((event.data as { silentStop?: boolean } | null | undefined)?.silentStop === true) {
        return state;
      }
      if (isTurnContinuationBoundaryEvent(event)) {
        const finalized = finalizeStreamingInState(state);
        const claudeContinuation = event.source === 'claude-code' && event.turnScope !== 'background';
        return {
          ...finalized,
          awaitingContinuationStart: claudeContinuation,
          claudeContinuationActive: claudeContinuation,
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
      const finalized = finalizeStreamingInState(state);
      const preservedToolLoop = finalized.error !== null ? state.toolLoop : null;
      const preservedOutputLimit = finalized.error !== null ? state.outputLimit : null;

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

      const accepted = incomingMeta?.replyToClientId;
      const answer = doneMessages.at(-1);
      let groupReply: SessionChatState['lastGroupTaskReply'];
      if (!terminalCancelled && accepted !== state.incompleteGroupInput && typeof accepted === 'string' && isBotGroupInTaskClientId(accepted)
        && answer?.role === 'assistant' && answer.replyToClientId === accepted && answer.content
        && !answer.images?.length && !answer.files?.length && !answer.botStartedTasks?.length && !answer.replyAccess
        && !answer.botTaskResults?.length && !answer.botLearning?.length) {
        const input = doneMessages.findLastIndex(row => row.role === 'user');
        if (doneMessages[input]?.clientId === accepted
          && doneMessages.slice(input + 1, -1).every(row => row.role === 'thinking')) {
          groupReply = { clientId: accepted, content: answer.content, answerId: answer.clientId };
        }
      }

      const settlesContinuation = state.claudeContinuationActive && state.pendingTaskWakeDuringTurn > 0 &&
        event.source === 'claude-code' &&
        event.turnScope !== 'background' && hasBackgroundAgentWork(event.sessionId, state);
      return {
        ...finalized,
        messages: [...doneMessages],
        awaitingContinuationStart: false,
        claudeContinuationActive: false,
        ...(settlesContinuation ? {
          pendingTaskWake: Math.max(0, state.pendingTaskWake - state.pendingTaskWakeDuringTurn),
          pendingTaskWakeDuringTurn: 0,
          pendingTaskWakeStarted: false,
        } : {}),
        lastGroupTaskReply: groupReply,
        streamingText: '',
        isStreaming: false,
        recoverableError: null,
        reconnectHandoff: finalized.error ? state.reconnectHandoff : undefined,
        toolLoop: preservedToolLoop,
        outputLimit: preservedOutputLimit,
        activeTurnRetryText: null,
        errorRetryText: finalized.error ? finalized.errorRetryText : null,
        ...permissionCards([]),
        pendingAskUser: keepAskUserAcrossDone ? state.pendingAskUser : null,
        continuationTurnClientId: null,
        askUserViewerState: keepAskUserAcrossDone ? state.askUserViewerState : 'expanded',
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
        lastStopWasIm: event.turnOrigin ? event.turnOrigin.surface === 'im' : state.lastStopWasIm,
        lastStopWasGroupLane: (incomingMeta ?? state.lastAgentMeta)?.botGroupLane === true,
        lastStopWasSilentCompletion: (incomingMeta ?? state.lastAgentMeta)?.silentCompletion === true,
        lastAgentMeta: null,
        queueAbortPending: false,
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
        actionRequired,
      } = event.data as {
        message: string;
        reason?: string;
        errorStatus?: number | null;
        reconnectHandoff?: unknown;
        toolLoop?: unknown;
        outputLimit?: unknown;
        actionRequired?: unknown;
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
        const hostRecovering = state.messages.some(item => item.clientId === AUTO_RESUME_PENDING_CLIENT_ID);
        const settled = state.turnStoppedByUser || state.error !== null || state.errorRetryText !== null;
        if (
          (errorData?.willRetry === true || nativeRetryCard) &&
          (hostRecovering || settled) &&
          !shouldSurfaceRateLimitRetry
        ) return state;
        if (nativeRetryCard && !shouldSurfaceRateLimitRetry) {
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
        const omission = event.source === 'claude-code' && errorData?.isTerminal === false
          ? omittedImageNotice(errMsg, state.messages, event.sessionId) : null;
        const marker = (rateLimitRetry || usageLimitRetry) && !legacyRateLimit ? 'rate-limit-retry'
          : overloadRetry && !parseOverloadRetryProgress(errMsg) ? 'auto-retry' : null;
        return {
          ...state,
          error: null,
          usageLimitRecovery,
          errorReason: omission ? 'claude-image-omitted'
            : reason ?? (marker === 'rate-limit-retry' && counts ? TERMINAL_RATE_LIMIT_RETRY_REASON : null),
          ...(rateLimitRetry || usageLimitRetry || overloadRetry ? {} : { projectedFailureId: undefined, hiddenFailure: undefined }),
          reconnectHandoff: undefined,
          toolLoop: null,
          outputLimit: null,
          recoverableError: omission ?? (marker && counts ? `${errMsg} (${marker} ${counts.attempt}/${counts.maxAttempts})` : errMsg),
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
      const preservedRetryText = finalized.errorRetryText || null;
      const isPlannedUpgradeClose =
        reason === 'remote_daemon_closed' && isSessionUpgrading(event.sessionId);
      const acpPlan = readAcpPlanTerminal(event);
      const rawTerminalErrorMessages = acpPlan
        ? applyCodexPlanSnapshotOnDone(finalized.messages, null, acpPlan.turnId, acpPlan.status, undefined, false, true).messages
        : event.source === 'codex'
          ? markCodexPlanTurnFailed(finalized.messages).messages
          : finalized.messages;
      const terminalErrorMessages = rawTerminalErrorMessages.some((m) => m.isStreaming)
        ? rawTerminalErrorMessages.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m))
        : rawTerminalErrorMessages;
      return {
        ...finalized,
        messages: suppressAutoResumeBroadcastError
          ? [...terminalErrorMessages]
          : terminalErrorMessages.filter(
              (message) => message.clientId !== AUTO_RESUME_PENDING_CLIENT_ID,
            ),
        error: isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : errMsg,
        usageLimitRecovery:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError
            ? null
            : extractUsageLimitRecoveryHint(event.data),
        errorReason:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (reason ?? null),
        errorSourceProviderId:
          !isPlannedUpgradeClose && !suppressAutoResumeBroadcastError
            ? readAcpUsageLimitAttribution(errorData).providerId : undefined,
        actionRequired: !isPlannedUpgradeClose && !suppressAutoResumeBroadcastError && reason === ACP_ACTION_REQUIRED_REASON
          ? readAcpActionRequiredDetails(actionRequired) : undefined,
        reconnectHandoff: suppressAutoResumeBroadcastError ? undefined : parseReconnectHandoff(reason, reconnectHandoff),
        toolLoop:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (toolLoop ?? null),
        outputLimit:
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError ? null : (outputLimit ?? null),
        recoverableError: null,
        hiddenFailure: undefined,
        errorRetryText: reason === ACP_POLICY_REFUSAL_REASON || reason === TURN_OUTCOME_UNKNOWN_REASON ? null : (derivedRetryText ?? preservedRetryText),
        ...(eventVersion ? { hostProjectionVersion: previousVersion?.host === eventVersion.host && previousVersion.sequence > eventVersion.sequence
          ? previousVersion : eventVersion } : {}),
        ...(hostErrorReceiptRequired(event.sessionId) ? {
          errorInstanceId: (event.data as { errorInstanceId?: string } | undefined)?.errorInstanceId,
          hostErrorTailRecoveryId: state.errorInstanceId && state.errorInstanceId === errorData?.errorInstanceId
            ? state.hostErrorTailRecoveryId : undefined,
        } : {}),
        errorPersistId: hostErrorReceiptRequired(event.sessionId)
          ? (state.errorInstanceId && state.errorInstanceId === errorData?.errorInstanceId ? state.errorPersistId : null) :
          isPlannedUpgradeClose || suppressAutoResumeBroadcastError
            ? null
            : typeof event.persistId === 'string' && event.persistId
                ? event.persistId
                : state.error && liveErrorTextMatchesRow(state.error, errMsg, reason)
                  ? state.errorPersistId
                  : null,
        isStreaming: false,
        activeTurnRetryText: null,
        continuationTurnClientId: null,
        awaitingContinuationStart: false,
        claudeContinuationActive: false,
        queueAbortPending: false,
        streamingText: '',
        ...permissionCards([]),
        ...retainAsyncQuestions(state),
        pendingPlanReview: null,
        pendingIssueConfirm: null,
        pendingRenameSessionsConfirm: null,
        pendingGhostGrantConfirm: null,
        pendingGhostGrantConfirmQueue: [],
        pendingRemoteDesktopConfirmation: null,
        pendingRemoteDesktopConfirmationQueue: [],
        lastStopWasGroupLane: (incomingMeta ?? state.lastAgentMeta)?.botGroupLane === true,
        lastAgentMeta: null,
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
        sharedProviderTrust?: SharedProviderCredentialTrustInfo;
        attachmentSummary?: PermissionAttachmentSummary;
        autoReviewUnavailable?: boolean;
        autoReviewQuotaExhausted?: boolean;
        autoReviewReason?: string;
      };
      const permissions = allPendingPermissions(state);
      const index = permissions.findIndex(p => p.requestId === data.requestId);
      const previous = permissions[index];
      const attachmentSummary = parsePermissionAttachmentSummary(data.attachmentSummary);
      const permission: PendingPermission = {
        requestId: data.requestId,
        toolName: data.toolName,
        input: data.input,
        title: data.title,
        displayName: data.displayName,
        description: data.description,
        sourceDescription: data.sourceDescription,
        suggestions: data.suggestions,
        ...(data.sharedProviderTrust ? { sharedProviderTrust: data.sharedProviderTrust } : {}),
        ...(attachmentSummary ? { attachmentSummary } : {}),
        autoReviewUnavailable: data.autoReviewUnavailable === true,
        ...(data.autoReviewUnavailable === true && data.autoReviewQuotaExhausted === true ? { autoReviewQuotaExhausted: true } : {}),
        autoReviewReason: data.autoReviewReason,
        ...(previous ? { submitting: previous.submitting, submissionFailed: previous.submissionFailed } : {}),
      };
      if (index < 0) permissions.unshift(permission);
      else permissions[index] = permission;
      return { ...state, ...permissionCards(permissions) };
    }

    case 'permission_dismissed': {
      const data = event.data as { requestId: string; reason?: string; decision?: unknown; withdrawalReason?: string };
      const resolved =
        data.reason === 'resolved' && data.decision && typeof data.decision === 'object'
          ? (data.decision as Record<string, unknown>)
          : null;
      if (state.pendingAppPermissions?.some(p => p.requestId === data.requestId)) {
        return { ...state, pendingAppPermissions: state.pendingAppPermissions.filter(p => p.requestId !== data.requestId) };
      }
      const permissions = allPendingPermissions(state);
      if (permissions.some(p => p.requestId === data.requestId)) {
        return { ...state, ...permissionCards(permissions.filter(p => p.requestId !== data.requestId)) };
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
        return { ...state, pendingIssueConfirm: null };
      }
      if (state.pendingRenameSessionsConfirm?.requestId === data.requestId) {
        return { ...state, pendingRenameSessionsConfirm: null };
      }
      if (state.pendingGhostGrantConfirm?.requestId === data.requestId) {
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
        const behavior = resolved ? (resolved.behavior === 'allow' ? 'allow' : 'deny') : null;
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
        fromPendingSnapshot?: boolean;
      };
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
      const finalized = finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

      const displayContent = data.questions.map((q) => q.question).join(' / ');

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
                ...(data.fromPendingSnapshot && state.hasMoreMessages ? { syntheticPendingSnapshot: true } : {}),
                createdAt: resolveRemoteLiveCreatedAt(event.sessionId, finalized.messages),
              },
            ];

      const nextPendingAsk = keepAskProgress
        ? (previousAsk!.persistId || !event.persistId
            ? previousAsk!
            : { ...previousAsk!, persistId: event.persistId })
        : {
            requestId: data.requestId,
            questions: data.questions,
            delivery: data.delivery,
            isBlocking: data.isBlocking,
            persistId: event.persistId,
          };

      return {
        ...finalized,
        ...upsertPendingQuestion(state, nextPendingAsk),
        messages: askMessages,
      };
    }

    case 'plan_review': {
      const data = event.data as {
        requestId: string;
        plan: string;
        planFilePath: string;
      };
      if (!data.requestId || !data.plan) return state;
      const keepPlanProgress = state.pendingPlanReview?.requestId === data.requestId;
      const pendingPlan = keepPlanProgress ? state.pendingPlanReview! : {
        requestId: data.requestId,
        plan: data.plan,
        planFilePath: data.planFilePath,
      };
      const finalized = finalizeStreamingInState(state);
      const clientId = event.persistId ?? crypto.randomUUID();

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
                content: '',
                isStreaming: false,
                planReviewStatus: 'pending' as const,
                planReviewRequestId: data.requestId,
                planReviewPlan: pendingPlan.plan,
                planReviewFilePath: pendingPlan.planFilePath,
                createdAt: resolveRemoteLiveCreatedAt(event.sessionId, finalized.messages),
              },
            ];

      return {
        ...finalized,
        pendingPlanReview: pendingPlan,
        planViewerState: keepPlanProgress ? state.planViewerState : 'expanded',
        lastExpandedPlanViewerState: keepPlanProgress ? state.lastExpandedPlanViewerState : 'expanded',
        messages: planMessages,
      };
    }

    case 'compact_boundary': {
      const data = event.data as {
        boundaryId?: string;
        trigger: 'manual' | 'auto';
        preTokens?: number;
        postTokens?: number;
        contextWindow?: number;
        durationMs?: number;
      };
      const boundaryId =
        typeof data.boundaryId === 'string' && data.boundaryId ? data.boundaryId : undefined;
      let clientId: string;
      if (boundaryId) {
        clientId = `compact:${boundaryId}`;
        if (state.messages.some((message) => message.clientId === clientId)) {
          return state;
        }
      } else {
        const fingerprint = compactBoundaryFingerprint(data as unknown as Record<string, unknown>);
        const fallbackPrefix = `compact:fallback:${fingerprint}`;
        if (hasTrailingFallbackCompactBoundary(state.messages, fallbackPrefix)) {
          return state;
        }
        clientId = `${fallbackPrefix}:${crypto.randomUUID()}`;
      }
      const { preTokens, postTokens, contextWindow } = data;
      const background = event.turnScope === 'background';
      let nextState = background ? state : finalizeStreamingInState(state);
      if (
        background && data.trigger === 'auto' && !state.agentStatus.isRunning && !state.isStreaming &&
        preTokens === state.agentStatus.contextTokens && Number.isSafeInteger(preTokens) &&
        typeof postTokens === 'number' && Number.isSafeInteger(postTokens) && postTokens > 0 && postTokens < preTokens &&
        typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0
      ) {
        nextState = applyBackgroundStatus(state, { contextTokens: postTokens, contextWindow });
      }
      const createdAt = resolveCompactBoundaryCreatedAt(event.sessionId, nextState.messages);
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
            isLocalSystemCard: true,
            systemCardData: data as unknown as Record<string, unknown>,
            createdAt,
          },
        ],
      };
    }

    default:
      return state;
  }
  })();
  if (
    !skipCompactingFallback &&
    compactingFallbackStatus !== null &&
    reduced.messages !== state.messages
  ) {
    return clearCompactingAgentStatus(reduced, compactingFallbackStatus);
  }
  return reduced;
}

function hostTimestampMsForCompactBoundary(row: ChatMessage): number {
  if (row.isLocalSystemCard || row.isPendingPersist || row.remoteToolReceipt) {
    return Number.NaN;
  }
  if (row.role === 'thinking' && typeof row.thinkingStartedAt === 'number' && Number.isFinite(row.thinkingStartedAt)) {
    const durationMs =
      typeof row.thinkingDurationMs === 'number' && Number.isFinite(row.thinkingDurationMs)
        ? Math.max(0, row.thinkingDurationMs)
        : 0;
    return row.thinkingStartedAt + durationMs;
  }
  return row.id ? messageTime(row.createdAt) : Number.NaN;
}

function latestRemoteHostMs(
  sessionId: string,
  messages: readonly ChatMessage[],
): number {
  let latestHostMs = 0;
  const snapshot = getRemoteHistoryView(sessionId)?.getSnapshot();
  if (snapshot?.ready) {
    const snapshotEndMs = historyViewEndMs({ items: snapshot.items });
    if (Number.isFinite(snapshotEndMs) && snapshotEndMs > latestHostMs) {
      latestHostMs = snapshotEndMs;
    }
  }
  for (const row of messages) {
    const hostTimestampMs = hostTimestampMsForCompactBoundary(row);
    if (Number.isFinite(hostTimestampMs) && hostTimestampMs > latestHostMs) {
      latestHostMs = hostTimestampMs;
    }
  }
  return latestHostMs;
}

function resolveRemoteLiveCreatedAtMs(
  sessionId: string,
  messages: readonly ChatMessage[],
  nowMs = Date.now(),
): number {
  if (!isRemoteSession(sessionId) && !isRemoteSessionSticky(sessionId)) {
    return nowMs;
  }
  let floorMs = latestRemoteHostMs(sessionId, messages);
  for (const row of messages) {
    const rowMs = messageTime(row.createdAt);
    if (Number.isFinite(rowMs) && rowMs > floorMs) {
      floorMs = rowMs;
    }
  }
  return floorMs > 0 ? Math.max(nowMs, floorMs + 1) : nowMs;
}

function resolveRemoteLiveCreatedAt(
  sessionId: string,
  messages: readonly ChatMessage[],
  nowMs = Date.now(),
): string {
  return new Date(resolveRemoteLiveCreatedAtMs(sessionId, messages, nowMs)).toISOString();
}

function isUnpersistedNonCardRow(row: ChatMessage): boolean {
  if (row.isLocalSystemCard || Number.isFinite(hostTimestampMsForCompactBoundary(row))) {
    return false;
  }
  return (
    row.role === 'tool_use' ||
    row.role === 'tool_result' ||
    row.role === 'thinking' ||
    row.role === 'ask_user' ||
    row.role === 'plan_review' ||
    (row.role === 'assistant' && !row.systemCardType && row.content.trim().length > 0) ||
    (row.role === 'user' && !row.blockedByGhost)
  );
}

function resolveCompactBoundaryCreatedAt(
  sessionId: string,
  messages: readonly ChatMessage[],
): string {
  if (!isRemoteSession(sessionId) && !isRemoteSessionSticky(sessionId)) {
    return new Date().toISOString();
  }
  let latestMessageMs = 0;
  let unpersistedFloorMs = Number.NaN;
  let hasUnpersistedWithoutTimestamp = false;
  for (const row of messages) {
    const rowMs = messageTime(row.createdAt);
    if (Number.isFinite(rowMs) && rowMs > latestMessageMs) {
      latestMessageMs = rowMs;
    }
    if (isUnpersistedNonCardRow(row)) {
      if (Number.isFinite(rowMs)) {
        const candidateMs = rowMs + 1;
        unpersistedFloorMs = Number.isFinite(unpersistedFloorMs)
          ? Math.max(unpersistedFloorMs, candidateMs)
          : candidateMs;
      } else {
        hasUnpersistedWithoutTimestamp = true;
      }
    }
  }
  const latestHostMs = latestRemoteHostMs(sessionId, messages);
  if (latestHostMs <= 0) {
    return new Date(
      latestMessageMs > 0 ? Math.max(Date.now(), latestMessageMs + 1) : Date.now(),
    ).toISOString();
  }
  const hostFloorMs = latestHostMs + 1;
  const minCompactMs = Math.max(hostFloorMs, latestMessageMs > 0 ? latestMessageMs + 1 : 0);
  if (
    hasUnpersistedWithoutTimestamp ||
    (Number.isFinite(unpersistedFloorMs) && unpersistedFloorMs >= hostFloorMs)
  ) {
    return new Date(Math.max(Date.now(), minCompactMs)).toISOString();
  }
  return new Date(minCompactMs).toISOString();
}

function matchesFallbackCompactClientId(clientId: string, fallbackPrefix: string): boolean {
  return clientId === fallbackPrefix || clientId.startsWith(`${fallbackPrefix}:`);
}

function hasTrailingFallbackCompactBoundary(
  messages: readonly ChatMessage[],
  fallbackPrefix: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.systemCardType !== 'compact') return false;
    if (matchesFallbackCompactClientId(message.clientId, fallbackPrefix)) return true;
  }
  return false;
}

function clearCompactingAgentStatus(
  state: SessionChatState,
  fallbackRunningStatus: string,
): SessionChatState {
  if (!isCompactingWorkingStatus(state.agentStatus.status)) return state;
  const nextStatus = state.agentStatus.isRunning ? fallbackRunningStatus : 'Done';
  const { manualCompact: _manualCompact, ...restStatus } = state.agentStatus;
  return {
    ...state,
    agentStatus: {
      ...restStatus,
      status: nextStatus,
    },
  };
}

function compactBoundaryFingerprint(data: Record<string, unknown>): string {
  const canonical = canonicalCompactBoundaryJson(data);
  return `${compactBoundaryFnv1aHex(canonical, 0x811c9dc5)}${compactBoundaryFnv1aHex(canonical, 0x9e3779b9)}`;
}

function canonicalCompactBoundaryJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalCompactBoundaryJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalCompactBoundaryJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

function compactBoundaryFnv1aHex(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function finalizeStreamingInState(state: SessionChatState): SessionChatState {
  const id = state.streamingClientId;
  if (!id) return state;
  return {
    ...state,
    messages: replaceMessageByClientId(state.messages, id, (m) =>
      m.isStreaming ? { ...m, isStreaming: false } : m,
    ),
    streamingClientId: null,
  };
}

function forceFinalizeOnSessionClosed(state: SessionChatState): SessionChatState {
  const stoppedTasks = stopRunningAgentTasks(state.taskUpdates, 'all');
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
    pendingQueue: finalized.pendingQueue.filter((item) => item.autoResume !== true),
    ...permissionCards([]),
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
    taskUpdates: stoppedTasks,
    awaitingContinuationStart: false,
    claudeContinuationActive: false,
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

function freshTurnStartedAt(status: AgentStatus, now = Date.now()): number {
  return status.lastStartedAt != null && now <= status.lastStartedAt
    ? status.lastStartedAt + 1
    : now;
}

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
  const tokenSpeed = receiveTokenSpeedSnapshot(update.tokenSpeed, isTurnStart ? undefined : previous.tokenSpeed)
    ?? (isTurnStart || update.generationReliable === false ? undefined : previous.tokenSpeed);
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

function applyBackgroundStatus(
  state: SessionChatState,
  data: Record<string, unknown>,
): SessionChatState {
  const rawStatus = typeof data.status === 'string' ? data.status.trim() : '';
  const status = !rawStatus
    ? state.agentStatus.status
    : rawStatus === 'Done' && state.agentStatus.isRunning
      ? (isCompactingWorkingStatus(state.agentStatus.status) ? 'Thinking...' : state.agentStatus.status)
      : rawStatus;
  const nextManualCompact = isCompactingWorkingStatus(status)
    ? state.agentStatus.manualCompact
    : undefined;
  let contextTokens = state.agentStatus.contextTokens;
  let contextWindow = state.agentStatus.contextWindow;
  let contextWindowFromRuntime = state.agentStatus.contextWindowFromRuntime;
  let contextReadingRevision = state.contextReadingRevision;
  if (
    typeof data.contextWindow === 'number' &&
    data.contextWindow > 0 &&
    typeof data.contextTokens === 'number' &&
    data.contextTokens >= 0
  ) {
    contextTokens = data.contextTokens;
    contextWindow = data.contextWindow;
    contextWindowFromRuntime = true;
    contextReadingRevision = (contextReadingRevision ?? 0) + 1;
  }
  if (
    status === state.agentStatus.status &&
    nextManualCompact === state.agentStatus.manualCompact &&
    contextTokens === state.agentStatus.contextTokens &&
    contextWindow === state.agentStatus.contextWindow &&
    contextWindowFromRuntime === state.agentStatus.contextWindowFromRuntime &&
    contextReadingRevision === state.contextReadingRevision
  ) {
    return state;
  }
  const { manualCompact: _prevManualCompact, ...restAgentStatus } = state.agentStatus;
  return {
    ...state,
    contextReadingRevision,
    agentStatus: {
      ...restAgentStatus,
      status,
      ...(nextManualCompact === true ? { manualCompact: true } : {}),
      contextTokens,
      contextWindow,
      contextWindowFromRuntime,
    },
  };
}

function handleStatusUpdate(
  state: SessionChatState,
  update: CCAgentStatusUpdate,
  opts?: { forceTurnStart?: boolean; providerInitiatedTurn?: boolean },
): SessionChatState {
  if (isTurnContinuationBoundaryEvent(update) && update.isRunning === false) {
    return state;
  }
  const startedAt = update.isRunning
    ? (state.agentStatus.startedAt ?? freshTurnStartedAt(state.agentStatus))
    : null;
  const lastStartedAt = update.isRunning
    ? (state.agentStatus.startedAt != null
      ? (state.agentStatus.lastStartedAt ?? state.agentStatus.startedAt)
      : startedAt)
    : (state.agentStatus.startedAt ?? state.agentStatus.lastStartedAt ?? null);

  if (update.skipTurnReset) {
    return {
      ...state,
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

  const isTurnComplete = !update.isRunning && update.status === 'Done';
  const isTurnStart = update.isRunning && (!state.agentStatus.isRunning || opts?.forceTurnStart === true);
  const isContinuationStart =
    update.isRunning && state.awaitingContinuationStart === true && opts?.providerInitiatedTurn === true;
  const startsLocalContinuation = isContinuationStart && !state.turnStoppedByUser &&
    hasBackgroundAgentWork(update.sessionId, state);
  const startsWake = state.pendingTaskWake > 0 && (isTurnStart || startsLocalContinuation);
  const settlesContinuation = isTurnComplete && state.claudeContinuationActive && state.pendingTaskWakeDuringTurn > 0 &&
    hasBackgroundAgentWork(update.sessionId, state);
  const wakeFailedBeforeStart =
    isTurnComplete && state.pendingTaskWake > 0 && !state.agentStatus.isRunning &&
    state.pendingTaskWakeDuringTurn === 0 && !state.pendingTaskWakeStarted;
  const consumedWakes = startsWake
    ? (startsLocalContinuation ? Math.max(1, state.pendingTaskWakeDuringTurn) : 1)
    : settlesContinuation ? state.pendingTaskWakeDuringTurn : wakeFailedBeforeStart ? 1 : 0;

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
  const acceptsContextTokens =
    update.contextTokens > 0 ||
    (hasContextSnapshot && (isTurnComplete || update.contextSnapshotAuthoritative === true));
  const ct = acceptsContextTokens ? update.contextTokens : state.agentStatus.contextTokens;
  const cw =
    (isTurnComplete && hasContextSnapshot) || (update.contextWindow && update.contextWindow > 0)
      ? update.contextWindow
      : state.agentStatus.contextWindow;
  const cu = isTurnStart
    ? 0
    : update.costUsd != null && update.costUsd > 0
      ? update.costUsd
      : state.agentStatus.costUsd;

  return {
    ...state,
    contextReadingRevision: hasContextSnapshot && acceptsContextTokens
      ? (state.contextReadingRevision ?? 0) + 1 : state.contextReadingRevision,
    lastStopWasSideTask: false,
    lastGroupTaskReply: update.isRunning ? undefined : state.lastGroupTaskReply,
    lastStopWasPrivateReply: update.isRunning ? false : state.lastStopWasPrivateReply,
    lastStopWasIm: update.isRunning ? false : state.lastStopWasIm,
    lastStopWasGroupLane: update.isRunning ? false : state.lastStopWasGroupLane,
    lastStopWasSilentCompletion: update.isRunning ? false : state.lastStopWasSilentCompletion,
    awaitingContinuationStart: update.isRunning && !isTurnStart && !isContinuationStart && state.awaitingContinuationStart,
    claudeContinuationActive: !isTurnComplete && (!isTurnStart || isContinuationStart) && state.claudeContinuationActive,
    pendingTaskWake: Math.max(0, state.pendingTaskWake - consumedWakes),
    pendingTaskWakeDuringTurn: isTurnStart || startsWake || isTurnComplete ? 0 : state.pendingTaskWakeDuringTurn,
    pendingTaskWakeStarted: startsWake || (!isTurnComplete && state.pendingTaskWakeStarted),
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
    error: isTurnStart ? null : state.error,
    usageLimitRecovery: isTurnStart ? null : state.usageLimitRecovery,
    errorReason: isTurnStart ? null : state.errorReason,
    actionRequired: isTurnStart ? undefined : state.actionRequired,
    reconnectHandoff: isTurnStart ? undefined : state.reconnectHandoff,
    toolLoop: isTurnStart ? null : state.toolLoop,
    outputLimit: isTurnStart ? null : state.outputLimit,
    errorRetryText: isTurnStart || (isTurnComplete && !state.error) ? null : state.errorRetryText,
    errorPersistId: isTurnStart ? null : state.errorPersistId,
    recoverableError: isTurnStart || isTurnComplete ? null : state.recoverableError,
    isStreaming: update.isRunning
      ? true
      : !update.isRunning && state.isStreaming
        ? false
        : state.isStreaming,
  };
}

let globalListenersInitialized = false;

const ipcUnsubscribers: Array<() => void> = [];

const TEXT_DELTA_BATCH_INTERVAL_MS = 16;
const TEXT_DELTA_MAX_SESSIONS_PER_FLUSH_TICK = 8;

type MakerEventPayload = {
  sessionId?: string;
  sdkSessionIdPersisted?: boolean;
  event?: {
    type: string;
    data: unknown;
    source?: 'claude-code' | 'codex' | 'pi';
    agentMeta?: Record<string, unknown>;
    turnContinuationId?: number;
    turnScope?: 'turn' | 'background';
    turnOrigin?: CCAgentStreamEvent['turnOrigin'];
    hostTurn?: CCAgentStreamEvent['hostTurn'];
  };
  persistId?: string;
  resolvedContent?: string;
  toolResultIsError?: boolean;
} | null;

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

const BACKGROUND_TASK_RECONCILE_DELAY_MS = 3000;

const WAKE_BRIDGE_RECONCILE_MIN_AGE_MS = 10_000;
const backgroundTaskReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
const backgroundTaskReconcileEpoch = new Map<string, number>();
const backgroundTaskReadBoundaries = new WeakMap<ReadonlySet<string>, {
  boundary?: number;
  owner: DataOwnerGeneration;
  epoch: number;
  finishSequence: number;
}>();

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

const backgroundTaskStaleRetrySessions = new Set<string>();

function cancelBackgroundTaskReconcile(sessionId: string): void {
  const timer = backgroundTaskReconcileTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    backgroundTaskReconcileTimers.delete(sessionId);
  }
}

function scheduleBackgroundTaskReconcile(sessionId: string, refreshOnly = false): void {
  cancelBackgroundTaskReconcile(sessionId);
  const reconcileEpochAtSchedule = backgroundTaskReconcileEpoch.get(sessionId) ?? 0;
  const owner = getDataOwnerGeneration();
  backgroundTaskReconcileTimers.set(
    sessionId,
    setTimeout(() => {
      backgroundTaskReconcileTimers.delete(sessionId);
      if ((backgroundTaskReconcileEpoch.get(sessionId) ?? 0) !== reconcileEpochAtSchedule) return;
      if (!isDataOwnerGenerationCurrent(owner) || isRemoteSessionSticky(sessionId)) return;
      const clear = currentLocalHistoryClear(sessionId);
      const refresh = clear?.taskSnapshot === 'queued' && _activeViewSessions.has(sessionId);
      if (refreshOnly && !refresh) return;
      const staleRunningCandidates = makerChatStore.captureRunningClaudeTaskIds(sessionId);
      const capturedWakeBridge = makerChatStore.capturePendingWakeBridge(sessionId);
      if (!refresh && staleRunningCandidates.size === 0 && capturedWakeBridge.count === 0) return;
      const api = window.electronAPI?.maker;
      if (!api?.listSessionBackgroundTasks) return;
      if (refresh) clear.taskSnapshot = 'read';
      void api
        .listSessionBackgroundTasks(sessionId)
        .then(({ tasks, pendingContinuations }) => {
          if (!Array.isArray(tasks)) return;
          if (
            (backgroundTaskReconcileEpoch.get(sessionId) ?? 0) !== reconcileEpochAtSchedule
          ) {
            return;
          }
          if (!isDataOwnerGenerationCurrent(owner) || isRemoteSessionSticky(sessionId)) return;
          makerChatStore.seedBackgroundTaskSnapshots(sessionId, tasks, {
            staleRunningCandidates,
            reconcileWakeBridge: capturedWakeBridge,
            authorityPendingContinuations:
              typeof pendingContinuations === 'number' ? pendingContinuations : null,
          });

          if (refreshOnly) return;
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
            backgroundTaskStaleRetrySessions.delete(sessionId);
          }
        })
        .catch(() => {
        });
    }, BACKGROUND_TASK_RECONCILE_DELAY_MS),
  );
}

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

function bindOptionalIpc(
  subscribe: unknown,
  receiver: unknown,
  handler: (data: unknown, ownerStamp?: unknown) => void,
  label: string,
): void {
  if (typeof subscribe !== 'function') return;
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
  toolResultIsError?: boolean,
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
    ...(event.hostTurn !== undefined ? { hostTurn: event.hostTurn } : {}),
    persistId,
    resolvedContent,
    ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
  } as CCAgentStreamEvent;
  supersedeInputProjectionOnTerminalEvent(sessionId, streamEvent);
  const beforeError = event.type === 'error' ? sessions.get(sessionId) : undefined;
  setState(sessionId, (s) => handleStreamEvent(s, streamEvent), { deferNotification });
  if (event.type === 'error') logErrorBannerOutcome(sessionId, event.data, beforeError, sessions.get(sessionId));
  scheduleWakeBridgeReconciliation(sessionId);
}

type ErrorBannerSuppression = 'ignored' | 'retrying' | 'auto-resume' | 'planned-upgrade';

function hasAutoResumePendingCard(state: SessionChatState): boolean {
  return state.messages.some((message) => message.clientId === AUTO_RESUME_PENDING_CLIENT_ID);
}

function errorBannerSuppression(
  data: unknown,
  before: SessionChatState | undefined,
  after: SessionChatState | undefined,
): ErrorBannerSuppression | null {
  if (!after || after === before) return 'ignored';
  if (!isTerminalErrorData(data)) return 'retrying';
  if (after.error !== null) return null;
  return hasAutoResumePendingCard(after) ? 'auto-resume' : 'planned-upgrade';
}

function logErrorBannerSurfaced(
  sessionId: string,
  fields: { sdkError: string | null; message: string; autoResumeExhausted?: true },
  state: SessionChatState | undefined,
): void {
  bannerErrLog.error(
    'SDK error surfaced to user',
    JSON.stringify({
      sessionId,
      sdkError: fields.sdkError,
      message: fields.message,
      sdkSessionId: state?.sdkSessionId ?? null,
      model: state?.lastAgentMeta?.model ?? null,
      ...(fields.autoResumeExhausted ? { autoResumeExhausted: true } : {}),
    }),
  );
}

function logErrorBannerOutcome(
  sessionId: string,
  data: unknown,
  before: SessionChatState | undefined,
  after: SessionChatState | undefined,
): void {
  const errData = (data as { message?: string; sdkError?: string; reason?: string } | null) ?? {};
  if (errData.reason === ACP_ACTION_REQUIRED_REASON) return;
  const message = redactSensitiveText(errData.message ?? '');
  const sdkError = errData.sdkError ?? null;
  const suppression = errorBannerSuppression(data, before, after);
  if (suppression === null) {
    logErrorBannerSurfaced(sessionId, { sdkError, message }, after);
    return;
  }
  bannerErrLog.info(
    'SDK error suppressed (no banner shown)',
    JSON.stringify({
      sessionId,
      sdkError,
      message,
      isTerminal: isTerminalErrorData(data),
      suppressed: true,
      reason: suppression,
    }),
  );
}

function logAutoResumeHandoffBanner(
  sessionId: string,
  before: SessionChatState | undefined,
  after: SessionChatState | undefined,
): void {
  if (!before || !after || after.error === null || after.error === before.error) return;
  if (!hasAutoResumePendingCard(before) || hasAutoResumePendingCard(after)) return;
  logErrorBannerSurfaced(
    sessionId,
    { sdkError: null, message: redactSensitiveText(after.error), autoResumeExhausted: true },
    after,
  );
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
  ownsRemoteAuthRetry?: boolean;
  ownsRemoteListCache?: boolean;
}

function initGlobalListeners(options: GlobalListenerOptions = {}): void {
  if (globalListenersInitialized) return;
  globalListenersInitialized = true;
  const ownsRemoteAuthRetry = options.ownsRemoteAuthRetry !== false;

  const handleMakerEventRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const dataOwnerAtIngress = getDataOwnerGeneration();
    const payload = raw as MakerEventPayload;
    if (!payload?.sessionId || !payload.event) return;
    const { sessionId, event } = payload;
    if (isRetiredVisionNotice(event) || isBackgroundErrorNotice(event)) return;
    const persistId = payload.persistId;
    const resolvedContent = payload.resolvedContent;
    const toolResultIsError = typeof payload.toolResultIsError === 'boolean'
      ? payload.toolResultIsError
      : undefined;

    if (isTextDeltaEvent(event)) {
      enqueueTextDeltaPayload(sessionId, event, persistId, ingress);
      return;
    }
    if (isThinkingDeltaEvent(event)) {
      enqueueThinkingDeltaPayload(sessionId, event, persistId, ingress);
      return;
    }
    const deferNotification = isHighFrequencyStreamEvent(event);
    const isLiveStatusRefreshFrame =
      event.type === 'status' &&
      (event.data as Record<string, unknown> | undefined)?.isRunning === true &&
      !isTurnContinuationBoundaryEvent(event) &&
      (event.data as Record<string, unknown> | undefined)?.skipTurnReset !== true &&
      getOrCreateState(sessionId).agentStatus.isRunning === true;
    flushPendingTextDelta(sessionId, deferNotification || isLiveStatusRefreshFrame);

    if (event.type === 'session_id') {
      const persisted = payload.sdkSessionIdPersisted === true;
      const remote = Boolean(ingress.remoteDeviceId) || isRemoteSessionSticky(sessionId);
      if (persisted && remote) return;
      const sdkSessionId = typeof event.data === 'string' ? event.data : undefined;
      if (!sdkSessionId || sdkSessionId.length > 4096 || /[\r\n\0]/.test(sdkSessionId)) return;
      const current = getOrCreateState(sessionId);
      if (current.sdkSessionId === sdkSessionId) return;
      setState(sessionId, (s) => ({ ...s, sdkSessionId }));
      if (persisted || remote || isSidebarWindow()) return;
      if (!isDataOwnerGenerationCurrent(dataOwnerAtIngress)) return;
      sessionService
        .update(sessionId, { sdkSessionId })
        .catch((err) => log.warn('Failed to persist sdkSessionId:', err));
      return;
    }

    if (event.type === 'status') {
      const data = event.data as Record<string, unknown>;
      if (event.turnScope === 'background') {
        setState(sessionId, (s) => applyBackgroundStatus(s, data));
        return;
      }
      if (isOlderHostTurn(getOrCreateState(sessionId).lastHostTurn, event.hostTurn)) return;
      recordLiveTurnStatusEvent(sessionId);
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
      setState(
        sessionId,
        (s) => {
          if (isOlderHostTurn(s.lastHostTurn, event.hostTurn)) return s;
          const advancedHostTurn = Boolean(
            event.hostTurn && s.lastHostTurn
              && event.hostTurn.runtime === s.lastHostTurn.runtime
              && event.hostTurn.seq > s.lastHostTurn.seq,
          );
          const next = recordHostTurn(
            handleStatusUpdate(s, update, {
              forceTurnStart: advancedHostTurn,
              providerInitiatedTurn: event.source === 'claude-code' && data.providerInitiatedTurn === true,
            }),
            event.hostTurn,
          );
          if (isTurnContinuationBoundaryEvent(event) || update.skipTurnReset || update.isRunning) return next;
          return event.turnOrigin
            ? { ...next, lastStopWasIm: event.turnOrigin.surface === 'im' }
            : next;
        },
        { deferNotification: isLiveStatusRefreshFrame },
      );
      scheduleWakeBridgeReconciliation(sessionId);
      return;
    }

    let persistDeferredAfterDispatch = false;
    if (event.type === 'error') {
      const errData =
        (event.data as {
          sdkError?: string;
          message?: string;
          errorStatus?: number;
          reason?: string;
          processExit?: unknown;
        }) ?? {};
      const isAuthError =
        errData.sdkError === 'authentication_failed' ||
        errData.errorStatus === 401 ||
        (!errData.processExit && /authentication_error|invalid.*api.key|401/i.test(errData.message ?? ''));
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
        if (retryOwnerClientId && preSnap._authRetryAttemptedClientId === retryOwnerClientId) {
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
          const retryPlanMode = resolveMessageRetryPlanMode(
            sessionId,
            lastUser,
            preSnap.inputRecovery,
          );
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
                      ...(lastUser?.quotesEncoded === true ? { quotesEncoded: true } : {}),
                      agentReferences: lastUser?.agentReferences,
                      pastedTextRanges: lastUser?.pastedTextRanges,
                      slashCommandRanges: lastUser?.slashCommandRanges,
                      ...(lastUser?.replyQuote ? { replyQuote: lastUser.replyQuote } : {}),
                      ...(typeof retryPlanMode === 'boolean' ? { planMode: retryPlanMode } : {}),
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
              const beforeError = sessions.get(sessionId);
              setState(sessionId, (s) => handleStreamEvent(s, terminalErrorEvent));
              logErrorBannerOutcome(sessionId, event.data, beforeError, sessions.get(sessionId));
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
      if (
        ownsRemoteAuthRetry &&
        ((ownsGatewayProxyTokenRecovery && isCindyGatewayProxyTokenInvalid) ||
          (isAuthError && preSnap.remoteHostId && preSnap.agentKind === 'claude-code')) &&
        !preSnap._authRetryInFlight
      ) {
        persistDeferredAfterDispatch = true;
      }
    }

    dispatchStreamEventPayload(sessionId, event, persistId, resolvedContent, deferNotification, toolResultIsError);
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
    const errorData = event.type === 'error' ? event.data as Record<string, unknown> | null : null;
    const instance = errorData?.errorInstanceId;
    const syntheticReceipt = errorData?.reason === 'silent-stop-exhausted' && hostErrorReceiptRequired(sessionId)
      && typeof instance === 'string' && sessions.get(sessionId)?.errorInstanceId === instance;
    if (persistDeferredAfterDispatch || syntheticReceipt) {
      persistTurnErrorDeferredTracked(
        sessionId,
        event.data as Record<string, unknown> | null,
        event.agentMeta ?? null,
      );
    }

    if ((isProductTurnDoneEvent(event) || event.type === 'error') && event.turnScope !== 'background') {
      if (isProductTurnDoneEvent(event) || isTerminalErrorData(event.data)) {
        recordLiveTurnStatusEvent(sessionId);
      }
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
      const completedClientId = successful && typeof event.agentMeta?.replyToClientId === 'string'
        ? event.agentMeta.replyToClientId : null;
      recordGithubStarPromptCompletion(sessionId, completedClientId, dataOwnerAtIngress);
    }

    if (isProductTurnDoneEvent(event)) {
      notifyGatewayProxyTokenTurnSettled(sessionId);
      if (
        event.source === 'codex' &&
        (event.data as { silentStop?: boolean } | null | undefined)?.silentStop !== true
      ) {
        void reconcilePendingInteractions(sessionId).catch(() => undefined);
      }
      titleUpdateCallbacks.get(sessionId)?.();
      setState(sessionId, (s) =>
        s._authRetryCount || s._authRetryPersistOnProjectionError
          ? { ...s, _authRetryCount: 0, _authRetryPersistOnProjectionError: undefined }
          : s,
      );
      queueMicrotask(_trimMessagesIfNeeded);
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

  const handleMakerStatusRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; status?: string } | null;
    if (payload?.sessionId) getRemoteHistoryView(payload.sessionId)?.invalidate();
    const sessionId = payload?.sessionId;
    if (!sessionId || payload.status !== 'closed') return;
    recordLiveTurnStatusEvent(sessionId);
    invalidateBackgroundTaskReconcile(sessionId);
    cancelBackgroundTaskReconcile(sessionId);
    backgroundTaskStaleRetrySessions.delete(sessionId);
    bumpInteractionReconcileEpoch(sessionId);
    supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    flushPendingTextDelta(sessionId);
    setState(sessionId, forceFinalizeOnSessionClosed);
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

  const handleInteractionRequestRaw = (
    raw: unknown,
    ingress: LiveIngressContext = {},
    remoteSnapshotDeviceId?: string,
  ) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as {
      sessionId?: string;
      request?: { kind: string; requestId: string; persistId?: string; [k: string]: unknown };
      persistId?: string;
      fromPendingSnapshot?: boolean;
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
    flushPendingTextDelta(sessionId);
    const persistId =
      (typeof payload.persistId === 'string' && payload.persistId.trim() ? payload.persistId.trim() : undefined)
      ?? (typeof request.persistId === 'string' && request.persistId.trim() ? request.persistId.trim() : undefined);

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
          if (previous.some(p => p.requestId === permission.requestId)) return s;
          return { ...s, pendingAppPermissions: [...previous, permission] };
        });
        return;
      }
      const sharedProviderTrust = sharedProviderCredentialTrustInfo(request);
      const attachmentSummary = metadata?.hostOwnedConfirmation === 'task_action'
        ? parsePermissionAttachmentSummary(metadata.attachmentSummary)
        : undefined;
      const data: CCAgentPermissionRequestPayload = {
        sessionId,
        requestId: request.requestId,
        toolName: (request.toolName as string) ?? '',
        input: (request.input as Record<string, unknown>) ?? {},
        title: typeof request.title === 'string' ? request.title : undefined,
        displayName: typeof request.displayName === 'string' ? request.displayName : undefined,
        description: typeof request.description === 'string' ? request.description : undefined,
        suggestions: Array.isArray(request.suggestions) ? request.suggestions : undefined,
        ...(sharedProviderTrust ? { sharedProviderTrust } : {}),
        ...(attachmentSummary ? { attachmentSummary } : {}),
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
      const data: CCAgentAskUserQuestionPayload & { delivery?: 'async'; isBlocking?: boolean; fromPendingSnapshot?: boolean } = {
        sessionId,
        requestId: request.requestId,
        questions: request.questions as CCAgentAskUserQuestionPayload['questions'],
        ...(request.delivery === 'async' ? { delivery: 'async' as const } : {}),
        ...(request.isBlocking === false ? { isBlocking: false } : {}),
        ...(payload.fromPendingSnapshot === true ? { fromPendingSnapshot: true } : {}),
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
      const draft = request.draft as PendingIssueConfirm['draft'] | undefined;
      const rawEnv = request.env as
        | (Omit<PendingIssueConfirm['env'], 'region' | 'harness' | 'modelId'> & {
            region?: unknown;
            harness?: unknown;
            modelId?: unknown;
          })
        | undefined;
      const submissionIdentity = parseIssueSubmissionIdentity(request.submissionIdentity);
      if (!draft || !rawEnv || !submissionIdentity) return;
      const githubUserIdentity =
        submissionIdentity.kind === 'platform'
          ? parseOptionalGithubUserIdentity(request.githubUserIdentity)
          : undefined;
      const suggestedPublicName =
        submissionIdentity.kind === 'platform'
          ? parseIssueSuggestedPublicName(request.suggestedPublicName)
          : undefined;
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
      const parsed = parseGhostGrantConfirmRequest(request);
      if (!parsed) return;
      setState(sessionId, (s) => {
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
  applyInteractionRequestRef = (raw, source) =>
    handleInteractionRequestRaw(raw, {}, source?.remoteDeviceId);

  const handleInteractionDismissedRaw = (raw: unknown, ingress: LiveIngressContext = {}) => {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; requestId?: string; reason?: string } | null;
    if (!payload?.sessionId || !payload.requestId) return;
    const dismissPayload = payload as {
      sessionId: string;
      requestId: string;
      reason?: string;
      resolvedAs?: 'allow' | 'deny';
      decision?: unknown;
      withdrawalReason?: string;
    };
    const data = {
      sessionId: dismissPayload.sessionId,
      requestId: dismissPayload.requestId,
      reason: dismissPayload.reason ?? 'mode_changed_to_bypassPermissions',
      resolvedAs: dismissPayload.resolvedAs ?? 'deny',
      decision: dismissPayload.decision,
      withdrawalReason: dismissPayload.withdrawalReason,
    };
    const sessionId = payload.sessionId;
    const deviceId = ingress.remoteDeviceId;
    const previous = sessions.get(sessionId);
    const sourceDeviceId = deviceId && (getStickySessionDeviceId(sessionId) ?? remoteProjectsStore.getSessionDeviceId(sessionId));
    const applyRemovals = previous && deviceId && deviceId === sourceDeviceId
      ? captureRemoteInteractionRemovals(sessionId, deviceId) : undefined;
    setState(sessionId, (s) =>
      handleStreamEvent(s, { sessionId, type: 'permission_dismissed', data }),
    );
    const current = sessions.get(sessionId);
    if (applyRemovals && previous && current && current !== previous) {
      applyRemovals((kind, requestId) => {
        if (requestId !== dismissPayload.requestId) return false;
        const pending = kind === 'permission' ? allPendingPermissions : allPendingQuestions;
        return pending(previous).some((request) => request.requestId === requestId)
          && !pending(current).some((request) => request.requestId === requestId);
      });
    }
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

  function handleMessageCreatedRaw(raw: unknown, ingress: LiveIngressContext = {}): void {
    if (!isCurrentLiveIngress(ingress)) return;
    const payload = raw as { sessionId?: string; message?: Message } | null;
    if (!payload?.sessionId || !payload.message) return;
    const { sessionId, message } = payload;
    getRemoteHistoryView(sessionId)?.invalidate();
    if (isBeforeOrAtRendererClearBoundary(sessionId, message.createdAt)) return;
    const clear = currentLocalHistoryClear(sessionId);
    if (clear?.pending && Date.parse(message.createdAt) > clear.boundary) clear.received.add(message.clientId);
    const [mapped] = mapServerMessages([message]);
    if (!mapped) return;
    if (mapped.role === 'tool_use' || mapped.role === 'tool_result') durableToolRows.add(mapped);
    traceRemoteSendEcho(mapped.clientId, mapped.role);
    const optimisticRecord = mapped.clientId
      ? remoteOptimisticSendRecords(sessionId)?.get(mapped.clientId)
      : undefined;
    const ownedQueueInput = mapped.role === 'user' && optimisticRecord?.deliveryMode === 'queue';
    const shouldCheckPreHydrationRemoteOutbox =
      mapped.role === 'user' &&
      !isDesktopRemoteOutboxHydrated() &&
      (Boolean(ingress.remoteDeviceId) || getStickySessionDeviceId(sessionId) !== undefined);
    if (
      mapped.clientId &&
      (optimisticRecord !== undefined ||
        hasPersistedRemoteOutboxMessage(sessionId, mapped.clientId) ||
        shouldCheckPreHydrationRemoteOutbox)
    ) {
      clearRemoteOptimisticSend(sessionId, mapped.clientId, {
        delivered: mapped.role === 'user',
        forceRemovePersisted: shouldCheckPreHydrationRemoteOutbox,
      });
    }
    if (ownedQueueInput) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
    const current = getOrCreateState(sessionId);
    const existingPreIndex = current.messages.findLastIndex(
      (candidate) => candidate.clientId === mapped.clientId,
    );
    const existing = existingPreIndex >= 0 ? current.messages[existingPreIndex] : undefined;
    if (existing?.cacheHydrated || existing?.cacheReceipt) {
      mapped.cacheHydrated = false;
      mapped.cacheReceipt = message.cacheReceipt;
    }
    if (mapped.systemCardType?.startsWith('cindy-make')) {
      const existingIndex = existingPreIndex;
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
        const existingIdx = s.messages.findLastIndex((m) => m.clientId === mapped.clientId);
        const existing = existingIdx >= 0 ? s.messages[existingIdx] : undefined;
        const canHydrateInPlace =
          existing !== undefined &&
          existing.role === mapped.role &&
          (mapped.role === 'tool_use' || mapped.role === 'tool_result');
        if (canHydrateInPlace) {
          const hydrated = hydratePersistedMessage(existing, mapped, hydrateOptions);
          if (hydrated.content === mapped.content && hydrated.toolInput === mapped.toolInput) durableToolRows.add(hydrated);
          if (hydrated === existing) return s;
          const nextMessages = s.messages.slice();
          nextMessages[existingIdx] = hydrated;
          const prevMeta = messageArrayMetaCache.get(s.messages);
          if (prevMeta) {
            const preservesTimeline =
              hydrated.clientId === existing.clientId &&
              hydrated.createdAt === existing.createdAt &&
              hydrated.rowid === existing.rowid;
            setMessageArrayMeta(nextMessages, {
              ...prevMeta,
              sortedUnique: prevMeta.sortedUnique && preservesTimeline,
            });
          }
          return {
            ...s,
            messages: nextMessages,
            isFirstMessage: mapped.role === 'user' ? false : s.isFirstMessage,
          };
        }
        const queuedForMapped =
          mapped.role === 'user'
            ? s.pendingQueue.find((item) => item.clientId === mapped.clientId)
            : undefined;
        const mappedPlanMode =
          mapped.role === 'user' && typeof mapped.retryPlanMode !== 'boolean'
            ? typeof queuedForMapped?.createOpts.planMode === 'boolean'
              ? queuedForMapped.createOpts.planMode
              : getSentMessagePlanMode(sessionId, mapped.clientId)
            : undefined;
        const mappedWithRetryMeta =
          typeof mappedPlanMode === 'boolean'
            ? { ...mapped, retryPlanMode: mappedPlanMode }
            : mapped;
        const merged = mergeMessages([mappedWithRetryMeta], s.messages, hydrateOptions);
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
    const mergedState = sessions.get(sessionId);
    if (mergedState) {
      if (mapped.role === 'user' && isRemoteSessionSticky(sessionId)) {
        const remainingRecords = remoteOptimisticSendRecords(sessionId);
        if (remainingRecords) {
          for (const [clientId, record] of remainingRecords) {
            if (
              clientId !== mapped.clientId &&
              record.accepted &&
              !record.currentlyQueued &&
              record.absentFromHostQueue &&
              !record.reconciledAfterLaterUser &&
              mergedState.messages.some((message) => message.clientId === clientId && message.isPendingPersist)
            ) {
              record.reconciledAfterLaterUser = true;
              record.reconcileImmediatelyOnAbsence = true;
              scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId, 0);
            }
          }
        }
      }
      if (_isBackgroundOnlySession(sessionId)) _ensureSoftEvictionTimer();
      _capUnopenedSessionMessages(sessionId, mergedState);
    }
  }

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
      mediaValueEstimates?: unknown;
    } | null;
    if (!p?.sessionId || !p.clientId) return;
    getRemoteHistoryView(p.sessionId)?.invalidate();
    if (p.mediaValueEstimates !== undefined) {
      const estimates = mediaValueEstimates(p.mediaValueEstimates);
      const { sessionId, clientId } = p;
      setState(sessionId, (s) => {
        const idx = s.messages.findIndex((m) => m.clientId === clientId && m.role === 'user');
        if (idx < 0) return s;
        const msgs = s.messages.slice();
        const { mediaValueEstimates: _previous, ...rest } = msgs[idx];
        msgs[idx] = estimates.length ? { ...rest, mediaValueEstimates: estimates } : rest;
        return { ...s, messages: msgs };
      });
      return;
    }
    const turnCostIsEstimate = p.turnCostIsEstimate === true;
    const turnUsageDetails = normalizeTurnUsageDetails(p.turnUsageDetails, turnCostIsEstimate);
    const normalizedTurnMoney = normalizeRegionalMoney(p.turnMoney);
    const legacyTurnCostUsd =
      typeof p.turnCostUsd === 'number' && p.turnCostUsd > 0
        ? resolveEstimatedTurnCostUsd(p.turnCostUsd, turnCostIsEstimate, turnUsageDetails)
        : undefined;
    const turnMoney =
      normalizedTurnMoney ??
      (legacyTurnCostUsd !== undefined ? legacyUsdMoney(legacyTurnCostUsd, turnCostIsEstimate) : undefined);
    const { sessionId, clientId } = p;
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

  bindIpc(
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
      if (push.channel === PLUGIN_PREVIEW_OPEN_CHANNEL) {
        if (!isSidebarWindow() && !isSecondaryWindow()) handleRemotePreviewPush(raw, localOwnerStamp);
        return;
      }
      const inboundPayload = push.payload as {
        sessionId?: string;
        patch?: Record<string, unknown>;
        attention?: unknown;
      } | null;
      const inboundSid = inboundPayload?.sessionId;
      const terminalPatch =
        push.channel === 'local-db:sessions:patched' &&
        push.deviceId !== undefined &&
        typeof inboundSid === 'string' &&
        (inboundPayload?.patch?.status === 'deleted' ||
          inboundPayload?.patch?.status === 'archived');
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
        } else if (
          push.channel === 'local-db:sessions:activity' &&
          inboundPayload?.attention === true &&
          !isScopedPeer(push.deviceId)
        ) {
          const tombstone = remoteTerminalSessionTombstones.get(remoteActionableActivityKey(inboundSid, push.deviceId));
          if (tombstone?.status === 'archived') {
            tombstone.missedAttention = {
              owner: getDataOwnerGeneration(),
              lifecycleEpoch: remoteProjectsStore.getDeviceLifecycleEpoch(push.deviceId),
            };
          }
        }
        return;
      }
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
                void reconcileRemoteMessages(sessionId, {
                  force: true, repair: true, freshHistory: true, preserveClientIds,
                });
                return;
              }
              if (!state.historyLoaded) {
                if (
                  !_activeViewSessions.has(sessionId) &&
                  _isBackgroundOnlySession(sessionId) &&
                  !_historyFetchInFlight.has(sessionId) &&
                  !_historyLoadOrigin.has(sessionId)
                ) {
                  bumpMessagesEpoch(sessionId);
                  return;
                }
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
          const p = push.payload as { sessionId?: string; patch?: Record<string, unknown> } | null;
          if (push.deviceId && p?.sessionId && p.patch) {
            applySessionRebalancePreferencePatch(p.sessionId, p.patch, push.deviceId);
            const terminal = p.patch.status === 'deleted' || p.patch.status === 'archived';
            if (!terminal && isRemoteTerminalSessionTombstoned(p.sessionId, push.deviceId)) {
              if (p.patch.status === 'active') requestRemoteReseed(push.deviceId);
              break;
            }
            const ownsSession = getStickySessionDeviceId(p.sessionId) === push.deviceId;
            const applyDeletedRemovals = p.patch.status === 'deleted' && ownsSession
              ? captureRemoteInteractionRemovals(p.sessionId, push.deviceId, 'deleted-session') : undefined;
            if (ownsSession && Object.prototype.hasOwnProperty.call(p.patch, 'clearedAt')) {
              observeRemoteInputClearBoundary(p.sessionId, p.patch.clearedAt);
              if (!terminal && typeof p.patch.clearedAt === 'string' && getRemoteHistoryView(p.sessionId)) {
                reloadMessages(p.sessionId);
              }
            }
            remoteProjectsStore.applyPatch(push.deviceId, p.sessionId, p.patch);
            if (terminal && ownsSession) {
              removeRemoteSessionActivityEntry(p.sessionId, push.deviceId);
              _purgeSession(p.sessionId, { remoteSession: true });
              applyDeletedRemovals?.(() => true);
              break;
            }
            if (sessions.has(p.sessionId)) {
              mirrorSessionFields(p.sessionId, p.patch);
            }
            if (terminal) {
              removeRemoteSessionActivityEntry(p.sessionId, push.deviceId);
              discardQueueComposerEditSession(p.sessionId, {
                expectedDeviceId: push.deviceId,
                ignoreSaving: true,
                releaseLock: true,
              });
            }
          }
          break;
        }
        case 'local-db:sessions:activity': {
          if (push.deviceId) {
            const p = push.payload as { sessionId?: string; phase?: string; lastActivityAtMs?: number } | null;
            const turnStartedAtMs = p?.phase === 'error' && p.lastActivityAtMs === undefined
              ? remoteProjectsStore.getDeviceSessions(push.deviceId).find(row => row.id === p.sessionId)?.activeTurnStartedAt
              : undefined;
            applyRemoteSessionActivity(push.deviceId, push.payload, turnStartedAtMs);
          }
          break;
        }
        case 'local-db:sessions:created':
          if (push.deviceId) requestRemoteReseed(push.deviceId);
          break;
        case 'local-db:session:error-persisted': {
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

  {
    const unsub = remoteProjectsStore.subscribe(() => {
      for (const [sessionId, entry] of remoteHistoryViews) {
        const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
        if (deviceId) entry.view?.setNetworkAvailable(!isRemoteDeviceMarkedDisconnected(deviceId));
      }
      observeRemoteInputClearBoundariesFromSnapshot();
      releaseArchivedRemoteTerminalTombstones();
      reconcileOpenSessionOrigins();
      const remoteOutboxSessionIds = new Set([
        ...remoteOptimisticSends.keys(),
        ...remoteClearFences.keys(),
      ]);
      for (const sessionId of remoteOutboxSessionIds) {
        clearRemoteInputProjectionProbeFailure(sessionId);
        void retryRemoteClearFence(sessionId);
        if (!remoteOptimisticRetryTimers.has(sessionId)) void pumpRemoteOptimisticSends(sessionId);
      }
      probeExpiredUncertainRemoteClearAcks();
    });
    ipcUnsubscribers.push(typeof unsub === 'function' ? unsub : () => {});
  }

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
      const change = raw as {
        status?: string; dataPathChangedDeviceId?: string; directDataDeviceIds?: string[];
      } | null;
      const relayRecovered = remoteOutboxRelayUnavailable && change?.status === 'online';
      if (relayRecovered) remoteQueueHistoryReconnects += 1;
      if (!remoteOutboxRelayUnavailable && change?.status !== 'online') markInterruptedInputQueries();
      const recheckRecovered = captureUnreachableRemoteSettling();
      const previousDirectDevices = remoteOutboxDirectDevices;
      remoteOutboxRelayUnavailable = change?.status !== 'online';
      remoteOutboxDirectDevices = new Set(change?.directDataDeviceIds);
      recheckRecovered();
      for (const deviceId of previousDirectDevices) {
        if (isRemoteOutboxTransportDown(deviceId)) markInterruptedInputQueries(deviceId);
      }
      if (relayRecovered) invalidateRemoteQueueConfirmations(undefined, true);
      if (change?.status !== 'online' || change.dataPathChangedDeviceId) {
        invalidateRemoteQueueConfirmations(change?.dataPathChangedDeviceId);
      }
      if (change?.status !== 'online') {
        for (const sessionId of remoteOptimisticSends.keys()) {
          const head = firstUnacceptedRemoteOptimisticSend(sessionId);
          if (head?.localDelivery && head.autoRecheckUntil && remoteOutboxDirectDevices.has(head.deviceId)
              && !previousDirectDevices.has(head.deviceId)) pumpRemoteOptimisticSendsAfterCurrent(sessionId);
        }
        return;
      }
      const remoteOutboxSessionIds = new Set([
        ...remoteOptimisticSends.keys(),
        ...remoteClearFences.keys(),
      ]);
      for (const sessionId of remoteOutboxSessionIds) {
        clearRemoteInputProjectionProbeFailure(sessionId);
        void retryRemoteClearFence(sessionId);
        pumpRemoteOptimisticSendsAfterCurrent(sessionId);
      }
      probeExpiredUncertainRemoteClearAcks();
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
      const recheckRecovered = captureUnreachableRemoteSettling();
      remotePresenceOnlineByDevice.set(presence.deviceId, presence.online === true);
      recheckRecovered();
      if (wasOnline !== presence.online) {
        invalidateRemoteQueueConfirmations(presence.deviceId);
      }
      if (wasOnline !== false && presence.online !== true) markInterruptedInputQueries(presence.deviceId);
      if (presence.online !== true) return;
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
      probeExpiredUncertainRemoteClearAcks(presence.deviceId);
    },
    'device-link-presence-changed-for-outbox',
  );

  const offSessionPatch = window.electronAPI.localDb.sessionsPush?.onPatched?.(({ sessionId, patch }, ownerStamp) => {
    if (!isCurrentLocalLiveIngress(ownerStamp)) return;
    if (patch.status === 'archived' || patch.status === 'deleted') {
      discardQueueComposerEditSession(sessionId, {
        expectedDeviceId: null,
        ignoreSaving: true,
        releaseLock: true,
      });
    }
    if (typeof patch.clearedAt === 'string') {
      applyLocalHistoryClearPatch(sessionId, patch.clearedAt);
    }
  });
  if (offSessionPatch) ipcUnsubscribers.push(offSessionPatch);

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
      const p = raw as { sessionId?: string; persistId?: string; errorInstanceId?: string } | null;
      if (!p?.sessionId) return;
      applyErrorPersistedDirtySignal(
        p.sessionId,
        typeof p.persistId === 'string' ? p.persistId : undefined, p.errorInstanceId,
      );
      if (typeof p.persistId === 'string' && p.persistId
        && (!hostErrorReceiptRequired(p.sessionId) || (p.errorInstanceId
          && p.errorInstanceId === sessions.get(p.sessionId)?.errorInstanceId))) {
        loadActivePersistedErrorRow(p.sessionId, p.persistId, true);
      }
    },
    'local-db-session-error-persisted',
  );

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
        const queuedItem = s.pendingQueue.find((item) => item.clientId === p.clientId);
        const queuedPlanMode =
          typeof queuedItem?.createOpts.planMode === 'boolean'
            ? queuedItem.createOpts.planMode
            : getSentMessagePlanMode(p.sessionId!, p.clientId!);
        if (s.messages.some((m) => m.clientId === p.clientId)) {
          return {
            ...s,
            messages: s.messages.map((m) =>
              m.clientId === p.clientId
                ? {
                    ...m,
                    blockedByGhost: blocked,
                    isPendingPersist: false,
                    ...(typeof m.retryPlanMode !== 'boolean' &&
                    typeof queuedPlanMode === 'boolean'
                      ? { retryPlanMode: queuedPlanMode }
                      : {}),
                  }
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
          ...(queuedItem?.chatMessage.retryFiles
            ? { retryFiles: queuedItem.chatMessage.retryFiles }
            : {}),
          ...(queuedItem?.chatMessage.retryMentions
            ? { retryMentions: queuedItem.chatMessage.retryMentions }
            : {}),
          ...(typeof queuedPlanMode === 'boolean' ? { retryPlanMode: queuedPlanMode } : {}),
        };
        return { ...s, messages: [...s.messages, appended] };
      });
    },
    'ghosts-user-message-blocked',
  );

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
        ...(tone === 'error' ? {} : { duration: text.length <= 24 ? 3000 : 6000 }),
        source: { name: p.name, ...(p.iconDataUrl ? { iconDataUrl: p.iconDataUrl } : {}) },
      });
    },
    'ghosts-notify',
  );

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
        slot?: string;
        reload?: true;
        pauseWhenHidden?: true;
      } | null;
      if (!p || typeof p.name !== 'string') return;
      if (typeof p.sessionId !== 'string' || typeof p.url !== 'string') return;
      const pluginPreview = isPluginInstanceKey(p.ghostId) && isDataOwnerPushStampCurrent(ownerStamp)
        ? {
            instanceId: p.ghostId,
            ownerStamp,
            ...(p.reuseExisting === true ? { reuseExisting: true as const } : {}),
            ...(isValidPluginPreviewSlot(p.slot) ? { slot: p.slot } : {}),
            ...(p.reload === true ? { reload: true as const } : {}),
            ...(p.pauseWhenHidden === true ? { pauseWhenHidden: true as const } : {}),
          }
        : undefined;
      void openUrlInSidebarBrowser(p.sessionId, p.url, { userInitiated: false, pluginPreview }).catch(() => {
      });
      toast.info(i18n.t('chat.ghostPreview.opened'), {
        duration: 3000,
        source: { name: p.name, ...(p.iconDataUrl ? { iconDataUrl: p.iconDataUrl } : {}) },
      });
    },
    'ghosts-preview-open',
  );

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
      });
    },
    'ghosts-task-view-open',
  );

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
      invalidateBackgroundTaskReconcile(p.sessionId);
      backgroundTaskStaleRetrySessions.delete(p.sessionId);
      if (isRemoteSessionSticky(p.sessionId)) return;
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

function __teardownGlobalListeners(): void {
  resetIdlePlanDiscovery();
  releaseAllRemoteHistoryViews();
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
  steerImageNames.clear();
  remoteHistoryPrefetchedAt.clear();
  remoteHistoryPrefetchNegativeCache.clear();
  _viewedSessions.clear();
  clearDeferredStateNotificationTimer();
  pendingDeferredStateNotifications.clear();
  pendingDeferredLightSessions.clear();
  _pendingErrorClearOnLeave.clear();
  _activeErrorReads.clear();
  _deferredTurnErrorPersist.clear();
  _liveErrorEpoch.clear();
  _staleDeferredErrorPersistIds.clear();
  _disposedLiveErrorIntents.clear();
  remotePresenceOnlineByDevice.clear();
  remoteOutboxRelayUnavailable = false;
  remoteOutboxDirectDevices = new Set();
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
  expiredUncertainRemoteClearAcks.clear();
  remoteOptimisticMaterializationRecoveries.clear();
  syncRemoteOptimisticAttachmentUrls();
  remoteOptimisticPumps.clear();
  remoteOptimisticLocallyRemoved.clear();
  clearQueueChanges();
  remoteClearInFlight.clear();
  remoteInputProjectionRequests.clear();
  remoteInputProjectionProbeStateBySession.clear();
  remoteInputClearBoundaryBySession.clear();
  rendererClearBoundaryBySession.clear();
  localHistoryClears.clear();
  rendererClearGenerationBySession.clear();
}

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
  clearUserMessageEditDrafts(sessionId, clientIds);
  for (const listener of messageRemovalListeners.get(sessionId) ?? []) listener(clientIds);
}

function notifyRewoundMessages(sessionId: string, clientId: string): void {
  const messages = sessions.get(sessionId)?.messages ?? [];
  const index = messages.findIndex((message) => message.clientId === clientId);
  if (index >= 0) {
    notifyMessageRemovals(sessionId, messages.slice(index).map((message) => message.clientId));
  }
}

function allPendingPermissions(state: SessionChatState): PendingPermission[] {
  return state.pendingPermission ? [state.pendingPermission, ...state.pendingPermissionQueue] : [];
}

function permissionCards([current, ...pendingPermissionQueue]: PendingPermission[]) {
  return { pendingPermission: current ?? null, pendingPermissionQueue };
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

function restoreParkedQuestion(patch: Partial<SessionChatState>): Partial<SessionChatState> {
  const [next, ...rest] = patch.parkedProtectedAsks ?? [];
  if (!next || patch.pendingAskUser || patch.protectedAskUser) return patch;
  return { ...patch, protectedAskUser: next, parkedProtectedAsks: rest, askUserViewerState: 'expanded' };
}

function upsertPendingQuestion(state: SessionChatState, question: PendingAskUser): Partial<SessionChatState> {
  const queue = allPendingQuestions(state);
  const index = queue.findIndex((q) => q.requestId === question.requestId);
  const next = index < 0 ? [...queue, question] : queue.map((q, i) => i === index ? question : q);
  const selected = question.delivery !== 'async' || !state.pendingAskUser || state.pendingAskUser.requestId === question.requestId
    ? question : state.pendingAskUser;
  const patch = questionSelection(state, next, selected);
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

function selectLightState(state: SessionChatState, sessionId: string): SessionChatLightState {
  const queueHead = state.inputRecovery?.kind === 'queue-head'
    ? queueRowAtFront(state.pendingQueue, state.inputRecovery.clientId, state.queueHoldPerMessage) : undefined;
  return {
    agentSwitchIntent: state.agentSwitchIntent,
    agentStatus: state.agentStatus,
    isStreaming: state.isStreaming,
    error: state.error,
    usageLimitRecovery: state.usageLimitRecovery,
    errorSourceProviderId: state.errorSourceProviderId,
    errorReason: state.errorReason,
    actionRequired: state.actionRequired,
    reconnectHandoff: state.reconnectHandoff,
    toolLoop: state.toolLoop,
    outputLimit: state.outputLimit,
    recoverableError: state.recoverableError,
    errorRetryText: state.errorRetryText,
    activeTurnRecovery: state.inputRecovery?.kind === 'active-turn',
    inputNotDispatched: state.inputRecovery?.kind === 'queue-head'
      && queueHead?.clientId === state.inputRecovery.clientId,
    blockedQueueHeadClientId: resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: state.inputRecovery,
      queueHeadClientId: queueHead?.clientId,
      error: state.error,
      recoverableError: state.recoverableError,
    }),
    failedLocalCodexProviderId: state.inputRecovery?.kind === 'queue-head' && queueHead?.clientId === state.inputRecovery.clientId
      ? state.inputRecovery.failedLocalCodexProviderId : undefined,
    worktreeRestoreRecheckKey: worktreeRestoreRecheckKey(state.error, state.inputRecovery),
    queueHeadRetry: state.inputRecovery?.kind === 'queue-head'
      && queueHead?.clientId === state.inputRecovery.clientId
      && !queueHead.origin && !queueHead.originalSyntheticTrigger && !queueHead.sourcePlugin,
    errorCanContinue: state.errorCanContinue,
    errorInstanceId: state.errorInstanceId,
    errorPersistId: state.errorPersistId,
    liveErrorPersistedRow: state.liveErrorPersistedRow,
    liveErrorPersistedRowPending: state.liveErrorPersistedRowPending === true,
    disposedErrorPersistId: state.disposedErrorPersistId,
    credentialSwitchWait: state.credentialSwitchWait,
    usageLimitWait: state.usageLimitWait,
    networkRecoveryWait: state.networkRecoveryWait,
    continuationInFlightClientId: state.continuationInFlightClientId,
    continuationTurnClientId: state.continuationTurnClientId,
    continuationInFlightProjectionCapability: state.continuationInFlightProjectionCapability,
    isLoadingMore: state.isLoadingMore,
    hasMoreMessages: state.hasMoreMessages,
    historyWindowHasIsland: state.historyWindowIslands.length > 0,
    isFirstMessage: state.isFirstMessage,
    historyLoaded: state.historyLoaded,
    pendingPermission: state.pendingPermission,
    pendingAskUser: visibleAskUser(state),
    pendingAskUserQueue: state.pendingAskUserQueue,
    pendingPluginSetup: state.pendingPluginSetup,
    pendingPluginSetupQueue: state.pendingPluginSetupQueue,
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
    queueHoldPerMessage: state.queueHoldPerMessage,
    queuePaused: withTimeoutRecoveryPause(sessionId, state).queuePaused,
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

function lightStateEqualsExceptAgentStatus(
  a: SessionChatLightState,
  b: SessionChatLightState,
): boolean {
  return (
    a.agentSwitchIntent === b.agentSwitchIntent &&
    a.isStreaming === b.isStreaming &&
    a.error === b.error &&
    a.usageLimitRecovery === b.usageLimitRecovery &&
    a.errorSourceProviderId === b.errorSourceProviderId &&
    a.errorReason === b.errorReason &&
    a.actionRequired === b.actionRequired &&
    a.reconnectHandoff === b.reconnectHandoff &&
    a.toolLoop === b.toolLoop &&
    a.outputLimit === b.outputLimit &&
    a.recoverableError === b.recoverableError &&
    a.errorRetryText === b.errorRetryText &&
    a.worktreeRestoreRecheckKey === b.worktreeRestoreRecheckKey &&
    a.activeTurnRecovery === b.activeTurnRecovery &&
    a.queueHeadRetry === b.queueHeadRetry &&
    a.inputNotDispatched === b.inputNotDispatched &&
    a.blockedQueueHeadClientId === b.blockedQueueHeadClientId &&
    a.failedLocalCodexProviderId === b.failedLocalCodexProviderId &&
    a.errorCanContinue === b.errorCanContinue &&
    a.errorInstanceId === b.errorInstanceId &&
    a.errorPersistId === b.errorPersistId &&
    a.liveErrorPersistedRow === b.liveErrorPersistedRow &&
    a.liveErrorPersistedRowPending === b.liveErrorPersistedRowPending &&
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
    a.pendingAskUserQueue === b.pendingAskUserQueue &&
    a.pendingPluginSetup === b.pendingPluginSetup &&
    a.pendingPluginSetupQueue === b.pendingPluginSetupQueue &&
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
    a.queueHoldPerMessage === b.queueHoldPerMessage &&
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

function lightStateEquals(a: SessionChatLightState, b: SessionChatLightState): boolean {
  return a.agentStatus === b.agentStatus && lightStateEqualsExceptAgentStatus(a, b);
}

function shellLightStateEquals(a: SessionChatLightState, b: SessionChatLightState): boolean {
  return (
    agentStatusShellFieldsEqual(a.agentStatus, b.agentStatus) &&
    lightStateEqualsExceptAgentStatus(a, b)
  );
}

function selectLiveTelemetry(state: SessionChatState): SessionLiveTelemetry {
  const { agentStatus } = state;
  return {
    tokenUsage: agentStatus.tokenUsage,
    costUsd: agentStatus.costUsd,
    outputTokens: agentStatus.outputTokens,
    generationDurationMs: agentStatus.generationDurationMs,
    generationActive: agentStatus.generationActive,
    generationReliable: agentStatus.generationReliable,
    tokenSpeed: agentStatus.tokenSpeed,
  };
}

function liveTelemetryEquals(a: SessionLiveTelemetry, b: SessionLiveTelemetry): boolean {
  return (
    a.tokenUsage === b.tokenUsage &&
    a.costUsd === b.costUsd &&
    a.outputTokens === b.outputTokens &&
    a.generationDurationMs === b.generationDurationMs &&
    a.generationActive === b.generationActive &&
    a.generationReliable === b.generationReliable &&
    a.tokenSpeed === b.tokenSpeed
  );
}

function getLightSnapshot(sessionId: string): SessionChatLightState {
  const state = getOrCreateState(sessionId);
  const cached = lightSnapshotCache.get(sessionId);
  if (cached && cached.source === state) return cached.snapshot;
  const next = selectLightState(state, sessionId);
  if (cached && lightStateEquals(cached.snapshot, next)) {
    cached.source = state;
    return cached.snapshot;
  }
  lightSnapshotCache.set(sessionId, { source: state, snapshot: next });
  return next;
}

export interface PendingInteractionContent extends Pick<
  SessionChatState,
  | 'pendingAskUser'
  | 'pendingAskUserQueue'
  | 'pendingPermission'
  | 'pendingPermissionQueue'
  | 'pendingPlanReview'
  | 'pendingPluginSetup'
  | 'pendingPluginSetupQueue'
  | 'pendingInputHandoff'
  | 'pendingIssueConfirm'
  | 'pendingRenameSessionsConfirm'
  | 'pendingGhostGrantConfirm'
  | 'pendingGhostGrantConfirmQueue'
  | 'pendingRemoteDesktopConfirmation'
  | 'pendingRemoteDesktopConfirmationQueue'
  | 'pendingAppPermissions'
  | 'historyLoaded'
  | 'hasMoreMessages'
  | 'remoteHostId'
  | 'error'
  | 'errorReason'
> {
  firstMessageId: string | null;
  startedAnswerIds: string;
}

function questionDraftFor(state: SessionChatState, requestId: string): AskUserDraft | undefined {
  return [state.protectedAskUser?.draft, state.askUserDraft, state.askUserDrafts?.[requestId]]
    .find((draft) => draft?.requestId === requestId) ?? undefined;
}

function hasStartedAnswer(draft: AskUserDraft | undefined): boolean {
  return Boolean(draft && (draft.attachments?.length || draft.selectedLabels?.length
    || draft.skippedKeys?.length || Object.keys(draft.answers).length));
}

function hasUnsentAnswer(state: SessionChatState): boolean {
  if (state.pendingPlanReview?.annotations?.length) return true;
  return [
    ...allPendingQuestions(state).map((question) => questionDraftFor(state, question.requestId)),
    state.protectedAskUser?.draft,
    ...(state.parkedProtectedAsks ?? []).map((parked) => parked.draft),
  ].some((draft) => hasStartedAnswer(draft) || Boolean(draft?.customInput?.trim()));
}

registerUnsentWork('question', () => [...sessions.values()].some(hasUnsentAnswer));

function peekPendingInteractions(sessionId: string): PendingInteractionContent | null {
  const state = sessions.get(sessionId);
  if (!state) return null;
  return {
    pendingAskUser: visibleAskUser(state),
    pendingAskUserQueue: state.pendingAskUserQueue,
    pendingPermission: state.pendingPermission,
    pendingPermissionQueue: state.pendingPermissionQueue,
    pendingPlanReview: state.pendingPlanReview,
    pendingPluginSetup: state.pendingPluginSetup,
    pendingPluginSetupQueue: state.pendingPluginSetupQueue,
    pendingInputHandoff: state.pendingInputHandoff,
    pendingIssueConfirm: state.pendingIssueConfirm,
    pendingRenameSessionsConfirm: state.pendingRenameSessionsConfirm,
    pendingGhostGrantConfirm: state.pendingGhostGrantConfirm,
    pendingGhostGrantConfirmQueue: state.pendingGhostGrantConfirmQueue,
    pendingRemoteDesktopConfirmation: state.pendingRemoteDesktopConfirmation,
    pendingRemoteDesktopConfirmationQueue: state.pendingRemoteDesktopConfirmationQueue,
    pendingAppPermissions: state.pendingAppPermissions,
    historyLoaded: state.historyLoaded,
    hasMoreMessages: state.hasMoreMessages,
    remoteHostId: state.remoteHostId,
    error: state.lastStopWasSideTask ? null : state.error,
    errorReason: state.errorReason,
    firstMessageId: state.messages[0]?.clientId ?? null,
    startedAnswerIds: allPendingQuestions(state)
      .filter((question) => hasStartedAnswer(questionDraftFor(state, question.requestId)))
      .map((question) => question.requestId).join('\n'),
  };
}

function peekQuestionDraft(sessionId: string, requestId: string): AskUserDraft | undefined {
  const state = sessions.get(sessionId);
  return state && questionDraftFor(state, requestId);
}

function subscribePendingInteractions(listener: () => void): () => void {
  pendingInteractionListeners.add(listener);
  return () => { pendingInteractionListeners.delete(listener); };
}

function getShellLightSnapshot(sessionId: string): SessionChatLightState {
  const state = getOrCreateState(sessionId);
  const cached = shellLightSnapshotCache.get(sessionId);
  if (cached && cached.source === state) return cached.snapshot;
  const next = selectLightState(state, sessionId);
  if (cached && shellLightStateEquals(cached.snapshot, next)) {
    cached.source = state;
    return cached.snapshot;
  }
  shellLightSnapshotCache.set(sessionId, { source: state, snapshot: next });
  return next;
}

function getLiveTelemetrySnapshot(sessionId: string): SessionLiveTelemetry {
  const state = getOrCreateState(sessionId);
  const cached = liveTelemetrySnapshotCache.get(sessionId);
  if (cached && cached.source === state) return cached.snapshot;
  const next = selectLiveTelemetry(state);
  if (cached && liveTelemetryEquals(cached.snapshot, next)) {
    cached.source = state;
    return cached.snapshot;
  }
  liveTelemetrySnapshotCache.set(sessionId, { source: state, snapshot: next });
  return next;
}

function subscribeLight(sessionId: string, cb: () => void): () => void {
  const entry: LightListenerEntry = { cb, last: getLightSnapshot(sessionId) };
  let set = lightListeners.get(sessionId);
  if (!set) {
    set = new Set();
    lightListeners.set(sessionId, set);
  }
  set.add(entry);
  return () => {
    const s = lightListeners.get(sessionId);
    if (!s) return;
    s.delete(entry);
    if (s.size === 0) lightListeners.delete(sessionId);
  };
}

function subscribeShellLight(sessionId: string, cb: () => void): () => void {
  let prev = getShellLightSnapshot(sessionId);
  return subscribe(sessionId, () => {
    const next = getShellLightSnapshot(sessionId);
    if (next === prev) return;
    prev = next;
    cb();
  });
}

function subscribeLiveTelemetry(sessionId: string, cb: () => void): () => void {
  let prev = getLiveTelemetrySnapshot(sessionId);
  return subscribe(sessionId, () => {
    const next = getLiveTelemetrySnapshot(sessionId);
    if (next === prev) return;
    prev = next;
    cb();
  });
}

function getSnapshot(sessionId: string): SessionChatState {
  return getOrCreateState(sessionId);
}

function hasPausedQueue(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  return state ? isQueuePausedWithPending(withTimeoutRecoveryPause(sessionId, state)) : false;
}

function hasQueuedInput(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  if (!state) return false;
  const queueHead = state.inputRecovery?.kind === 'queue-head'
    ? queueRowAtFront(state.pendingQueue, state.inputRecovery.clientId, state.queueHoldPerMessage) : undefined;
  return hasUnpausedQueuedInput({
    queuedCount: state.pendingQueue.filter((item) => !isHiddenPendingQueueClientId(item.clientId)).length,
    queuePaused: withTimeoutRecoveryPause(sessionId, state).queuePaused,
    queueInteractionLocks: state.queueInteractionLocks,
    queueHeadBlocked: resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: state.inputRecovery,
      queueHeadClientId: queueHead?.clientId,
      error: state.error,
      recoverableError: state.recoverableError,
    }) !== null,
  });
}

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
    hasAutoDrainingQueue: state.pendingQueue.length > 0 && !isQueueEffectivelyPaused(state),
  };
}

function hasGithubStarBlockingWork(): boolean {
  for (const [sessionId, state] of sessions) {
    if (_isSessionBusy(sessionId, state) || state.error || state.recoverableError
      || state.pendingQueue.length > 0 || state.steeringQueueClientIds.length > 0 || state.pendingAppPermissions?.length
      || state.credentialSwitchWait || state._authRetryInFlight || state.queueAbortPending) return true;
  }
  return false;
}

function subscribeAll(cb: () => void): () => void {
  globalListeners.add(cb);
  return () => {
    globalListeners.delete(cb);
  };
}

export interface SessionStatusInfo {
  isRunning: boolean;
  hasError: boolean;
  sideTask?: boolean;
  hasPendingAskUser: boolean;
  hasPendingPermission: boolean;
  hasPendingPlanReview: boolean;
  hasPendingPluginSetup: boolean;
  hasPendingInputHandoff?: boolean;
  hasActionableInputHandoff?: boolean;
  pendingRequestKeys?: readonly string[];
  turnStartedAt?: number | null;
}

let _statusSnapshot: ReadonlyMap<string, SessionStatusInfo> = new Map();
let _statusSnapshotDirty = true;
const _stopTransitions = new Map<string, SessionStatusInfo>();
let _stopTransitionClearScheduled = false;

function markStatusSnapshotDirty(): void {
  _statusSnapshotDirty = true;
}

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
    const turnStartedAt = state.agentStatus.startedAt ?? state.agentStatus.lastStartedAt ?? null;

    const bgTaskRunning = hasBackgroundAgentWork(id, state);

    const recoveryPending = !state.error && hasSessionRecoveryPending(id);
    if (state.agentStatus.isRunning || bgTaskRunning || recoveryPending) {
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

  for (const [id, prev] of _statusSnapshot) {
    if (!prev.isRunning) continue;
    if (next.get(id)?.isRunning) continue;
    const state = sessions.get(id);
    if (!state) continue;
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

  for (const [id, info] of _stopTransitions) {
    if (next.get(id)?.isRunning) {
      _stopTransitions.delete(id);
      continue;
    }
    if (!sessions.has(id)) {
      _stopTransitions.delete(id);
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

export function wasLastStopSideTask(sessionId: string): boolean {
  return !!sessions.get(sessionId)?.lastStopWasSideTask;
}

function hasSessionTerminalError(sessionId: string): boolean {
  const s = sessions.get(sessionId);
  return !!s?.error && !s.lastStopWasSideTask;
}

function hasSessionRecoveryPending(sessionId: string): boolean {
  const state = sessions.get(sessionId);
  return !!state && hasSessionRecoveryPendingState(state);
}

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
    if (getDataOwnerGeneration() !== owner) return;
    if (!Array.isArray(active) || !active.every(isActiveSessionSnapshot)) return;
    const liveTurns = new Map(active.map((item) => [item.sessionId, item.isTurnRunning]));
    for (const [id, marker] of candidates) {
      let current = sessions.get(id);
      const initialMainTurnRunning = liveTurns.get(id);
      if (
        initialMainTurnRunning === true ||
        !current ||
        !sameActiveTurnBoundaryMarker(id, current, marker)
      )
        continue;
      let mainTurnRunning: boolean | undefined = initialMainTurnRunning;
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

let liveTurnStatusSeq = 0;
const lastLiveTurnStatusSeq = new Map<string, number>();

function recordLiveTurnStatusEvent(sessionId: string): void {
  liveTurnStatusSeq += 1;
  lastLiveTurnStatusSeq.set(sessionId, liveTurnStatusSeq);
}

function syncActiveTurnsFromMain(): void {
  const listActive = window.electronAPI?.maker?.listActive;
  if (typeof listActive !== 'function') return;
  const owner = getDataOwnerGeneration();
  const syncStartSeq = liveTurnStatusSeq;

  void listActive()
    .then((items) => {
      if (!isDataOwnerGenerationCurrent(owner) || !Array.isArray(items)) return;
      const active = items.filter(isActiveSessionSnapshot);
      for (const item of active) {
        const liveTurnUpdatedDuringSync =
          (lastLiveTurnStatusSeq.get(item.sessionId) ?? 0) > syncStartSeq;
        setState(item.sessionId, (s) => {
          const resolvedKind: SessionChatState['agentKind'] = item.agentKind;
          const agentKindPatch = s.agentKind === resolvedKind ? null : resolvedKind;
          if (
            !item.isTurnRunning ||
            liveTurnUpdatedDuringSync ||
            (s.isStreaming && s.agentStatus.isRunning && s.error === null)
          ) {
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

let applyInteractionRequestRef:
  ((raw: unknown, source?: { remoteDeviceId?: string }) => void) | null = null;

type InteractionReconcileOutcome = {
  count: number;
  applied: boolean;
  superseded: boolean;
  callerAborted?: boolean;
  startEpoch: number;
};

const _activeInteractionReconcile = new Map<
  string,
  { epoch: number; promise: Promise<InteractionReconcileOutcome> }
>();
const _lastAppliedInteractionReconcileEpoch = new Map<string, number>();

function reconcilePendingInteractionsDetailed(
  sessionId: string,
  isCurrent?: () => boolean,
): Promise<InteractionReconcileOutcome> {
  if (!sessionId) {
    return Promise.resolve({ count: 0, applied: false, superseded: false, startEpoch: 0 });
  }
  const interactionEpochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const interactionAuthorityEpochAtStart = _inputProjectionAuthorityEpoch.get(sessionId) ?? 0;
  const interactionDataOwnerAtStart = getDataOwnerGeneration();
  const interactionReconcileEpochAtStart = beginInteractionReconcile(sessionId);
  const interactionOriginAtStart = remoteProjectsStore.getSessionDeviceId(sessionId);
  const stickyDeviceAtStart = getStickySessionDeviceId(sessionId);
  const isSessionValid = () =>
    isDataOwnerGenerationCurrent(interactionDataOwnerAtStart) &&
    (_messagesEpoch.get(sessionId) ?? 0) === interactionEpochAtStart &&
    (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === interactionAuthorityEpochAtStart &&
    remoteProjectsStore.getSessionDeviceId(sessionId) === interactionOriginAtStart &&
    (!stickyDeviceAtStart || !isRemoteTerminalSessionTombstoned(sessionId, stickyDeviceAtStart));
  const isEpochCurrent = () =>
    (_interactionReconcileEpoch.get(sessionId) ?? 0) === interactionReconcileEpochAtStart;
  const isCallerCurrent = () => !isCurrent || isCurrent();
  const abortedOutcome = (): InteractionReconcileOutcome | null => {
    if (!isSessionValid()) {
      return { count: 0, applied: false, superseded: false, startEpoch: interactionReconcileEpochAtStart };
    }
    if (!isEpochCurrent()) {
      return { count: 0, applied: false, superseded: true, startEpoch: interactionReconcileEpochAtStart };
    }
    if (!isCallerCurrent()) {
      return {
        count: 0,
        applied: false,
        superseded: false,
        callerAborted: true,
        startEpoch: interactionReconcileEpochAtStart,
      };
    }
    return null;
  };
  const initialAbort = abortedOutcome();
  if (initialAbort) return Promise.resolve(initialAbort);
  try {
    const interactionDeviceId = stickyDeviceAtStart ?? interactionOriginAtStart;
    const applyRemovals = interactionDeviceId ? captureRemoteInteractionRemovals(sessionId, interactionDeviceId) : undefined;
    const interactionApi = stickyDeviceAtStart
      ? makerApiForDevice(stickyDeviceAtStart)
      : makerApiFor(sessionId);
    const run = interactionApi.getPendingInteractions(sessionId).then((list) => {
      const beforeApplyAbort = abortedOutcome();
      if (beforeApplyAbort) return beforeApplyAbort;
      if (!Array.isArray(list)) {
        return { count: 0, applied: false, superseded: false, startEpoch: interactionReconcileEpochAtStart };
      }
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
      const beforeStateAbort = abortedOutcome();
      if (beforeStateAbort) return beforeStateAbort;
      setState(sessionId, (state) => {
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
        const permissions = allPendingPermissions(state);
        const survivingPermissions = permissions.filter(p => authoritativePermissionIds.has(p.requestId));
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
          survivingPermissions.length === permissions.length &&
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
          ...permissionCards(survivingPermissions),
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
        const loopAbort = abortedOutcome();
        if (loopAbort) return loopAbort;
        applyInteractionRequestRef?.(
          {
            sessionId,
            request: item.request,
            persistId: item.persistId,
            fromPendingSnapshot: true,
          },
          {
            remoteDeviceId: stickyDeviceAtStart ?? interactionOriginAtStart ?? undefined,
          },
        );
      }
      _lastAppliedInteractionReconcileEpoch.set(sessionId, interactionReconcileEpochAtStart);
      if (applyRemovals && !abortedOutcome()
        && (getStickySessionDeviceId(sessionId) ?? remoteProjectsStore.getSessionDeviceId(sessionId)) === interactionDeviceId) {
        applyRemovals((kind, requestId) => !(kind === 'permission' ? authoritativePermissionIds : authoritativeQuestionIds).has(requestId));
      }
      return {
        count: list.length,
        applied: true,
        superseded: false,
        startEpoch: interactionReconcileEpochAtStart,
      };
    });
    const tracked = run.finally(() => {
      if (_activeInteractionReconcile.get(sessionId)?.epoch === interactionReconcileEpochAtStart) {
        _activeInteractionReconcile.delete(sessionId);
      }
    });
    _activeInteractionReconcile.set(sessionId, {
      epoch: interactionReconcileEpochAtStart,
      promise: tracked,
    });
    tracked.catch((err) => log.warn('reconcilePendingInteractions failed', err));
    return tracked;
  } catch (err) {
    log.warn('reconcilePendingInteractions failed', err);
    const rejected = Promise.reject<InteractionReconcileOutcome>(err);
    rejected.catch(() => undefined);
    return rejected;
  }
}

function reconcilePendingInteractions(
  sessionId: string,
  isCurrent?: () => boolean,
): Promise<number> {
  const run = reconcilePendingInteractionsDetailed(sessionId, isCurrent).then((result) => result.count);
  run.catch(() => undefined);
  return run;
}

async function refreshPendingInteractions(sessionId: string): Promise<boolean> {
  try {
    return (await reconcilePendingInteractionsDetailed(sessionId)).applied;
  } catch {
    return false;
  }
}

const _historyFetchInFlight = new Set<string>();
const _historyFetchToken = new Map<string, number>();
let _nextHistoryFetchToken = 0;

function invalidateHistoryFetch(sessionId: string): void {
  _historyFetchToken.set(sessionId, ++_nextHistoryFetchToken);
}

const _historyLoadOrigin = new Map<string, string | undefined>();

const _inputProjectionOrigin = new Map<string, string | undefined>();
const _inputProjectionEpoch = new Map<string, number>();
const _inputProjectionAuthorityEpoch = new Map<string, number>();
let _nextInputProjectionEpoch = 0;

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
  _inputProjectionAuthorityEpoch.set(sessionId, nextInputProjectionEpoch());
}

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

function beginInputProjectionOperation(
  sessionId: string,
  pinnedDeviceId?: string,
): InputProjectionOperation {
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
  if (trackQueueSnapshot(Boolean(operation.origin)) && previous && projection.queueSnapshot) {
    if (previous.host !== projection.queueSnapshot.host) {
      void requestInputProjection(sessionId, operation.origin, { restartHost: projection.queueSnapshot.host }).catch(() => undefined);
      return false;
    }
    if (previous.sequence >= projection.queueSnapshot.sequence) return false;
  }
  applyInputProjection(projection);
  return true;
}

function supersedeInputProjectionOnTerminalEvent(
  sessionId: string,
  event: Pick<CCAgentStreamEvent, 'type' | 'data' | 'turnContinuationId'>,
): void {
  if (isTurnContinuationBoundaryEvent(event)) return;
  if (event.type === 'done') {
    forgetSteerImageNames(sessionId);
    if ((event.data as { silentStop?: boolean } | null | undefined)?.silentStop !== true) {
      bumpInteractionReconcileEpoch(sessionId);
      supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    }
    return;
  }
  if (event.type === 'error' && isTerminalErrorData(event.data)) {
    forgetSteerImageNames(sessionId);
    bumpInteractionReconcileEpoch(sessionId);
    supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  }
}

function runInputProjectionOperation(
  sessionId: string,
  invoke: (input: RoutableMaker['input'], operation: InputProjectionOperation) => Promise<AgentInputProjection>,
): Promise<{ applied: boolean; projection: AgentInputProjection }> {
  const operation = beginInputProjectionOperation(sessionId);
  return invoke(operation.api.input, operation).then((projection) => ({
    applied: applyInputProjectionOperationResponse(sessionId, operation, projection),
    projection,
  }));
}

async function runQueueChange(
  sessionId: string,
  change: Parameters<typeof beginQueueChange>[1],
  send: (track: <T>(response: Promise<T>) => Promise<T>) => Promise<{ applied: boolean; projection: AgentInputProjection }>,
): Promise<{ applied: boolean; projection: AgentInputProjection }> {
  const dataOwner = getDataOwnerGeneration();
  const pending = beginQueueChange(sessionId, change, (revise) => {
    if (sessions.has(sessionId)) setState(sessionId, revise);
  });
  try {
    const result = await send((response) => response.then((value) => {
      pending.settle();
      return value;
    }));
    if (!result.applied && pending.contradicted()) pending.revert();
    return result;
  } catch (error) {
    if (isDataOwnerGenerationCurrent(dataOwner)) {
      pending.revert();
      toast.error(i18n.t('newChat.remoteOutbox.other'));
    }
    throw error;
  }
}

type RemoteOptimisticDispatchResult =
  | { kind: 'accepted' }
  | { kind: 'retry' }
  | { kind: 'deferred' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: unknown };

type RemoteOptimisticPreparationResult =
  | { kind: 'waiting-for-write' }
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
  if (record.outboxPersistence || record.materializationPending) {
    record.phase = 'preflight';
    return record.outboxPersistence ? { kind: 'waiting-for-write' } : { kind: 'deferred' };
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

  const hasExpiredUncertainClearAck = hasCurrentExpiredUncertainRemoteClearAck(sessionId);
  if (hasExpiredUncertainClearAck) {
    record.expectedClearBoundaryMs = undefined;
    record.clearBoundaryProbeCompleted = false;
  }
  const forceProbe = record.forceClearBoundaryProbe || hasExpiredUncertainClearAck;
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
          const currentBoundary = observedRemoteInputClearBoundary(sessionId);
          record.expectedClearBoundaryMs =
            typeof currentBoundary === 'number' &&
            (observedBoundary === null || observedBoundary < currentBoundary)
              ? currentBoundary
              : observedBoundary;
        }
      }
      record.clearBoundaryProbeCompleted = true;
      record.forceClearBoundaryProbe = false;
      record.clearGeneration = rendererClearGenerationBySession.get(sessionId) ?? 0;
    } catch (error) {
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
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
  record.autoCheckDelivery = delivery?.checking && record.autoRecheckUntil !== undefined
    ? record.localDelivery : undefined;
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

function invalidateRemoteQueueConfirmations(deviceId?: string, automaticOnly = false): void {
  for (const [sessionId, records] of remoteOptimisticSends) {
    for (const record of records.values()) {
      if (automaticOnly && !record.autoCheckDelivery) continue;
      if (deviceId && record.deviceId !== deviceId) continue;
      record.receiptEpoch = (record.receiptEpoch ?? 0) + 1;
      if (record.localDelivery?.checking && !record.accepted && isRemoteOptimisticSendRegistered(sessionId, record)) {
        showRemoteQueueDelivery(sessionId, record, record.autoCheckDelivery ?? { state: 'unconfirmed' });
        if (record.autoRecheckUntil && remoteOutboxRelayUnavailable && remoteOutboxDirectDevices.has(record.deviceId)) {
          scheduleRemoteOptimisticRetry(sessionId, record);
        }
      }
    }
  }
}

function beginRemoteQueueConfirmation(sessionId: string, record: RemoteOptimisticSendRecord) {
  const operation = beginInputProjectionOperation(sessionId, record.deviceId);
  const epoch = record.receiptEpoch;
  const messageRemoval = record.messageRemoval;
  const isCurrent = () => !record.accepted && isRemoteOptimisticSendRegistered(sessionId, record)
    && getStickySessionDeviceId(sessionId) === record.deviceId
    && (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === operation.epoch
    && (rendererClearGenerationBySession.get(sessionId) ?? 0) === record.clearGeneration
    && record.receiptEpoch === epoch
    && record.messageRemoval === messageRemoval
    && !hasPendingRemoteClearFence(sessionId);
  return { isCurrent, operation };
}

async function confirmRemoteQueueDelivery(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
  confirmation: ReturnType<typeof beginRemoteQueueConfirmation>,
  allowDurableRetry = false,
  readOnly = false,
): Promise<'accepted' | 'missing' | 'retry-safe' | 'occupied' | 'unknown'> {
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
  const messagesEpoch = _messagesEpoch.get(sessionId) ?? 0;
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
    if ((_messagesEpoch.get(sessionId) ?? 0) !== messagesEpoch) return 'unknown';
    settleRemoteOptimisticHistory(sessionId, clientId, persisted);
    return 'accepted';
  }
  if (!projection && !exactMiss && !record.localDelivery?.checking) return 'unknown';
  projection ??= await readProjection();
  if (!isCurrent() || !validProjection(projection)) return 'unknown';
  if (projectionContainsInput(projection, clientId)) {
    const receipt = projection.deliveryReceipts?.find((entry) => entry.clientId === clientId);
    if (projection.pendingQueue.some(item => item.clientId === clientId)
        || projection.unsentInputs?.some(({ item }) => item.clientId === clientId)
        || projection.withdrawnQueueClientIds?.includes(clientId)) {
      applyInputProjectionOperationResponse(sessionId, confirmation.operation, projection);
    } else if (projection.inputDeliveryVersion === 1 && (receipt?.state === 'pending' || receipt?.state === 'accepted')) {
      markRemoteOptimisticSendAccepted(sessionId, clientId);
      record.currentlyQueued = false;
      setState(sessionId, state => ({
        ...state,
        pendingQueue: state.pendingQueue.filter(item => item.clientId !== clientId),
        messages: state.messages.some(message => message.clientId === clientId) ? state.messages
          : [...state.messages, reserveRemoteUser({ ...record.queued.chatMessage, isPendingPersist: true }, state.messages)],
      }));
      retainOrClearRemoteOptimisticSendAfterProjection(sessionId, clientId);
      markSessionHasUserMessage(sessionId);
      pumpRemoteOptimisticSendsAfterCurrent(sessionId);
      void reconcileRemoteMessages(sessionId);
    }
    return record.accepted ? 'accepted' : 'occupied';
  }
  if (allowDurableRetry && record.retrySafe && projection.inputDeliveryVersion === 1) return 'retry-safe';
  if (readOnly || !exactMiss) return 'unknown';
  record.retrySafe = projection.inputDeliveryVersion === 1;
  return 'missing';
}

let remoteQueueHistoryReconnects = 0;
interface RemoteQueueHistoryRead {
  attempt: string;
  messagesEpoch: number;
  pending: boolean;
  requestedEpoch?: number;
}

const remoteQueueHistoryReads = new WeakMap<RemoteOptimisticSendRecord, RemoteQueueHistoryRead>();

async function settleRemoteQueueHeadFromHistory(
  sessionId: string,
  historyRows: readonly { role: string; clientId: string }[],
): Promise<void> {
  const record = firstUnacceptedRemoteOptimisticSend(sessionId);
  const clientId = record?.queued.clientId;
  const delivery = record?.localDelivery;
  if (!record || !clientId || record.deliveryMode !== 'queue'
      || (delivery?.state !== 'unconfirmed'
        && !(delivery?.state === 'failed' && record.needsDeliveryProof))
      || delivery?.checking || record.dispatching) return;
  const confirmation = beginRemoteQueueConfirmation(sessionId, record);
  if (!confirmation.isCurrent()) return;
  const attempt = [remoteQueueHistoryReconnects, record.receiptEpoch, confirmation.operation.epoch, record.deviceId].join(':');
  if (!historyRows.some((row) => row.role === 'user' && row.clientId === clientId)) return;
  const messagesEpoch = _messagesEpoch.get(sessionId) ?? 0;
  const previous = remoteQueueHistoryReads.get(record);
  if (previous?.attempt === attempt) {
    if (previous.pending && previous.messagesEpoch !== messagesEpoch) previous.requestedEpoch = messagesEpoch;
    return;
  }
  const read: RemoteQueueHistoryRead = { attempt, messagesEpoch, pending: true };
  remoteQueueHistoryReads.set(record, read);
  try {
    const rows = await aroundMessagesByClientIdForDevice(record.deviceId, sessionId, clientId, { radius: 0 }, true);
    const persisted = rows.find((row) => row.id && row.role === 'user'
      && row.sessionId === sessionId && row.clientId === clientId);
    if (persisted && (_messagesEpoch.get(sessionId) ?? 0) === messagesEpoch && confirmation.isCurrent()) {
      settleRemoteOptimisticHistory(sessionId, clientId, persisted);
    }
  } catch {
    log.warn('remote queue history confirmation failed');
  }
  read.pending = false;
  const latestEpoch = _messagesEpoch.get(sessionId) ?? 0;
  if (latestEpoch === messagesEpoch || remoteQueueHistoryReads.get(record) !== read) return;
  remoteQueueHistoryReads.delete(record);
  if (read.requestedEpoch === latestEpoch && confirmation.isCurrent()) {
    void settleRemoteQueueHeadFromHistory(sessionId, sessions.get(sessionId)?.messages ?? []);
  }
}

async function retryRemotePendingMessage(sessionId: string, clientId: string, automatic = false): Promise<void> {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  const delivery = record?.localDelivery;
  if (!record || !delivery || delivery.checking || record.dispatching || record.accepted
      || !isRemoteOptimisticSendRegistered(sessionId, record)) return;
  const deadline = record.autoRecheckUntil;
  if (!automatic) record.autoRecheckUntil = undefined;
  const releaseStopped = () => {
    if (automatic || record.timeoutRecovery !== 'stopped') return;
    record.timeoutRecovery = 'released';
    record.stopOnArrival = undefined;
  };
  if (delivery.state === 'failed' && !record.needsDeliveryProof) {
    record.autoRecheckUntil = undefined;
    releaseStopped();
    showRemoteQueueDelivery(sessionId, record);
    await pumpRemoteOptimisticSends(sessionId);
    return;
  }
  const confirmation = beginRemoteQueueConfirmation(sessionId, record);
  const directCheck = automatic && remoteOutboxRelayUnavailable;
  const checking = { ...delivery, checking: true };
  showRemoteQueueDelivery(sessionId, record, checking);
  const evidence = await confirmRemoteQueueDelivery(sessionId, record, confirmation, record.retrySafe, directCheck)
    .catch(() => 'unknown' as const);
  if (record.localDelivery !== checking || !isRemoteOptimisticSendRegistered(sessionId, record) || record.accepted) return;
  if (directCheck || !confirmation.isCurrent() || (evidence !== 'missing' && evidence !== 'retry-safe')) {
    if (automatic && deadline !== undefined && Date.now() <= deadline && evidence !== 'occupied') {
      record.autoRecheckUntil = deadline;
      scheduleRemoteOptimisticRetry(sessionId, record);
    } else {
      record.autoRecheckUntil = undefined;
    }
    showRemoteQueueDelivery(sessionId, record, record.autoCheckDelivery ?? { state: 'unconfirmed' });
    return;
  }
  record.autoRecheckUntil = undefined;
  if (automatic && (!record.retrySafe || !deadline || Date.now() > deadline)) {
    showRemoteQueueDelivery(sessionId, record, { state: 'failed' });
    return;
  }
  record.retryProofCurrent = automatic && deadline !== undefined
    ? () => Date.now() <= deadline && confirmation.isCurrent()
    : confirmation.isCurrent;
  releaseStopped();
  showRemoteQueueDelivery(sessionId, record);
  await pumpRemoteOptimisticSends(sessionId);
}

function discardRemotePendingMessage(
  sessionId: string, clientId: string, delivery: RemoteQueueDelivery,
  blockedCompanionDeviceId?: string,
): void {
  const record = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!record || (record.localDelivery !== delivery && record.autoCheckDelivery !== delivery)
      || delivery.checking || record.dispatching
      || record.accepted || !isRemoteOptimisticSendRegistered(sessionId, record)) return;
  if (blockedCompanionDeviceId !== undefined && (blockedCompanionDeviceId !== record.deviceId
    || !record.needsDeliveryProof || !remoteProjectsStore.hasUnverifiedOutboxOrigin(sessionId, record.deviceId, clientId))) return;
  clearRemoteOptimisticSend(sessionId, clientId);
  setState(sessionId, state => ({
    ...state,
    pendingQueue: state.pendingQueue.filter(entry => entry.clientId !== clientId),
  }));
  if (!remoteOptimisticSendRecords(sessionId)?.size) clearSessionStarting(sessionId);
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

const messagesCheckedForForeignPaths = new WeakSet<QueuedMessage>();

function recordPathsFromOtherDevice(
  sessionId: string,
  queued: QueuedMessage,
  mode: MessageDeliveryMode,
  toDevice: boolean,
): void {
  if (messagesCheckedForForeignPaths.has(queued)) return;
  messagesCheckedForForeignPaths.add(queued);
  const target = toDevice ? 'device' : queued.createOpts.remoteHostId ? 'ssh' : 'local';
  const count = countPathsFromOtherDevice(queued.files, queued.chatMessage.retryFiles, target);
  if (count === 0) return;
  const entry = mode === 'steer'
    ? 'steer'
    : sessions.get(sessionId)?.pendingQueue.some((item) => item.clientId === queued.clientId) ? 'queue' : 'send';
  log.warn('attachment path from another device', { entry, count });
}

async function dispatchRemoteOptimisticSend(
  sessionId: string,
  record: RemoteOptimisticSendRecord,
): Promise<RemoteOptimisticDispatchResult> {
  if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
  if (record.accepted) return { kind: 'accepted' };
  if (record.dispatching) return { kind: 'deferred' };
  const recoveryBlocked = () => record.timeoutRecovery && (record.timeoutRecovery === 'stopped' || isRemoteOutboxTransportDown(record.deviceId)
    || remotePresenceOnlineByDevice.get(record.deviceId) === false
    || (record.timeoutRecovery !== 'released' && isQueueEffectivelyPaused(getOrCreateState(sessionId))));
  if (recoveryBlocked()) {
    markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
    return { kind: 'deferred' };
  }
  record.dispatching = true;
  record.phase = 'dispatching';
  traceRemoteSendDispatching(record.queued.clientId);
  clearRemoteOptimisticRetryTimer(sessionId);

  const operation = beginInputProjectionOperation(sessionId, record.deviceId);
  try {
    if (record.deliveryMode === 'steer') {
      if (record.steerDispatchUncertain) {
        return await reconcileUncertainRemoteSteer(sessionId, record, operation);
      }
      recordPathsFromOtherDevice(sessionId, record.queued, 'steer', true);
      const accepted = await operation.api.input.steer(sessionId, record.queued, {
        touchUserSend: true,
        ...(record.expectedClearBoundaryMs !== undefined
          ? { expectedClearBoundaryMs: record.expectedClearBoundaryMs }
          : {}),
      });
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (!accepted) throw new Error('Remote steer was not accepted');
      const steerIntent = getSteerPlanModeIntent(sessionId, record.queued.clientId);
      if (steerIntent) steerIntent.steerSettled = true;
      markRemoteOptimisticSendAccepted(sessionId, record.queued.clientId);
      void requestInputProjection(sessionId);
      return { kind: 'accepted' };
    }
    const persisted = await persistRemoteDispatchState(
      sessionId, record.queued.clientId, record.deviceId, record.expectedClearBoundaryMs, 'confirming',
    );
    if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
    if (record.accepted) return { kind: 'accepted' };
    if (!persisted || !isRemoteOptimisticSendScopeActive(sessionId, record)
      || hasPendingRemoteClearFence(sessionId)) {
      showRemoteQueueDelivery(sessionId, record, { state: record.needsDeliveryProof ? 'unconfirmed' : 'failed' });
      if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
      return { kind: 'deferred' };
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
    if (recoveryBlocked()) {
      await persistRemoteDispatchState(sessionId, record.queued.clientId, record.deviceId, record.expectedClearBoundaryMs, 'queued');
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
      return { kind: 'deferred' };
    }
    recordPathsFromOtherDevice(sessionId, record.queued, 'queue', true);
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
    if (applied) {
      markSessionHasUserMessage(sessionId);
      if (!projection.pendingQueue.some((item) => item.clientId === record.queued.clientId)) {
        retainOrClearRemoteOptimisticSendAfterProjection(sessionId, record.queued.clientId);
      }
    } else {
      const currentState = getOrCreateState(sessionId);
      const hasPlaceholderQueueEntry = currentState.pendingQueue.some(
        (item) => item.clientId === record.queued.clientId && item.isPendingEnqueue === true,
      );
      record.currentlyQueued = currentState.pendingQueue.some(
        (item) => item.clientId === record.queued.clientId && item.isPendingEnqueue !== true,
      );
      if (!record.currentlyQueued && !hasPlaceholderQueueEntry) {
        retainOrClearRemoteOptimisticSendAfterProjection(sessionId, record.queued.clientId);
      }
      void requestInputProjection(sessionId, undefined, { requireCurrentEpoch: true }).catch(() => undefined);
    }
    return { kind: 'accepted' };
  } catch (error) {
    if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
    if (isRemoteInputPreparationSupersededError(error)) {
      return { kind: 'failed', error: undefined };
    }
    if (record.deliveryMode === 'queue') {
      if (extractIpcError(error)?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED' && !record.needsDeliveryProof) {
        return { kind: 'failed', error };
      }
      const missingAttachments = missingAttachmentNames(error, record.queued);
      const missingNotice = missingAttachments ? { refusal: 'attachmentMissing' as const, missingAttachments } : {};
      const refusal = missingAttachments ? 'attachmentMissing' : remoteInputRefusalForError(error);
      if (refusal === 'maintenanceRetry' && !record.needsDeliveryProof
          && record.composerResolvedOptimistically && record.onRemoteOptimisticFailure) return { kind: 'failed', error };
      if (refusal && !record.needsDeliveryProof) {
        if (!missingAttachments) await persistRemoteDispatchState(
          sessionId, record.queued.clientId, record.deviceId, record.expectedClearBoundaryMs, 'queued',
        );
        if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
        if (record.accepted) return { kind: 'accepted' };
        showRemoteQueueDelivery(sessionId, record, {
          state: 'failed', refusal, ...missingNotice,
        });
        if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
        return { kind: 'deferred' };
      }
      if (isDefinitelyUndeliveredRemoteMutationError(error)) {
        if (record.needsDeliveryProof) {
          if (record.accepted) return { kind: 'accepted' };
          showRemoteQueueDelivery(sessionId, record, { state: 'unconfirmed' });
          if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
          return { kind: 'deferred' };
        }
        await persistRemoteDispatchState(
          sessionId, record.queued.clientId, record.deviceId, record.expectedClearBoundaryMs, 'queued',
        );
        if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
        if (record.accepted) return { kind: 'accepted' };
        markRemoteOptimisticSendWaiting(sessionId, record.queued.clientId);
        return { kind: 'deferred' };
      }
      const canRecover = !record.needsDeliveryProof && isDeferredRemoteSendError(error);
      const deadline = Date.now() + REMOTE_OUTBOX_RECHECK_WINDOW_MS;
      record.needsDeliveryProof = true;
      const confirmation = beginRemoteQueueConfirmation(sessionId, record);
      const evidence = await confirmRemoteQueueDelivery(sessionId, record, confirmation,
        canRecover && record.retrySafe).catch(() => 'unknown' as const);
      if (!isRemoteOptimisticSendRegistered(sessionId, record)) return { kind: 'cancelled' };
      if (record.accepted) return { kind: 'accepted' };
      if (canRecover && record.retrySafe && (evidence === 'retry-safe' || evidence === 'missing')
          && confirmation.isCurrent() && Date.now() <= deadline) {
        record.retryProofCurrent = () => Date.now() <= deadline && confirmation.isCurrent();
        showRemoteQueueDelivery(sessionId, record);
        return { kind: 'retry' };
      }
      const missing = evidence === 'missing' && confirmation.isCurrent();
      if (canRecover && evidence === 'unknown') {
        record.autoRecheckUntil = deadline;
        scheduleRemoteOptimisticRetry(sessionId);
      }
      showRemoteQueueDelivery(sessionId, record, { state: missing ? 'failed' : 'unconfirmed', ...missingNotice });
      if (!getOrCreateState(sessionId).agentStatus.isRunning) clearSessionStarting(sessionId);
      return { kind: 'deferred' };
    }
    if (isRemoteInputClearBoundaryError(error)) {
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
  const missingAttachments = record ? missingAttachmentNames(error, record.queued) : null;
  if (record?.onRemoteInputRejected && !record.accepted && !record.needsDeliveryProof
    && isDataOwnerGenerationCurrent(record.dataOwner)
    && (extractIpcError(error)?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED'
      || isAnnotationBurnInError(error)
      || maintenanceInputRefused(error))) {
    record.onRemoteInputRejected();
  }
  if (record && !record.accepted && !record.needsDeliveryProof && isDataOwnerGenerationCurrent(record.dataOwner)) {
    const restorePlanMode = record.onPlanModeRestore;
    record.onPlanModeRestore = undefined;
    restorePlanMode?.();
  }
  if (record?.composerResolvedOptimistically && isDataOwnerGenerationCurrent(record.dataOwner)) {
    try {
      const onFailure =
        record.onRemoteOptimisticFailure ??
        (isAnnotationBurnInError(error)
          ? createRecoveredRemoteOptimisticFailureHandler(
              sessionId,
              record.queued.text,
              record.recoveryFiles ?? record.queued.chatMessage.retryFiles,
            )
          : undefined);
      onFailure?.(clientId, error);
    } catch (restoreError) {
      log.warn('remote optimistic composer restore failed:', restoreError);
    }
  }
  clearSteerPlanModeIntent(sessionId, clientId);
  clearRemoteOptimisticSend(sessionId, clientId);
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
      ? transientBannerErrorPatch(missingAttachments?.length === 1
          ? createIpcError('ATTACHMENT_SOURCE_UNAVAILABLE', missingAttachments[0]!).message
          : remoteErrorMessageForBanner(error))
      : {}),
  }));
}

function pumpAfterRemoteOutboxHeadRemoval(sessionId: string): void {
  if (remoteOptimisticRetryTimers.has(sessionId) || !remoteOptimisticSendRecords(sessionId)?.size) return;
  void pumpRemoteOptimisticSends(sessionId);
}

async function pumpRemoteOptimisticSends(sessionId: string): Promise<void> {
  if (isRemoteCreationBlockingSend(sessionId)) return;
  const existing = remoteOptimisticPumps.get(sessionId);
  if (existing) return existing;
  const initialRecord = firstUnacceptedRemoteOptimisticSend(sessionId);
  if (!initialRecord || initialRecord.dispatching) return;
  if (initialRecord.localDelivery) {
    if (initialRecord.autoRecheckUntil && Date.now() <= initialRecord.autoRecheckUntil
        && !remoteOptimisticRetryTimers.has(sessionId)
        && getStickySessionDeviceId(sessionId) === initialRecord.deviceId
        && remotePresenceOnlineByDevice.get(initialRecord.deviceId) !== false
        && (remoteOutboxRelayUnavailable ? remoteOutboxDirectDevices.has(initialRecord.deviceId)
          : !isRemoteDeviceMarkedDisconnected(initialRecord.deviceId))) {
      await retryRemotePendingMessage(sessionId, initialRecord.queued.clientId, true);
    }
    return;
  }
  let waitingForWrite: RemoteOptimisticSendRecord | undefined;
  let run!: Promise<void>;
  // eslint-disable-next-line prefer-const
  run = (async () => {
    while (true) {
      if (isRemoteCreationBlockingSend(sessionId)) return;
      const record = firstUnacceptedRemoteOptimisticSend(sessionId);
      if (!record || record.dispatching || record.localDelivery || record.timeoutRecovery === 'stopped') return;
      const prepared = await prepareRemoteOptimisticSend(sessionId, record);
      if (prepared.kind === 'waiting-for-write') {
        waitingForWrite = record;
        return;
      }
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
    if (remoteOptimisticPumps.get(sessionId) !== run) return;
    remoteOptimisticPumps.delete(sessionId);
    if (!waitingForWrite) return;
    if (!isRemoteOptimisticSendRegistered(sessionId, waitingForWrite)) {
      pumpAfterRemoteOutboxHeadRemoval(sessionId);
    } else if (!waitingForWrite.outboxPersistence &&
        firstUnacceptedRemoteOptimisticSend(sessionId) === waitingForWrite) {
      void pumpRemoteOptimisticSends(sessionId);
    }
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

function resumeRemoteOptimisticSends(sessionId?: string): void {
  if (sessionId) {
    pumpRemoteOptimisticSendsAfterCurrent(sessionId);
    return;
  }
  for (const sid of [...remoteOptimisticSends.keys()]) {
    pumpRemoteOptimisticSendsAfterCurrent(sid);
  }
}

export function createRecoveredRemoteOptimisticFailureHandler(
  sessionId: string,
  content: string,
  files: readonly AttachedFile[] | undefined,
  onAfterRestore?: () => void,
  options?: {
    builtInSkillIntent?: composerDraftStore.RemoteOptimisticDraftFragment['builtInSkillIntent'];
  },
): (clientId: string, error?: unknown) => void {
  return (clientId: string, error?: unknown) => {
    if (
      isRemoteOptimisticSessionPurgedError(error) ||
      isRemoteOptimisticDataOwnerBoundaryError(error)
    ) {
      return;
    }
    const text =
      content.trim().length > 0
        ? composerDraftStore.plainTextToTiptapDoc(content)
        : null;
    const attachments = files ? [...files] : [];
    const builtInSkillIntent = options?.builtInSkillIntent;
    if (text || attachments.length > 0 || builtInSkillIntent) {
      if (typeof composerDraftStore.flushDraft === 'function') {
        composerDraftStore.flushDraft(sessionId);
      }
      if (typeof composerDraftStore.restoreRemoteOptimisticDraft === 'function') {
        composerDraftStore.restoreRemoteOptimisticDraft(sessionId, {
          clientId,
          text,
          ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
          attachments,
          browserComments: [],
        });
      } else {
        composerDraftStore.saveDraft(sessionId, {
          text,
          ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
          attachments,
          browserComments: [],
        });
      }
    }
    onAfterRestore?.();
  };
}

function rehydratePersistedRemoteOptimisticSend(record: DesktopRemoteOutboxMessageRecord): void {
  const dataOwner = getDataOwnerGeneration();
  if (!dataOwner.dataOwnerId) return;
  const sessionId = record.sessionId;
  if (remoteOptimisticSendRecords(sessionId)?.has(record.clientId)) return;
  trackPersistedRemoteOutboxMessage(record);
  const awaitingProof = record.deliveryMode === 'queue' && record.needsDeliveryProof;
  if (awaitingProof && !isScopedPeer(record.deviceId)) {
    remoteProjectsStore.restoreUnconfirmedOutboxOrigin(record.deviceId, sessionId, record.clientId, record.companionId);
  } else {
    remoteProjectsStore.pinSessionOrigin(record.deviceId, sessionId);
  }
  const files = fromOutboxAttachments(record.queued.attachments);
  const queuedOpts = {
    ...(record.queued.quotesEncoded ? { quotesEncoded: true } : {}),
    ...(record.queued.agentReferences
      ? { agentReferences: record.queued.agentReferences as AgentInputReference[] }
      : {}),
    ...(record.queued.pastedTextRanges
      ? { pastedTextRanges: record.queued.pastedTextRanges as PastedTextRange[] }
      : {}),
    ...(record.queued.slashCommandRanges !== undefined
      ? { slashCommandRanges: record.queued.slashCommandRanges as SlashCommandRange[] }
      : {}),
    ...(typeof record.queued.planModeAtSend === 'boolean'
      ? { planMode: record.queued.planModeAtSend }
      : {}),
  };
  const queued = buildQueuedMessage(
    sessionId,
    record.queued.content,
    record.queued.model ?? '',
    record.queued.effort ?? '',
    record.queued.permissionModeAtSend ?? 'default',
    record.queued.workingDir ?? '',
    files,
    record.queued.mentions as MentionedResource[] | undefined,
    queuedOpts,
    { clientId: record.queued.clientId, createdAt: record.queued.createdAt },
  );
  const needsMaterialize = needsAnnotationMaterialize(files);
  const onRecoveredFailure = createRecoveredRemoteOptimisticFailureHandler(
    sessionId,
    record.queued.content,
    files,
  );
  const knownBoundary = observedRemoteInputClearBoundary(sessionId);
  if (
    awaitingProof &&
    record.deviceId === getStickySessionDeviceId(sessionId) &&
    isDataOwnerGenerationCurrent(dataOwner) &&
    !hasPendingRemoteClearFence(sessionId) &&
    typeof knownBoundary === 'number' &&
    (record.expectedClearBoundaryMs === null ||
      (typeof record.expectedClearBoundaryMs === 'number' && record.expectedClearBoundaryMs < knownBoundary))
  ) {
    onRecoveredFailure(record.clientId);
    remoteProjectsStore.settleOutboxOrigin(sessionId, record.clientId);
    removeRemoteOutboxMessage(sessionId, record.clientId);
    return;
  }
  markLocalSentUserMessage(sessionId, queued.clientId);
  const remoteRecord = registerRemoteOptimisticSend(
    sessionId,
    queued,
    record.deviceId,
    record.deliveryMode,
    dataOwner,
    nextRemoteOptimisticRecoverySequence++,
    record.expectedClearBoundaryMs,
    {
      onRemoteOptimisticFailure: onRecoveredFailure,
      onRemoteInputRejected: () => releaseRejectedLeadInputRequirement(sessionId, record.clientId),
    },
    files,
    needsMaterialize,
    true,
  );
  remoteRecord.composerResolvedOptimistically = true;
  if (awaitingProof) {
    remoteRecord.needsDeliveryProof = true;
    remoteRecord.localDelivery = { state: 'unconfirmed' };
  }
  const current = getOrCreateState(sessionId);
  const waitingForPrevious =
    firstUnacceptedRemoteOptimisticSend(sessionId) !== remoteRecord;
  if (record.deliveryMode === 'queue' && (remoteRecord.localDelivery || isSendBusyForQueue(current) || waitingForPrevious)) {
    const entry = remoteQueueEntry(remoteRecord, waitingForPrevious);
    setState(sessionId, (s) =>
      s.pendingQueue.some((item) => item.clientId === queued.clientId)
        ? s
        : { ...s, pendingQueue: [...s.pendingQueue, entry] },
    );
  } else {
    const optimisticMessage = { ...queued.chatMessage, isPendingPersist: true };
    if (record.deliveryMode === 'steer') {
      const owningTurnPlanMode = resolveActiveTurnPlanMode(sessionId, queued.clientId);
      recordSteerPlanModeIntent(
        sessionId,
        queued.clientId,
        typeof queued.createOpts.planMode === 'boolean' ? queued.createOpts.planMode : undefined,
        owningTurnPlanMode,
        false,
      );
      if (typeof owningTurnPlanMode === 'boolean') {
        optimisticMessage.retryPlanMode = owningTurnPlanMode;
      } else {
        delete optimisticMessage.retryPlanMode;
      }
      syncSteeredMessagePlanMode(sessionId, queued.clientId, owningTurnPlanMode);
    }
    setState(sessionId, (s) =>
      s.messages.some((m) => m.clientId === queued.clientId)
        ? s
        : {
            ...s,
            messages: [
              ...s.messages,
              reserveRemoteUser(optimisticMessage, s.messages),
            ],
          },
    );
  }
  if (needsMaterialize && files) {
    const stripAnnotationMeta = isRemoteMediaSession(sessionId);
    let fellBack = false;
    void materializeAnnotatedAttachmentsForSend(files, sessionId, {
      stripAnnotationMeta,
      burnFailure: record.queued.annotationBurnFailure === 'abort' ? 'abort' : 'fallback',
      onFallback: () => {
        fellBack = true;
      },
    })
      .then((prepared) => {
        const handedOff = completeRemoteOptimisticMaterialization(
          sessionId,
          queued.clientId,
          () =>
            buildQueuedMessage(
              sessionId,
              record.queued.content,
              record.queued.model ?? '',
              record.queued.effort ?? '',
              record.queued.permissionModeAtSend ?? 'default',
              record.queued.workingDir ?? '',
              prepared,
              record.queued.mentions as MentionedResource[] | undefined,
              queuedOpts,
              { clientId: record.queued.clientId, createdAt: record.queued.createdAt },
            ),
          prepared,
        );
        if (handedOff && fellBack) notifyAnnotationBurnFallback();
      })
      .catch((error) => {
        failRemoteOptimisticMaterialization(sessionId, queued.clientId, error);
      });
    return;
  }
  pumpRemoteOptimisticSendsAfterCurrent(sessionId);
}

function failRemoteOptimisticMaterialization(
  sessionId: string,
  clientId: string,
  error: unknown,
): void {
  const active = remoteOptimisticSendRecords(sessionId)?.get(clientId);
  if (!active?.materializationPending) return;
  settleRemoteOptimisticFailure(sessionId, clientId, error);
  if (remoteOptimisticSendRecords(sessionId)?.size) {
    pumpRemoteOptimisticSendsAfterCurrent(sessionId);
  }
}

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

const _messagesEpoch = new Map<string, number>();

function bumpMessagesEpoch(sessionId: string): void {
  _messagesEpoch.set(sessionId, (_messagesEpoch.get(sessionId) ?? 0) + 1);
}

function invalidateMessageHistoryWindow(sessionId: string): void {
  cancelIdlePlanDiscovery(sessionId);
  _completedIdlePlanLookups.delete(sessionId);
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

function releaseHistoryFetchIfCurrent(sessionId: string, token: number): void {
  if (_historyFetchToken.get(sessionId) === token) {
    _historyFetchInFlight.delete(sessionId);
  }
}

function retryInvalidatedInitialHistoryFetchIfNeeded(
  sessionId: string,
  token: number,
  origin: string | undefined,
  epoch: number,
): void {
  const ownsFetch = _historyFetchToken.get(sessionId) === token;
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

function dbAgentKindToMakerKind(
  dbKind: string | null | undefined,
  fallback: 'claude-code' | 'codex' | 'pi' | 'acp' = 'claude-code',
): 'claude-code' | 'codex' | 'pi' | 'acp' {
  if (dbKind === 'codex') return 'codex';
  if (dbKind === 'cc') return 'claude-code';
  if (dbKind === 'pi') return 'pi';
  if (dbKind === 'acp') return 'acp';
  return fallback;
}

const _cacheHydrateStarted = new Set<string>();

const _cacheHydrateSuppressed = new Set<string>();

function hydrateRemoteMessagesFromCache(sessionId: string): void {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (!deviceId) return;
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const isCurrentHydration = () =>
    sessions.has(sessionId) && (_messagesEpoch.get(sessionId) ?? 0) === epochAtStart;
  if (_cacheHydrateSuppressed.has(sessionId)) return;
  if (_cacheHydrateStarted.has(sessionId)) return;
  _cacheHydrateStarted.add(sessionId);
  void readCachedMessages(deviceId, sessionId).then((rows) => {
    if (!isCurrentHydration()) return;
    if (rows.length === 0) return;
    const mapped = mapServerMessages(rows).map((message) => ({
      ...message,
      cacheHydrated: true as const,
    }));
    if (rows.every(isNonAnchorHistoryRow) && getLatestMessageTodoState(mapped).insertion === null) {
      return;
    }
    if (mapped.length === 0) return;
    if (remoteProjectsStore.getSessionDeviceId(sessionId) !== deviceId) return;
    if (_cacheHydrateSuppressed.has(sessionId)) return;
    if (!isCurrentHydration()) return;
    setState(sessionId, (s) => {
      const history = getRemoteHistoryView(sessionId)?.getSnapshot();
      if (s.historyLoaded && !history?.stale) return s;
      const current = new Map(s.messages.map(message => [message.clientId, message]));
      const newerReceipts = new Set(mapped.filter(message => {
        const existing = current.get(message.clientId);
        return !existing?.isStreaming && isHistoryCacheReceipt(existing?.cacheReceipt)
          && historyCacheReceiptFollows(message.cacheReceipt, history?.readReceipt, history?.stale)
          && historyCacheReceiptFollows(message.cacheReceipt, existing?.cacheReceipt);
      }).map(message => message.clientId));
      return { ...s, messages: mergeMessages(mapped, s.messages, { addOnly: true, addOnlyExcept: newerReceipts }), hasMoreMessages: false };
    });
  });
}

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

function releaseCacheHydrationAfterFailure(sessionId: string): void {
  _cacheHydrateStarted.delete(sessionId);
}

export type HistoryChatMessage = ChatMessage & { id: string; createdAt: string };
const remoteHistoryViews = new Map<string, {
  view: HistoryViewController<HistoryChatMessage> | undefined;
  localPages?: LocalHistoryPageRead;
  intentQueue: { tail: Promise<void> };
  isCurrent(): boolean;
  mirrorPaused: boolean;
  dispose?: () => void;
}>();
function releaseRemoteHistoryView(sessionId: string, expected?: HistoryViewController<HistoryChatMessage>): void {
  const entry = remoteHistoryViews.get(sessionId);
  if (!entry?.view || (expected && entry.view !== expected)) return;
  const view = entry.view;
  const dispose = entry.dispose;
  entry.view = undefined;
  entry.dispose = undefined;
  dispose?.();
  view.setActive(false);
  const tail = entry.intentQueue.tail;
  void tail.finally(() => {
    if (remoteHistoryViews.get(sessionId) === entry && !entry.view && entry.intentQueue.tail === tail) {
      remoteHistoryViews.delete(sessionId);
    }
  });
}
function releaseAllRemoteHistoryViews(): void {
  for (const sessionId of [...remoteHistoryViews.keys()]) {
    releaseRemoteHistoryView(sessionId);
  }
}
export function getRemoteHistoryView(sessionId: string) {
  const entry = remoteHistoryViews.get(sessionId);
  if (entry?.view && !entry.isCurrent()) {
    releaseRemoteHistoryView(sessionId, entry.view);
    return undefined;
  }
  return entry?.view;
}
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
function reserveEchoedLocalUser(
  sessionId: string,
  before: SessionChatState,
  messages: ChatMessage[],
  clientId: string,
): ChatMessage[] {
  const index = messages.findIndex((message) => message.clientId === clientId);
  const row = index >= 0 ? messages[index] : undefined;
  if (!row || row.role !== 'user' || row.localSendPrecedingClientIds) return messages;
  const prior = before.messages.find((message) => message.clientId === clientId);
  if (prior && prior.isPendingPersist !== true) return messages;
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
function historyWorkSummaryContainsFloor(
  summary: HistoryWorkSummary,
  details: ReadonlyMap<string, HistoryWorkDetailState<HistoryChatMessage>>,
  floorSet: ReadonlySet<string>,
  matched: Set<string>,
): void {
  if (summary.anchorClientId && floorSet.has(summary.anchorClientId)) {
    matched.add(summary.anchorClientId);
  }
  const keyFallback = summary.key.startsWith('work-') ? summary.key.slice('work-'.length) : undefined;
  if (keyFallback && floorSet.has(keyFallback)) matched.add(keyFallback);
  if (summary.pluginCalls) {
    for (const call of summary.pluginCalls) {
      if (floorSet.has(call.clientId)) matched.add(call.clientId);
    }
  }
  const detail = details.get(summary.key);
  if (detail) {
    for (const message of detail.messages) {
      if (floorSet.has(message.clientId)) matched.add(message.clientId);
    }
  }
  if (summary.preview) {
    historyWorkSummaryContainsFloor(summary.preview, details, floorSet, matched);
  }
}

function collectHistoryItemFloors(
  item: HistoryViewItem<HistoryChatMessage>,
  details: ReadonlyMap<string, HistoryWorkDetailState<HistoryChatMessage>>,
  floorSet: ReadonlySet<string>,
  matched: Set<string>,
): void {
  if (item.type === 'messages') {
    for (const message of item.messages) {
      if (floorSet.has(message.clientId)) matched.add(message.clientId);
    }
    if (item.deferred) {
      historyWorkSummaryContainsFloor(item.deferred, details, floorSet, matched);
    }
    return;
  }
  historyWorkSummaryContainsFloor(item.summary, details, floorSet, matched);
  if (item.children) {
    for (const child of item.children) {
      collectHistoryItemFloors(child, details, floorSet, matched);
    }
  }
}

function findEarliestHistoryViewItemIndex(
  items: readonly HistoryViewItem<HistoryChatMessage>[],
  details: ReadonlyMap<string, HistoryWorkDetailState<HistoryChatMessage>>,
  floorIds: readonly string[],
): number {
  const floorSet = new Set(floorIds);
  if (floorSet.size === 0) return -1;
  const matched = new Set<string>();
  let earliest = -1;
  for (let index = 0; index < items.length; index += 1) {
    const before = matched.size;
    collectHistoryItemFloors(items[index], details, floorSet, matched);
    if (matched.size > before && earliest < 0) earliest = index;
    if (matched.size === floorSet.size) return earliest;
  }
  return -1;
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
  const localPages = deviceId ? undefined : new LocalHistoryPageRead();
  const cached = deviceId ? readRemoteHistoryCache<HistoryChatMessage>(deviceId, sessionId) : Promise.resolve(null);
  let writeCache: ReturnType<typeof remoteHistoryCacheWriter> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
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
        ? await window.electronAPI.localDb.messages.historyView(sessionId, args[1] as { before?: string; lazyDetails?: boolean; retryPending?: boolean })
        : channel === 'local-db:messages:work-details'
          ? await window.electronAPI.localDb.messages.workDetails(sessionId, args[1] as import('@cindy/maker-shared/message-window').HistoryWorkReference, args[2] as { after?: string })
          : undefined;
    if (!isCurrent()) throw new Error('History source changed');
    return value as T;
  };
  const view: HistoryViewController<HistoryChatMessage> = new HistoryViewController({
    maxRetainedItems: HISTORY_VIEW_MAX_RETAINED_ITEMS,
    retainPrefixFloor: (items, details) => {
      const activeCount = _activeViewSessions.get(sessionId) ?? 0;
      const scroll = readSessionScroll(
        sessionScrollKey(sessionId, deviceId ?? getStickySessionDeviceId(sessionId)),
      );
      if (activeCount === 0) {
        return scroll?.isNearBottom === false ? undefined : items.length;
      }
      const floorIds = scroll?.renderFloorsByView
        ? Object.values(scroll.renderFloorsByView)
        : activeCount === 1 && scroll?.windowFloorClientId
          ? [scroll.windowFloorClientId]
          : [];
      if (floorIds.length < activeCount || floorIds.length === 0) return null;
      const floorIdx = findEarliestHistoryViewItemIndex(items, details, floorIds);
      if (floorIdx < 0) return null;
      const cushion = scroll?.isNearBottom === false
        ? HISTORY_VIEW_PAGE_ITEMS * 2
        : HISTORY_VIEW_PAGE_ITEMS;
      return Math.max(0, floorIdx - cushion);
    },
    diagnostic: (event) => log.debug('history view changed', {
      hostRef: deviceId?.slice(0, 8) ?? 'local', sessionRef: sessionId.slice(0, 8), ...event,
    }),
    expansionLoop: (event) => log.warn('history expansion loop stopped', {
      hostRef: deviceId?.slice(0, 8) ?? 'local', sessionRef: sessionId.slice(0, 8), ...event,
    }),
    page: async (before) => {
      const writer = deviceId ? remoteHistoryCacheWriter(deviceId, sessionId) : undefined;
      const readRows = new WeakSet(sessions.get(sessionId)?.messages ?? []);
      const read = (retryPending = false) => call<HistoryViewPage<Message>>('local-db:messages:view', [sessionId, {
        before, lazyDetails: true, ...(deviceId ? { workLines: true } : {}), ...(retryPending ? { retryPending: true } : {}),
      }]);
      const page = before && localPages ? await localPages.read(before, read) : await read();
      if (page == null) throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
      if (deviceId) {
        remoteHistoryPrefetchNegativeCache.clearDeviceCapability(deviceId);
        remoteHistoryPrefetchNegativeCache.clearSession(deviceId, sessionId);
      }
      writeCache = writer;
      if (!before) {
        latestReadRows = readRows;
        latestReadEndMs = historyViewEndMs(page);
      }
      const items = mapHistoryViewMessages(page.items, mapRows);
      const clear = currentLocalHistoryClear(sessionId);
      if (!clear) return { ...page, items };
      const filtered = historyAfter({ ...view.getSnapshot(), ...page, items, details: new Map() }, clear.boundary + 1)!;
      return { version: page.version, items: [...filtered.items], hasMore: filtered.hasMore, nextCursor: filtered.nextCursor };
    },
    details: async (ref, after) => {
      const writer = deviceId ? remoteHistoryCacheWriter(deviceId, sessionId) : undefined;
      const page = await call<HistoryDetailPage<Message>>('local-db:messages:work-details', [sessionId, ref, { after }]);
      writeCache = writer;
      const messages = mapRows(visibleHistoryRows(sessionId, page.messages));
      for (const row of messages) borrowedDetailRows.add(row);
      return { ...page, messages };
    },
    expanded: async (refs) => {
      if (!refs.length) {
        if (deviceId && isDataOwnerGenerationCurrent(owner)) {
          await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:messages:view-intent', [sessionId, []]);
        }
      } else await call<void>('local-db:messages:view-intent', [sessionId, refs]);
    },
  }, entry.intentQueue);
  entry.view = view;
  entry.localPages = localPages;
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
      setState(sessionId, (state) => {
        const messages = confirmRemoteUsers(state.messages,
          new Set(state.messages.filter((row) => !row.isPendingPersist).map((row) => row.clientId)));
        return messages === state.messages ? state : { ...state, messages };
      });
      return;
    }
    if (!snapshot.ready) return;
    const available = historyViewLeaves(snapshot.items).flatMap((item) => item.type === 'messages' ? item.messages : []);
    for (const detail of snapshot.details.values()) {
      for (const message of detail.messages) available.push(message);
    }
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
      const work = windowSystemCards.has(sessionId) ? historyWorkSummaries(snapshot.items) : [];
      messages = projectWindowSystemCards(sessionId, messages, available, {
        atBeginning: !snapshot.hasMore, atEnd: true, replace: true, work,
      });
      if (!snapshot.stale && !snapshot.error) {
        const availableIds = new Set(available.map(row => row.clientId));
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
    if (!snapshot.stale && !snapshot.error) {
      void settleRemoteQueueHeadFromHistory(sessionId, available);
    }
  };
  const clearPersistTimer = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
  };
  const unsubscribe = view.subscribe(() => {
    if (!view.isActive()) localPages?.deactivate();
    clearPersistTimer();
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
      persistTimer = setTimeout(() => {
        persistTimer = undefined;
        if (isCurrent()) writer(snapshot);
      }, 1200);
    }
    if (mirrorScheduled) return;
    mirrorScheduled = true;
    mirrorEpoch = _messagesEpoch.get(sessionId) ?? 0;
    queueMicrotask(mirrorSnapshot);
  });
  entry.dispose = () => {
    clearPersistTimer();
    unsubscribe();
    localPages?.deactivate();
  };
  void view.restoreCachedView(async () => {
    const snapshot = await cached;
    return isCurrent() ? snapshot : null;
  });
  return view;
}

const remoteHistoryPrefetchedAt = new Map<string, { version: string; owner: ReturnType<typeof getDataOwnerGeneration>; token: number }>();
const remoteHistoryPrefetchNegativeCache = createHistoryPrefetchNegativeCache();
const remoteHistoryPrefetchRuns = new Map<string, { again: boolean; request: HistoryPrefetchRequest }>();

function clearRemoteHistoryPrefetchDeviceCapability(deviceId: string): void {
  if (!deviceId) return;
  remoteHistoryPrefetchNegativeCache.clearDeviceCapability(deviceId);
}

function clearRemoteHistoryPrefetchDevice(deviceId: string): void {
  if (!deviceId) return;
  remoteHistoryPrefetchNegativeCache.clearDevice(deviceId);
}

async function prefetchRemoteHistories(deviceId: string, sessionIds?: ReadonlySet<string>): Promise<void> {
  if (!deviceId || remoteHistoryPrefetchNegativeCache.isDeviceActive(deviceId)) return;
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
      if (!isDataOwnerGenerationCurrent(owner) || isRemoteDeviceMarkedDisconnected(deviceId)) return;
      if (remoteHistoryPrefetchNegativeCache.isDeviceActive(deviceId)) return;
      const candidates = selectHistoryPrefetchSessions(remoteProjectsStore.getDeviceSessions(deviceId, 'active'), {
        limit: request.recent ? undefined : 0, targets: request.targets,
        eligible: (session) => session.status === 'active'
          && session.source !== 'scheduler'
          && !getRemoteHistoryView(session.id)
          && !remoteHistoryPrefetchNegativeCache.isSessionActive(deviceId, session.id),
        prefetchedAt: (sessionId) => {
          const entry = remoteHistoryPrefetchedAt.get(key(sessionId));
          return entry && isDataOwnerGenerationCurrent(entry.owner)
            && entry.token === sessionCacheInvalidationToken(sessionId) ? entry.version : undefined;
        },
      });
      for (const session of candidates) {
        if (!isDataOwnerGenerationCurrent(owner) || isRemoteDeviceMarkedDisconnected(deviceId)) return;
        if (remoteHistoryPrefetchNegativeCache.isDeviceActive(deviceId)) return;
        if (!isCurrent(session.id) || remoteHistoryPrefetchNegativeCache.isSessionActive(deviceId, session.id)) continue;
        const token = sessionCacheInvalidationToken(session.id);
        const deviceLifecycleEpoch = remoteProjectsStore.getDeviceLifecycleEpoch(deviceId);
        const previous = await readRemoteHistoryCache<HistoryChatMessage>(deviceId, session.id);
        if (!isDataOwnerGenerationCurrent(owner) || isRemoteDeviceMarkedDisconnected(deviceId)) return;
        if (!isCurrent(session.id) || token !== sessionCacheInvalidationToken(session.id) || getRemoteHistoryView(session.id)) continue;
        if (!historySnapshotCovers(previous, session)) {
          const write = remoteHistoryCacheWriter(deviceId, session.id);
          const readReceipt = nextHistoryCacheReceipt();
          const negativeFence = remoteHistoryPrefetchNegativeCache.begin();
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
            if (!isDataOwnerGenerationCurrent(owner) || isRemoteDeviceMarkedDisconnected(deviceId)) return;
            if (!isCurrent(session.id) || token !== sessionCacheInvalidationToken(session.id) || getRemoteHistoryView(session.id)) continue;
            const failure = classifyHistoryPrefetchError(error);
            const hostRef = deviceId.slice(0, 8);
            const sessionRef = session.id.slice(0, 8);
            if (failure.kind === 'session-limit' || failure.kind === 'session-terminal') {
              if (remoteHistoryPrefetchNegativeCache.recordSession(deviceId, session.id, negativeFence, {
                isValid: () => isDataOwnerGenerationCurrent(owner) && sessionCacheInvalidationToken(session.id) === token,
              })) {
                log.warn('remote history prefetch skipped session', {
                  hostRef,
                  sessionRef,
                  code: failure.code,
                  ...(failure.reason ? { reason: failure.reason } : {}),
                });
              }
              continue;
            }
            if (failure.kind === 'device-unsupported') {
              if (remoteHistoryPrefetchNegativeCache.recordDevice(deviceId, negativeFence, {
                isValid: () => isDataOwnerGenerationCurrent(owner)
                  && remoteProjectsStore.getDeviceLifecycleEpoch(deviceId) === deviceLifecycleEpoch,
              })) {
                log.warn('remote history prefetch paused device', {
                  hostRef,
                  sessionRef,
                  code: failure.code,
                });
              }
              return;
            }
            if (failure.kind === 'session-transient') {
              log.debug('remote history prefetch range changed', { hostRef, sessionRef, code: failure.code });
              continue;
            }
            if (remoteHistoryPrefetchNegativeCache.noteTransientFailure(deviceId, `abort:${failure.code}`, negativeFence)) {
              log.warn('remote history prefetch aborted', { hostRef, sessionRef, code: failure.code });
            }
            return;
          }
          if (page == null || !isCurrent(session.id) || token !== sessionCacheInvalidationToken(session.id) || getRemoteHistoryView(session.id)) continue;
          remoteHistoryPrefetchNegativeCache.clearDeviceCapability(deviceId);
          remoteHistoryPrefetchNegativeCache.clearSession(deviceId, session.id);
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
  } catch (error) {
    if (isDataOwnerGenerationCurrent(owner) && !isRemoteDeviceMarkedDisconnected(deviceId)) {
      const code = extractRemoteHistoryError(error).code;
      if (remoteHistoryPrefetchNegativeCache.noteTransientFailure(deviceId, `failed:${code}`)) {
        log.warn('remote history prefetch failed', {
          hostRef: deviceId.slice(0, 8),
          code,
        });
      }
    }
  } finally {
    remoteHistoryPrefetchRuns.delete(deviceId);
  }
}

function ensureInitialMessages(sessionId: string): void {
  if (currentLocalHistoryClear(sessionId)?.pending) return;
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
  const sdkSessionIdAtFetchStart = state.sdkSessionId;
  const planModeRevAtFetchStart = state.planModeRev;
  const contextReadingAtFetchStart = state.contextReadingRevision;

  _historyFetchInFlight.add(sessionId);
  emitStateNotifications(sessionId);
  _historyLoadOrigin.set(sessionId, historyOriginAtStart);

  hydrateRemoteMessagesFromCache(sessionId);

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
        return;
      }
      setState(sessionId, (s) => {
        const updates: Partial<SessionChatState> = {};
        const nextAgentKind = dbAgentKindToMakerKind(session.agentKind);
        if (s.agentKind !== nextAgentKind) {
          updates.agentKind = nextAgentKind;
        }
        const nextRemoteHostId = session.remoteHostId ?? null;
        if (s.remoteHostId !== nextRemoteHostId) {
          updates.remoteHostId = nextRemoteHostId;
        }
        const nextSessionProviderId = session.providerId ?? null;
        if (s.sessionProviderId !== nextSessionProviderId) {
          updates.sessionProviderId = nextSessionProviderId;
        }
        if (session.sdkSessionId && s.sdkSessionId === sdkSessionIdAtFetchStart && s.sdkSessionId !== session.sdkSessionId) {
          updates.sdkSessionId = session.sdkSessionId;
        }
        if (session.fastMode !== undefined && s.fastMode !== session.fastMode) {
          updates.fastMode = session.fastMode;
        }
        if (
          session.planModeEnabled !== undefined &&
          s.planModeRev === planModeRevAtFetchStart &&
          s.planModeEnabled !== session.planModeEnabled
        ) {
          updates.planModeEnabled = session.planModeEnabled;
        }
        if (
          session.contextTokens > 0 ||
          session.contextWindow > 0 ||
          (session.totalCostUsd ?? 0) > 0
        ) {
          updates.agentStatus = {
            ...s.agentStatus,
            costUsd: session.totalCostUsd ?? s.agentStatus.costUsd,
            ...(s.contextReadingRevision === contextReadingAtFetchStart && {
              contextTokens: isPluginEngineKind(session.agentKind) && session.contextWindow > 0
                ? session.contextTokens : session.contextTokens || s.agentStatus.contextTokens,
              contextWindow: session.contextWindow || s.agentStatus.contextWindow,
            }),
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
    return visibleHistoryRows(sessionId, await listMessagesFor(sessionId, undefined, isCurrentHistoryLoad));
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
        settleCacheHydration(sessionId);
        if (!isCurrentHistoryLoad()) return;
        setState(sessionId, (s) => ({
          ...s,
          messages: projectWindowSystemCards(sessionId, s.messages.some((m) => m.cacheHydrated === true)
            ? s.messages.filter((m) => m.cacheHydrated !== true)
            : s.messages, [], { atBeginning: true, atEnd: true }),
          historyLoaded: true,
          historyReadSource: confirmRawHistory(s.historyReadSource),
          hasMoreMessages: false,
        }));
        _historyFetchInFlight.delete(sessionId);
        void reconcilePendingInteractions(sessionId, isCurrentHistoryLoad).catch(() => undefined);
        return;
      }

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
          historyLoaded: false,
          messages: projectWindowSystemCards(
            sessionId,
            mergeMessages(
              initialMapped,
              s.messages.some((m) => m.cacheHydrated === true)
                ? s.messages.filter((m) => m.cacheHydrated !== true)
                : s.messages,
              {},
              'newest-first',
            ),
            existing,
            { atBeginning: !hasMore, atEnd: true, replace: s.historyWindowIslands.length === 0 },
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
          const older = visibleHistoryRows(sessionId, await listMessagesFor(sessionId, {
            limit: 50,
            before: oldestRow.id,
          }));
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
        const messages = projectWindowSystemCards(
          sessionId,
          mergeMessages(
            mapped,
            s.messages.some((m) => m.cacheHydrated === true)
              ? s.messages.filter((m) => m.cacheHydrated !== true)
              : s.messages,
            {},
            'newest-first',
          ),
          merged,
          { atBeginning: !hasMore, atEnd: true, replace: s.historyWindowIslands.length === 0 },
        );
        return {
          ...s,
          historyLoaded: true,
          historyReadSource: confirmRawHistory(s.historyReadSource),
          messages,
          isFirstMessage: false,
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
      void settleRemoteQueueHeadFromHistory(sessionId, merged);
      if (import.meta.env.DEV) {
        const ingestDurMs = performance.now() - ingestStartMs;
        if (ingestDurMs >= 30) {
          perfLog.debug(
            `history:ingest sid=${sessionId} rows=${merged.length} dur=${Math.round(ingestDurMs)}ms`,
          );
        }
      }
      _historyFetchInFlight.delete(sessionId);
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
      _historyFetchInFlight.delete(sessionId);
      _historyFetchToken.delete(sessionId);
      releaseCacheHydrationAfterFailure(sessionId);
      setState(sessionId, (s) => ({ ...s, historyLoaded: false, isLoadingMore: false }));
    });
}

const IDLE_PLAN_DISCOVERY_DELAY_MS = 200;
const _idlePlanDiscoveryHandles = new Map<string, ReturnType<typeof setTimeout>>();
const _completedIdlePlanLookups = new Map<string, {
  owner: DataOwnerGeneration;
  deviceId: string | undefined;
  latestId: string | undefined;
}>();

function resetIdlePlanDiscovery(): void {
  for (const handle of _idlePlanDiscoveryHandles.values()) clearTimeout(handle);
  _idlePlanDiscoveryHandles.clear();
  _completedIdlePlanLookups.clear();
}

function cancelIdlePlanDiscovery(sessionId: string): void {
  const handle = _idlePlanDiscoveryHandles.get(sessionId);
  if (handle === undefined) return;
  _idlePlanDiscoveryHandles.delete(sessionId);
  clearTimeout(handle);
}

function pendingIdlePlanLookup(sessionId: string) {
  if (!_activeViewSessions.has(sessionId)) return;
  const state = sessions.get(sessionId);
  if (!state?.historyLoaded || state.isLoadingMore || !state.hasMoreMessages) return;
  const planState = getLatestMessageTodoState(state.messages, {
    taskHistoryMayBeIncomplete: state.hasMoreMessages || state.historyWindowIslands.length > 0,
  });
  if (planState.hasPlanEvent) return planState.isResolved ? undefined : 'resolve';
  const lastItem = getRemoteHistoryView(sessionId)?.getSnapshot().items.at(-1);
  const latestId = lastItem?.type === 'work'
    ? lastItem.summary.lastMessageId
    : lastItem?.messages.at(-1)?.id ?? state.messages.at(-1)?.clientId;
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  const previous = _completedIdlePlanLookups.get(sessionId);
  if (previous && isDataOwnerGenerationCurrent(previous.owner)
    && previous.deviceId === deviceId && previous.latestId === latestId) return;
  return { owner: getDataOwnerGeneration(), deviceId, latestId };
}

function scheduleIdlePlanDiscoveryIfNeeded(sessionId: string): void {
  if (_idlePlanDiscoveryHandles.has(sessionId)) return;
  if (!pendingIdlePlanLookup(sessionId)) return;

  const run = () => {
    _idlePlanDiscoveryHandles.delete(sessionId);
    void loadOneOlderPageForPlanDiscovery(sessionId).catch(() => undefined);
  };

  _idlePlanDiscoveryHandles.set(sessionId, setTimeout(run, IDLE_PLAN_DISCOVERY_DELAY_MS));
}

async function loadOneOlderPageForPlanDiscovery(sessionId: string): Promise<void> {
  const lookup = pendingIdlePlanLookup(sessionId);
  if (!lookup) return;
  if (lookup !== 'resolve') {
    const epoch = _messagesEpoch.get(sessionId);
    if (!await loadOlderMessages(sessionId, false, 1)) return;
    if (_messagesEpoch.get(sessionId) !== epoch || !isDataOwnerGenerationCurrent(lookup.owner)) return;
    _completedIdlePlanLookups.set(sessionId, lookup);
  }
  await continuePlanResolutionAfterIdleDiscovery(sessionId);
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

function reloadMessages(
  sessionId: string,
  opts?: { allowCacheHydrate?: boolean; rewindFromClientId?: string },
): void {
  if (opts?.rewindFromClientId) notifyRewoundMessages(sessionId, opts.rewindFromClientId);
  discardPendingTextDelta(sessionId);
  if (!opts?.allowCacheHydrate) invalidateRemoteMessageCache(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  invalidateHistoryFetch(sessionId);
  _historyFetchInFlight.delete(sessionId);
  _historyFetchToken.delete(sessionId);
  _activeInteractionReconcile.delete(sessionId);
  _lastAppliedInteractionReconcileEpoch.delete(sessionId);
  if (opts?.allowCacheHydrate) {
    _cacheHydrateStarted.delete(sessionId);
    _cacheHydrateSuppressed.delete(sessionId);
  } else {
    _cacheHydrateStarted.add(sessionId);
    _cacheHydrateSuppressed.add(sessionId);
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
      messages: optimisticMessages,
      taskUpdates: new Map(),
      pendingTaskWake: 0,
      pendingTaskWakeDuringTurn: 0,
      pendingTaskWakeStarted: false,
      awaitingContinuationStart: false,
      claudeContinuationActive: false,
      turnStoppedByUser: false,
      historyLoaded: false,
      hasMoreMessages: false,
      oldestMessageId: null,
      isStreaming: false,
      historyWindowIslands: EMPTY_WINDOW_ISLANDS,
      isLoadingMore: false,
    };
  });
  ensureInitialMessages(sessionId);
}

function removeMessagesByClientIds(
  sessionId: string,
  clientIds: readonly string[],
  options: { invalidateHistory?: boolean } = {},
): void {
  const deletedClientIds = new Set(clientIds.filter(Boolean));
  if (deletedClientIds.size === 0) return;
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (record.localDelivery?.checking && deletedClientIds.has(record.queued.clientId)) {
      record.messageRemoval = Symbol();
    }
  }
  notifyMessageRemovals(sessionId, deletedClientIds);
  invalidateRemoteMessageCache(sessionId);
  const pending = pendingTextDeltaBatches.get(sessionId);
  const pendingClientId = pending?.persistId ?? sessions.get(sessionId)?.streamingClientId;
  if (!pendingClientId || deletedClientIds.has(pendingClientId)) discardPendingTextDeltaOnly(sessionId);
  const pendingThinking = pendingThinkingDeltaBatches.get(sessionId);
  if (pendingThinking && deletedClientIds.has(pendingThinking.blockId)) {
    discardPendingThinkingDeltaOnly(sessionId);
  }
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
    const lockReset = options.invalidateHistory !== false ? { isLoadingMore: false } : {};
    if (messages.length === s.messages.length && taskUpdates === s.taskUpdates) {
      return s.isLoadingMore && options.invalidateHistory !== false ? { ...s, ...lockReset } : s;
    }
    return {
      ...s,
      messages,
      taskUpdates,
      isFirstMessage: !messages.some((message) => message.role === 'user'),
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

function removeMessageByClientId(sessionId: string, clientId: string): void {
  removeMessagesByClientIds(sessionId, [clientId], { invalidateHistory: false });
}

function dropMessagesFromClientId(sessionId: string, clientId: string): void {
  notifyRewoundMessages(sessionId, clientId);
  invalidateRemoteMessageCache(sessionId);
  discardPendingTextDelta(sessionId);
  invalidateMessageHistoryWindow(sessionId);
  setState(sessionId, (s) => {
    const idx = s.messages.findIndex((m) => m.clientId === clientId);
    if (idx < 0) return s.isLoadingMore ? { ...s, isLoadingMore: false } : s;
    return {
      ...s,
      messages: s.messages.slice(0, idx),
      historyWindowIslands: pruneIslandsAfterNewestTruncation(
        s.historyWindowIslands,
        s.messages,
        idx,
      ),
      taskUpdates: new Map(),
      isStreaming: false,
      isLoadingMore: false,
    };
  });
}

function reconcileOpenSessionOrigins(): void {
  for (const sessionId of sessions.keys()) {
    const current = remoteProjectsStore.getSessionDeviceId(sessionId);
    const hasHistoryOrigin = _historyLoadOrigin.has(sessionId);
    const isActiveView = _activeViewSessions.has(sessionId);
    const hasTrackedProjectionOrigin = _inputProjectionOrigin.has(sessionId);
    if (!isActiveView && !hasHistoryOrigin && !hasTrackedProjectionOrigin) continue;

    const originChange = noteInputProjectionOrigin(sessionId, current);
    if (originChange.changed) {
      releaseRemoteHistoryView(sessionId);
      bumpInteractionReconcileEpoch(sessionId);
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
    if (!hasHistoryOrigin) continue;
    const loaded = _historyLoadOrigin.get(sessionId);
    if (current === loaded && !originChange.changed) {
      if (isActiveView && !sessions.get(sessionId)?.historyLoaded && !isRemoteDeviceMarkedDisconnected(current)) {
        ensureInitialMessages(sessionId);
      }
      continue;
    }
    reloadMessages(sessionId, { allowCacheHydrate: loaded === undefined });
  }
}

const _remoteReconcileInFlight = new Map<
  string,
  {
    run: Promise<boolean>; rerun: boolean; rerunForce: boolean; rerunRepair: boolean;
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

function observeHistoryViewRead<T>(sessionId: string, read: 'latest' | 'older', run: Promise<T>): Promise<T> {
  void run.catch((error) => log.warn('history view read failed', {
    hostRef: remoteProjectsStore.getSessionDeviceId(sessionId)?.slice(0, 8) ?? 'local',
    sessionRef: sessionId.slice(0, 8), read, code: historyViewErrorCode(error),
  }));
  return run;
}

function reconcileRemoteMessages(sessionId: string, opts?: {
  force?: boolean;
  repair?: boolean;
  freshHistory?: boolean;
  activationRead?: boolean;
  preserveClientIds?: ReadonlySet<string>;
  coveredSince?: number;
}): Promise<boolean> {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return Promise.resolve(false);
  const view = getRemoteHistoryView(sessionId);
  if (view && (view.getSnapshot().ready || opts?.freshHistory || opts?.repair)) {
    if (!view.isActive() && !opts?.activationRead) return Promise.resolve(false);
    const runHistoryView = (flight?: HistoryViewForceFlight) => {
      const syncToken = noteRemoteSessionSyncStarted(sessionId);
      const covered = opts?.coveredSince !== undefined && view.latestReadStartedAt() > opts.coveredSince;
      flushPendingThinkingDeltaOnly(sessionId, true);
      const rowsAtStart = new Map((sessions.get(sessionId)?.messages ?? []).map((row) => [row.clientId, row]));
      const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
      const cacheTokenAtStart = sessionCacheInvalidationToken(sessionId);
      const noteHydration = (before: readonly ChatMessage[], after: readonly ChatMessage[]) => {
        if (!flight) return;
        const previous = new Map(before.map((row) => [row.clientId, row]));
        for (const row of after) {
          if (flight.rowsAtStart.get(row.clientId) === previous.get(row.clientId)) {
            flight.rowsAtStart.set(row.clientId, row);
          }
        }
      };
      return Promise.all([
        covered
          ? (view.isReadingLatest() ? view.refresh(false, false) : Promise.resolve())
          : view.refresh(false, !opts?.activationRead),
        covered ? Promise.resolve(0) : reconcilePendingInteractions(sessionId),
      ]).then(async () => {
        let refreshedAuthoritative = !covered;
        if (covered && opts?.coveredSince !== undefined && view.isActive()
          && view.latestReadOkStartedAt() <= opts.coveredSince) {
          refreshedAuthoritative = true;
          await Promise.all([view.refresh(false, !opts?.activationRead), reconcilePendingInteractions(sessionId)]);
        }
        if (getRemoteHistoryView(sessionId) !== view || !view.isActive()) return false;
        const refreshSnapshot = view.getSnapshot();
        if (isHistoryViewUnavailable(refreshSnapshot.error)) {
          releaseRemoteHistoryView(sessionId, view);
          return runRemoteReconcile(sessionId, { ...opts, force: true }, noteHydration);
        }
        if (refreshSnapshot.error) {
          const failure = classifyHistoryPrefetchError(refreshSnapshot.error);
          if (failure.kind === 'session-terminal' || failure.kind === 'device-unsupported') {
            throw refreshSnapshot.error;
          }
        }
        {
          const liveRows = opts?.force ? [...rowsAtStart.values()].filter((row) => row.isStreaming) : [];
          const summaries = historyWorkSummaries(refreshSnapshot.items);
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
            return !detail?.complete || !!detail.error || detail.revision !== historyDetailRevision(summary);
          });
          if (incompleteDetails) {
            if (!opts?.force) return false;
            return runRemoteReconcile(sessionId, opts, noteHydration);
          }
        }
        if (getRemoteHistoryView(sessionId) !== view || !view.isActive()) return false;
        const snapshot = view.getSnapshot();
        if (snapshot.error) throw snapshot.error;
        if ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return false;
        if (opts?.force && snapshot.ready) {
          const details = historyWorkSummaries(snapshot.items).flatMap((summary) => {
            const detail = snapshot.details.get(summary.key);
            return detail?.complete
              && !detail.error && detail.revision === historyDetailRevision(summary) ? detail.messages : [];
          });
          const available = details.concat(historyViewLeaves(snapshot.items)
            .flatMap((item) => item.type === 'messages' ? item.messages : []))
            .filter((row) => !row.id.startsWith('history-live:')
              && !opts?.preserveClientIds?.has(row.clientId));
          flushPendingThinkingDeltaOnly(sessionId, true);
          setState(sessionId, (state) => {
            const untouched = new Set(state.messages.filter((row) => rowsAtStart.get(row.clientId) === row).map((row) => row.clientId));
            const messages = mergeMessages(available, state.messages, { addOnly: true, addOnlyExcept: untouched });
            noteHydration(state.messages, messages);
            return messages === state.messages ? state : { ...state, messages };
          });
        }
        if (
          snapshot.ready
          && !snapshot.stale
          && refreshedAuthoritative
          && sessionCacheInvalidationToken(sessionId) === cacheTokenAtStart
        ) {
          settleCacheHydration(sessionId);
        }
        if (snapshot.ready) noteRemoteSessionSyncCompleted(sessionId, syncToken);
        return snapshot.ready;
      });
    };
    if (!opts?.force) return observeHistoryViewRead(sessionId, 'latest', runHistoryView());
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
  if (!sessionId || !isRemoteSession(sessionId)) return Promise.resolve(false);
  const inFlight = _remoteReconcileInFlight.get(sessionId);
  if (inFlight) {
    inFlight.rerun = true;
    if (opts?.force) {
      inFlight.rerunForce = true;
      inFlight.preserveClientIds = new Set(opts.preserveClientIds);
    }
    if (opts?.repair) {
      inFlight.rerunRepair = true;
      inFlight.rerunCoveredSince = Math.max(inFlight.rerunCoveredSince ?? -Infinity, opts.coveredSince ?? Infinity);
    }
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
  void entry.run.catch(() => undefined);
  return entry.run;
}

function runRemoteReconcile(sessionId: string, opts?: {
  force?: boolean;
  repair?: boolean;
  preserveClientIds?: ReadonlySet<string>;
  hostRecovery?: { isCurrent: () => boolean };
}, noteHydration?: (before: readonly ChatMessage[], after: readonly ChatMessage[]) => void): Promise<boolean> {
  const interactionsSync = reconcilePendingInteractions(sessionId, opts?.hostRecovery?.isCurrent);
  flushPendingThinkingDeltaOnly(sessionId, true);
  const state = sessions.get(sessionId);
  if (!state || (!state.historyLoaded && !opts?.hostRecovery) || (state.isStreaming && !opts?.force && !opts?.repair)) {
    const guardedSyncToken = noteRemoteSessionSyncStarted(sessionId);
    interactionsSync.then(
      (count) => {
        if (count > 0) noteRemoteSessionSyncCompleted(sessionId, guardedSyncToken);
      },
      () => undefined,
    );
    return interactionsSync.then(
      () => false,
      () => false,
    );
  }
  const existingIds = new Set(state.messages.map((m) => m.clientId));
  const rowsAtStart = new Map(state.messages.map((m) => [m.clientId, m]));
  const reconcileEpochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  let expectedReconcileEpoch = reconcileEpochAtStart;
  const originAtStart = remoteProjectsStore.getSessionDeviceId(sessionId);
  const cacheTokenAtStart = sessionCacheInvalidationToken(sessionId);
  const viewAtRead = getRemoteHistoryView(sessionId);
  const confirmRawHistory = captureRawHistoryConfirmation(sessionId);
  const readingRawHistory = !viewAtRead || isHistoryViewUnavailable(viewAtRead.getSnapshot().error);
  const syncToken = noteRemoteSessionSyncStarted(sessionId);
  let windowApplied = true;
  const run = (async () => {
    try {
      const MAX_PAGES = 10;
      const collected: Message[] = [];
      let before: string | undefined;
      let reachedKnownWindow = false;
      let reachedHistoryStart = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await listMessagesFor(
          sessionId,
          { limit: 50, before },
          () =>
            windowApplied
            && (_messagesEpoch.get(sessionId) ?? 0) === expectedReconcileEpoch
            && (!opts?.hostRecovery || opts.hostRecovery.isCurrent()),
        );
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
          break;
        }
        if (!serverMessagePageHasMore(rows)) {
          reachedHistoryStart = true;
          break;
        }
        const oldest = oldestMessageRow(rows, 'newest-first');
        if (!oldest) {
          reachedHistoryStart = true;
          break;
        }
        before = oldest.id;
      }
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
        if (
          originAtStart
          && remoteProjectsStore.getSessionDeviceId(sessionId) === originAtStart
          && sessionCacheInvalidationToken(sessionId) === cacheTokenAtStart
        ) {
          settleCacheHydration(sessionId);
        }
        return;
      }
      const mapped = mapServerMessages(collected).filter(
        (message) => !opts?.preserveClientIds?.has(message.clientId),
      );
      const isContiguous = reachedKnownWindow;
      flushPendingThinkingDeltaOnly(sessionId, true);
      setState(sessionId, (s) => {
        const historyReadSource = confirmsRawHistory ? confirmRawHistory(s.historyReadSource) : s.historyReadSource;
        const historyLoaded = s.historyLoaded || !!opts?.hostRecovery;
        if (s.isStreaming && opts?.repair && !opts.force) {
          const repaired = mergeMessages(mapped, s.messages, { addOnly: true }, 'newest-first');
          if (repaired === s.messages && historyReadSource === s.historyReadSource) return s;
          return { ...s, messages: repaired, historyReadSource };
        }
        if (s.isStreaming && !opts?.force) {
          windowApplied = false;
          return s;
        }
        const lateArrivals = isContiguous
          ? []
          : s.messages.filter((message) => !existingIds.has(message.clientId)
            || (opts?.repair && message.isStreaming === true));
        const untouchedSinceStart = new Set<string>();
        for (const message of s.messages) {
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
        if (messages === s.messages && historyLoaded === s.historyLoaded) {
          return historyReadSource === s.historyReadSource ? s : { ...s, historyReadSource };
        }
        if (isContiguous) return { ...s, messages, historyLoaded, historyReadSource };
        invalidateMessageHistoryWindow(sessionId);
        expectedReconcileEpoch = _messagesEpoch.get(sessionId) ?? 0;
        const oldestRow = oldestMessageRow(collected, 'newest-first');
        const newestRow = newestMessageRowForWindow(collected);
        const authoritativeClientIds = new Set(collected.map((row) => row.clientId));
        const hasDetachedArrival =
          oldestRow !== null &&
          newestRow !== null &&
          lateArrivals.some((message) => {
            if (authoritativeClientIds.has(message.clientId)) return false;
            const timelineRow = thinkingSafeTimelineRow(message);
            if (timelineRow === null) return true;
            const cmpOldest = compareMessageTimeline(timelineRow, oldestRow);
            if (cmpOldest < 0) return true;
            const cmpNewest = compareMessageTimeline(timelineRow, newestRow);
            if (cmpNewest > 0) return true;
            return cmpOldest === 0 || cmpNewest === 0;
          });
        return {
          ...s,
          messages,
          historyLoaded,
          historyReadSource,
          oldestMessageId: oldestRow?.id ?? s.oldestMessageId,
          hasMoreMessages: !reachedHistoryStart,
          isLoadingMore: false,
          historyWindowIslands: hasDetachedArrival
            ? conservativeIslandsFor(messages)
            : EMPTY_WINDOW_ISLANDS,
        };
      });
      if (
        windowApplied
        && originAtStart
        && remoteProjectsStore.getSessionDeviceId(sessionId) === originAtStart
        && sessionCacheInvalidationToken(sessionId) === cacheTokenAtStart
      ) {
        settleCacheHydration(sessionId);
      }
      void settleRemoteQueueHeadFromHistory(sessionId, visibleHistoryRows(sessionId, collected));
    } finally {
      await interactionsSync;
    }
  })();
  run.then(
    () => {
      if (windowApplied) noteRemoteSessionSyncCompleted(sessionId, syncToken);
    },
    (err) => log.warn('reconcileRemoteMessages failed', { sessionId, err: String(err) }),
  );
  return run.then(() => windowApplied);
}

async function reconcileHostConnection(isCurrent: () => boolean): Promise<void> {
  const owner = getDataOwnerGeneration();
  const current = () => isCurrent() && isDataOwnerGenerationCurrent(owner);
  const candidates = [...sessions].filter(([id, state]) =>
    !isRemoteSessionSticky(id) && (_activeViewSessions.has(id) || state.historyLoaded
      || state.isStreaming || state.agentStatus.isRunning),
  ).map(([id]) => id);
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (next < candidates.length && current()) {
      const id = candidates[next++];
      const sessionCurrent = () => current() && sessions.has(id) && !isRemoteSessionSticky(id);
      try {
        const runtimeAtRead = sessions.get(id)?.agentStatus;
        await requestInputProjection(id, undefined, {
          hostRecovery: { isCurrent: () => sessionCurrent() && sessions.get(id)?.agentStatus === runtimeAtRead },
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

function finalizeStuckRemoteTurn(sessionId: string): void {
  if (!isRemoteSession(sessionId)) return;
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  flushPendingTextDelta(sessionId);
  setState(sessionId, forceFinalizeOnSessionClosed);
}

const MAX_LOAD_OLDER_PAGES = 10;

function loadOlderMessages(
  sessionId: string,
  automatic = false,
  maxPages = MAX_LOAD_OLDER_PAGES,
): Promise<boolean> {
  const deviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  if (deviceId && isRemoteDeviceMarkedDisconnected(deviceId)) return Promise.resolve(false);
  if (currentLocalHistoryClear(sessionId)?.pending) return Promise.resolve(false);
  const view = getRemoteHistoryView(sessionId);
  if (view?.getSnapshot().ready) {
    const before = view.getSnapshot().nextCursor;
    if (automatic && remoteHistoryViews.get(sessionId)?.localPages?.needsRetry(before)) return Promise.resolve(false);
    const epoch = _messagesEpoch.get(sessionId) ?? 0;
    return observeHistoryViewRead(sessionId, 'older', view.refresh(true).then(() => {
      if (getRemoteHistoryView(sessionId) !== view) return false;
      if (isHistoryViewUnavailable(view.getSnapshot().error)) {
        releaseRemoteHistoryView(sessionId, view);
        return reconcileRemoteMessages(sessionId, { force: true }).then(() => loadOlderMessages(sessionId, automatic, maxPages));
      }
      if (view.getSnapshot().error) throw view.getSnapshot().error;
      const snapshot = view.getSnapshot();
      return getRemoteHistoryView(sessionId) === view && snapshot.ready && view.isActive()
        && (_messagesEpoch.get(sessionId) ?? 0) === epoch && snapshot.nextCursor !== before;
    }));
  }
  const state = getOrCreateState(sessionId);
  if (state.isLoadingMore || !state.hasMoreMessages) return Promise.resolve(false);

  let firstPageOpts: { limit: number; before?: string; beforeTs?: number };
  if (state.oldestMessageId) {
    firstPageOpts = { limit: 50, before: state.oldestMessageId };
  } else if (state.messages.length > 0) {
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
  const before = historyPageBoundaryTime(state);

  setState(sessionId, (s) => ({ ...s, isLoadingMore: true }));

  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;

  return (async () => {
    try {
      const collected: Message[] = [];
      const collectedClientIds = new Set<string>();
      let pageOpts = firstPageOpts;
      let hasMore = true;
      let oldestId: string | null = state.oldestMessageId;
      try {
        for (let page = 0; page < maxPages; page++) {
          const rows = visibleHistoryRows(sessionId, await listMessagesFor(sessionId, pageOpts));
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
          if (!hasMore) break;
          if (rows.some((row) => row.role === 'user' && !isSyntheticTriggerRow(row))) break;
          if (!oldestRow) break;
          pageOpts = { limit: 50, before: oldestRow.id };
        }
      } catch (err) {
        log.warn('loadOlderMessages page fetch failed', { sessionId, err: String(err) });
      }

      if ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return false;

      if (collected.length === 0) {
        setState(sessionId, (s) => ({
          ...s,
          messages: projectWindowSystemCards(sessionId, s.messages, [], { atBeginning: !hasMore, before }),
          hasMoreMessages: hasMore ? s.hasMoreMessages : false,
          isLoadingMore: false,
        }));
        return false;
      }

      const mapped = mapServerMessages(collected);
      let didAdvanceWindow = false;
      setState(sessionId, (s) => {
        const messages = projectWindowSystemCards(
          sessionId, mergeMessages(mapped, s.messages, {}, 'newest-first'), collected, { atBeginning: !hasMore, before },
        );
        const nextOldestMessageId = oldestId ?? s.oldestMessageId;
        didAdvanceWindow =
          messages.length > s.messages.length || nextOldestMessageId !== s.oldestMessageId;
        return {
          ...s,
          messages,
          oldestMessageId: nextOldestMessageId,
          hasMoreMessages: hasMore,
          isLoadingMore: false,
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
      log.warn('loadOlderMessages commit failed', { sessionId, err: String(err) });
      if ((_messagesEpoch.get(sessionId) ?? 0) === epochAtStart) {
        setState(sessionId, (s) => ({ ...s, isLoadingMore: false }));
      }
      return false;
    }
  })();
}

const JUMP_BACKFILL_MAX_ITEMS = 600;
const JUMP_BACKFILL_PAGE_SIZE = 100;

const JUMP_BACKFILL_MAX_REQUESTS = 80;

type JumpBackfillOutcome = 'covered' | 'exhausted' | 'busy' | 'unavailable' | 'cancelled';

async function backfillHistoryUntil(
  sessionId: string,
  targetClientId: string,
  epochAtStart: number,
  isCurrent = () => true,
): Promise<{ outcome: JumpBackfillOutcome; ownsPagingLock: boolean }> {
  const epochChanged = () => (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart;
  if (!isCurrent() || epochChanged()) return { outcome: 'cancelled', ownsPagingLock: false };

  if (getOrCreateState(sessionId).isLoadingMore) return { outcome: 'busy', ownsPagingLock: false };
  const stateBeforeFetch = getOrCreateState(sessionId);
  if (
    isInsideMainContiguousRun(
      stateBeforeFetch.messages,
      stateBeforeFetch.historyWindowIslands,
      targetClientId,
    )
  ) {
    return { outcome: 'covered', ownsPagingLock: false };
  }

  setState(sessionId, (s) => ({ ...s, isLoadingMore: true }));

  const baseWindowSize = getOrCreateState(sessionId).messages.length;
  const collected: Message[] = [];
  const collectedIds = new Set<string>();
  let cursorId: string | null = getOrCreateState(sessionId).oldestMessageId;
  const before = cursorId ? historyPageBoundaryTime(stateBeforeFetch) : undefined;
  let hasMoreAtEnd = true;

  const publishCollected = (): void => {
    if (collected.length === 0) {
      if (!hasMoreAtEnd) {
        setState(sessionId, (s) => ({
          ...s,
          messages: projectWindowSystemCards(sessionId, s.messages, [], { before, atBeginning: true }),
          hasMoreMessages: false,
        }));
      }
      return;
    }
    const mapped = mapServerMessages(collected);
    setState(sessionId, (s) => {
      const messages = projectWindowSystemCards(
        sessionId, mergeMessages(mapped, s.messages, { addOnly: true }, 'newest-first'),
        collected, { before, atBeginning: !hasMoreAtEnd },
      );
      return {
        ...s,
        messages,
        historyLoaded: true,
        isFirstMessage: false,
        oldestMessageId: cursorId ?? s.oldestMessageId,
        hasMoreMessages: hasMoreAtEnd,
        isLoadingMore: true,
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
      const remainingBudget = JUMP_BACKFILL_MAX_ITEMS - (baseWindowSize + collected.length);
      const pageLimit = Math.min(JUMP_BACKFILL_PAGE_SIZE, remainingBudget);
      const opts: { limit: number; before?: string } = { limit: pageLimit };
      if (cursorId) opts.before = cursorId;

      const rows = visibleHistoryRows(sessionId, await listMessagesFor(sessionId, opts));
      if (!isCurrent() || epochChanged()) return { outcome: 'cancelled', ownsPagingLock: true };
      if (rows.length === 0) {
        hasMoreAtEnd = false;
        publishCollected();
        return { outcome: 'exhausted', ownsPagingLock: true };
      }

      for (const row of rows) {
        if (collectedIds.has(row.clientId)) continue;
        collectedIds.add(row.clientId);
        collected.push(row);
      }
      const oldestRow = oldestMessageRow(rows, 'newest-first');
      if (!oldestRow || oldestRow.id === opts.before) {
        publishCollected();
        return { outcome: 'unavailable', ownsPagingLock: true };
      }
      cursorId = oldestRow.id;
      hasMoreAtEnd = serverMessagePageHasMore(rows, pageLimit);

      if (rows.some((row) => row.clientId === targetClientId)) {
        publishCollected();
        return { outcome: 'covered', ownsPagingLock: true };
      }
      if (!hasMoreAtEnd) {
        publishCollected();
        return { outcome: 'exhausted', ownsPagingLock: true };
      }
    }
    publishCollected();
    return { outcome: 'unavailable', ownsPagingLock: true };
  } catch (err) {
    log.warn('backfillHistoryUntil failed', { sessionId, err: String(err) });
    if (!isCurrent() || epochChanged()) return { outcome: 'cancelled', ownsPagingLock: true };
    publishCollected();
    return { outcome: 'unavailable', ownsPagingLock: true };
  }
}

function hydrateTargetIfUntouched(
  sessionId: string,
  targetClientId: string | null,
  before: ChatMessage | undefined,
): string | null {
  if (!targetClientId) return null;
  const now = getOrCreateState(sessionId).messages.find(
    (message) => message.clientId === targetClientId,
  );
  return now === before ? targetClientId : null;
}

function commitAroundWindow(
  sessionId: string,
  rows: Message[],
  mapped: ChatMessage[],
  outcome: JumpBackfillOutcome,
  ownsPagingLock: boolean,
  hydrateClientId: string | null,
): void {
  setState(sessionId, (s) => {
    const merged = mergeMessages(
      mapped,
      s.messages,
      {
        addOnly: true,
        ...(hydrateClientId ? { addOnlyExcept: new Set([hydrateClientId]) } : {}),
      },
      'oldest-first',
    );
    const messages = projectWindowSystemCards(sessionId, merged, rows);
    if (!ownsPagingLock) {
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
    if (outcome === 'covered') {
      return {
        ...s,
        messages,
        isLoadingMore: false,
        historyLoaded: true,
        isFirstMessage: false,
        oldestMessageId: oldestServerMessageIdForWindow(
          rows,
          s.messages,
          s.oldestMessageId,
          'oldest-first',
        ),
      };
    }
    const addedRows = messages.length !== s.messages.length;
    return {
      ...s,
      messages,
      historyLoaded: true,
      isFirstMessage: false,
      historyWindowIslands: updateIslandsAfterAroundMerge(
        s.historyWindowIslands,
        s.messages,
        messages,
        rows,
      ),
      oldestMessageId:
        s.oldestMessageId ?? oldestServerMessageIdForWindow(rows, s.messages, null, 'oldest-first'),
      hasMoreMessages: addedRows ? true : s.hasMoreMessages,
      isLoadingMore: false,
    };
  });
}

async function awaitHistoryViewFirstPage(sessionId: string, isCurrent: () => boolean = () => true) {
  const view = getRemoteHistoryView(sessionId);
  const settled = () => !view || view.getSnapshot().ready || Boolean(view.getSnapshot().error)
    || getRemoteHistoryView(sessionId) !== view || !isCurrent();
  if (view && !settled()) {
    await new Promise<void>((resolve) => {
      const stop = view.subscribe(() => { if (settled()) done(); });
      const timer = setTimeout(done, 15_000);
      function done() { clearTimeout(timer); stop(); resolve(); }
    });
  }
  return getRemoteHistoryView(sessionId);
}

async function loadAroundMessage(
  sessionId: string,
  messageId: string,
  opts?: { radius?: number },
): Promise<ChatMessage | null> {
  if (currentLocalHistoryClear(sessionId)?.pending) return null;
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const view = await awaitHistoryViewFirstPage(sessionId);
  if ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;
  const rows = visibleHistoryRows(sessionId,
    await aroundMessagesFor(sessionId, messageId, view?.getSnapshot().ready ? { radius: 0 } : opts));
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
  const targetRowBeforeBackfill = targetClientId
    ? getOrCreateState(sessionId).messages.find((message) => message.clientId === targetClientId)
    : undefined;

  const { outcome, ownsPagingLock } = targetClientId
    ? await backfillHistoryUntil(sessionId, targetClientId, epochAtStart)
    : {
        outcome: ((_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart
          ? 'cancelled'
          : 'unavailable') as JumpBackfillOutcome,
        ownsPagingLock: false,
      };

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
  opts?: { radius?: number; skipBackfill?: boolean },
  isCurrent?: () => boolean,
): Promise<ChatMessage | null> {
  if (currentLocalHistoryClear(sessionId)?.pending) return null;
  const epochAtStart = _messagesEpoch.get(sessionId) ?? 0;
  const view = await awaitHistoryViewFirstPage(sessionId, isCurrent);
  if ((isCurrent && !isCurrent()) || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;
  const aroundOpts = opts?.radius !== undefined ? { radius: opts.radius } : undefined;
  const rows = visibleHistoryRows(sessionId,
    await aroundMessagesByClientIdFor(sessionId, clientId, view?.getSnapshot().ready ? { radius: 0 } : aroundOpts));
  if (isCurrent && !isCurrent()) return null;
  if (view?.getSnapshot().ready) {
    const target = rows.find((row) => row.clientId === clientId);
    try {
      return target ? await view.locate(clientId, target.createdAt, isCurrent) : null;
    } catch (error) {
      if (!isHistoryViewUnavailable(error)) throw error;
      if (getRemoteHistoryView(sessionId) !== view || (_messagesEpoch.get(sessionId) ?? 0) !== epochAtStart) return null;
      releaseRemoteHistoryView(sessionId, view);
      return loadAroundMessageClientId(sessionId, clientId, opts, isCurrent);
    }
  }
  if (rows.length === 0) return null;

  const mapped = mapServerMessages(rows);

  const targetRowBeforeBackfill = getOrCreateState(sessionId).messages.find(
    (message) => message.clientId === clientId,
  );

  const { outcome, ownsPagingLock } = opts?.skipBackfill
    ? {
        outcome: (targetRowBeforeBackfill ? 'covered' : 'unavailable') as JumpBackfillOutcome,
        ownsPagingLock: false,
      }
    : await backfillHistoryUntil(sessionId, clientId, epochAtStart, isCurrent);

  if (isCurrent && !isCurrent()) {
    if (ownsPagingLock && (_messagesEpoch.get(sessionId) ?? 0) === epochAtStart) {
      setState(sessionId, state => ({ ...state, isLoadingMore: false }));
    }
    return null;
  }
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
    quotesEncoded?: boolean;
    voiceDictation?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    authRetryPersistOnProjectionError?: {
      data: Record<string, unknown> | null;
      agentMeta: Record<string, unknown> | null;
    };
    bypassGhostHooks?: boolean;
    replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
    planMode?: boolean;
  },
  identity?: { clientId: string; createdAt: string },
  companionImageDeviceId?: string,
): QueuedMessage {
  const clientId = identity?.clientId ?? crypto.randomUUID();
  const targetRemoteDeviceId = remoteProjectsStore.getSessionDeviceId(sessionId);
  const attachmentPayload = buildUserMessageAttachmentPayload(files, targetRemoteDeviceId, companionImageDeviceId);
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
    ...(typeof createOpts.planMode === 'boolean' && { retryPlanMode: createOpts.planMode }),
  };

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
    ...(opts?.voiceDictation === true ? { voiceDictation: true as const } : {}),
  };
}

function completeRemoteOptimisticMaterialization(
  sessionId: string,
  clientId: string,
  buildMaterializedQueued: () => QueuedMessage,
  preparedFiles?: readonly AttachedFile[],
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
  queued.createOpts = previousQueued.createOpts;
  if (typeof previousQueued.createOpts.planMode === 'boolean') {
    queued.chatMessage.retryPlanMode = previousQueued.createOpts.planMode;
  } else {
    delete queued.chatMessage.retryPlanMode;
  }
  if (previousQueued.userName === undefined) delete queued.userName;
  else queued.userName = previousQueued.userName;

  record.queued = queued;
  record.materializationPending = false;
  record.phase = 'preflight';
  record.attachmentUrls = [
    ...new Set([...record.attachmentUrls, ...collectRemoteOptimisticAttachmentUrls(queued.files)]),
  ];
  updateRemoteOutboxMessageAttachments(
    sessionId,
    clientId,
    preparedFiles ?? queued.chatMessage.retryFiles,
  );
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
      const nextMessage = {
        ...queued.chatMessage,
        isPendingPersist: true,
        ...(message.localSendPrecedingClientIds
          ? { localSendPrecedingClientIds: message.localSendPrecedingClientIds }
          : {}),
      };
      if (record.deliveryMode === 'steer') {
        if (typeof message.retryPlanMode === 'boolean') {
          nextMessage.retryPlanMode = message.retryPlanMode;
        } else {
          delete nextMessage.retryPlanMode;
        }
      }
      return nextMessage;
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
  opts?: { vendorOptions?: Record<string, unknown>; planMode?: boolean },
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
    planMode: opts?.planMode ?? current.planModeEnabled,
    ...(opts?.planMode !== undefined && current.agentKind !== 'acp' ? { preservePlanMode: true } : {}),
    displayReasoning: 'summarized',
    userPrompt: getUserPrompt(),
    ...(deviceLinkRemote ? {} : { makerMemoryEnabled: getMakerMemoryEnabled() }),
    ...(current.remoteHostId ? { remoteHostId: current.remoteHostId } : {}),
    ...(opts?.vendorOptions ? { vendorOptions: opts.vendorOptions } : {}),
    ...(current.sdkSessionId ? { resumeSessionId: current.sdkSessionId } : {}),
    ...(intent && !isSameEngineNonPiModelIntent(intent, current.agentKind)
      ? { providerId: intent.providerId }
      : current.sessionProviderId !== undefined
        ? { providerId: current.sessionProviderId }
        : {}),
  };
}

const PREWARM_REQUEST_INTERVAL_MS = 30_000;
const lastPrewarmRequest = new Map<string, { at: number; settings: string }>();
let lastPrewarmedSessionId: string | null = null;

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
  if (
    last &&
    lastPrewarmedSessionId === sessionId &&
    last.settings === settings &&
    now - last.at < PREWARM_REQUEST_INTERVAL_MS
  ) {
    return;
  }
  lastPrewarmedSessionId = sessionId;
  lastPrewarmRequest.set(sessionId, { at: now, settings });
  void prewarmSessionFor(sessionId, createOpts).catch(() => undefined);
}

function touchSessionUserSend(sessionId: string, workingDir: string, wasFirst: boolean, clientId: string): void {
  const sendAt = new Date();
  const userSendAtIso = sendAt.toISOString();
  emitPatch(
    sessionId,
    wasFirst
      ? { workingDir, userSendAt: userSendAtIso, updatedAt: userSendAtIso }
      : { userSendAt: userSendAtIso, updatedAt: userSendAtIso },
  );
  markSessionStarting(sessionId, clientId);
}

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
  const restoreStopsOnArrival = captureStopsOnArrival(sessionId);
  const resumeDataOwner = getDataOwnerGeneration();
  setTimeoutRecoveryState(sessionId, 'ready');
  const preResumeState = sessions.get(sessionId);
  const preResumeHeadClientId =
    preResumeState && isQueueEffectivelyPaused(preResumeState)
      ? (queueDispatchRow(preResumeState.pendingQueue, preResumeState.queueHoldPerMessage)?.clientId ?? null)
      : null;
  if (preResumeHeadClientId) {
    markLocalSentUserMessage(sessionId, preResumeHeadClientId);
  }
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const starts = preResumeHeadClientId !== null && !preResumeState?.agentStatus.isRunning;
  const endStarting = () => {
    if (starts && getStartingInputClientId(sessionId) === preResumeHeadClientId) clearSessionStarting(sessionId);
  };
  const pendingResume = trackLocalEnqueue(sessionId, '');
  const resumed = runQueueChange(sessionId, resumeQueueRows(), (track) =>
    runAgentDispatchProjectionOperation(sessionId, (input) =>
      track(input.resume(sessionId, { ...boundaryOpts, resumeExecution: true })),
    ));
  if (starts) markSessionStarting(sessionId, preResumeHeadClientId);
  resumed
    .finally(() => settleLocalEnqueue(sessionId, pendingResume))
    .then(({ projection }) => {
      if (!isQueueEffectivelyPaused(projection)) {
        queueResumeCounts.set(sessionId, (queueResumeCounts.get(sessionId) ?? 0) + 1);
      }
      if (
        pendingResume.stopOnArrival && !isQueueEffectivelyPaused(projection) &&
        isDataOwnerGenerationCurrent(resumeDataOwner)
      ) {
        requestSessionStop(sessionId, pendingResume.stopOnArrival);
      } else {
        forgetStopsOnArrival(sessionId);
      }
      if (isQueueEffectivelyPaused(projection)) endStarting();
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
      restoreStopsOnArrival();
      endStarting();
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

function mergeQueueItems(sessionId: string, clientIds: string[]): Promise<void> {
  return runInputProjectionOperation(sessionId, (input, operation) => {
    const opts = getRemoteInputClearBoundaryOpts(sessionId);
    if (!operation.origin && window.electronAPI?.hostClientMode) {
      const { dataOwnerId, generation } = operation.dataOwner;
      return input.merge(sessionId, clientIds, opts, { dataOwnerId, ownerGeneration: generation });
    }
    return input.merge(sessionId, clientIds, opts);
  }).then(() => undefined).catch(async error => {
    await runInputProjectionOperation(sessionId, input => input.getProjection(sessionId));
    throw error;
  });
}

function setQueueHold(sessionId: string, clientId: string | null, releaseClientId?: string): void {
  if (!sessionId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const opts = clientId === null && releaseClientId ? { ...boundaryOpts, releaseClientId } : boundaryOpts;
  runQueueChange(sessionId, holdQueueRows(clientId, releaseClientId), (track) =>
    runInputProjectionOperation(sessionId, (input) =>
      track(opts
        ? input.setHold(sessionId, clientId, opts)
        : input.setHold(sessionId, clientId)),
    )).catch((err) => log.warn('setQueueHold failed:', err));
}

function moveQueueItem(sessionId: string, clientId: string, targetIndex: number): void {
  if (!sessionId || !clientId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const anchor = queueMoveAnchor(sessions.get(sessionId)?.pendingQueue ?? [], clientId, targetIndex);
  runQueueChange(sessionId, moveQueueRow(clientId, anchor), (track) => runInputProjectionOperation(sessionId, (input, operation) => {
    if (!operation.origin && window.electronAPI?.hostClientMode) {
      const { dataOwnerId, generation } = operation.dataOwner;
      return track(input.move(sessionId, clientId, targetIndex, boundaryOpts, { dataOwnerId, ownerGeneration: generation }));
    }
    return track(boundaryOpts
      ? input.move(sessionId, clientId, targetIndex, boundaryOpts)
      : input.move(sessionId, clientId, targetIndex));
  })).catch((err) => log.warn('moveQueueItem failed:', err));
}

function removeFromQueue(sessionId: string, clientId: string): void {
  if (!sessionId || !clientId) return;
  markRemoteOptimisticLocallyRemoved(sessionId, clientId);
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runQueueChange(sessionId, removeQueueRow(clientId), (track) =>
    runInputProjectionOperation(sessionId, (input) =>
      track(boundaryOpts
        ? input.remove(sessionId, clientId, boundaryOpts)
        : input.remove(sessionId, clientId)),
    ))
    .then(() =>
      clearRemoteOptimisticSend(sessionId, clientId, {
        forceRemovePersisted: getStickySessionDeviceId(sessionId) !== undefined,
      }),
    )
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
  confirmAttachmentEdit?: (associations: string[]) => Promise<boolean>;
  content: {
    text: string;
    mentions: MentionedResource[];
    hasQuotes: boolean;
    agentReferences: AgentInputReference[];
    pastedTextRanges: PastedTextRange[];
    slashCommandRanges: SlashCommandRange[];
  };
  files: AttachedFile[];
  voiceDictation?: boolean;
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
      .filter((file) => file.cacheUrlShared !== true)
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
  if (queued.manualMergeSections?.length && content.mentions.length) {
    toast.warning(i18n.t('newChat.pendingQueue.mergedMentionEdit'));
    return false;
  }
  if (!content.text.trim() && files.length === 0) return false;
  const queuedFilesById = new Map((queued.files ?? []).map((file) => [file.id, file]));
  const reusableBurnedFiles = reusableQueuedAnnotatedFiles(queued);
  const filesForMaterialization = files.map((file) => {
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
    return {
      ...file,
      cacheUrlShared: queuedFile.cacheUrlShared === true ? true : undefined,
      stagedPathShared: queuedFile.stagedPathShared === true ? true : undefined,
    };
  });
  const remoteMediaSession = isRemoteMediaSession(sessionId);
  const preparedFiles =
    (await materializeAnnotatedAttachmentsForSend(filesForMaterialization, sessionId, {
      stripAnnotationMeta: remoteMediaSession,
      burnFailure: 'abort',
    })) ?? [];

  const keepsReplyModelText = isAsyncQuestionReplyClientId(queued.clientId)
    && content.text === (queued.chatMessage.content ?? queued.text);
  const textUnchanged = keepsReplyModelText || content.text === queued.text;
  const queuedAgentReferences =
    queued.chatMessage.agentReferences?.length
      ? queued.chatMessage.agentReferences
      : (queued.agentReferences ?? []);
  const queuedPlanMode =
    typeof queued.createOpts?.planMode === 'boolean'
      ? queued.createOpts.planMode
      : queued.chatMessage.retryPlanMode;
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
      ...(queued.chatMessage.replyQuote ? { replyQuote: queued.chatMessage.replyQuote } : {}),
      ...(queued.voiceDictation === true || update.voiceDictation === true ? { voiceDictation: true } : {}),
      ...(typeof queuedPlanMode === 'boolean' ? { planMode: queuedPlanMode } : {}),
    },
    {
      clientId: queued.clientId,
      createdAt: queued.chatMessage.createdAt ?? new Date().toISOString(),
    },
  );
  if (typeof queuedPlanMode !== 'boolean') {
    delete replacement.chatMessage.retryPlanMode;
  }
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
    const associationEdit = resolveManualQueueEdit(queued, replacement);
    let attachmentEditApproval: string | undefined;
    if (associationEdit && !Array.isArray(associationEdit)) {
      const associations: string[] = [];
      let start = 0;
      let fileIndex = 0;
      for (const section of associationEdit.proposedSections ?? []) {
        if (section.fileCount) {
          const names = (replacement.files ?? []).slice(fileIndex, fileIndex + section.fileCount).map(file => file.name);
          associations.push(replacement.text.slice(start, section.end) + ' → ' + names.join(', '));
        }
        start = section.end + followingQueueSeparator(replacement.text, section.end).length;
        fileIndex += section.fileCount;
      }
      if (!await update.confirmAttachmentEdit?.(associations)) {
        cleanupUnacceptedQueueEditMaterialization(files, preparedFiles, queued.files ?? []);
        return false;
      }
      attachmentEditApproval = manualQueueEditApproval(queued, replacement, associationEdit.proposedSections);
    }
    const payload = attachmentEditApproval ? { ...replacement, attachmentEditApproval } : replacement;
    ({ projection } = await runInputProjectionOperation(sessionId, (input) =>
      boundaryOpts
        ? input.updateContent(sessionId, clientId, payload, boundaryOpts)
        : input.updateContent(sessionId, clientId, payload),
    ));
  } catch (error) {
    if (
      extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' &&
      !keepsReplyModelText &&
      canFallbackQueueEditToText(queued, replacement, content, files)
    ) {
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

const autoNameSettled = new Set<string>();

const autoNameAttempts = new Map<string, number>();

function autoTitleFallbackLabels(): AutoTitleFallbackLabels {
  return {
    image: i18n.t('ccAgent.autoTitle.image'),
    file: i18n.t('ccAgent.autoTitle.file'),
  };
}

function scheduleAutoName(
  sessionId: string,
  text: string,
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
  isUserText = true,
): void {
  const fallbackTitle = normalizeAutoTitle(text);
  if (!fallbackTitle) return;
  if (getStickySessionDeviceId(sessionId)) {
    remoteProjectsStore.setPendingTitlePreview(sessionId, fallbackTitle, isUserText);
    return;
  }
  if (autoNameSettled.has(sessionId)) return;
  try {
    emitAutoTitlePreview(sessionId, fallbackTitle);
  } catch (err) {
    log.warn('Failed to emit auto-title preview:', err);
  }
  const attempt = (autoNameAttempts.get(sessionId) ?? 0) + 1;
  autoNameAttempts.set(sessionId, attempt);
  const settleAutoName = (result?: { applied?: boolean; done?: boolean }): void => {
    if (result?.done) autoNameSettled.add(sessionId);
    if (result?.applied) return;
    if (autoNameAttempts.get(sessionId) !== attempt) return;
    clearAutoTitlePreviewSafely(sessionId);
  };
  try {
    void window.electronAPI.maker
      .autoTitle({ sessionId, text, agentKind, isUserText })
      .then(settleAutoName)
      .catch((err) => {
        log.warn('Failed to auto-name session:', err);
        settleAutoName();
      });
  } catch (err) {
    log.warn('Failed to invoke auto-title IPC:', err);
    settleAutoName();
  }
}

function clearAutoTitlePreviewSafely(sessionId: string): void {
  try {
    emitAutoTitlePreviewCleared(sessionId);
  } catch (err) {
    log.warn('Failed to clear auto-title preview:', err);
  }
}

function maybeAutoNameUnnamedSession(
  sessionId: string,
  seed: AutoTitleSeed | null,
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
): void {
  if (!seed?.isUserText) return;
  if (sessions.get(sessionId)?.autoTitleDisabled === true) return;
  scheduleAutoName(sessionId, seed.text, agentKind, true);
}

type SendMessageOpts = {
  firstMessageIdentity?: { clientId: string; createdAt: string };
  vendorOptions?: Record<string, unknown>;
  quotesEncoded?: boolean;
  voiceDictation?: boolean;
  agentReferences?: AgentInputReference[];
  pastedTextRanges?: PastedTextRange[];
  slashCommandRanges?: SlashCommandRange[];
  authRetryPersistOnProjectionError?: {
    data: Record<string, unknown> | null;
    agentMeta: Record<string, unknown> | null;
  };
  bypassGhostHooks?: boolean;
  replyQuote?: import('../../shared/chatReplyQuote').ChatReplyQuote;
  planMode?: boolean;
  beforeEnqueue?: () => Promise<boolean>;
  onInputCreated?: (clientId: string) => void;
  onLocalInputRejected?: () => void;
  onRemoteOutboxPersistenceFailed?: () => void;
  onRemoteAccepted?: () => void;
  onRemoteCleared?: (delivered: boolean) => void;
  onRemoteInputRejected?: () => void;
  onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
  annotationBurnFailure?: 'abort';
};

function isRemoteMediaSession(sessionId: string): boolean {
  return Boolean(getOrCreateState(sessionId).remoteHostId ?? getStickySessionDeviceId(sessionId));
}

function notifyAnnotationBurnFallback(): void {
  toast.warning(i18n.t('chat.media.annotateBurnFailedSentOriginal'));
}

function runLocalAnnotatedSend(
  sessionId: string,
  files: AttachedFile[] | undefined,
  burnFailure: 'abort' | undefined,
  dispatch: (prepared: AttachedFile[] | undefined) => Promise<boolean>,
  onRejected?: () => void,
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
    onRejected?.();
    return false;
  });
}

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
  if ((!text.trim() && (!files || files.length === 0)) || !workingDir)
    return Promise.resolve(false);
  clearComposerTypingActivity();
  _locallyEngagedSessions.add(sessionId);
  if (isRemoteDeletedSessionSendBlocked(sessionId)) return Promise.resolve(false);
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
  if (remoteClearInFlight.has(sessionId) && !remoteScopeAtStart) return Promise.resolve(false);
  if (remoteScopeAtStart && !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart)) {
    return Promise.resolve(false);
  }
  const clearGenerationAtStart =
    remoteScopeAtStart?.clearGeneration ?? rendererClearGenerationBySession.get(sessionId) ?? 0;

  return withAgentSendDispatch(
    sessionId,
    () => Promise.resolve(false),
    () => {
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
            let fellBack = false;
            void materializeAnnotatedAttachmentsForSend(files, sessionId, {
              stripAnnotationMeta,
              burnFailure: opts?.annotationBurnFailure === 'abort' ? 'abort' : 'fallback',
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
                      remoteScopeAtStart.companionImageDeviceId,
                    ),
                  prepared,
                );
                if (handedOff && fellBack) notifyAnnotationBurnFallback();
              })
              .catch((error) => {
                failRemoteOptimisticMaterialization(sessionId, identity.clientId, error);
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
            opts?.firstMessageIdentity,
          ),
        opts?.onLocalInputRejected,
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
    remoteScopeAtStart?.companionImageDeviceId,
  );
  opts?.onInputCreated?.(queued.clientId);
  markLocalSentUserMessage(sessionId, queued.clientId);
  if (typeof queued.createOpts.planMode === 'boolean') {
    rememberSentMessagePlanMode(sessionId, queued.clientId, queued.createOpts.planMode);
  }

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
  if (remoteRecord) setTimeoutRecoveryState(sessionId, 'released');
  if (remoteRecord?.outboxPersistence) {
    const persisted = await remoteRecord.outboxPersistence;
    if (!persisted || !isRemoteOptimisticSendRegistered(sessionId, remoteRecord) ||
        !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart!)) {
      if (!persisted) opts?.onRemoteOutboxPersistenceFailed?.();
      if (isRemoteOptimisticSendRegistered(sessionId, remoteRecord)) {
        const wasHead = firstUnacceptedRemoteOptimisticSend(sessionId) === remoteRecord;
        clearRemoteOptimisticSend(sessionId, queued.clientId);
        toast.error(i18n.t('richAnswer.sendFailed'));
        if (wasHead) pumpAfterRemoteOutboxHeadRemoval(sessionId);
      }
      return false;
    }
    remoteRecord.outboxPersistence = undefined;
  }

  const current = getOrCreateState(sessionId);
  const wasFirst = current.isFirstMessage;
  const waitingForPrevious = remoteRecord && firstUnacceptedRemoteOptimisticSend(sessionId) !== remoteRecord;
  if (isSendBusyForQueue(current) || waitingForPrevious) {
    const entry = remoteRecord ? remoteQueueEntry(remoteRecord, waitingForPrevious) : { ...queued, isPendingEnqueue: true };
    setState(sessionId, (s) =>
      s.pendingQueue.some((item) => item.clientId === queued.clientId)
        ? s
        : { ...s, pendingQueue: [...s.pendingQueue, entry] },
    );
  } else {
    setState(sessionId, (s) => {
      if (s.messages.some((m) => m.clientId === queued.clientId)) return s;
      const nextMsg = deviceLinkRemote
        ? reserveRemoteUser({ ...queued.chatMessage, isPendingPersist: true }, s.messages)
        : { ...queued.chatMessage, isPendingPersist: true };
      if (deviceLinkRemote && opts?.firstMessageIdentity && s.messages.length > 0 && s.messages.every((m) => m.isPendingPersist)) {
        return { ...s, messages: [nextMsg, ...s.messages] };
      }
      return { ...s, messages: [...s.messages, nextMsg] };
    });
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
        opts.onLocalInputRejected?.();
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

  _disposedLiveErrorIntents.delete(sessionId);

  const consumedOneShotPlanMode =
    opts?.planMode === undefined && queued.createOpts.planMode === true;
  const planModeRevAtSend = consumedOneShotPlanMode
    ? getOrCreateState(sessionId).planModeRev
    : undefined;
  let clearedPlanModeRev: number | undefined;
  const clearOneShotPlanMode = () => {
    if (!consumedOneShotPlanMode) return;
    const currentPlanState = getOrCreateState(sessionId);
    if (!currentPlanState.planModeEnabled) return;
    if (
      planModeRevAtSend !== undefined &&
      currentPlanState.planModeRev !== planModeRevAtSend
    ) {
      return;
    }
    void setPlanMode(sessionId, false).catch(() => {
    });
    clearedPlanModeRev = getOrCreateState(sessionId).planModeRev;
  };
  const restoreOneShotPlanMode = () => {
    if (clearedPlanModeRev === undefined) return;
    const expectedRev = clearedPlanModeRev;
    clearedPlanModeRev = undefined;
    if (!isDataOwnerGenerationCurrent(starPromptOwner)) return;
    const currentPlanState = sessions.get(sessionId);
    if (
      !currentPlanState ||
      currentPlanState.planModeEnabled ||
      currentPlanState.planModeRev !== expectedRev
    ) {
      return;
    }
    void setPlanMode(sessionId, true).catch(() => {
    });
  };
  if (remoteRecord && consumedOneShotPlanMode) {
    remoteRecord.onPlanModeRestore = restoreOneShotPlanMode;
  }
  if (!(materializationPending && remoteRecord)) {
    clearOneShotPlanMode();
  }

  touchSessionUserSend(sessionId, workingDir, wasFirst, queued.clientId);

  const commitAutoTitle = (titleQueued = queued) => {
    const autoTitleSeed = deriveAutoTitleSeed(titleQueued, autoTitleFallbackLabels());
    if (wasFirst) {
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
    maybeAutoNameUnnamedSession(sessionId, autoTitleSeed, current.agentKind);
  };
  const deferImageAutoTitle = !deviceLinkRemote && queued.createOpts.agentKind === 'codex' &&
    queued.files?.some((file) => getAgentInputAttachmentBlockType(file.category, file.ext) === 'image');
  if (materializationPending && remoteRecord) {
    remoteRecord.onMaterializationReady = (materializedQueued) => {
      clearOneShotPlanMode();
      commitAutoTitle(materializedQueued);
    };
  } else if (!deferImageAutoTitle) {
    commitAutoTitle();
  }

  if (deviceLinkRemote && remoteRecord) {
    remoteRecord.composerResolvedOptimistically = true;
    void pumpRemoteOptimisticSends(sessionId);
    if (!opts?.authRetryPersistOnProjectionError) recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
    return true;
  }

  const operation = beginInputProjectionOperation(sessionId);
  recordPathsFromOtherDevice(sessionId, queued, 'queue', Boolean(operation.origin));
  const localEnqueue = trackLocalEnqueue(sessionId, queued.clientId);
  return operation.api.input
    .enqueue(sessionId, queued, { sendAtMs: Date.now() })
    .finally(() => settleLocalEnqueue(sessionId, localEnqueue))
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
      if (applied) {
        markSessionHasUserMessage(sessionId);
      }
      if (deferImageAutoTitle && isDataOwnerGenerationCurrent(operation.dataOwner)) commitAutoTitle();
      if (
        projection.pendingQueue.some((item) => item.clientId === queued.clientId)
        && (projection.queuePaused
          || Boolean(projection.credentialSwitchWait)
          || projection.queueInteractionLocks.length > 0)
      ) {
        clearSessionStarting(sessionId);
      }
      if (!opts?.authRetryPersistOnProjectionError) recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
      if (localEnqueue.stopOnArrival && isDataOwnerGenerationCurrent(operation.dataOwner)) {
        stopArrivedSend(sessionId, queued.clientId, localEnqueue.stopOnArrival);
      }
      return true;
    })
    .catch((err) => {
      restoreOneShotPlanMode();
      const imageUnsupported = isModelImageInputUnsupportedError(err);
      if (imageUnsupported) {
        unmarkLocalSentUserMessage(sessionId, queued.clientId);
        if (getStartingInputClientId(sessionId) === queued.clientId) clearSessionStarting(sessionId);
        toast.error(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
      }
      setState(sessionId, (s) => ({
        ...s,
        ...(!imageUnsupported && transientBannerErrorPatch(remoteErrorMessageForBanner(err))),
        pendingQueue: s.pendingQueue.filter(
          (item) => !(item.clientId === queued.clientId && item.isPendingEnqueue === true),
        ),
        messages: s.messages.filter(
          (item) => !(item.clientId === queued.clientId && item.isPendingPersist === true),
        ),
      }));
      if (opts?.onLocalInputRejected && !operation.origin) {
        const code = extractIpcError(err)?.code;
        if (imageUnsupported || code === 'INVALID_PARAMS' || code === 'PERMISSION_DENIED' || code === 'UNSUPPORTED_CAPABILITY') {
          opts.onLocalInputRejected();
        }
      }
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
  createOpts.planMode = false;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  return (
    runAgentDispatchProjectionOperation(sessionId, (input) =>
      input.compact(sessionId, createOpts, {
        userName: currentUserName,
        ...(boundaryOpts ?? {}),
      }),
    )
      .then(({ projection }) => projection.error === null)
      .catch((err) => {
        const message = remoteErrorMessageForBanner(err);
        setState(sessionId, (s) => ({
          ...s,
          ...transientBannerErrorPatch(message),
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
    voiceDictation?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    beforeEnqueue?: () => Promise<boolean>;
    onInputCreated?: (clientId: string) => void;
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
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
  const imageOwner = getDataOwnerGeneration();
  if (!canStartComposerSteer(current)) {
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
          imageOwner,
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
          imageOwner,
          remoteScopeAtStart,
          files,
          identity,
          true,
        );
        void accepted.then(
          (optimisticallyAccepted) => {
            if (!optimisticallyAccepted) return;
            let fellBack = false;
            void materializeAnnotatedAttachmentsForSend(files, sessionId, {
              stripAnnotationMeta,
              burnFailure: opts?.annotationBurnFailure === 'abort' ? 'abort' : 'fallback',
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
                      remoteScopeAtStart.companionImageDeviceId,
                    ),
                  prepared,
                );
                if (handedOff && fellBack) notifyAnnotationBurnFallback();
              })
              .catch((error) => {
                failRemoteOptimisticMaterialization(sessionId, identity.clientId, error);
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
            imageOwner,
            remoteScopeAtStart,
            files,
          ),
      );
    },
  );
}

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
    voiceDictation?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    beforeEnqueue?: () => Promise<boolean>;
    onInputCreated?: (clientId: string) => void;
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
    annotationBurnFailure?: 'abort';
  },
  clearGenerationAtStart = 0,
  imageOwner: DataOwnerGeneration = getDataOwnerGeneration(),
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
    remoteScopeAtStart?.companionImageDeviceId,
  );
  opts?.onInputCreated?.(queued.clientId);
  markLocalSentUserMessage(sessionId, queued.clientId);
  const owningTurnPlanMode = resolveActiveTurnPlanMode(sessionId, queued.clientId);
  const steerIntent = recordSteerPlanModeIntent(
    sessionId,
    queued.clientId,
    typeof queued.createOpts.planMode === 'boolean' ? queued.createOpts.planMode : undefined,
    owningTurnPlanMode,
    false,
  );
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
  if (remoteRecord) setTimeoutRecoveryState(sessionId, 'released');
  if (remoteRecord?.outboxPersistence) {
    const persisted = await remoteRecord.outboxPersistence;
    if (!persisted || !isRemoteOptimisticSendRegistered(sessionId, remoteRecord) ||
        !isRemoteOptimisticSendScopeActive(sessionId, remoteScopeAtStart!)) {
      if (isRemoteOptimisticSendRegistered(sessionId, remoteRecord)) {
        const wasHead = firstUnacceptedRemoteOptimisticSend(sessionId) === remoteRecord;
        clearRemoteOptimisticSend(sessionId, queued.clientId);
        toast.error(i18n.t('richAnswer.sendFailed'));
        if (wasHead) pumpAfterRemoteOutboxHeadRemoval(sessionId);
      }
      return false;
    }
    remoteRecord.outboxPersistence = undefined;
  }
  if (deviceLinkRemote) {
    const optimisticSteerMessage = { ...queued.chatMessage, isPendingPersist: true };
    if (typeof owningTurnPlanMode === 'boolean') {
      optimisticSteerMessage.retryPlanMode = owningTurnPlanMode;
    } else {
      delete optimisticSteerMessage.retryPlanMode;
    }
    setState(sessionId, (s) =>
      s.messages.some((message) => message.clientId === queued.clientId)
        ? s
        : { ...s, messages: [...s.messages, reserveRemoteUser(optimisticSteerMessage, s.messages)] },
    );
    syncSteeredMessagePlanMode(sessionId, queued.clientId, owningTurnPlanMode);
  }
  const rollbackOptimisticSteer = () => {
    clearSteerPlanModeIntent(sessionId, queued.clientId);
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
  touchSessionUserSend(sessionId, workingDir, false, queued.clientId);
  const agentKind = getOrCreateState(sessionId).agentKind;
  const commitAutoTitle = (titleQueued = queued) =>
    maybeAutoNameUnnamedSession(
      sessionId,
      deriveAutoTitleSeed(titleQueued, autoTitleFallbackLabels()),
      agentKind,
    );
  if (deviceLinkRemote && remoteRecord) {
    if (materializationPending) remoteRecord.onMaterializationReady = commitAutoTitle;
    else commitAutoTitle();
    remoteRecord.composerResolvedOptimistically = true;
    _disposedLiveErrorIntents.delete(sessionId);
    void pumpRemoteOptimisticSends(sessionId);
    recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
    return true;
  }

  const steerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  const localImages = !remoteDeviceId && isDataOwnerGenerationCurrent(imageOwner) &&
    (rendererClearGenerationBySession.get(sessionId) ?? 0) === clearGenerationAtStart;
  recordPathsFromOtherDevice(sessionId, queued, 'steer', Boolean(remoteDeviceId ?? getStickySessionDeviceId(sessionId)));
  return withSteerImageNames(sessionId, localImages ? queued.chatMessage : undefined, () =>
    steerApi.input.steer(sessionId, queued, { touchUserSend: true }))
    .then(async (ok) => {
      if (ok) {
        steerIntent.steerSettled = true;
        if (!steerIntent.fellBackToTurn) {
          syncSteeredMessagePlanMode(sessionId, queued.clientId, owningTurnPlanMode);
        }
        _disposedLiveErrorIntents.delete(sessionId);
        commitAutoTitle();
        requestInputProjection(sessionId);
        recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
        return true;
      }
      try {
        const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
        const latest = await operation.api.input.getProjection(sessionId);
        const latestHasQueuedItem = latest.pendingQueue.some((q) => q.clientId === queued.clientId);
        if (!applyInputProjectionOperationResponse(sessionId, operation, latest)) {
          clearSteerPlanModeIntent(sessionId, queued.clientId);
          rollbackOptimisticSteer();
          return false;
        }
        if (latestHasQueuedItem) {
          steerIntent.steerSettled = true;
          steerIntent.fellBackToTurn = true;
          if (typeof queued.createOpts.planMode === 'boolean') {
            rememberSentMessagePlanMode(sessionId, queued.clientId, queued.createOpts.planMode);
          }
          _disposedLiveErrorIntents.delete(sessionId);
          commitAutoTitle();
          recordGithubStarPromptSend(sessionId, queued.clientId, starPromptOwner);
          return true;
        }
      } catch (err) {
        log.warn('steer materialization check failed:', err);
      }
      clearSteerPlanModeIntent(sessionId, queued.clientId);
      rollbackOptimisticSteer();
      return false;
    })
    .catch((err) => {
      clearSteerPlanModeIntent(sessionId, queued.clientId);
      const imageUnsupported = isModelImageInputUnsupportedError(err);
      if (imageUnsupported) {
        unmarkLocalSentUserMessage(sessionId, queued.clientId);
        if (getStartingInputClientId(sessionId) === queued.clientId) clearSessionStarting(sessionId);
        toast.error(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
      }
      rollbackOptimisticSteer();
      if (imageUnsupported) return false;
      setState(sessionId, (s) => ({
        ...s,
        ...transientBannerErrorPatch(remoteErrorMessageForBanner(err)),
      }));
      return false;
    });
}

const resendBlockedInFlight = new Set<string>();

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
  const finishAgentSendDispatch = tryBeginAgentSendDispatch(sessionId);
  if (!finishAgentSendDispatch) throw new Error('Agent switch is still in progress');
  resendBlockedInFlight.add(clientId);
  try {
    const row = await sessionService.get(sessionId);
    if (!row.workingDir || !row.model)
      throw new Error('resendBlockedMessage: session row missing model/workingDir');
    setState(sessionId, (s) => ({
      ...s,
      messages: s.messages.filter((m) => m.clientId !== clientId),
    }));
    try {
      const retryPlanMode =
        dbAgentKindToMakerKind(row.agentKind, state.agentKind) === 'acp'
          ? undefined
          : resolveMessageRetryPlanMode(sessionId, msg);
      const sendOpts: SendMessageOpts = {
        ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
        ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
        ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
        ...(opts?.slashCommandRanges !== undefined
          ? { slashCommandRanges: opts.slashCommandRanges }
          : {}),
        ...(typeof retryPlanMode === 'boolean' ? { planMode: retryPlanMode } : {}),
      };
      const dispatched = await sendMessage(
        sessionId,
        newText,
        row.model,
        row.effort ?? 'medium',
        row.permissionMode ?? 'default',
        row.workingDir,
        msg.retryFiles,
        msg.retryMentions,
        Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
      );
      if (!dispatched) throw new Error('resendBlockedMessage: enqueue failed');
    } catch (err) {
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
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const steerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  const current = getOrCreateState(sessionId);
  const queued = current.pendingQueue.find((q) => q.clientId === clientId);
  if (!queued) {
    log.warn('steerQueuedMessage rejected: clientId not in pendingQueue mirror', {
      sessionId,
      clientId,
    });
    requestInputProjection(sessionId);
    return Promise.resolve(false);
  }
  if (!canStartQueuedSteer(current, clientId)) {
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
      const owningTurnPlanMode = resolveActiveTurnPlanMode(sessionId, clientId);
      const steerIntent = recordSteerPlanModeIntent(
        sessionId,
        clientId,
        typeof queued.createOpts.planMode === 'boolean' ? queued.createOpts.planMode : undefined,
        owningTurnPlanMode,
        true,
      );
      markLocalSentUserMessage(sessionId, clientId);
      const pending = beginQueueChange(sessionId, steerQueueRow(clientId), (revise) => {
        if (sessions.has(sessionId)) setState(sessionId, revise);
      });
      return withSteerImageNames(sessionId, queued.chatMessage, () =>
        steerApi.input.steer(sessionId, queued, {
          removeFromQueue: true,
          ...getRemoteInputClearBoundaryOpts(sessionId),
        }))
        .then((ok) => {
          if (ok) pending.settle();
          else pending.revert();
          if (ok) {
            steerIntent.steerSettled = true;
            if (!steerIntent.fellBackToTurn) {
              syncSteeredMessagePlanMode(sessionId, clientId, owningTurnPlanMode);
            }
          } else {
            clearSteerPlanModeIntent(sessionId, clientId);
            unmarkLocalSentUserMessage(sessionId, clientId);
            if (getOrCreateState(sessionId).pendingQueue.some((item) => item.clientId === clientId)) {
              toast.info(i18n.t('newChat.pendingQueue.steerQueued'));
            }
          }
          requestInputProjection(sessionId);
          return ok;
        })
        .catch((err) => {
          pending.revert();
          clearSteerPlanModeIntent(sessionId, clientId);
          unmarkLocalSentUserMessage(sessionId, clientId);
          if (isModelImageInputUnsupportedError(err)) {
            toast.error(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
            return false;
          }
          const message = remoteErrorMessageForBanner(
            err instanceof Error ? err.message : String(err),
          );
          setState(sessionId, (s) => ({
            ...s,
            ...transientBannerErrorPatch(message),
          }));
          return false;
        });
    },
  );
}

function trackLocalEnqueue(sessionId: string, clientId: string): LocalEnqueue {
  const entry: LocalEnqueue = { clientId };
  const entries = localEnqueuesInFlight.get(sessionId) ?? new Set<LocalEnqueue>();
  entries.add(entry);
  localEnqueuesInFlight.set(sessionId, entries);
  return entry;
}

function settleLocalEnqueue(sessionId: string, entry: LocalEnqueue): void {
  const entries = localEnqueuesInFlight.get(sessionId);
  if (entries?.delete(entry) && entries.size === 0) localEnqueuesInFlight.delete(sessionId);
}

function stopSendsOnArrival(sessionId: string, opts: StopSessionOpts): void {
  for (const entry of localEnqueuesInFlight.get(sessionId) ?? []) entry.stopOnArrival = opts;
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (!record.accepted && record.timeoutRecovery !== 'stopped') record.stopOnArrival = opts;
  }
}

const recoveryWindows = new Map<string, { count: number; stopped: boolean }>();

function beginRecoveryWindow(sessionId: string): { end: () => void; stopped: () => boolean } {
  const entry = recoveryWindows.get(sessionId) ?? { count: 0, stopped: false };
  if (entry.count === 0) entry.stopped = false;
  entry.count += 1;
  recoveryWindows.set(sessionId, entry);
  let ended = false;
  return {
    end: () => {
      if (ended) return;
      ended = true;
      entry.count -= 1;
      if (entry.count <= 0 && recoveryWindows.get(sessionId) === entry) recoveryWindows.delete(sessionId);
    },
    stopped: () => entry.stopped,
  };
}

function isRecoveryStopped(sessionId: string): boolean {
  return recoveryWindows.get(sessionId)?.stopped === true;
}

function captureStopsOnArrival(sessionId: string): () => void {
  const held: Array<{ target: { stopOnArrival?: StopSessionOpts }; opts: StopSessionOpts }> = [];
  for (const entry of localEnqueuesInFlight.get(sessionId) ?? []) {
    if (entry.stopOnArrival) held.push({ target: entry, opts: entry.stopOnArrival });
  }
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) {
    if (record.stopOnArrival) held.push({ target: record, opts: record.stopOnArrival });
  }
  return () => {
    const inFlight = localEnqueuesInFlight.get(sessionId);
    const records = remoteOptimisticSendRecords(sessionId);
    for (const { target, opts } of held) {
      const record = [...(records?.values() ?? [])].find((candidate) => candidate === target);
      if (record?.accepted) {
        if (isDataOwnerGenerationCurrent(record.dataOwner)) stopArrivedSend(sessionId, record.queued.clientId, opts);
        continue;
      }
      const live = inFlight?.has(target as LocalEnqueue) || record !== undefined;
      if (live && target.stopOnArrival === undefined) target.stopOnArrival = opts;
    }
  };
}

function forgetStopsOnArrival(sessionId: string): void {
  for (const entry of localEnqueuesInFlight.get(sessionId) ?? []) entry.stopOnArrival = undefined;
  for (const record of remoteOptimisticSendRecords(sessionId)?.values() ?? []) record.stopOnArrival = undefined;
}

function stopArrivedSend(sessionId: string, clientId: string, opts: StopSessionOpts): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  if (isQueueEffectivelyPaused(state) && state.pendingQueue.some((item) => item.clientId === clientId)) return;
  requestSessionStop(sessionId, opts, clientId);
}

function stopSession(sessionId: string, opts?: StopSessionOpts): void {
  if (!sessionId) return;
  const recoveryEntry = recoveryWindows.get(sessionId);
  if (recoveryEntry) recoveryEntry.stopped = true;
  stopSendsOnArrival(sessionId, {
    keepQueue: opts?.keepQueue,
    pauseQueue: opts?.pauseQueue,
    ...(opts?.stopTrigger ? { stopTrigger: opts.stopTrigger } : {}),
  });
  requestSessionStop(sessionId, opts);
}

function requestSessionStop(sessionId: string, opts?: StopSessionOpts, arrivedClientId?: string): void {
  _locallyEngagedSessions.add(sessionId);
  const startingClientId = getStartingInputClientId(sessionId);
  const stoppedStart = getStartingSessionIds().has(sessionId)
    && (arrivedClientId === undefined || startingClientId === arrivedClientId);
  if (stoppedStart) clearSessionStarting(sessionId);
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const beforeState = sessions.get(sessionId);
  const beforeAgentStatus = beforeState?.agentStatus;
  const beforeIsStreaming = beforeState?.isStreaming === true;
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
  const clearBoundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  const stopRequestId = crypto.randomUUID().slice(0, 8);
  const stopOpts = { ...opts, ...clearBoundaryOpts, stopRequestId };
  if (remoteDeviceId) {
    const query = remoteInputProjectionRequests.get(sessionId);
    if (query?.interrupted && !query.settled) markTimeoutRecovery(sessionId, query.deviceId, true);
    setTimeoutRecoveryState(sessionId, 'stopped');
    const records = remoteOptimisticSendRecords(sessionId);
    if (records) {
      for (const record of records.values()) {
        record.reconcileImmediatelyOnAbsence = true;
      }
    }
    const head = firstUnacceptedRemoteOptimisticSend(sessionId);
    if (head?.timeoutRecovery === 'stopped' && !head.localDelivery) showRemoteQueueDelivery(sessionId, head);
  }
  log.info('explicit stop sent', { request: stopRequestId });
  operation.api.input
    .stop(sessionId, stopOpts)
    .then((projection) => {
      const applied = applyInputProjectionOperationResponse(sessionId, operation, projection);
      if (remoteDeviceId && !applied) {
        const records = remoteOptimisticSendRecords(sessionId);
        const current = sessions.get(sessionId);
        if (records && current) {
          for (const [clientId, record] of records) {
            if (
              record.accepted &&
              !record.currentlyQueued &&
              record.absentFromHostQueue &&
              record.reconcileImmediatelyOnAbsence &&
              current.messages.some((message) => message.clientId === clientId && message.isPendingPersist)
            ) {
              scheduleRemoteOptimisticSettlingRetirement(sessionId, clientId, 0);
            }
          }
        }
      }
    })
    .catch((err) => {
      log.warn('maker.input.stop failed:', err);
      if (
        remoteDeviceId &&
        isDataOwnerGenerationCurrent(operation.dataOwner) &&
        getStickySessionDeviceId(sessionId) === remoteDeviceId &&
        (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) === operation.epoch
      ) {
        const records = remoteOptimisticSendRecords(sessionId);
        if (records) {
          for (const record of records.values()) {
            record.reconcileImmediatelyOnAbsence = false;
          }
        }
      }
      const localStartingStop = !remoteDeviceId && stoppedStart && !beforeAgentStatus?.isRunning;
      if (
        (!remoteDeviceId && !localStartingStop) ||
        (!beforeAgentStatus?.isRunning && !stoppedStart) ||
        !isDataOwnerGenerationCurrent(operation.dataOwner) ||
        getStickySessionDeviceId(sessionId) !== remoteDeviceId ||
        (_inputProjectionAuthorityEpoch.get(sessionId) ?? 0) !== operation.epoch
      ) {
        return;
      }
      const current = sessions.get(sessionId);
      if (!current?.turnStoppedByUser || current.agentStatus.isRunning) return;
      if (!beforeAgentStatus?.isRunning) {
        markSessionStarting(sessionId, startingClientId);
        setState(sessionId, (s) => ({ ...s, turnStoppedByUser: false }));
        if (remoteDeviceId) toast.warning(i18n.t('ccAgent.remoteSession.stopNotDelivered'));
        return;
      }
      setState(sessionId, (s) =>
        s.agentStatus.isRunning || !s.turnStoppedByUser
          ? s
          : {
              ...s,
              isStreaming: s.isStreaming || beforeIsStreaming,
              turnStoppedByUser: false,
              agentStatus: {
                ...s.agentStatus,
                status: beforeAgentStatus.status,
                isRunning: true,
                startedAt: beforeAgentStatus.startedAt,
                lastStartedAt: beforeAgentStatus.lastStartedAt,
                ...(beforeAgentStatus.manualCompact ? { manualCompact: true } : {}),
                ...(beforeAgentStatus.sideTaskRunning ? { sideTaskRunning: true } : {}),
              },
            },
      );
      toast.warning(i18n.t('ccAgent.remoteSession.stopNotDelivered'));
      void reconcilePendingInteractions(sessionId).catch(() => undefined);
    });
  flushPendingTextDelta(sessionId);
  setState(sessionId, (s) => {
    const id = s.streamingClientId;
    const retainedAsync = retainAsyncQuestions(s);
    const retainedAsyncIds = new Set(
      (retainedAsync.pendingAskUserQueue ?? []).map((q) => q.requestId),
    );
    const msgs = removeResumePendingCards(
      s.messages.map((m) => {
        let next = m;
        if (next.isStreaming || (id && next.clientId === id)) {
          next = { ...next, isStreaming: false };
        }
        if (
          next.role === 'ask_user' &&
          next.askUserStatus === 'pending' &&
          (!next.askUserRequestId || !retainedAsyncIds.has(next.askUserRequestId))
        ) {
          next = { ...next, askUserStatus: 'expired' as const };
        }
        if (next.role === 'plan_review' && next.planReviewStatus === 'pending') {
          next = { ...next, planReviewStatus: 'expired' as const };
        }
        return next;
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
      ...permissionCards([]),
      continuationTurnClientId: null,
      ...retainedAsync,
      pendingPlanReview: null,
      taskUpdates: stopRunningAgentTasks(s.taskUpdates, 'wake'),
      awaitingContinuationStart: false,
      claudeContinuationActive: false,
      pendingTaskWake: 0,
      pendingTaskWakeDuringTurn: 0,
      pendingTaskWakeStarted: false,
      turnStoppedByUser: true,
      agentStatus: {
        status: 'Idle',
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

}

function popQueueTail(sessionId: string): boolean {
  if (!sessionId) return false;
  const current = getOrCreateState(sessionId);
  const result = popQueueTailState(current);
  if (!result.tail) return false;

  setState(sessionId, () => result.state);

  composerDraftStore.saveDraft(sessionId, {
    text: composerDraftStore.plainTextToTiptapDoc(result.tail.text),
    attachments: [],
  });

  return true;
}

function disposeLiveErrorPersist(sessionId: string): Promise<boolean> {
  const current = sessions.get(sessionId);
  const state = current && restoreHiddenFailure(current);
  const persistId = state?.errorPersistId;
  if (persistId) {
    return markLiveErrorRowDisposed(sessionId, persistId);
  }
  const dismissPending = capturePendingErrorDismissal(sessionId);
  if (dismissPending) return dismissPending();
  if (!state?.error || hostErrorReceiptRequired(sessionId)) return Promise.resolve(false);
  const tailRowId = getLiveErrorMessageClientId(state);
  const persistPromise = tailRowId ? markLiveErrorRowDisposed(sessionId, tailRowId) : Promise.resolve(false);
  _disposedLiveErrorIntents.set(sessionId, {
    text: state.error,
    queueIds: new Set(state.pendingQueue.map((item) => item.clientId)),
  });
  return persistPromise;
}

function capturePendingErrorDismissal(sessionId: string): (() => Promise<boolean>) | undefined {
  const pending = currentPendingErrorRow(sessionId);
  if (!pending) return;
  const hostReceipt = hostErrorReceiptRequired(sessionId);
  const dataOwner = getDataOwnerGeneration();
  const incarnation = sessionIncarnations.get(sessionId);
  return () => pending.then((id) => id && (!hostReceipt || (isDataOwnerGenerationCurrent(dataOwner) &&
    sessions.has(sessionId) && sessionIncarnations.get(sessionId) === incarnation))
    ? markLiveErrorRowDisposed(sessionId, id) : false);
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
  const dataOwner = getDataOwnerGeneration();
  setState(sessionId, (s) =>
    s.disposedErrorPersistId === clientId ? s : { ...s, disposedErrorPersistId: clientId },
  );
  const incarnation = sessionIncarnations.get(sessionId);
  return dismissErrorTailMessage(sessionId, clientId).then((persisted) => {
    if (
      !persisted &&
      isDataOwnerGenerationCurrent(dataOwner) &&
      sessions.has(sessionId) &&
      sessionIncarnations.get(sessionId) === incarnation &&
      sessions.get(sessionId)?.disposedErrorPersistId === clientId
    ) {
      setState(sessionId, (s) =>
        s.disposedErrorPersistId === clientId ? { ...s, disposedErrorPersistId: null } : s,
      );
    }
    return persisted;
  });
}

export function getLiveErrorMessageClientId(
  state: Pick<SessionChatState, 'error' | 'errorPersistId' | 'historyLoaded' | 'messages' | 'disposedErrorPersistId'>,
  sessionId?: string,
): string | null {
  if (!state.error) return null;
  if (state.errorPersistId) return state.errorPersistId;
  if (!state.historyLoaded || (sessionId && hostErrorReceiptRequired(sessionId))) return null;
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
    !row.diagnosticOnly &&
    !row.errorDismissed &&
    row.clientId !== disposedErrorPersistId &&
    typeof row.content === 'string' &&
    liveErrorTextMatchesRow(liveText, row.content, row.errorReason ?? undefined)
  );
}

function liveErrorTextMatchesRow(
  liveText: string,
  message: string,
  reason: string | undefined,
): boolean {
  if (liveText === message) return true;
  const bannerText = liveErrorBannerText(message, reason);
  return liveText === bannerText || liveText.replace(/ \(HTTP \d{3}\)$/, '') === bannerText;
}

function disposedIntentCoversLiveError(sessionId: string, state: SessionChatState): boolean {
  const intent = _disposedLiveErrorIntents.get(sessionId);
  if (!intent || !state.error) return false;
  const reason = state.errorReason ?? undefined;
  return (
    liveErrorTextMatchesRow(intent.text, state.error, reason) ||
    liveErrorTextMatchesRow(state.error, intent.text, reason)
  );
}

function claimDisposedLiveErrorRow(sessionId: string, persistId: string): void {
  const intent = _disposedLiveErrorIntents.get(sessionId);
  if (!intent) return;
  const dataOwner = getDataOwnerGeneration();
  const incarnation = sessionIncarnations.get(sessionId);
  void listMessagesFor(sessionId)
    .then((rows) => {
      if (!isDataOwnerGenerationCurrent(dataOwner) || sessionIncarnations.get(sessionId) !== incarnation) return;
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
  const queueGrew =
    prev.pendingQueue !== next.pendingQueue &&
    next.pendingQueue.some(
      (item) => item.isPendingEnqueue !== true && !intent.queueIds.has(item.clientId),
    );
  if (turnStarted || queueGrew) _disposedLiveErrorIntents.delete(sessionId);
}

function cancelUsageLimitWait(sessionId: string): void {
  if (!sessionId) return;
  const boundaryOpts = getRemoteInputClearBoundaryOpts(sessionId);
  runInputProjectionOperation(sessionId, (input) =>
    boundaryOpts
      ? input.cancelUsageLimitWait(sessionId, boundaryOpts)
      : input.cancelUsageLimitWait(sessionId),
  ).catch((err) => log.warn('cancelUsageLimitWait failed:', err));
}

function clearError(sessionId: string): Promise<boolean> {
  if (!sessionId) return Promise.resolve(false);
  const state = sessions.get(sessionId);
  const expectedTailRecoveryId = hostErrorReceiptRequired(sessionId) && !state?.errorPersistId
    ? state?.hostErrorTailRecoveryId : undefined;
  const dismissPending = expectedTailRecoveryId ? capturePendingErrorDismissal(sessionId) : undefined;
  const disposed = expectedTailRecoveryId ? undefined : disposeLiveErrorPersist(sessionId);
  const boundaryOpts = expectedTailRecoveryId ? { expectedTailRecoveryId } : getRemoteInputClearBoundaryOpts(sessionId);
  const cleared = runInputProjectionOperation(sessionId, (input) =>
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
  return disposed ?? cleared.then((result) => {
    const projection = result?.projection;
    const replacement = projection?.error && projection.tailRecovery?.id !== expectedTailRecoveryId &&
      (projection.tailRecovery || (projection.errorInstanceId && projection.errorInstanceId !== state?.errorInstanceId));
    return replacement && dismissPending ? dismissPending() : false;
  });
}

function retryLastError(
  sessionId: string,
  expected?: { expectedQueueHeadClientId: string; expectedSwitchRevision: number },
  opts?: { ownerConfirmed?: boolean; confirmedRecoveryClientId?: string },
): Promise<void> {
  if (!sessionId || isRecoveryStopped(sessionId)) return Promise.resolve();
  const clickedState = sessions.get(sessionId);
  const hostReceipt = hostErrorReceiptRequired(sessionId);
  const expectedTailRecoveryId = hostReceipt && !clickedState?.errorPersistId
    ? clickedState?.hostErrorTailRecoveryId : undefined;
  const preRetryRecovery = clickedState?.inputRecovery ?? null;
  const clickedErrorRow = clickedState?.error && !expectedTailRecoveryId
    ? clickedState.errorPersistId ?? currentPendingErrorRow(sessionId)
      ?? (hostErrorReceiptRequired(sessionId) ? null : getLiveErrorMessageClientId(clickedState))
    : null;
  const incarnation = sessionIncarnations.get(sessionId);
  const dataOwner = getDataOwnerGeneration();
  const preRetryQueueHeadClientId =
    preRetryRecovery?.kind === 'queue-head' ? preRetryRecovery.clientId : null;
  const preRetryQueueIds = new Set(
    (clickedState?.pendingQueue ?? []).map((item) => item.clientId),
  );
  if (preRetryRecovery?.kind === 'active-turn') {
    pendingLocalRetryIntents.set(sessionId, { queueIds: preRetryQueueIds });
  }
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
  const retryOpts = expected || ownerConfirmed || expectedTailRecoveryId
    ? {
        ...boundaryOpts,
        ...expected,
        ...(expectedTailRecoveryId ? { expectedTailRecoveryId } : {}),
        ...(ownerConfirmed ? { ownerConfirmed: true, confirmedRecoveryClientId } : {}),
      }
    : boundaryOpts;
  const pendingRetry = trackLocalEnqueue(sessionId, '');
  return runAgentDispatchProjectionOperation(sessionId, (input) =>
    retryOpts ? input.retryLastError(sessionId, retryOpts) : input.retryLastError(sessionId),
  ).then(
    ({ projection }) => {
      pendingLocalRetryIntents.delete(sessionId);
      if (!sessions.has(sessionId)) return;
      const retryTookEffect = projection.error === null && projection.recovery === null;
      const stoppedAfterRetry = retryTookEffect && pendingRetry.stopOnArrival !== undefined &&
        isDataOwnerGenerationCurrent(dataOwner);
      if (stoppedAfterRetry) requestSessionStop(sessionId, pendingRetry.stopOnArrival);
      if (retryTookEffect) {
        const nextInput = queueDispatchRow(projection.pendingQueue, projection.queueHoldPerMessage);
        if (!stoppedAfterRetry && nextInput && !isQueueEffectivelyPaused(projection) && !sessions.get(sessionId)?.agentStatus.isRunning) {
          markSessionStarting(sessionId, nextInput.clientId);
        }
        if (clickedErrorRow && matchesRetriedInput(queueDispatchRow(projection.pendingQueue, projection.queueHoldPerMessage), preRetryRecovery, preRetryQueueIds)) {
          void Promise.resolve(clickedErrorRow).then((id) => {
            if (id && sessionIncarnations.get(sessionId) === incarnation &&
                (!hostReceipt || isDataOwnerGenerationCurrent(dataOwner))) {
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
            queueDispatchRow(projection.pendingQueue, projection.queueHoldPerMessage)?.clientId === item.clientId
          ) {
            markLocalSentUserMessage(sessionId, item.clientId);
          }
        }
      }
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
      pendingLocalRetryIntents.delete(sessionId);
      if (preRetryQueueHeadClientId) {
        unmarkLocalSentUserMessage(sessionId, preRetryQueueHeadClientId);
      }
      throw err;
    },
  ).finally(() => settleLocalEnqueue(sessionId, pendingRetry));
}

function continueAfterSilentStop(sessionId: string): Promise<void> {
  if (!sessionId) return Promise.resolve();
  disposeLiveErrorPersist(sessionId);
  return sendUiTriggerSent(sessionId, CONTINUE_AFTER_ERROR_PROMPT).then(
    (sent) => {
      if (!sent) return;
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
      throw err;
    },
  );
}

function dismissErrorTailMessage(sessionId: string, clientId: string): Promise<boolean> {
  if (!sessionId || !clientId) return Promise.resolve(false);
  const dataOwner = getDataOwnerGeneration();
  const incarnation = sessionIncarnations.get(sessionId);
  const setDismissed = (dismissed: boolean): void => {
    if (!sessions.has(sessionId)) return;
    setState(sessionId, (s) => {
      let changed = false;
      const nextMessages = s.messages.map((m) => {
        if (m.clientId === clientId && m.role === 'error' && m.errorDismissed !== dismissed) {
          changed = true;
          return { ...m, errorDismissed: dismissed };
        }
        return m;
      });
      return changed ? { ...s, messages: nextMessages } : s;
    });
  };
  setDismissed(true);
  return dismissErrorMessageFor(sessionId, clientId).then(
    () => true,
    (err: unknown) => {
      log.warn('persist error dismiss failed, rolling back optimistic dismiss:', err);
      if (
        isDataOwnerGenerationCurrent(dataOwner) &&
        sessions.has(sessionId) &&
        sessionIncarnations.get(sessionId) === incarnation
      ) {
        setDismissed(false);
      }
      return false;
    },
  );
}

async function persistLocalHistoryClear(
  sessionId: string,
  clearedAt: string,
  clear: LocalHistoryClear,
  onWriteError: (error: unknown) => boolean,
): Promise<void> {
  const write = sessionService.update(sessionId, { sdkSessionId: null, clearedAt });
  const notify = () => emitPatch(sessionId, { sdkSessionId: null, clearedAt, updatedAt: clearedAt });
  const result = await awaitClearOperation(write);
  if (currentLocalHistoryClear(sessionId) !== clear) return;
  clear.pending = false;
  clear.received.clear();
  if (result.kind === 'value') {
    notify();
  } else if (result.kind === 'error') {
    if (onWriteError(result.error)) return;
    log.error('clearSession failed:', result.error);
  } else {
    log.warn('local history clear write timed out');
    void write.then(() => {
      if (currentLocalHistoryClear(sessionId) === clear) notify();
    }, err => {
      if (currentLocalHistoryClear(sessionId) === clear && onWriteError(err)) return;
      log.error('clearSession failed:', err);
    });
  }
  if (clear.deferredPatch) applyLocalHistoryClearPatch(sessionId, clear.deferredPatch);
  if (!sessions.has(sessionId) || remoteHistoryViews.get(sessionId)?.mirrorPaused) return;
  getRemoteHistoryView(sessionId)?.setActive(true);
  if (!sessions.get(sessionId)?.historyLoaded) ensureInitialMessages(sessionId);
}

function clearSession(sessionId: string): Promise<void> {
  if (!sessionId) return Promise.resolve();
  const clearedAt = new Date().toISOString();

  return clearSessionAfterGuard(sessionId, clearedAt);
}

async function clearSessionAfterGuard(sessionId: string, clearedAt: string): Promise<void> {
  if (remoteClearInFlight.has(sessionId) || currentLocalHistoryClear(sessionId)?.pending) return;
  remoteClearInFlight.add(sessionId);
  try {
    await clearSessionAfterGuardImpl(sessionId, clearedAt);
  } finally {
    remoteClearInFlight.delete(sessionId);
  }
}

async function clearSessionAfterGuardImpl(sessionId: string, clearedAt: string): Promise<void> {
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const previousBoundary = rendererClearBoundaryBySession.get(sessionId);
  const previousLocalClear = currentLocalHistoryClear(sessionId);
  const existingPendingFence = remoteDeviceId ? remoteClearFences.get(sessionId) : undefined;
  const carryRollbackFromExistingFence = Boolean(
    existingPendingFence &&
    isRemoteClearFenceCurrent(sessionId, existingPendingFence) &&
    existingPendingFence.deviceId === remoteDeviceId,
  );
  const effectivePreviousBoundary = carryRollbackFromExistingFence
    ? existingPendingFence!.previousBoundary
    : previousBoundary;
  const previousWindowSystemCards = carryRollbackFromExistingFence
    ? existingPendingFence!.previousWindowSystemCards
    : remoteDeviceId && windowSystemCards.has(sessionId)
      ? new Map(windowSystemCards.get(sessionId))
      : undefined;
  const carriedRollbackSnapshot = carryRollbackFromExistingFence
    ? existingPendingFence!.rollbackSnapshot
    : undefined;
  windowSystemCards.delete(sessionId);
  noteRendererClearBoundary(sessionId, clearedAt);
  const localClear: LocalHistoryClear | undefined = remoteDeviceId ? undefined : {
    pending: true, boundary: Date.parse(clearedAt), owner: getDataOwnerGeneration(), received: new Set<string>(),
  };
  if (localClear) {
    localHistoryClears.set(sessionId, localClear);
    getRemoteHistoryView(sessionId)?.setActive(false);
  }
  invalidateMessageHistoryWindow(sessionId);
  bumpInteractionReconcileEpoch(sessionId);
  supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
  let initialFenceDispatchReleased = false;
  const releaseInitialFenceDispatch = () => {
    if (!remoteDeviceId || initialFenceDispatchReleased) return;
    initialFenceDispatchReleased = true;
    const activeFence = remoteClearFences.get(sessionId);
    if (activeFence && activeFence.clearedAt === clearedAt) activeFence.dispatching = false;
  };
  if (remoteDeviceId) {
    armRemoteClearFence(sessionId, remoteDeviceId, clearedAt, {
      previousBoundary: effectivePreviousBoundary,
      previousWindowSystemCards,
      rollbackSnapshot: carriedRollbackSnapshot,
    });
  }
  const onHomeConflict = (error: unknown) => {
    if (!formatRemoteError(error).includes('COMPANION_HOME_CHANGING')) return false;
    if (localClear && currentLocalHistoryClear(sessionId) !== localClear) return true;
    if (remoteDeviceId && remoteClearFences.get(sessionId)?.clearedAt !== clearedAt) return true;
    if (rendererClearBoundaryBySession.get(sessionId) === Date.parse(clearedAt)) {
      if (effectivePreviousBoundary === undefined) rendererClearBoundaryBySession.delete(sessionId);
      else rendererClearBoundaryBySession.set(sessionId, effectivePreviousBoundary);
    }
    if (localClear) {
      if (previousLocalClear) localHistoryClears.set(sessionId, previousLocalClear);
      else localHistoryClears.delete(sessionId);
      if (localClear.deferredPatch) applyLocalHistoryClearPatch(sessionId, localClear.deferredPatch);
    }
    if (remoteDeviceId) clearRemoteClearFence(sessionId);
    if (sessions.has(sessionId) && !remoteHistoryViews.get(sessionId)?.mirrorPaused) {
      getRemoteHistoryView(sessionId)?.setActive(true);
      ensureInitialMessages(sessionId);
    }
    toast.warning(i18n.t('ipcError.INTERNAL'));
    return true;
  };
  try {
    clearRemoteOptimisticMaterializationRecoveriesForSession(sessionId, {
      preserveComposerTransitions: true,
      markComposerTransitionsPurged: true,
    });
    clearRemoteOptimisticSendsForSession(sessionId, {
      forceRemovePersisted: Boolean(remoteDeviceId),
    });
    invalidateRemoteMessageCache(sessionId, remoteDeviceId);
    const preClearState = sessions.get(sessionId);
    const preClearErrorPersistId = preClearState?.errorPersistId;
    const preClearDisposedErrorPersistId = preClearState?.disposedErrorPersistId;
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
    if (localClear && currentLocalHistoryClear(sessionId) !== localClear) {
      if (localHistoryClears.get(sessionId) === localClear) localHistoryClears.delete(sessionId);
      return;
    }
    let needsRemoteClearRetry = false;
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
        else needsRemoteClearRetry = true;
      }
    } else if (guardResult.kind === 'error') {
      const err = guardResult.err;
      if (onHomeConflict(err)) return;
      log.warn('maker.input.clearSession failed:', err);
      if (remoteDeviceId) {
        noteRemoteClearDispatchError(sessionId, remoteDeviceId, clearedAt, err);
        needsRemoteClearRetry = true;
      }
    } else {
      log.warn('maker.input.clearSession timed out; continuing local clear', { sessionId });
      if (remoteDeviceId) needsRemoteClearRetry = true;
    }

    if (remoteDeviceId && needsRemoteClearRetry) {
      const pendingFence = remoteClearFences.get(sessionId);
      if (
        pendingFence &&
        pendingFence.clearedAt === clearedAt &&
        isRemoteClearFenceCurrent(sessionId, pendingFence) &&
        isRemoteClearFenceExpired(pendingFence)
      ) {
        releaseInitialFenceDispatch();
        abandonExpiredRemoteClearFence(sessionId, pendingFence);
        return;
      }
    }

    const priorSessionState = sessions.get(sessionId);
    markStaleDeferredErrorPersistId(sessionId, preClearErrorPersistId);
    markStaleDeferredErrorPersistId(sessionId, preClearDisposedErrorPersistId);
    markStaleDeferredErrorPersistId(sessionId, priorSessionState?.errorPersistId);
    markStaleDeferredErrorPersistId(sessionId, priorSessionState?.disposedErrorPersistId);
    _lastViewedAt.delete(sessionId);
    _pendingErrorClearOnLeave.delete(sessionId);
    _deferredTurnErrorPersist.delete(sessionId);
    _liveErrorEpoch.set(sessionId, (_liveErrorEpoch.get(sessionId) ?? 0) + 1);
    discardPendingTextDelta(sessionId);
    const closePromise = clearOperation.api
      .closeSession(sessionId, { preserveWorkspace: true })
      .catch((err) => log.warn('maker.closeSession failed:', err));

    const postClearOptimisticClientIds = new Set(
      [...(remoteOptimisticSendRecords(sessionId)?.values() ?? [])]
        .filter(
          (record) =>
            isDataOwnerGenerationCurrent(record.dataOwner) &&
            record.clearGeneration === (rendererClearGenerationBySession.get(sessionId) ?? 0),
        )
        .map((record) => record.queued.clientId),
    );

    const cardsAddedAfterClear = windowSystemCards.get(sessionId);
    setState(sessionId, (s) => {
      if (remoteDeviceId) {
        const activeFence = remoteClearFences.get(sessionId);
        if (activeFence && activeFence.clearedAt === clearedAt && !activeFence.rollbackSnapshot) {
          activeFence.rollbackSnapshot = captureRemoteClearRollbackSnapshot(s, preClearState);
        }
      }
      return {
        ...s,
        messages: s.messages.filter(
          (message) => cardsAddedAfterClear?.has(message.clientId) || localClear?.received.has(message.clientId)
            || (message.isPendingPersist && postClearOptimisticClientIds.has(message.clientId)),
        ),
        taskUpdates: new Map(),
        awaitingContinuationStart: false,
        claudeContinuationActive: false,
        pendingTaskWake: 0,
        pendingTaskWakeDuringTurn: 0,
        pendingTaskWakeStarted: false,
        turnStoppedByUser: false,
        streamingClientId: null,
        streamingText: '',
        isStreaming: false,
        historyWindowIslands: EMPTY_WINDOW_ISLANDS,
        isLoadingMore: false,
        error: null,
        usageLimitRecovery: null,
        errorReason: null,
        actionRequired: undefined,
        reconnectHandoff: undefined,
        toolLoop: null,
        outputLimit: null,
        recoverableError: null,
        hiddenFailure: undefined,
        projectedFailureId: undefined,
        activeTurnRetryText: null,
        errorRetryText: null,
        errorPersistId: null,
        disposedErrorPersistId: null,
        inputRecovery: null,
        usageLimitWait: null,
        networkRecoveryWait: null,
        credentialSwitchWait: null,
        ...permissionCards([]),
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

    releaseInitialFenceDispatch();
    if (remoteDeviceId && needsRemoteClearRetry) {
      scheduleRemoteClearRetry(sessionId);
    }

    if (localClear) {
      void persistLocalHistoryClear(sessionId, clearedAt, localClear, error => {
        if (onHomeConflict(error)) return true;
        if (guardResult.kind !== 'projection') toast.warning(i18n.t('ipcError.INTERNAL'));
        return false;
      });
    }
    await closePromise;
  } finally {
    releaseInitialFenceDispatch();
  }
}

function insertSystemCard(
  sessionId: string,
  cardType:
    | 'help' | 'cost' | 'context' | 'pwd' | 'status' | 'compact' | 'cmd' | 'learn' | 'cindy-make-doctor' | 'cindy-make' | 'orca-team-enable',
  data?: Record<string, unknown>,
  windowPlacement?: { clientId: string; createdAt: string },
): string | null {
  if (!sessionId) return null;
  const placement = cardType === 'orca-team-enable' ? windowPlacement : undefined;
  const clientId = placement?.clientId ?? crypto.randomUUID();
  setState(sessionId, (s) => {
    if (cardType === 'learn' && data?.runId != null) {
      const exists = s.messages.some(
        (m) => m.systemCardType === 'learn' && m.systemCardData?.runId === data.runId,
      );
      if (exists) return s;
    }
    if (placement && s.messages.some((message) => message.clientId === clientId)) return s;
    const message: ChatMessage = {
      clientId,
      role: 'assistant',
      content: '',
      isStreaming: false,
      systemCardType: cardType,
      systemCardData: data,
      isLocalSystemCard: cardType !== 'cindy-make' && cardType !== 'cindy-make-doctor',
      createdAt: placement?.createdAt ?? new Date().toISOString(),
    };
    if (placement) {
      const cards = windowSystemCards.get(sessionId) ?? new Map<string, ChatMessage>();
      cards.set(clientId, message);
      windowSystemCards.set(sessionId, cards);
    }
    return { ...s, messages: [...s.messages, message] };
  });
  if (
    (cardType === 'cindy-make' || cardType === 'cindy-make-doctor') &&
    data?.modalOnly !== true
  ) {
    enqueueCindyMakeCardPersistence(sessionId, clientId, cardType, data ?? {}, true);
  }
  return clientId;
}

function forgetWindowSystemCard(sessionId: string, clientId: string): void {
  const cards = windowSystemCards.get(sessionId);
  if (!cards?.delete(clientId)) return;
  if (cards.size === 0) windowSystemCards.delete(sessionId);
  if (!sessions.has(sessionId)) return;
  setState(sessionId, (state) => state.messages.some((message) => message.clientId === clientId)
    ? { ...state, messages: state.messages.filter((message) => message.clientId !== clientId) }
    : state);
}

const CINDY_MAKE_CARD_MARKER = '__cindyMakeCard';
const cindyMakeCardQueues = new Map<string, Promise<void>>();
const cindyMakeNewCards = new Set<string>();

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

function hasPendingAskQuestion(state: SessionChatState | undefined, requestId: string): boolean {
  if (!state) return false;
  return allPendingQuestions(state).some((q) => q.requestId === requestId) ||
    state.protectedAskUser?.pending.requestId === requestId;
}

function setPlanReviewSubmitting(sessionId: string, requestId: string, submitting: boolean): void {
  if (sessions.get(sessionId)?.pendingPlanReview?.requestId !== requestId) return;
  setState(sessionId, (s) => s.pendingPlanReview?.requestId === requestId
    ? { ...s, pendingPlanReview: { ...s.pendingPlanReview, submitting } } : s);
}

function submitQuestionDecision(
  sessionId: string,
  requestId: string,
  decision: Record<string, unknown>,
  onAccepted: () => void,
  targetDevice?: string,
  onSettled?: () => void,
  onReconciledAbsent?: () => void,
  onOutcome?: (outcome: InteractionOutcome) => void,
): void {
  const key = questionDecisionInFlightKey(sessionId, requestId);
  if (questionDecisionsInFlight.has(key)) return;
  questionDecisionsInFlight.add(key);
  let interactionOutcome: InteractionOutcome = 'unconfirmed';
  setPlanReviewSubmitting(sessionId, requestId, true);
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
      interactionOutcome = 'accepted';
      onAccepted();
    } catch (error) {
      if (!isCurrent()) return;
      const state = sessions.get(sessionId);
      if (!hasPendingAskQuestion(state, requestId) &&
        state?.pendingIssueConfirm?.requestId !== requestId &&
        state?.pendingGhostGrantConfirm?.requestId !== requestId &&
        state?.pendingPlanReview?.requestId !== requestId) {
        interactionOutcome = 'ended';
        return;
      }
      log.warn('Question decision receipt unavailable', error);
      if (timer) clearTimeout(timer);
      let reconciled = false;
      const reconcileDeadline = Date.now() + 15_000;
      let lastStartEpoch = 0;
      try {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (!isCurrent()) return;
          const remaining = reconcileDeadline - Date.now();
          if (remaining <= 0) break;
          const active = attempt > 0 ? _activeInteractionReconcile.get(sessionId) : undefined;
          const reuseActive = Boolean(active && active.epoch > lastStartEpoch);
          const outcome = await Promise.race([
            reuseActive ? active!.promise : reconcilePendingInteractionsDetailed(sessionId, isCurrent),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Interaction reconciliation timeout')), remaining);
            }),
          ]);
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (!isCurrent()) return;
          lastStartEpoch = Math.max(lastStartEpoch, outcome.startEpoch);
          if (outcome.applied) {
            reconciled = true;
            break;
          }
          if (lastStartEpoch > 0 && (_lastAppliedInteractionReconcileEpoch.get(sessionId) ?? 0) >= lastStartEpoch) {
            reconciled = true;
            break;
          }
          if (!outcome.superseded && !(reuseActive && outcome.callerAborted)) {
            break;
          }
        }
      } catch {
      }
      if (!isCurrent()) return;
      const current = sessions.get(sessionId);
      if (reconciled && onReconciledAbsent &&
        (!current || !allPendingQuestions(current).some((q) => q.requestId === requestId))) {
        interactionOutcome = 'ended';
        onReconciledAbsent();
        return;
      }
      if (!hasPendingAskQuestion(current, requestId) &&
        current?.pendingIssueConfirm?.requestId !== requestId &&
        current?.pendingGhostGrantConfirm?.requestId !== requestId &&
        current?.pendingPlanReview?.requestId !== requestId) {
        interactionOutcome = 'ended';
        return;
      }
      if (reconciled) interactionOutcome = 'retry';
      if (!onOutcome) toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    } finally {
      if (timer) clearTimeout(timer);
      questionDecisionsInFlight.delete(key);
      setPlanReviewSubmitting(sessionId, requestId, false);
      if (isSameSession()) onSettled?.();
      onOutcome?.(interactionOutcome);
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
      const annotationStrokes = annotationSourceUrl
        ? (readPersistedAnnotationMarks(item) ?? undefined)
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
            ...persistAnnotationMarks(source.annotationStrokes),
          }
        : {}),
    }];
  });
}

function answerUserQuestion(
  sessionId: string,
  requestId: string,
  answers: Record<string, string>,
  optionsOrAttachments?: AttachedFile[] | {
    dismissed?: boolean;
    skippedKeys?: string[];
    attachments?: AttachedFile[];
    onOutcome?: (outcome: InteractionOutcome) => void;
  },
): void {
  if (!sessionId) return;
  const inflightKey = questionDecisionInFlightKey(sessionId, requestId);
  const options = Array.isArray(optionsOrAttachments)
    ? { attachments: optionsOrAttachments }
    : (optionsOrAttachments ?? {});
  if (questionDecisionsInFlight.has(inflightKey)) {
    options.onOutcome?.('unconfirmed');
    return;
  }
  const state = getOrCreateState(sessionId);
  const imageFiles = options.attachments?.filter((file) => file.category === 'image') ?? [];
  const skippedKeys = normalizeAskSkippedKeys(options.skippedKeys);
  const dismissed =
    options.dismissed === true ||
    (Object.keys(answers).length === 0 && !skippedKeys?.length && imageFiles.length === 0);
  const isStillPending = allPendingQuestions(state).some((q) => q.requestId === requestId);
  if (state.protectedAskUser?.pending.requestId === requestId) {
    if (dismissed) {
      if (!isStillPending) {
        setState(sessionId, (s) => (
          s.protectedAskUser?.pending.requestId === requestId
            ? { ...s, ...removePendingQuestion(s, requestId, true) }
            : s
        ));
        syncAskUserDraftAttachmentUrls();
        options.onOutcome?.('ended');
        return;
      }
    } else {
      void sendProtectedQuestionSupplement(
        sessionId,
        requestId,
        answers,
        imageFiles.length ? imageFiles : undefined,
        skippedKeys,
        Boolean(options.onOutcome),
      ).then(
        (outcome) => options.onOutcome?.(outcome),
        () => {
          log.warn('Async question supplement was not confirmed', { stage: 'prepare', code: 'SUPPLEMENT_REJECTED' });
          options.onOutcome?.('unconfirmed');
        },
      );
      return;
    }
  }
  if (!isStillPending) {
    options.onOutcome?.('ended');
    return;
  }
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
        m.role === 'ask_user' && m.askUserRequestId === requestId &&
        (dismissed ? m.askUserStatus === 'pending' : m.askUserStatus !== 'answered')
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
      undefined,
      undefined,
      dismissed ? () => applyAccepted() : undefined,
      options.onOutcome,
    );
    return;
  }
  questionDecisionsInFlight.add(inflightKey);
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  let handedOff = false;
  void (async () => {
    try {
      const materialized =
        (await materializeAnnotatedAttachmentsForSend(imageFiles, sessionId, { burnFailure: 'abort' })) ?? imageFiles;
      if (!isDataOwnerGenerationCurrent(owner) || (_messagesEpoch.get(sessionId) ?? 0) !== epoch) return;
      const latestSession = sessions.get(sessionId);
      if (!latestSession || !allPendingQuestions(latestSession).some((q) => q.requestId === requestId)) return;
      const decisionAttachments = serializeAskUserImageAttachments(materialized);
      const answerImages = buildUserMessageAttachmentPayload(materialized).imageAttachments;
      questionDecisionsInFlight.delete(inflightKey);
      handedOff = true;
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
      if (!handedOff) questionDecisionsInFlight.delete(inflightKey);
    }
  })();
}

async function followUpExpiredAskUser(
  sessionId: string,
  params: {
    requestId?: string;
    questions: AskUserQuestionItem[];
    answers: Record<string, string>;
    restored?: boolean;
  },
): Promise<boolean> {
  if (!sessionId || !params.questions.length) return false;
  const restoredOpts = params.restored ? { restoredQuestion: true } : {};
  const state = getOrCreateState(sessionId);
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
      { planMode: false },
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
        ...restoredOpts,
      });
      if (steered === true) return true;
      if (steered !== false) throw new Error('Follow-up receipt unavailable');
    }
    if (!current()) return false;
    let projection = await operation.api.input.enqueue(sessionId, queued, {
      sendAtMs: Date.now(),
      ...getRemoteInputClearBoundaryOpts(sessionId),
      ...restoredOpts,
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
    if (current() && params.restored && isRestoredQuestionAlreadyAnswered(error)) {
      toast.info(i18n.t('chat.askUserQuestion.restoredStale'));
    } else if (current()) {
      log.warn('Expired question follow-up was not confirmed', error);
      toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
    }
    return false;
  } finally {
    questionDecisionsInFlight.delete(inflightKey);
  }
}

async function sendProtectedQuestionSupplement(
  sessionId: string,
  requestId: string,
  answers: Record<string, string>,
  attachments?: AttachedFile[],
  skippedKeys?: string[],
  silent = false,
): Promise<InteractionOutcome> {
  const state = getOrCreateState(sessionId);
  const protectedQuestion = state.protectedAskUser;
  if (protectedQuestion?.pending.requestId !== requestId) return 'ended';
  const rawImageFiles = attachments?.filter((file) => file.category === 'image') ?? [];
  const hasAttachments = rawImageFiles.length > 0;
  const text = formatAsyncQuestionSupplement(protectedQuestion.pending.questions, answers,
    { late: !state.agentStatus.isRunning || state.turnStoppedByUser, hasAttachments });
  const clear = () => {
    setState(sessionId, (s) => s.protectedAskUser?.pending.requestId === requestId
      ? { ...s, ...removePendingQuestion(s, requestId, true) } : s);
    syncAskUserDraftAttachmentUrls();
  };
  const key = questionDecisionInFlightKey(sessionId, requestId);
  if (questionDecisionsInFlight.has(key)) return 'unconfirmed';
  const owner = getDataOwnerGeneration();
  const epoch = _messagesEpoch.get(sessionId) ?? 0;
  const origin = getStickySessionDeviceId(sessionId);
  const current = () => isDataOwnerGenerationCurrent(owner) &&
    (_messagesEpoch.get(sessionId) ?? 0) === epoch &&
    getStickySessionDeviceId(sessionId) === origin &&
    sessions.get(sessionId)?.protectedAskUser?.pending.requestId === requestId;
  const unconfirmedOutcome = () => hasPendingAskQuestion(sessions.get(sessionId), requestId) ? 'unconfirmed' : 'ended';
  questionDecisionsInFlight.add(key);
  try {
    const materializedAttachments = hasAttachments
      ? ((await materializeAnnotatedAttachmentsForSend(rawImageFiles, sessionId, { burnFailure: 'abort' })) ?? rawImageFiles)
      : undefined;
    if (!current()) return unconfirmedOutcome();
    const decisionAttachments = materializedAttachments?.length
      ? serializeAskUserImageAttachments(materializedAttachments)
      : undefined;
    let resolvedLocally = false;
    let settledAnswersFromDb:
      | {
          answers: Record<string, string>;
          skippedKeys?: string[];
          answeredBy?: ReturnType<typeof normalizeAskQuestionResponder>;
          images?: RenderImageAttachment[];
        }
      | undefined;
    const needsSupplement = await asyncQuestionNeedsSupplement(
      async () => {
        const receipt = await makerApiFor(sessionId).resolveInteraction(requestId, {
          kind: 'ask_user_question',
          answers,
          ...(skippedKeys?.length ? { skippedKeys } : {}),
          ...(decisionAttachments?.length ? { attachments: decisionAttachments } : {}),
        });
        if (receipt?.accepted === true) resolvedLocally = true;
        return receipt;
      },
      async () => {
        if (!current()) return undefined;
        const persistId = protectedQuestion.pending.persistId;
        if (!persistId) return undefined;
        const rows = origin
          ? await aroundMessagesByClientIdForDevice(origin, sessionId, persistId, { radius: 0 })
          : await aroundMessagesByClientIdFor(sessionId, persistId, { radius: 0 });
        const raw = rows.find((row) => row.clientId === persistId && row.role === 'ask_user')?.content;
        const parsed = typeof raw === 'string'
          ? (() => { try { return JSON.parse(raw) as unknown; } catch { return undefined; } })()
          : raw;
        if (parsed && typeof parsed === 'object') {
          const obj = parsed as Record<string, unknown>;
          if (obj.requestId === requestId && obj.status === 'answered') {
            const dbAnswers = obj.answers && typeof obj.answers === 'object'
              ? (obj.answers as Record<string, string>)
              : {};
            settledAnswersFromDb = {
              answers: dbAnswers,
              skippedKeys: normalizeAskSkippedKeys(obj.skippedKeys),
              answeredBy: normalizeAskQuestionResponder(obj.answeredBy),
              images: parseAskUserImages(obj.images),
            };
          }
        }
        return raw;
      }, requestId,
    );
    if (!current()) return resolvedLocally ? 'accepted' : unconfirmedOutcome();
    if (!needsSupplement) {
      bumpInteractionReconcileEpoch(sessionId);
      const winningAnswers = resolvedLocally ? { ...answers } : settledAnswersFromDb?.answers;
      const winningSkippedKeys = resolvedLocally ? skippedKeys : settledAnswersFromDb?.skippedKeys;
      const winningAnsweredBy = resolvedLocally ? undefined : settledAnswersFromDb?.answeredBy;
      const winningImages = resolvedLocally
        ? (materializedAttachments?.length
            ? buildUserMessageAttachmentPayload(materializedAttachments).imageAttachments
            : undefined)
        : settledAnswersFromDb?.images;
      const replySummary = winningAnswers ? formatAskUserReply(winningAnswers) : '';
      setState(sessionId, (s) => ({
        ...s,
        ...removePendingQuestion(s, requestId, true),
        ...(winningAnswers
          ? {
              messages: s.messages.map((m) =>
                m.role === 'ask_user' && m.askUserRequestId === requestId && m.askUserStatus !== 'answered'
                  ? {
                      ...m,
                      askUserStatus: 'answered' as const,
                      askUserReply: replySummary,
                      askUserAnswers: winningAnswers,
                      ...(winningSkippedKeys?.length ? { askUserSkippedKeys: winningSkippedKeys } : {}),
                      ...(winningAnsweredBy ? { askUserAnsweredBy: winningAnsweredBy } : {}),
                      ...(winningImages?.length ? { askUserImages: winningImages } : {}),
                    }
                  : m,
              ),
            }
          : {}),
      }));
      syncAskUserDraftAttachmentUrls();
      return resolvedLocally ? 'accepted' : 'ended';
    }
    if (!text && !materializedAttachments?.length) { clear(); return 'ended'; }
    const session = await getSessionFor(sessionId);
    const answerText = formatAsyncQuestionSupplement(protectedQuestion.pending.questions, answers, { hasAttachments });
    const digestSource = materializedAttachments?.length
      ? `${answerText}\0${JSON.stringify(materializedAttachments.map((file) => [file.url ?? '', file.path, file.name, file.size, file.mimeType, file.annotated === true]))}`
      : answerText;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestSource));
    const answerId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (!current()) return unconfirmedOutcome();
    const queued = buildQueuedMessage(sessionId,
      formatAsyncQuestionReplyDisplay(protectedQuestion.pending.questions, answers, { hasAttachments }), session.model, session.effort,
      session.permissionMode, session.workingDir ?? '', materializedAttachments, undefined, { planMode: false },
      { clientId: `question-reply:${requestId}:${answerId}`, createdAt: new Date().toISOString() });
    queued.text = text;
    queued.createOpts = { ...queued.createOpts, planMode: false,
      agentKind: dbAgentKindToMakerKind(session.agentKind, state.agentKind),
      ...(session.sdkSessionId ? { resumeSessionId: session.sdkSessionId } : {}),
      ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
    };
    const operation = beginInputProjectionOperation(sessionId, origin);
    if (state.agentStatus.isRunning && !state.turnStoppedByUser) {
      const steered = await withSteerImageNames(sessionId, queued.chatMessage, () =>
        operation.api.input.steer(sessionId, queued, {
          touchUserSend: true, ...getRemoteInputClearBoundaryOpts(sessionId),
        }));
      if (steered === true) {
        if (current()) clear();
        return 'accepted';
      }
      if (steered !== false) throw new Error('Supplement receipt unavailable');
    }
    if (!current()) return unconfirmedOutcome();
    let projection = await operation.api.input.enqueue(sessionId, queued, {
      sendAtMs: Date.now(), ...getRemoteInputClearBoundaryOpts(sessionId),
    });
    if (!current()) return 'accepted';
    if (projection.queuePaused && (state.turnStoppedByUser || state.queuePaused)
        && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
      projection = await operation.api.input.resume(sessionId, { ...getRemoteInputClearBoundaryOpts(sessionId), resumeExecution: false });
    }
    if (!current()) return 'accepted';
    applyInputProjectionOperationResponse(sessionId, operation, projection);
    clear();
    return 'accepted';
  } catch (error) {
    if (current()) {
      log.warn('Async question supplement was not confirmed', {
        stage: 'submit', code: extractIpcError(error)?.code ?? 'SUPPLEMENT_UNCONFIRMED',
      });
      if (silent) return 'unconfirmed';
      if (isModelImageInputUnsupportedError(error)) {
        toast.error(i18n.t('ipcError.MODEL_IMAGE_INPUT_UNSUPPORTED'));
      } else {
        toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
      }
    }
    return unconfirmedOutcome();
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
      if (sessions.get(sessionId)?.pluginSetupCommandInFlight !== command) return;
      toast.warning(i18n.t('newChat.pluginSetup.error.ACTION_FAILED'));
      setState(sessionId, (s) =>
        s.pluginSetupCommandInFlight === command ? { ...s, pluginSetupCommandInFlight: null } : s,
      );
    });
}

function respondToPermission(
  sessionId: string,
  result: CCAgentPermissionResult,
  target?: string | { requestId: string; queued?: boolean; onOutcome?: (outcome: InteractionOutcome) => void },
): void {
  if (!sessionId) return;
  const state = sessions.get(sessionId);
  if (!state) return;
  const appRequestId = typeof target === 'string' ? target : undefined;
  const report = typeof target === 'object' ? target.onOutcome : undefined;
  const permission = appRequestId !== undefined
    ? state.pendingAppPermissions?.find(p => p.requestId === appRequestId)
    : typeof target === 'object'
      ? (target.queued ? allPendingPermissions(state) : [state.pendingPermission])
        .find(p => p?.requestId === target.requestId)
      : state.pendingPermission;
  if (!permission || permission.submitting) {
    report?.(permission ? 'unconfirmed' : 'ended');
    return;
  }
  const { requestId } = permission;
  const update = (patch: Partial<PendingPermission> | null) => setState(sessionId, s => {
    const updateCard = <T extends PendingPermission>(card: T) =>
      card.requestId !== requestId ? [card] : patch ? [{ ...card, ...patch }] : [];
    if (appRequestId !== undefined) return { ...s, pendingAppPermissions: s.pendingAppPermissions?.flatMap(updateCard) };
    return { ...s, ...permissionCards(allPendingPermissions(s).flatMap(updateCard)) };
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
  const hasCurrentCard = () => {
    const current = sessions.get(sessionId);
    if (!isCurrent() || !current) return false;
    const cards = appRequestId !== undefined ? current.pendingAppPermissions : allPendingPermissions(current);
    return cards?.some(p => p.requestId === requestId);
  };
  bumpInteractionReconcileEpoch(sessionId);

  update({ submitting: true, submissionFailed: false });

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
    let interactionOutcome: InteractionOutcome = 'unconfirmed';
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
      if (receipt?.accepted === true) interactionOutcome = 'accepted';
      if (receipt?.accepted === false) interactionOutcome = 'ended';
      if (!hasCurrentCard()) return;
      if (receipt?.accepted === true) {
        bumpInteractionReconcileEpoch(sessionId);
        update(null);
        return;
      }
      if (receipt?.accepted === false) {
        bumpInteractionReconcileEpoch(sessionId);
        update(null);
        if (!report) toast.warning(i18n.t('newChat.permissionPrompt.requestEnded'));
        return;
      }
      throw new Error('Missing permission receipt');
    } catch (err) {
      if (!hasCurrentCard()) {
        if (isCurrent()) interactionOutcome = 'ended';
        return;
      }
      log.warn('Permission decision receipt unavailable', err);
      if (!report) toast.warning(i18n.t('newChat.permissionPrompt.submissionFailed'));
      let reconciled = false;
      try {
        reconciled = (await withReceiptTimeout(
          () => reconcilePendingInteractionsDetailed(sessionId, isCurrent),
        )).applied;
      } catch {
      }
      if (!hasCurrentCard()) {
        if (isCurrent()) interactionOutcome = 'ended';
        return;
      }
      if (reconciled) interactionOutcome = 'retry';
      update({ submitting: false, submissionFailed: true });
    } finally {
      report?.(interactionOutcome);
    }
  })();
}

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

function setPlanReviewAnnotations(sessionId: string, requestId: string, annotations: PlanAnnotation[]): void {
  setState(sessionId, (s) => s.pendingPlanReview?.requestId === requestId
    ? { ...s, pendingPlanReview: { ...s.pendingPlanReview, annotations } } : s);
}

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

async function setFastMode(
  sessionId: string,
  enabled: boolean | 'ultrafast',
  sourceRemoteDeviceId?: string,
): Promise<void> {
  if (!sessionId) return;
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
  const previous = getOrCreateState(sessionId).planModeEnabled;
  setState(sessionId, (s) =>
    s.planModeEnabled === enabled
      ? s
      : { ...s, planModeEnabled: enabled, planModeRev: s.planModeRev + 1 },
  );
  try {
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

import {
  CONTINUE_AFTER_ERROR_PROMPT,
  syntheticTriggerKind,
  UI_ACTION_TRIGGER_PREFIX,
} from '../../shared/interruptedTurn.js';
import { isContinuationMessage, parseInputHandoffEndRecord } from '@cindy/maker-shared/synthetic-trigger';
export { UI_ACTION_TRIGGER_PREFIX };

function sendUiTriggerCore(sessionId: string, prompt: string): Promise<boolean> {
  if (isRecoveryStopped(sessionId)) return Promise.resolve(false);
  _disposedLiveErrorIntents.delete(sessionId);
  const localEnqueue = trackLocalEnqueue(sessionId, '');
  const state = getOrCreateState(sessionId);
  const remoteDeviceId = getStickySessionDeviceId(sessionId);
  const triggerApi = remoteDeviceId ? makerApiForDevice(remoteDeviceId) : makerApiFor(sessionId);
  const continuedErrorTailClientId = syntheticTriggerKind(prompt) === 'continue'
    ? findErrorTailMessage(state.messages, state.disposedErrorPersistId)?.clientId
    : null;
  return getSessionFor(sessionId)
    .catch((err) => {
      log.warn('sendUiTrigger: fetch session for createOpts failed', err);
      return null;
    })
    .then((session) => {
      if (localEnqueue.stopOnArrival) return false;
      if (!session?.workingDir) {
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
              if (localEnqueue.stopOnArrival) requestSessionStop(sessionId, localEnqueue.stopOnArrival);
            });
        if (syntheticTriggerKind(prompt) !== 'continue') return sendDirect().then(() => true);
        return sendDirect(true).then(() => {
          if (continuedErrorTailClientId) {
            dismissErrorTailMessage(sessionId, continuedErrorTailClientId);
          }
          return true;
        });
      }
      const queued = buildQueuedMessage(
        sessionId,
        prompt,
        session.model,
        session.effort,
        session.permissionMode,
        session.workingDir,
        undefined,
        undefined,
        { planMode: false },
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
        ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      };
      localEnqueue.clientId = queued.clientId;
      markLocalSentUserMessage(sessionId, queued.clientId);
      if (!sessions.get(sessionId)?.agentStatus.isRunning) markSessionStarting(sessionId, queued.clientId);
      const operation = beginInputProjectionOperation(sessionId, remoteDeviceId);
      return operation.api.input
        .enqueue(sessionId, queued, { sendAtMs: Date.now() })
        .then((projection) => {
          applyInputProjectionOperationResponse(sessionId, operation, projection);
          if (localEnqueue.stopOnArrival && isDataOwnerGenerationCurrent(operation.dataOwner)) {
            stopArrivedSend(sessionId, queued.clientId, localEnqueue.stopOnArrival);
          }
          return true;
        }, (err) => {
          if (getStartingInputClientId(sessionId) === queued.clientId) clearSessionStarting(sessionId);
          throw err;
        });
    })
    .catch((err) => {
      log.warn('sendUiTrigger failed', err);
      throw err instanceof Error ? err : new Error(String(err));
    })
    .finally(() => settleLocalEnqueue(sessionId, localEnqueue));
}

function sendUiTriggerSent(sessionId: string, prompt: string): Promise<boolean> {
  if (!sessionId) return Promise.reject(new Error('sendUiTrigger: empty sessionId'));
  return withAgentSendDispatch(
    sessionId,
    () => Promise.reject(new Error('Agent switch is still in progress')),
    () => sendUiTriggerCore(sessionId, prompt),
  );
}

function sendUiTrigger(sessionId: string, prompt: string): Promise<void> {
  return sendUiTriggerSent(sessionId, prompt).then(() => undefined);
}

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
      ...(s.agentSwitchIntent === null ? {} : { agentSwitchIntentRev: s.agentSwitchIntentRev + 1 }),
    };
  });
}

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

function clearAgentSwitchIntent(sessionId: string): void {
  mirrorAgentSwitchIntent(sessionId, null);
}

function getAgentSwitchIntent(sessionId: string): AgentSwitchIntentRecord | null {
  return sessions.get(sessionId)?.agentSwitchIntent ?? null;
}

function getAgentSwitchIntentRev(sessionId: string): number {
  return sessions.get(sessionId)?.agentSwitchIntentRev ?? 0;
}

const intentPushListeners = new Set<(id: string) => void>();

function onAgentSwitchIntentPush(sessionId: string, invalidate: () => void): () => void {
  const listener = (id: string) => {
    if (id === sessionId) invalidate();
  };
  intentPushListeners.add(listener);
  return () => { intentPushListeners.delete(listener); };
}

function normalizeAgentSwitchIntent(value: unknown): AgentSwitchIntentRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    item.targetAgentKind !== 'claude-code'
    && item.targetAgentKind !== 'codex'
    && item.targetAgentKind !== 'pi'
    && item.targetAgentKind !== 'acp'
  ) return null;
  if (typeof item.model !== 'string' || item.model.length === 0) return null;
  if (item.targetAgentKind === 'acp'
    && !pluginEngineKeyFromProviderId(typeof item.providerId === 'string' ? item.providerId : null)) return null;
  if (item.providerId != null && typeof item.providerId !== 'string') return null;
  if (item.effort !== undefined && typeof item.effort !== 'string') return null;
  if (item.fastMode !== undefined && (typeof item.fastMode !== 'boolean' && item.fastMode !== 'ultrafast')) return null;
  const agentDeviceId =
    item.agentDeviceId === null || (typeof item.agentDeviceId === 'string' && item.agentDeviceId.length > 0)
      ? item.agentDeviceId
      : undefined;
  return {
    target: item.targetAgentKind,
    ...(typeof item.withdrawalToken === 'string' ? { withdrawalToken: item.withdrawalToken } : {}),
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
    a.preparationError === b.preparationError &&
    a.withdrawalToken === b.withdrawalToken
  );
}

function mirrorAgentSwitchIntent(sessionId: string, value: unknown, options?: { invalidatePendingRead: true }): void {
  if (!sessionId) return;
  const next = normalizeAgentSwitchIntent(value);
  const current = getAgentSwitchIntent(sessionId);
  const unchanged = agentSwitchIntentEquals(current, next);
  const supersedesRead = options?.invalidatePendingRead && (next !== null || value === null);
  if (unchanged && !supersedesRead) return;
  setState(sessionId, (s) => ({
    ...s,
    agentSwitchIntent: unchanged ? current : next,
    agentSwitchIntentRev: s.agentSwitchIntentRev + 1,
  }));
}

function setSessionRuntime(
  sessionId: string,
  opts: {
    agentKind?: 'claude-code' | 'codex' | 'pi';
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    remoteHostId?: string | null;
    sessionProviderId?: string | null;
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
  if (patch.agentSwitchIntentCanceled === true || 'agentSwitchIntent' in patch) {
    const intent = patch.agentSwitchIntentCanceled === true ? null : patch.agentSwitchIntent;
    if (intent === null || normalizeAgentSwitchIntent(intent)) {
      for (const listener of intentPushListeners) listener(sessionId);
      mirrorAgentSwitchIntent(sessionId, intent);
    }
  }
  const pluginEngineFlip = isPluginEngineKind(patch.agentKind);
  if (patch.agentKind === 'cc' || patch.agentKind === 'codex' || patch.agentKind === 'pi' || pluginEngineFlip) {
    const nextKind = dbAgentKindToMakerKind(patch.agentKind as string);
    const intentTarget = nextKind;
    setState(sessionId, (s) => {
      const intentApplied = !('runtimeEffective' in patch) &&
        !('agentSwitchIntent' in patch) && s.agentSwitchIntent?.target === intentTarget;
      if (s.agentKind === nextKind && !intentApplied) return s;
      return {
        ...s,
        agentKind: nextKind,
        sdkSessionId: null,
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
  if (typeof patch.planModeEnabled === 'boolean') {
    const next = patch.planModeEnabled;
    setState(sessionId, (s) =>
      s.planModeEnabled === next
        ? s
        : { ...s, planModeEnabled: next, planModeRev: s.planModeRev + 1 },
    );
  }
}

export interface MakerChatMemoryStats {
  sessions: number;
  activeSessions: number;
  historyViews: number;
  historyItems: number;
  messages: number;
  messageChars: number;
}

export function countHistoryViewSnapshotItems<
  T extends import('@cindy/maker-shared/message-window').HistoryMessageSource,
>(
  snapshot: import('@cindy/maker-shared/message-window').HistoryViewSnapshot<T>,
): number {
  let count = 0;
  const displayed = displayedHistorySnapshot(snapshot);
  for (const leaf of historyViewLeaves(historyLoadedItems(displayed))) {
    count += leaf.type === 'messages' ? leaf.messages.length : 1;
  }
  for (const detail of displayed.details.values()) {
    count += detail.messages.length;
  }
  return count;
}

function getMemoryStats(): MakerChatMemoryStats {
  let messages = 0;
  let messageChars = 0;
  for (const state of sessions.values()) {
    messages += state.messages.length;
    for (const message of state.messages) {
      messageChars += _messageCharacters(message);
    }
  }
  let historyViews = 0;
  let historyItems = 0;
  for (const entry of remoteHistoryViews.values()) {
    const view = entry.view;
    if (!view) continue;
    historyViews += 1;
    historyItems += countHistoryViewSnapshotItems(view.getSnapshot());
  }
  return {
    sessions: sessions.size,
    activeSessions: _activeViewSessions.size,
    historyViews,
    historyItems,
    messages,
    messageChars,
  };
}

export const makerChatStore = {
  isInitialHistoryLoading: (sessionId: string) => _historyFetchInFlight.has(sessionId),
  getMemoryStats,
  initGlobalListeners,
  subscribe,
  subscribeToMessageRemovals,
  subscribeLight,
  subscribePendingInteractions,
  peekPendingInteractions,
  peekQuestionDraft,
  subscribeShellLight,
  subscribeLiveTelemetry,
  getSnapshot,
  hasClearedHistory: (sessionId: string) => rendererClearBoundaryBySession.has(sessionId),
  acknowledgeSharedTaskRecovery(sessionId: string, episode: string) {
    setState(sessionId, state => ({ ...state, sharedTaskRecoveryAcknowledged: episode }));
  },
  getLightSnapshot,
  getShellLightSnapshot,
  getLiveTelemetrySnapshot,
  hasPausedQueue,
  hasQueuedInput,
  hasPendingIssueConfirm: (sessionId: string): boolean =>
    sessions.get(sessionId)?.pendingIssueConfirm != null,
  getPendingIssueConfirmSessionIds,
  subscribePendingIssueConfirmSessionIds,
  hasRunningWakeTask: (sessionId: string): boolean => {
    const state = sessions.get(sessionId);
    if (!state) return false;
    return hasRunningWakeTask(state);
  },
  hasBackgroundAgentWork: (sessionId: string): boolean => {
    const state = sessions.get(sessionId);
    if (!state) return false;
    return hasBackgroundAgentWork(sessionId, state);
  },
  mirrorSessionFields,
  subscribeAll,
  getRunningSnapshot,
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
  getPromptRecommendationRunStartedAt,
  getPromptRecommendationCompletionStatus,
  hasGithubStarBlockingWork,
  ensureInitialMessages,
  prefetchRemoteHistories,
  clearRemoteHistoryPrefetchDeviceCapability,
  clearRemoteHistoryPrefetchDevice,
  reloadMessages,
  removeMessagesByClientIds,
  removeMessageByClientId,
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
  isLocalSentUserMessage,
  beginRemoteOptimisticComposerTransition,
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  resumeRemoteOptimisticSends,
  rehydratePersistedRemoteOptimisticSend,
  autoNameSession: scheduleAutoName,
  compactSession,
  steerMessage,
  steerQueuedMessage,
  resendBlockedMessage,
  sendUiTrigger,
  beginRecoveryWindow,
  stopSession,
  popQueueTail,
  setQueueExpanded,
  resumeQueue,
  mergeQueueItems,
  setQueueHold,
  moveQueueItem,
  setQueueInteractionLock,
  setQueueEditLock,
  removeFromQueue,
  mutateUnsentInput,
  updateQueueItem,
  updateQueueItemContent,
  clearSession,
  clearError,
  cancelUsageLimitWait,
  disposeLiveErrorPersist,
  retryLastError,
  continueAfterSilentStop,
  dismissErrorTailMessage,
  closeSessionQuery,
  purgeSession: (sessionId: string) => _purgeSession(sessionId),
  releaseRemoteArchivedTombstone,
  setSessionRuntime,
  noteAgentSwitched,
  noteAgentSwitchIntent,
  clearAgentSwitchIntent,
  getAgentSwitchIntent,
  getAgentSwitchIntentRev,
  onAgentSwitchIntentPush,
  mirrorAgentSwitchIntent,
  setContextWindow,
  enterView,
  leaveView,
  pinVisibleSurfaceSession,
  insertSystemCard,
  forgetWindowSystemCard,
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
  setPlanReviewAnnotations,
  updatePendingPlanReviewContent,
  setFastMode,
  resetFastMode,
  setPlanMode,
  setPlanViewerState,
  setAskUserViewerState,
  setPluginSetupViewerState,
  setAskUserDraft,
  selectAskUserQuestion,
  setTitleUpdateCallback,
  syncActiveTurnsFromMain,
  reconcileHostConnection,
  captureRunningClaudeTaskIds: (sessionId: string): ReadonlySet<string> => {
    const tasks = sessions.get(sessionId)?.taskUpdates;
    const out = new Set<string>();
    backgroundTaskReadBoundaries.set(out, {
      boundary: appliedClearBoundary(sessionId),
      owner: getDataOwnerGeneration(),
      epoch: backgroundTaskReconcileEpoch.get(sessionId) ?? 0,
      finishSequence: clearedTaskFinishSequence,
    });
    if (!tasks) return out;
    for (const task of tasks.values()) {
      if (task.status === 'running' && task.provider === 'claude-code') out.add(task.taskId);
    }
    return out;
  },
  capturePendingWakeBridge: (sessionId: string): { count: number; gen: number } => {
    const s = sessions.get(sessionId);
    return { count: s?.pendingTaskWake ?? 0, gen: s?.pendingTaskWakeGen ?? 0 };
  },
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
    const read = candidates && backgroundTaskReadBoundaries.get(candidates);
    if (read && !isDataOwnerGenerationCurrent(read.owner)) return;
    const clear = currentLocalHistoryClear(sessionId);
    if (read && clear && !clear.pending && read.boundary !== clear.boundary) {
      if (read.epoch !== (backgroundTaskReconcileEpoch.get(sessionId) ?? 0)) return;
      const known = sessions.get(sessionId)?.taskUpdates;
      if (clear.taskSnapshot !== 'read' && _activeViewSessions.has(sessionId) &&
          (candidates?.size || tasks.some(task =>
            task?.taskId && !known?.has(task.taskId) && !(task.toolUseId && known?.has(task.toolUseId)),
          ))) {
        clear.taskSnapshot = 'queued';
        if (!backgroundTaskReconcileTimers.has(sessionId)) scheduleBackgroundTaskReconcile(sessionId, true);
      }
      if (opts?.reconcileWakeBridge) scheduleBackgroundTaskReconcile(sessionId);
      return;
    }
    if (read && clear && !clear.pending) clear.taskSnapshot = 'read';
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
        if (read && [t.taskId, t.toolUseId].some((key) =>
          key && (clear?.finishedTaskKeys?.get(key) ?? 0) > read.finishSequence)) continue;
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
          scheduleBackgroundTaskReconcile(sessionId);
        }
      }
      return next;
    });
  },
  __teardownGlobalListeners,
  __hasSessionForTest: (sessionId: string): boolean => sessions.has(sessionId),
  __resetRemoteTerminalTombstonesForTest: (): void => {
    remoteTerminalSessionTombstones.clear();
  },
  __autoNameUnnamedSessionForTest: maybeAutoNameUnnamedSession,
  __resetAutoNameStateForTest: (): void => {
    autoNameSettled.clear();
    autoNameAttempts.clear();
  },
  __applyStreamEventForTest: (sessionId: string, event: CCAgentStreamEvent): void => {
    supersedeInputProjectionOnTerminalEvent(sessionId, event);
    setState(sessionId, (s) => handleStreamEvent(s, event));
    scheduleWakeBridgeReconciliation(sessionId);
  },
  __applyInputHandoffRequestForTest: applyInputHandoffInteractionRequest,
  __applyStatusUpdateForTest: (sessionId: string, update: CCAgentStatusUpdate): void => {
    if (!isTurnContinuationBoundaryEvent(update) && !update.skipTurnReset && !update.isRunning) {
      supersedeInputProjectionRequests(sessionId, { supersedeOperations: true });
    }
    setState(sessionId, (s) => handleStatusUpdate(s, update));
    scheduleWakeBridgeReconciliation(sessionId);
  },
  __applyBackgroundStatusForTest: (sessionId: string, data: Record<string, unknown>): void => {
    setState(sessionId, (s) => applyBackgroundStatus(s, data));
  },
  __applyInputProjectionForTest: (projection: AgentInputProjection): void => {
    applyInputProjection(projection);
  },
  __hydratePersistedMessageForTest: hydratePersistedMessage,
  __mapServerMessagesForTest: mapServerMessages,
  __isNonAnchorHistoryRowForTest: isNonAnchorHistoryRow,
  __mergeMessagesForTest: mergeMessages,
  __serverMessagePageHasMoreForTest: serverMessagePageHasMore,
  __shouldStopRemoteReconciliationAtOverlapForTest: shouldStopRemoteReconciliationAtOverlap,
  __getRemoteReconciliationOverlapDecisionForTest: getRemoteReconciliationOverlapDecision,
  __oldestMessageRowForTest: oldestMessageRow,
  reconcileOpenSessionOrigins,
  reconcileRemoteMessages,
  refreshRemoteQueue(sessionId: string, deviceId: string): void {
    void requestInputProjection(sessionId, deviceId, { queueRefreshOnly: true }).catch(() => undefined);
  },
  getLastInboundEventAt,
  finalizeStuckRemoteTurn,
  reconcilePendingInteractions,
  refreshPendingInteractions,
  __activeViewTest: {
    getActiveSessionIds: () => [..._activeViewSessions.keys()],
    getLastViewedAt: (sessionId: string) => _lastViewedAt.get(sessionId),
    setStreamingForTest: (sessionId: string, isStreaming: boolean) => {
      setState(sessionId, (s) => ({ ...s, isStreaming }));
    },
    setSoftEvictionBudget: (budget: { messages: number; characters: number } | null) => {
      softEvictionBudget = budget ?? SOFT_EVICTION_DEFAULT_BUDGET;
    },
  },
};

type RemoteRowsOrder = 'newest-first' | 'oldest-first';

const AUTO_RESUME_CARD_TYPES = new Set(['auto-resume', 'auto-resume-pending']);

function isSubstantiveChatRow(message: ChatMessage): boolean {
  if (message.systemCardType && !AUTO_RESUME_CARD_TYPES.has(message.systemCardType)) return true;
  if (message.isSyntheticTrigger === true) return false;
  if (message.role === 'thinking') return false;
  return typeof message.content === 'string'
    ? hasUserVisibleText(message.content)
    : message.content != null;
}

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
    if (sawCardSinceContent && isSubstantiveChatRow(message)) sawCardSinceContent = false;
  }
  return changed && out ? out : messages;
}

function markMergedArrayMeta(messages: ChatMessage[]): ChatMessage[] {
  let hasCodexReconnectCard = false;
  let hasAutoResumeCard = false;
  let lastStreamingIndex = -1;
  let lastStreamingClientId: string | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID) hasCodexReconnectCard = true;
    if (isAutoResumeSystemCard(m)) hasAutoResumeCard = true;
    if (m.isStreaming === true) {
      lastStreamingIndex = i;
      lastStreamingClientId = m.clientId;
    }
  }
  setMessageArrayMeta(messages, {
    hasCodexReconnectCard,
    hasAutoResumeCard,
    sortedUnique: true,
    lastStreamingIndex,
    lastStreamingClientId,
  });
  return messages;
}

function mergeMessages(
  serverMsgs: ChatMessage[],
  existing: ChatMessage[],
  options: HydratePersistedMessageOptions & {
    addOnly?: boolean;
    addOnlyExcept?: ReadonlySet<string>;
  } = {},
  rowsOrder: RemoteRowsOrder = 'oldest-first',
): ChatMessage[] {
  if (serverMsgs.length === 1 && existing.length > 0) {
    const existingMeta = messageArrayMetaCache.get(existing);
    const incoming = serverMsgs[0];
    if (
      existingMeta?.sortedUnique &&
      !existingMeta.hasAutoResumeCard &&
      !isAutoResumeSystemCard(incoming)
    ) {
      let existingIdx = -1;
      for (let i = existing.length - 1; i >= 0; i--) {
        if (existing[i].clientId === incoming.clientId) {
          existingIdx = i;
          break;
        }
      }
      if (existingIdx < 0) {
        if (compareMessageTimeline(existing[existing.length - 1], incoming) <= 0) {
          const next = [...existing, incoming];
          setMessageArrayMeta(next, {
            hasCodexReconnectCard:
              existingMeta.hasCodexReconnectCard ||
              incoming.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
            hasAutoResumeCard: false,
            sortedUnique: true,
            lastStreamingIndex:
              incoming.isStreaming === true ? next.length - 1 : existingMeta.lastStreamingIndex,
            lastStreamingClientId:
              incoming.isStreaming === true
                ? incoming.clientId
                : existingMeta.lastStreamingClientId,
          });
          return next;
        }
      } else {
        if (options.addOnly === true && options.addOnlyExcept?.has(incoming.clientId) !== true) {
          return existing;
        }
        const prev = existing[existingIdx];
        const hydrated = hydratePersistedMessage(prev, incoming, options);
        if (hydrated === prev) return existing;
        const orderPreserved =
          !isAutoResumeSystemCard(hydrated) &&
          (existingIdx === 0 || compareMessageTimeline(existing[existingIdx - 1], hydrated) <= 0) &&
          (existingIdx === existing.length - 1 ||
            compareMessageTimeline(hydrated, existing[existingIdx + 1]) <= 0);
        if (orderPreserved) {
          const next = existing.slice();
          next[existingIdx] = hydrated;
          setMessageArrayMeta(next, {
            hasCodexReconnectCard:
              existingMeta.hasCodexReconnectCard ||
              hydrated.clientId === CODEX_RECONNECT_PENDING_CLIENT_ID,
            hasAutoResumeCard: false,
            sortedUnique: true,
            lastStreamingIndex:
              hydrated.isStreaming === true
                ? existingIdx
                : existingMeta.lastStreamingIndex === existingIdx
                  ? -1
                  : existingMeta.lastStreamingIndex,
            lastStreamingClientId:
              hydrated.isStreaming === true
                ? hydrated.clientId
                : existingMeta.lastStreamingIndex === existingIdx
                  ? undefined
                  : existingMeta.lastStreamingClientId,
          });
          return next;
        }
      }
    }
  }
  const serverOrder = new Map(serverMsgs.map((message, index) => [message.clientId, index]));
  const serverByClientId = new Map(serverMsgs.map((message) => [message.clientId, message]));
  if (existing.length === 0) {
    return markMergedArrayMeta(
      collapseConsecutiveAutoResumeRows(
        sortMessagesChronologically([...serverByClientId.values()], serverOrder, rowsOrder),
      ),
    );
  }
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
  return markMergedArrayMeta(
    !changed && sameOrder ? existing : collapseConsecutiveAutoResumeRows(sorted),
  );
}

function mergeAuthoritativeRemoteWindow(
  serverMsgs: ChatMessage[],
  lateArrivals: ChatMessage[],
  rowsOrder: RemoteRowsOrder,
): ChatMessage[] {
  if (serverMsgs.length === 0) return lateArrivals;
  return mergeMessages(serverMsgs, lateArrivals, { addOnly: true }, rowsOrder);
}

function sortMessagesChronologically(
  messages: ChatMessage[],
  serverOrder: Map<string, number> = new Map(),
  rowsOrder: RemoteRowsOrder = 'oldest-first',
): ChatMessage[] {
  const keyed = messages.map((message, index) => ({
    message,
    index,
    time: messageTime(message.createdAt),
    rowid: messageRowid(message),
    order: serverOrder.get(message.clientId),
  }));
  keyed.sort((a, b) => {
    const timeDiff = a.time - b.time;
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
    const rowidDiff = a.rowid - b.rowid;
    if (!Number.isNaN(rowidDiff) && rowidDiff !== 0) return rowidDiff;
    if (a.order !== undefined && b.order !== undefined && a.order !== b.order) {
      return rowsOrder === 'oldest-first' ? a.order - b.order : b.order - a.order;
    }
    return a.index - b.index;
  });
  return keyed.map((item) => item.message);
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

function thinkingSafeTimelineRow(
  message: ChatMessage,
): { createdAt?: string; rowid?: number } | null {
  if (message.role !== 'thinking') return message;
  if (typeof message.thinkingFinishedAtMs !== 'number') return null;
  if (!Number.isFinite(message.thinkingFinishedAtMs)) return null;
  return { createdAt: message.createdAt, rowid: message.rowid };
}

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
  let best = rows[0];
  let bestTime = messageTime(best.createdAt);
  let bestRowid = messageRowid(best);
  let bestIndex = 0;
  for (let i = 1; i < rows.length; i++) {
    const candidate = rows[i];
    const time = messageTime(candidate.createdAt);
    const rowid = messageRowid(candidate);
    let cmp = 0;
    const timeDiff = time - bestTime;
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      cmp = timeDiff;
    } else {
      const rowidDiff = rowid - bestRowid;
      if (!Number.isNaN(rowidDiff) && rowidDiff !== 0) {
        cmp = rowidDiff;
      } else {
        cmp = rowsOrder === 'oldest-first' ? i - bestIndex : bestIndex - i;
      }
    }
    if (cmp < 0) {
      best = candidate;
      bestTime = time;
      bestRowid = rowid;
      bestIndex = i;
    }
  }
  return best;
}

function oldestChatMessage(rows: ChatMessage[]): ChatMessage | null {
  let best: ChatMessage | null = null;
  let bestTime = Number.POSITIVE_INFINITY;
  let bestRowid = Number.NaN;
  for (let i = 0; i < rows.length; i++) {
    const candidate = rows[i];
    const time = messageTime(candidate.createdAt);
    if (!Number.isFinite(time)) continue;
    const rowid = messageRowid(candidate);
    if (best === null) {
      best = candidate;
      bestTime = time;
      bestRowid = rowid;
      continue;
    }
    const timeDiff = time - bestTime;
    if (timeDiff < 0 || (timeDiff === 0 && !Number.isNaN(rowid - bestRowid) && rowid < bestRowid)) {
      best = candidate;
      bestTime = time;
      bestRowid = rowid;
    }
  }
  return best;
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
  const time = Date.parse(value);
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
    const durationMs =
      typeof cm.thinkingDurationMs === 'number' && Number.isFinite(cm.thinkingDurationMs)
        ? Math.max(0, cm.thinkingDurationMs)
        : 0;
    return new Date(persistedMs - durationMs).toISOString();
  }
  return new Date(persistedMs).toISOString();
}

function readInputHandoffEndRecord(m: Message) {
  const c = m.content;
  const text = typeof c === 'string' ? c : c && typeof c === 'object' ? (c as { text?: unknown }).text : undefined;
  return typeof text === 'string' ? parseInputHandoffEndRecord(text) : null;
}

function isSyntheticTriggerRow(m: Message): boolean {
  if (m.role !== 'user') return false;
  if (isAnsweredAsyncQuestionClientId(m.clientId)) return true;
  const c = m.content;
  if (typeof c === 'string') return c.startsWith(UI_ACTION_TRIGGER_PREFIX);
  if (c && typeof c === 'object') {
    const text = (c as { text?: unknown }).text;
    return typeof text === 'string' && text.startsWith(UI_ACTION_TRIGGER_PREFIX);
  }
  return false;
}

function isHiddenThinkingRow(m: Message): boolean {
  if (m.role !== 'thinking' || !m.content || typeof m.content !== 'object') return false;
  const c = m.content as Record<string, unknown>;
  if (c.isRedacted === true) return true;
  const text = typeof c.text === 'string' ? c.text : '';
  if (isLegacyRedactedThinkingPlaceholder(m, text)) return true;
  const durationMs = typeof c.durationMs === 'number' ? c.durationMs : 0;
  return isOmittedThinkingPlaceholder(text, durationMs);
}

function isNonAnchorHistoryRow(m: Message): boolean {
  return (
    m.role === 'tool_result' ||
    isHiddenThinkingRow(m) ||
    isAgentPlanHistoryToolUseRow(m) ||
    isSyntheticTriggerRow(m) ||
    isSubagentInternalHistoryRow(m)
  );
}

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
  const createdAtById = new Map(serverMsgs.map((m) => [m.clientId, m.createdAt]));
  const rowByClientId = new Map(serverMsgs.map((m) => [m.clientId, m]));
  const receiptById = new Map(serverMsgs.map((m) => [m.clientId, m.cacheReceipt]));
  const remoteContentTruncatedById = new Map(
    serverMsgs.map((m) => [m.clientId, m.agentMeta?.remoteContentTruncated === true]),
  );
  const remoteRowsTrimmedById = new Map(
    serverMsgs.map((m) => [m.clientId, m.agentMeta?.remoteRowsTrimmed === true]),
  );
  const filtered = serverMsgs.filter((m) => !isHiddenThinkingRow(m));
  const ordered = filtered.sort(compareMessageTimeline);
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
        ...(toolName === 'Bash' && agentTaskStatus && m.agentMeta?.backgroundBashResult
          ? { backgroundBashResult: m.agentMeta.backgroundBashResult } : {}),
        ...(typeof m.agentMeta?.observedThinking === 'string'
          ? { observedThinking: m.agentMeta.observedThinking } : {}),
        ...(m.agentMeta?.piToolResultUnconfirmed === true ? { piToolResultUnconfirmed: true as const } : {}),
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
        ...(typeof m.agentMeta?.model === 'string' && m.agentMeta.model
          ? { model: m.agentMeta.model }
          : {}),
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
    if (m.role === 'ask_user' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const status = c.status as string | undefined;

      const questions = Array.isArray(c.questions)
        ? (c.questions as AskUserQuestionItem[])
        : undefined;
      const answers =
        c.answers && typeof c.answers === 'object'
          ? (c.answers as Record<string, string>)
          : undefined;
      const skippedKeys = normalizeAskSkippedKeys(c.skippedKeys);
      const answeredBy = normalizeAskQuestionResponder(c.answeredBy);
      const askUserImages = status === 'answered' ? parseAskUserImages(c.images) : undefined;
      const hasLegacyReply = typeof c.reply === 'string' && c.reply.trim().length > 0;
      const hasAnswerOrSkip = Boolean(
        (answers && Object.keys(answers).length > 0) ||
        (skippedKeys && skippedKeys.length > 0) ||
        askUserImages?.length ||
        hasLegacyReply,
      );
      const resolvedStatus = status === 'answered' && hasAnswerOrSkip ? 'answered' : 'expired';

      const displayContent = questions
        ? questions.map((q) => q.question).join(' / ')
        : typeof c.question === 'string'
          ? c.question
          : '';

      const replySummary = answers
        ? formatAskUserReply(answers)
        : typeof c.reply === 'string'
          ? c.reply
          : null;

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
        askUserOptions: c.options as Array<{ label: string; description?: string }> | undefined,
        askUserPageIndicator: typeof c.pageIndicator === 'string' ? c.pageIndicator : undefined,
      };
    }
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
        ...(typeof m.agentMeta?.model === 'string' && m.agentMeta.model
          ? { model: m.agentMeta.model }
          : {}),
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
    if (m.role === 'plan_review' && m.content && typeof m.content === 'object') {
      const c = m.content as Record<string, unknown>;
      const rawStatus = typeof c.status === 'string' ? c.status : undefined;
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
        content: '',
        isStreaming: false,
        planReviewStatus: resolvedStatus,
        planReviewRequestId: typeof c.requestId === 'string' ? c.requestId : undefined,
        planReviewPlan: plan,
        planReviewFilePath: planFilePath,
        planReviewFeedback: feedback,
      };
    }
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
      const modelGroupRecoveryStop = readModelGroupRecoveryStop(c.modelGroupRecoveryStop);
      const toolLoop = parseToolLoopErrorDetails(c.toolLoop);
      const outputLimit = parseOutputLimitDetails(c.outputLimit);
      const acpQuota = readAcpUsageLimitAttribution(c);
      const errorProviderId = reason === 'acp-usage-limit' ? acpQuota.providerId
        : typeof c.providerId === 'string' && c.providerId ? c.providerId : undefined;
      return {
        clientId: m.clientId,
        role: m.role,
        content: message,
        isStreaming: false,
        ...replyToFields,
        ...(reason ? { errorReason: reason } : {}),
        ...(reconnectHandoff ? { reconnectHandoff } : {}),
        ...(modelGroupRecoveryStop ? { modelGroupRecoveryStop } : {}),
        ...(toolLoop ? { toolLoop } : {}),
        ...(outputLimit ? { outputLimit } : {}),
        ...(errorProviderId ? { errorProviderId } : {}),
        ...(acpQuota.usageResetAt !== undefined ? { errorUsageResetAt: acpQuota.usageResetAt } : {}),
        ...(reason === ACP_ACTION_REQUIRED_REASON ? { actionRequired: readAcpActionRequiredDetails(c.actionRequired) } : {}),
        ...(c.diagnosticOnly === true ? { diagnosticOnly: true } : {}),
        ...(c.dismissed === true ? { errorDismissed: true } : {}),
      };
    }
    if (m.role === 'assistant' && m.agentMeta?.modelChange) {
      return {
        clientId: m.clientId, role: 'assistant' as const, content: '', isStreaming: false,
        systemCardType: 'agent-switch' as const, systemCardData: { ...m.agentMeta.modelChange, dispatchModelBoundary: true },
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
          ...(isPluginEngineKind(m.agentKind)
            && (c.reason === 'context-overflow' || c.reason === 'native-session-recovery' || c.reason === 'model-window-switch')
            ? { continuesInNewSession: true } : {}),
          handoff: typeof c.handoff === 'string' ? c.handoff : '',
          ...(c.handoffCoverage === 'complete' || c.handoffCoverage === 'condensed'
            ? { handoffCoverage: c.handoffCoverage } : {}),
        },
      };
    }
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
          ...(typeof c.handoffWorkLedgerCount === 'number' && Number.isSafeInteger(c.handoffWorkLedgerCount)
            && c.handoffWorkLedgerCount > 0 ? { handoffWorkLedgerCount: c.handoffWorkLedgerCount } : {}),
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
    if (m.role === 'user') {
      if (isSyntheticTriggerRow(m)) {
        const syntheticDelivery = m.agentMeta?.delivery;
        const deliveryField =
          syntheticDelivery === 'turn' || syntheticDelivery === 'steer'
            ? { delivery: syntheticDelivery }
            : {};
        const handoffRecord = m.agentMeta?.autoResume === true ? null : readInputHandoffEndRecord(m);
        if (handoffRecord) {
          return {
            clientId: m.clientId,
            role: m.role,
            content: '',
            isStreaming: false,
            isSyntheticTrigger: true,
            isContinuationTrigger: isContinuationMessage(m),
            ...deliveryField,
            systemCardType: 'input-handoff' as const,
            systemCardData: { ...handoffRecord },
          };
        }
        const succeededBackgroundCommandIds = readSucceededBackgroundCommandIds(m.clientId, m.content);
        return {
          clientId: m.clientId,
          role: m.role,
          content: '',
          isStreaming: false,
          isSyntheticTrigger: true,
          isContinuationTrigger: isContinuationMessage(m),
          ...deliveryField,
          ...(succeededBackgroundCommandIds ? { succeededBackgroundCommandIds } : {}),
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
      if (m.agentMeta?.autoResume === true) {
        return {
          clientId: m.clientId,
          role: m.role,
          content: '',
          isStreaming: false,
          isSyntheticTrigger: true,
          systemCardType: 'auto-resume' as const,
          isContinuationTrigger: true,
          systemCardData: {
            ...(m.agentMeta.autoResumeInfo ?? {}),
            ...(m.agentMeta.autoResumeOutcome ? { outcome: m.agentMeta.autoResumeOutcome } : {}),
          },
        };
      }
      const parsed = parseUserContent(codexImportUserContentForDisplay(m.clientId, m.content));
      if (isAsyncQuestionReplyClientId(m.clientId)) parsed.text = asyncQuestionReplyDisplayText(parsed.text);
      const automationOrigin = toMessageAutomationOrigin(m.agentMeta?.origin);
      const delivery = m.agentMeta?.delivery;
      const goalObjective = m.agentMeta?.goalObjective;
      const sourceDevice = readMessageSourceDevice(m.agentMeta);
      const sourcePlugin = readMessageSourcePlugin(m.agentMeta);
      const dispatchRoute = readMessageDispatchRoute(m.agentMeta);
      const hookSource = m.agentMeta?.imSource ?? m.agentMeta?.hookSource
        ?? (sourcePlugin?.relay
          ? createPluginRelayImSource(sourcePlugin.relay, splitPluginMessage(parsed.text, parsed.pastedTextRanges))
          : undefined);
      return {
        sharedAuthorName: sharedTaskAuthorName(m.agentMeta),
        ...(dispatchRoute ? { dispatchRoute } : {}),
        sharedAuthorMemberId: sharedTaskAuthorMemberId(m.agentMeta),
        sharedAuthorAccountId: sharedTaskAuthorAccountId(m.agentMeta),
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
        ...(carriesSilentTurnMark(m.agentMeta) ? { turnSilenced: true } : {}),
        ...(isProblemReport(m.agentMeta?.origin) ? { problemReport: true } : {}),
        ...(mediaValueEstimates(m.agentMeta).length ? { mediaValueEstimates: mediaValueEstimates(m.agentMeta) } : {}),
        ...(sourceDevice && { sourceDevice }),
        ...(sourcePlugin && { sourcePlugin }),
        ...(delivery === 'turn' || delivery === 'steer' ? { delivery } : {}),
        ...(typeof m.agentMeta?.queuedBatchHeadClientId === 'string' ? { queuedBatchHeadClientId: m.agentMeta.queuedBatchHeadClientId } : {}),
        ...(goalObjective ? { goalBadge: goalObjective } : {}),
        ...(hookSource ? { hookSource } : {}),
        ...(typeof m.agentMeta?.parentUuid === 'string' &&
        isSubagentParentToolUseId(m.agentMeta.parentUuid)
          ? { parentToolUseId: m.agentMeta.parentUuid }
          : {}),
      };
    }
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
      m.role === 'assistant' ? normalizeTurnUsageDetails(agentMeta?.turnUsageDetails, agentMeta?.turnCostIsEstimate === true) : undefined;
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
          (legacyTurnCostUsd !== undefined ? legacyUsdMoney(legacyTurnCostUsd, agentMeta?.turnCostIsEstimate === true) : undefined))
        : undefined;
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
      ...(m.role === 'assistant' && typeof m.agentMeta?.samplingAttemptPending !== 'undefined'
        ? { samplingAttemptPending: m.agentMeta.samplingAttemptPending !== false }
        : {}),
      ...(m.role === 'assistant' && m.agentMeta?.explicitDelivery === true ? { explicitDelivery: true } : {}),
      ...(botStarterOptions.length ? { botStarterOptions } : {}),
      ...(m.role === 'assistant' ? { botLearning: m.agentMeta?.botLearning } : {}),
      ...(m.role === 'assistant' ? { memoryReads: m.agentMeta?.memoryReads } : {}),
      ...(m.agentMeta?.botPrivateReply === true ? { botPrivateReply: true } : {}),
      ...(m.role === 'assistant' && typeof m.agentMeta?.replyToClientId === 'string' && m.agentMeta.replyToClientId
        ? { replyToClientId: m.agentMeta.replyToClientId } : {}),
      ...(m.role === 'assistant' && m.agentMeta?.turnCompleted === true
        ? { botTaskResults: readBotTaskResults(m.agentMeta.botTaskResults) } : {}),
      ...(m.role === 'tool_result' && typeof m.toolUseId === 'string' && m.toolUseId.length > 0
        ? { toolUseId: m.toolUseId }
        : {}),
      ...(m.role === 'tool_result' && typeof m.agentMeta?.toolResultIsError === 'boolean'
        ? { toolResultIsError: m.agentMeta.toolResultIsError }
        : {}),
      ...(persistedTurnCompleted !== undefined ? { turnCompleted: persistedTurnCompleted } : {}),
      ...(m.role === 'assistant' && turnUsageDetails ? { turnUsageDetails } : {}),
      ...persistedUserTurnCostPatch,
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
    const row = rowByClientId.get(cm.clientId);
    const serverId = row?.id;
    const rowid = row?.rowid;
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
      !row?.agentKind &&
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
      ...(row?.agentKind ? { persistedAgentKind: row.agentKind } : {}),
      ...(cacheReceipt !== undefined ? { cacheReceipt } : {}),
      ...(remoteContentTruncated ? { remoteContentTruncated: true } : {}),
      ...(remoteRowsTrimmed ? { remoteRowsTrimmed: true } : {}),
    };
  });
}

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
  let hasActualCost = false;
  for (const message of serverMsgs) {
    if (message.role === 'user' && message.agentMeta?.autoResume !== true) {
      hasRealUserBoundary = true;
      costUsd = 0;
      hasEstimatedValue = false;
      hasActualCost = Array.isArray(message.agentMeta?.mediaCosts) && message.agentMeta.mediaCosts.length > 0;
      continue;
    }
    if (message.role !== 'assistant' || !hasRealUserBoundary) continue;
    const meta = message.agentMeta;
    hasActualCost ||= Boolean(meta?.turnCost ?? meta?.turnCostUsd) && meta?.turnCostIsEstimate !== true;
    if (
      typeof meta?.turnCostUsd !== 'number' ||
      !Number.isFinite(meta.turnCostUsd) ||
      meta.turnCostUsd <= 0
    ) {
      continue;
    }
    costUsd += meta.turnCostUsd;
    hasEstimatedValue ||= meta.turnCostIsEstimate === true;
    if (!normalizeRegionalMoney(meta.userTurnCost)) {
      const recorded = typeof meta.userTurnCostUsd === 'number' && meta.userTurnCostUsd > 0;
      const userTurnCostUsd = recorded ? meta.userTurnCostUsd! : costUsd;
      const userTurnCostIsEstimate = recorded ? meta.userTurnCostIsEstimate === true : hasEstimatedValue;
      projected.set(message.clientId, {
        userTurnMoney: legacyUsdMoney(userTurnCostUsd, userTurnCostIsEstimate && !hasActualCost && userTurnCostUsd - costUsd < 1e-9),
        userTurnCostUsd,
        userTurnCostIsEstimate,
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

if (import.meta.hot) {
  import.meta.hot.accept(() => {});
  import.meta.hot.dispose(() => {
    try {
      window.electronAPI?.maker?.__resetMakerFanOuts?.();
    } catch {
    }
    __teardownGlobalListeners();
  });
}
