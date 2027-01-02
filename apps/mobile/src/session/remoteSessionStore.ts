import { timedStallWork } from '@/debug/stallWork';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { mergeTruncatedToolPresentation, readAcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import { modelRetryCounts, readModelRequestRetry } from '@cindy/maker-shared/agent-input-projection';
import { isTeammateTask } from './teammateTaskSource';
import { cacheConfirmedHomeSessionStatus, getHomeDeviceDirectoryScopeKey } from './mobileHomeListCache';
import { isFocusedRecoverySession } from '@/device-link/foregroundRecovery';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { RemoteTaskPages } from './remoteTaskPages';
import { readCachedCompanionHomeTarget, type ResolvedCompanionHomeTarget } from './companionHomeResolution';
import type { RemoteCollectionConnection } from '@/device-link/remoteResourceAvailability';
import { isMobileOverloadError } from './chatErrorExplain';
import type { MobileLinkedTaskStatus } from './companionStartedTasks';
import { applyMobileSessionRebalancePreferencePatch } from './sessionRebalanceCache';
import { receiveTokenSpeedSnapshot, type TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { historyTurnEnded, isHistoryViewUnavailable, nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import {
  answeredAsyncQuestionRequestId,
  isAnsweredAsyncQuestionClientId,
  isAskUserDecisionCancelled,
  normalizeAskSkippedKeys,
} from '@cindy/maker-shared/interaction';
import { createHostTurnTracker, isCompactingWorkingStatus, normalizeTaskTags, reconcileTaskTags } from '@cindy/maker-shared';
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { PausableSubscriptions } from './pausableSubscriptions';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import {
  MAKER_EVENT_BATCH_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  SESSION_SYNC_CHANNEL,
  expandMakerEventBatchPayload,
  type SessionActivityPayload,
} from '@cindy/device-link';
import {
  applyAgentTaskUpdateEvent,
  isSameAgentTaskAlias,
  normalizeAgentTaskUpdate,
  type AgentTaskUpdate,
} from '@cindy/maker-shared/agent-task';
import type { MobileGoalStatusPayload } from '@cindy/maker-shared/device-link-contract';
import { isRemoteTextDelta, readRemoteTextSnapshot, reconcileRemoteText, consumeRemoteSessionSync } from '@cindy/maker-shared/message-window';
import { applyCodexPlanSnapshotOnDone, markCodexPlanTurnFailed, readAcpPlanTerminal } from '@cindy/maker-shared/message-render';
import {
  buildSessionMessagePreviewIndex,
  sessionRowMessagePreview,
  type RemoteSessionLiveActivity,
} from '@cindy/maker-shared/session-list';
import { reconcileLegacySessionErrorDeadline, resolveSessionErrorAttentionDeadline } from '@cindy/maker-shared/session-activity';
import { buildDeviceIdentity, resolveCanonicalDeviceId } from '@cindy/maker-shared/mobile-home';
import {
  isProductTurnCompletionTailEvent,
  isProductTurnDoneEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { EMPTY_INPUT_PROJECTION, normalizeInputProjection } from '@/session/inputProjection';
import { sortPendingInteractions } from '@/session/interactionModel';
import { clearAskUserDraft, clearIssueConfirmDraft, clearAllInteractionDrafts, clearPluginPublishDraft, prunePluginPublishDrafts } from '@/session/interactionDraftStore';
import { applySessionModelPrefPush } from '@/session/sessionModelMemory';
import { applyNewSessionHostModelGroupPush } from '@/session/newSessionHostDefaultsCache';
import {
  createLatestWriteGuard,
  createPendingWriteTracker,
  createSessionWriteQueue,
} from '@/session/swipeRowRegistry';
import {
  cacheSessionMessagesIfCurrent,
  cacheSessionListMessage,
  isLocalSessionMessage,
  captureSessionMessageCacheWriteAuthority,
  getCachedSessionMessages,
  isSessionMessageCacheWriteAuthorityCurrent,
  replaceCachedSessionMessages,
} from '@/session/mobileSessionMessageCache';
import { readComposerDocumentDraftSync, readComposerDraftSync } from '@/session/composerDraftStore';
import { composerDocumentHasContent } from '@/session/composerDocument';
import { getQuotes } from '@/session/chatQuoteStore';
import { companionReplyQuoteScope, getPendingCompanionReplyQuote, setPendingCompanionReplyQuote } from '@/session/companionReplyQuote';
import {
  sessionMessageLifecycle,
  type SessionMessageAuthority,
  type SessionMessageReclaimReason,
  type SessionMessageUnenteredAuthority,
  type SessionMessageWorkLease,
} from '@/session/sessionMessageLifecycle';
import { classifySessionRetention, type SessionRetentionKind } from '@/session/sessionRetention';
import {
  createOfflineInboxSignalHold,
  mergeOfflineInboxSignals,
  projectUncachedOrcaWorkerInboxSignals,
  readTaskInboxSignals,
  readWorkerInboxSignals,
  type OfflineInboxSignalIndex,
  type OfflineInboxSignals,
} from '@/session/offlineInboxSignals';
import {
  createSessionStartingTracker,
  isInputHeldByHost,
  setSessionStartingSink,
  type SessionStartMeta,
} from '@/session/sessionStarting';
import { clearRemoteHistoryViews, findRemoteHistoryView, releaseRetainedHistory, resetRemoteHistoryViews, subscribeRemoteHistoryViewPage } from '@/session/remoteHistoryViews';
import { claimMessageDeletionReadingPosition, observeMessageDeletion, trackMessageDeletion, type MessageDeletionReceipt } from '@/session/messageDeletionReceipt';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { contentToPreview } from '@/utils/contentPreview';
import type { MobileSystemCardType } from '@/session/systemCard';
import type { InputProjection, QueueProjectionSource, PendingInteraction, RemoteMessage, RemoteSession } from '@/session/types';
import { sessionAgentSwitchIntentPatch } from '@/session/sessionAgentSwitch';
import { clampLiveRowCreatedAt, compareCreatedAt, compareMessageOrder, MESSAGE_PAGE_SIZE, messagesAreOrdered, orderMessages, messageFitsOrderedList, tailOrderKeepsListOrdered } from '@/session/messagePaging';
import { normalizeRemoteMoney } from '@/session/remoteMoney';
import { appendWithSettledToolInputs, projectLargeSettledToolInputs } from '@/session/messageToolPayloadProjection';
import { setRemoteSessionStoreSizeSource } from '@/debug/jankMetrics';
import {
  projectSessionWithOfflineInboxIntent,
  type OfflineInboxIntent,
} from '@cindy/maker-shared/offline-inbox-intent';
import {
  createRemoteAttentionSuppression,
  isRemoteActivitySuppressed,
  type OptimisticRemoteAttentionSuppression,
  type RemoteAttentionReadIntent,
} from '@cindy/maker-shared/optimistic-read-state';
import {
  getMobileOfflineInboxIntent,
  subscribeMobileOfflineInboxIntents,
} from '@/session/offlineInboxIntents';

interface DeviceShard {
  deviceId: string;
  deviceName: string;
  sessions: RemoteSession[];
  activeListSubscription?: number;
  pages?: RemoteTaskPages;
  sideChatCountEpochs?: Map<string, number>;
}

export interface RemoteNewMakerWorktreePreference {
  onDemand?: true;
  enabled: boolean;
  revision: number;
}

const EMPTY_NEW_MAKER_WORKTREE_PREFERENCE: RemoteNewMakerWorktreePreference =
  Object.freeze({ enabled: false, revision: 0 });

export type RemoteNewMakerWorktreeBranchPreference = {
  baseRepo: string;
  sourceBranch: string;
  revision: number;
} | null;

export const sessionPendingWrites = createPendingWriteTracker();
let sessionListRemovalPreviews = createPendingWriteTracker();
const EMPTY_INBOX_COMPLETE_PREVIEWS: ReadonlySet<string> = new Set();
let inboxCompletePreviewCounts = new Map<string, number>();
let inboxCompletePreviewIdsSnapshot: ReadonlySet<string> = EMPTY_INBOX_COMPLETE_PREVIEWS;

export const sessionMetaWriteGuard = createLatestWriteGuard();
export const sessionMetaWriteQueue = createSessionWriteQueue();
export const SESSION_CONTROL_WRITES = ['controls'] as const;

export function whenSessionControlsWritten(sessionId: string): Promise<void> {
  return sessionMetaWriteQueue.enqueue(sessionId, SESSION_CONTROL_WRITES, async () => undefined);
}

function noteModelEffortSnapshot(
  incoming: RemoteSession,
  local: RemoteSession,
  pendingFields: readonly string[],
): void {
  if (!pendingFields.includes('model') || pendingFields.includes('effort')) return;
  if (incoming.effort !== local.effort || (incoming.model === local.model && typeof incoming.effort === 'string')) {
    sessionMetaWriteGuard.advanceSnapshotFences(incoming.id, ['modelEffortSnapshot']);
  }
}

export function resolveSessionWriteDevices(
  sessionId: string,
  session: Pick<RemoteSession, 'canonicalDeviceId' | 'deviceLinkDeviceId'> | null | undefined,
  preferredRpcDeviceId?: string | null,
): { rpcDeviceId: string; shardId: string } | null {
  const indexedDeviceId = sessionDeviceIndex.get(sessionId);
  const rpcDeviceId = preferredRpcDeviceId || session?.canonicalDeviceId || session?.deviceLinkDeviceId
    || indexedDeviceId;
  if (!rpcDeviceId) return null;
  return { rpcDeviceId, shardId: session?.deviceLinkDeviceId || indexedDeviceId || rpcDeviceId };
}

export interface RemoteSessionRunStatus {
  isRunning: boolean;
  runtimeTurnRunning?: boolean;
  hasTerminalError?: boolean;
  terminalError?: { clientId: string; message: string } | null;
  reconnectAttempt: RemoteSessionReconnectAttempt | null;
  sideTaskRunning: boolean;
  startedAt: number | null;
  status: string;
  tokenUsage: number;
  outputTokens: number;
  generationDurationMs: number;
  generationActive: boolean;
  generationReliable: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
}

export type RemoteSessionReconnectAttempt = {
  attempt?: number;
  maxAttempts?: number;
  kind?: 'reconnect' | 'overload' | 'rate-limit' | 'retry';
  providerGuidance?: string;
};

interface SessionMessageSyncMarker {
  messageCount: number | null;
  updatedAt: string;
  preview?: string | null;
}

export interface SetLatestMessageWindowOptions {
  deviceId?: string;
  authority?: SessionMessageAuthority;
  moreBeyondWindow?: boolean;
}

export interface SessionMessageWriteOptions {
  listMessage?: boolean;
  authority?: SessionMessageAuthority;
  hostTimeAuthoritative?: boolean;
}

const pendingMessageReplacements = new Set<{
  deviceId: string;
  sessionId: string;
  deleted: Set<string>;
  recreated: Map<string, string>;
}>();

interface LivePlanSnapshot {
  content: Record<string, unknown>;
  persistId?: string;
  toolUseId: string;
}

const EMPTY_SESSION_RUN_STATUS: RemoteSessionRunStatus = Object.freeze({
  isRunning: false,
  reconnectAttempt: null,
  sideTaskRunning: false,
  startedAt: null,
  status: '',
  tokenUsage: 0,
  outputTokens: 0,
  generationDurationMs: 0,
  generationActive: false,
  generationReliable: true,
});

const shards = new Map<string, DeviceShard>();
const deviceSessionListMutationEpochs = new Map<string, number>();
let deviceSessionListMutationEpochFloor = 0;
let nextDeviceSessionListMutationEpoch = 0;
const deviceSessionListMembershipEpochs = new Map<string, number>();
let deviceSessionListMembershipEpochFloor = 0;
let nextDeviceSessionListMembershipEpoch = 0;
let sideChatCountOrderFloor = 0;
let nextSideChatCountOrder = 0;
const pendingSideChatCounts = new Map<string, { deviceId: string; parentId: string; count: number; order: number }>();
const MAX_PENDING_SIDE_CHAT_COUNTS = 64;

const SESSION_LIST_MEMBERSHIP_PATCH_KEYS: ReadonlySet<string> = new Set([
  'status',
  'archivedAt',
  'hiddenAt',
  'pinnedAt',
  'snoozedUntil',
  'snoozedAt',
  'source',
  'orcaRole',
  'orcaRemoteLead',
  'sideChatPromoted',
  'tags',
  'workingDir',
  'projectDir',
  'remoteHostId',
  'canonicalDeviceId',
]);

function sessionPatchAffectsListMembership(patch: Record<string, unknown>): boolean {
  for (const key of Object.keys(patch)) {
    if (SESSION_LIST_MEMBERSHIP_PATCH_KEYS.has(key)) return true;
  }
  return false;
}

function bumpDeviceSessionListMutationEpoch(deviceId: string): void {
  if (!deviceId) return;
  deviceSessionListMutationEpochs.set(deviceId, ++nextDeviceSessionListMutationEpoch);
}

function readDeviceSessionListMutationEpoch(deviceId: string): number {
  return deviceSessionListMutationEpochs.get(deviceId) ?? deviceSessionListMutationEpochFloor;
}

function bumpDeviceSessionListMembershipEpoch(deviceId: string): void {
  if (!deviceId) return;
  deviceSessionListMembershipEpochs.set(deviceId, ++nextDeviceSessionListMembershipEpoch);
}

function appliedSideChatCountOrder(deviceId: string | undefined, parentId: string): number {
  const stored = deviceId ? (shards.get(deviceId)?.sideChatCountEpochs?.get(parentId) ?? 0) : 0;
  return Math.max(sideChatCountOrderFloor, stored);
}

function advanceSideChatCountOrder(
  shard: DeviceShard,
  parentId: string,
  order: number,
): void {
  let epochs = shard.sideChatCountEpochs;
  if (!epochs) {
    epochs = new Map();
    shard.sideChatCountEpochs = epochs;
  }
  if (order > (epochs.get(parentId) ?? 0)) epochs.set(parentId, order);
}

function readDeviceSessionListMembershipEpoch(deviceId: string): number {
  return deviceSessionListMembershipEpochs.get(deviceId) ?? deviceSessionListMembershipEpochFloor;
}
const newMakerWorktreePreferences = new Map<string, RemoteNewMakerWorktreePreference>();
const orcaWorkerActivityHosts = new Set<string>();
const offlineInboxHold = createOfflineInboxSignalHold();
const lastCompletionTokens = new Map<string, string>();
const startingSessions = createSessionStartingTracker((sessionId) => {
  noteSessionStartingChanged(sessionId);
  emit();
});
const newMakerWorktreeBranchPreferences = new Map<
  string,
  Map<string, Exclude<RemoteNewMakerWorktreeBranchPreference, null>>
>();
const sessionMessageSubs = new Map<string, Set<() => void>>();
const pendingMessageSubSessionIds = new Set<string>();
let notifyAllMessageSubsPending = false;
const rawMessages = new Map<string, RemoteMessage[]>();
const messages = {
  get: (sessionId: string) => rawMessages.get(sessionId),
  has: (sessionId: string) => rawMessages.has(sessionId),
  keys: () => rawMessages.keys(),
  values: () => rawMessages.values(),
  entries: () => rawMessages.entries(),
  [Symbol.iterator]: () => rawMessages[Symbol.iterator](),
  get size() { return rawMessages.size; },
  set: (sessionId: string, list: RemoteMessage[]) => {
    rawMessages.set(sessionId, list);
    pendingMessageSubSessionIds.add(sessionId);
    return rawMessages;
  },
  delete: (sessionId: string) => {
    const deleted = rawMessages.delete(sessionId);
    if (deleted) pendingMessageSubSessionIds.add(sessionId);
    return deleted;
  },
  clear: () => {
    if (rawMessages.size > 0) notifyAllMessageSubsPending = true;
    rawMessages.clear();
  },
};
const listMessageKeys = new Map<string, Set<string>>();
const livePlanSnapshots = new Map<string, Map<string, LivePlanSnapshot>>();
const pendingInteractions = new Map<string, PendingInteraction[]>();
interface PendingInteractionReads {
  version: object;
  started: number;
  committed: number;
  active: number;
  lastChangeByKey: Map<string, number>;
}
const pendingInteractionReads = new Map<string, PendingInteractionReads>();
const protectedQuestions = new Map<string, PendingInteraction[]>();
const visibleInteractionCache = new Map<string, { raw: PendingInteraction[]; protected?: PendingInteraction[]; result: PendingInteraction[] }>();
const pendingInteractionsAuthoritative = new Set<string>();
const knownEmptyPendingInteractions = new Set<string>();
const inFlightInteractionResolves = new Map<string, { question?: PendingInteraction; resolved?: true; deviceId?: string }>();
const confirmedInteractionDismissals = new Set<string>();

interface InteractionBatchWatch {
  sessionId: string;
  deviceId?: string;
  valid: boolean;
}
const activeInteractionBatches = new Map<string, Set<InteractionBatchWatch>>();

function invalidateInteractionBatchWatches(sessionId: string): void {
  const watches = activeInteractionBatches.get(sessionId);
  if (!watches) return;
  for (const watch of watches) watch.valid = false;
  activeInteractionBatches.delete(sessionId);
}

function invalidateInteractionBatchWatchesForDevices(deviceIds: ReadonlySet<string>): void {
  for (const [sessionId, watches] of [...activeInteractionBatches]) {
    for (const watch of watches) {
      if (watch.deviceId && deviceIds.has(watch.deviceId)) {
        invalidateInteractionBatchWatches(sessionId);
        break;
      }
    }
  }
}

function invalidateAllInteractionBatchWatches(): void {
  for (const watches of activeInteractionBatches.values()) {
    for (const watch of watches) watch.valid = false;
  }
  activeInteractionBatches.clear();
}

type OptimisticInteractionMessageRollback =
  | { existed: true; previous: RemoteMessage }
  | { existed: false; clientId: string };
const optimisticInteractionMessageRollbacks = new Map<string, OptimisticInteractionMessageRollback & { sessionId: string; preview: object; pending?: RemoteMessage; answeredRemotely?: true }>();
const OPTIMISTIC_ASK_CLIENT_ID_PREFIX = 'optimistic-ask:';
const OPTIMISTIC_PLAN_CLIENT_ID_PREFIX = 'optimistic-plan:';

function interactionResolveKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

function readMessageInteractionRequestId(message: RemoteMessage | undefined): string | null {
  if (!message || (message.role !== 'ask_user' && message.role !== 'plan_review')) return null;
  if (!isRecord(message.content)) return null;
  return readString(message.content, 'requestId');
}

function isPendingInteractionContent(content: unknown): boolean {
  return isRecord(content) && readString(content, 'status') === 'pending';
}

function isSyntheticInteractionMessage(message: RemoteMessage | undefined): boolean {
  if (!message) return false;
  return message.clientId.startsWith(OPTIMISTIC_ASK_CLIENT_ID_PREFIX)
    || message.clientId.startsWith(OPTIMISTIC_PLAN_CLIENT_ID_PREFIX);
}

function syntheticInteractionClientId(kind: 'ask_user_question' | 'plan_review', requestId: string): string {
  return `${kind === 'ask_user_question' ? OPTIMISTIC_ASK_CLIENT_ID_PREFIX : OPTIMISTIC_PLAN_CLIENT_ID_PREFIX}${requestId}`;
}

function hasAnsweredAsyncQuestionReply(
  list: readonly RemoteMessage[],
  requestId: string,
): boolean {
  return list.some(
    (row) => row.role === 'user' && answeredAsyncQuestionRequestId(row.clientId) === requestId,
  );
}

function stripOptimisticAsyncAnswer(row: RemoteMessage): RemoteMessage {
  const nextMeta = { ...(row.agentMeta ?? {}) };
  delete nextMeta.optimisticAsyncAnswer;
  return {
    ...row,
    agentMeta: Object.keys(nextMeta).length > 0 ? nextMeta : null,
    cacheReceipt: nextHistoryCacheReceipt(),
  };
}

function clearOptimisticAsyncAnswerForReply(
  list: readonly RemoteMessage[],
  replyMessage: RemoteMessage,
): RemoteMessage[] | null {
  if (replyMessage.role !== 'user') return null;
  const requestId = answeredAsyncQuestionRequestId(replyMessage.clientId);
  if (!requestId) return null;
  let changed = false;
  const next = list.map((row) => {
    if (
      row.role !== 'ask_user'
      || row.agentMeta?.optimisticAsyncAnswer !== true
      || readMessageInteractionRequestId(row) !== requestId
    ) {
      return row;
    }
    changed = true;
    return stripOptimisticAsyncAnswer(row);
  });
  return changed ? next : null;
}

function clearPairedOptimisticAsyncAnswers(list: RemoteMessage[]): RemoteMessage[] {
  if (!list.some((row) => row.role === 'ask_user' && row.agentMeta?.optimisticAsyncAnswer === true)) {
    return list;
  }
  const replyRequestIds = new Set<string>();
  for (const row of list) {
    if (row.role !== 'user') continue;
    const requestId = answeredAsyncQuestionRequestId(row.clientId);
    if (requestId) replyRequestIds.add(requestId);
  }
  if (replyRequestIds.size === 0) return list;
  let changed = false;
  const next = list.map((row) => {
    if (row.role !== 'ask_user' || row.agentMeta?.optimisticAsyncAnswer !== true) return row;
    const requestId = readMessageInteractionRequestId(row);
    if (!requestId || !replyRequestIds.has(requestId)) return row;
    changed = true;
    return stripOptimisticAsyncAnswer(row);
  });
  return changed ? next : list;
}

function preserveInFlightOptimisticInteraction(
  sessionId: string,
  existing: RemoteMessage | undefined,
  incoming: RemoteMessage,
  extraRows?: readonly RemoteMessage[],
  deviceId?: string,
): RemoteMessage {
  if (!existing || existing.role !== incoming.role) return incoming;
  if (existing.role !== 'ask_user' && existing.role !== 'plan_review') return incoming;
  const requestId = readMessageInteractionRequestId(incoming) ?? readMessageInteractionRequestId(existing);
  if (!requestId) return incoming;
  const key = interactionResolveKey(sessionId, requestId);
  if (
    inFlightInteractionResolves.has(key)
    && isPendingInteractionContent(incoming.content)
    && !isPendingInteractionContent(existing.content)
  ) {
    const rollback = optimisticInteractionMessageRollbacks.get(key);
    if (rollback && rollback.preview === existing.content && sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)) {
      rollback.pending = incoming;
    }
    return {
      ...existing,
      id: incoming.id,
      clientId: incoming.clientId,
      createdAt: incoming.createdAt,
      ...(incoming.rowid !== undefined ? { rowid: incoming.rowid } : {}),
    };
  }
  if (
    existing.role === 'ask_user'
    && existing.agentMeta?.optimisticAsyncAnswer === true
    && isRecord(incoming.content)
    && readString(incoming.content, 'status') === 'answered'
    && !hasAnsweredAsyncQuestionReply(messages.get(sessionId) ?? emptyMessages, requestId)
    && (!extraRows || !hasAnsweredAsyncQuestionReply(extraRows, requestId))
  ) {
    return {
      ...incoming,
      agentMeta: {
        ...(incoming.agentMeta ?? {}),
        optimisticAsyncAnswer: true,
      },
    };
  }
  return incoming;
}

function buildResolvedInteractionContent(
  kind: 'ask_user_question' | 'plan_review',
  requestId: string,
  request: PendingInteraction['request'] | undefined,
  decision: Record<string, unknown>,
  existingContent: unknown,
): Record<string, unknown> {
  const existing = isRecord(existingContent) ? existingContent : {};
  if (kind === 'ask_user_question') {
    const cancelled = isAskUserDecisionCancelled(decision);
    const answers = isRecord(decision.answers) ? decision.answers : {};
    const skippedKeys = cancelled ? undefined : normalizeAskSkippedKeys(decision.skippedKeys);
    const questions = Array.isArray(request?.questions)
      ? request.questions
      : Array.isArray(existing.questions)
        ? existing.questions
        : [];
    const withdrawalReason = cancelled && typeof decision.withdrawalReason === 'string'
      ? decision.withdrawalReason
      : undefined;
    return {
      ...existing,
      requestId,
      questions,
      status: cancelled ? 'cancelled' : 'answered',
      answers,
      ...(withdrawalReason ? { withdrawalReason } : {}),
      ...(skippedKeys ? { skippedKeys } : {}),
    };
  }
  const behavior = decision.behavior === 'allow' ? 'allow' : 'deny';
  const dismissed = behavior === 'deny' && decision.dismissed === true;
  const status = behavior === 'allow' ? 'approved' : dismissed ? 'cancelled' : 'revised';
  const plan = typeof decision.editedPlan === 'string'
    ? decision.editedPlan
    : typeof request?.plan === 'string'
      ? request.plan
      : typeof existing.plan === 'string'
        ? existing.plan
        : '';
  const planFilePath = typeof request?.planFilePath === 'string'
    ? request.planFilePath
    : typeof existing.planFilePath === 'string'
      ? existing.planFilePath
      : '';
  const feedback = behavior === 'deny' && !dismissed && typeof decision.reason === 'string'
    ? decision.reason
    : null;
  return {
    ...existing,
    requestId,
    plan,
    planFilePath,
    status,
    feedback,
  };
}

function findInteractionMessageIndex(
  list: readonly RemoteMessage[],
  requestId: string,
  persistId?: string,
): number {
  if (persistId) {
    const byPersist = list.findIndex((m) => m.clientId === persistId || m.id === persistId);
    if (byPersist >= 0) return byPersist;
  }
  return list.findIndex((m) => readMessageInteractionRequestId(m) === requestId);
}

function reconcileProtectedQuestionsFromMessages(
  sessionId: string,
  rows: readonly RemoteMessage[],
  deviceId?: string,
): boolean {
  if (!sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)) return false;
  const retained = protectedQuestions.get(sessionId);
  if (!retained?.length || rows.length === 0) return false;
  let changed = false;
  for (const item of [...retained]) {
    const requestId = item.request.requestId;
    if (typeof requestId !== 'string' || !requestId) continue;
    const match = rows[findInteractionMessageIndex(rows, requestId, item.persistId)];
    if (!match || match.role !== 'ask_user' || isSyntheticInteractionMessage(match) || !isRecord(match.content)) continue;
    if (readString(match.content, 'status') !== 'answered') continue;
    remoteSessionStore.confirmProtectedQuestion(sessionId, requestId);
    changed = true;
  }
  return changed;
}

function applyInteractionResolutionToMessages(
  sessionId: string,
  requestId: string,
  params: {
    item?: PendingInteraction;
    decision?: Record<string, unknown>;
    withdrawalReason?: string;
    optimistic?: boolean;
    recordRollback?: boolean;
  },
): boolean {
  const existingList = messages.get(sessionId) ?? [];
  const existingIndex = findInteractionMessageIndex(existingList, requestId, params.item?.persistId);
  const existing = existingIndex >= 0 ? existingList[existingIndex] : undefined;
  const rawKind = params.item?.request.kind;
  const kind: 'ask_user_question' | 'plan_review' | null =
    rawKind === 'ask_user_question' || rawKind === 'plan_review'
      ? rawKind
      : existing?.role === 'ask_user'
        ? 'ask_user_question'
        : existing?.role === 'plan_review'
          ? 'plan_review'
          : null;
  if (!kind) return false;

  if (params.withdrawalReason !== undefined && !params.decision) {
    if (!existing || existing.role !== 'ask_user' || !isPendingInteractionContent(existing.content)) return false;
    const prevContent = isRecord(existing.content) ? existing.content : {};
    const updated: RemoteMessage = {
      ...existing,
      content: {
        ...prevContent,
        requestId,
        status: 'cancelled',
        withdrawalReason: params.withdrawalReason,
      },
      cacheReceipt: nextHistoryCacheReceipt(),
    };
    const next = existingList.slice();
    next[existingIndex] = updated;
    messages.set(sessionId, next);
    bumpMessageVersion(sessionId);
    return true;
  }

  const decision = params.decision;
  if (!decision || decision.inProgress === true) return false;
  if (
    params.optimistic && existing?.role === 'ask_user' && !isSyntheticInteractionMessage(existing)
    && isRecord(existing.content) && readString(existing.content, 'status') === 'answered'
  ) return false;
  const nextContent = buildResolvedInteractionContent(
    kind,
    requestId,
    params.item?.request,
    decision,
    existing?.content,
  );
  const acceptedAt = Date.now();
  const shouldAnchorAsyncTail = kind === 'ask_user_question'
    && !isAskUserDecisionCancelled(decision)
    && !hasAnsweredAsyncQuestionReply(existingList, requestId)
    && (
      params.item?.request.delivery === 'async'
      || existing?.agentMeta?.optimisticAsyncAnswer === true
    );
  const rollbackKey = interactionResolveKey(sessionId, requestId);
  if (!params.optimistic && kind === 'ask_user_question' && nextContent.status === 'answered') {
    const rollback = optimisticInteractionMessageRollbacks.get(rollbackKey);
    if (rollback) rollback.answeredRemotely = true;
  }

  if (existing) {
    if (params.recordRollback && !optimisticInteractionMessageRollbacks.has(rollbackKey)) {
      optimisticInteractionMessageRollbacks.set(rollbackKey, { existed: true, previous: existing, sessionId, preview: nextContent });
    }
    const nextMeta: Record<string, unknown> = {
      ...(existing.agentMeta ?? {}),
      ...(existing.agentMeta?.autoReviewUserText ? {} : { autoReviewUserText: { text: '', acceptedAt } }),
    };
    if (shouldAnchorAsyncTail) nextMeta.optimisticAsyncAnswer = true;
    else delete nextMeta.optimisticAsyncAnswer;
    const updated: RemoteMessage = {
      ...existing,
      content: nextContent,
      cacheReceipt: nextHistoryCacheReceipt(),
      agentMeta: nextMeta,
    };
    const next = existingList.slice();
    next[existingIndex] = updated;
    messages.set(sessionId, next);
    bumpMessageVersion(sessionId);
    return true;
  }

  if (!params.item) return false;
  const clientId = params.item.persistId || syntheticInteractionClientId(kind, requestId);
  const latestMs = existingList.reduce((max, row) => {
    const ms = Date.parse(row.createdAt);
    return Number.isFinite(ms) ? Math.max(max, ms) : max;
  }, 0);
  const createdAt = new Date(Math.max(acceptedAt, latestMs > 0 ? latestMs + 1 : acceptedAt)).toISOString();
  if (params.recordRollback && !optimisticInteractionMessageRollbacks.has(rollbackKey)) {
    optimisticInteractionMessageRollbacks.set(rollbackKey, { existed: false, clientId, sessionId, preview: nextContent });
  }
  const inserted: RemoteMessage = {
    id: clientId,
    clientId,
    sessionId,
    role: kind === 'ask_user_question' ? 'ask_user' : 'plan_review',
    content: nextContent,
    toolUseId: null,
    createdAt,
    cacheReceipt: nextHistoryCacheReceipt(),
    agentMeta: {
      autoReviewUserText: { text: '', acceptedAt },
      ...(shouldAnchorAsyncTail ? { optimisticAsyncAnswer: true } : {}),
    },
  };
  messages.set(sessionId, normalizeMessages([...existingList, inserted]));
  applyMessageWriteRetention(sessionId);
  bumpMessageVersion(sessionId);
  return true;
}

interface AcceptedInteractionResolution {
  deviceId: string;
  item: PendingInteraction;
  decision: Record<string, unknown>;
}

function applyAcceptedInteractionResolution(
  sessionId: string,
  requestId: string,
  accepted: AcceptedInteractionResolution,
): 'stale' | 'applied' | 'unchanged' {
  if (!sessionStateReadAllowed(sessionId, accepted.deviceId, sessionInteractionSources)) return 'stale';
  return applyInteractionResolutionToMessages(sessionId, requestId, {
    item: accepted.item,
    decision: accepted.decision,
  })
    ? 'applied'
    : 'unchanged';
}

function rollbackOptimisticInteractionMessage(sessionId: string, requestId: string): boolean {
  const key = interactionResolveKey(sessionId, requestId);
  const entry = optimisticInteractionMessageRollbacks.get(key);
  if (!entry) return false;
  optimisticInteractionMessageRollbacks.delete(key);
  const existingList = messages.get(sessionId);
  if (!existingList) return false;
  if (entry.existed) {
    const index = existingList.findIndex(
      (m) => m.clientId === entry.previous.clientId || m.id === entry.previous.id,
    );
    if (index < 0) return false;
    const next = existingList.slice();
    next[index] = { ...entry.previous, cacheReceipt: nextHistoryCacheReceipt() };
    messages.set(sessionId, next);
    bumpMessageVersion(sessionId);
    return true;
  }
  const next = existingList.filter((m) => m.clientId !== entry.clientId && m.id !== entry.clientId);
  if (next.length === existingList.length) return false;
  messages.set(sessionId, next);
  bumpMessageVersion(sessionId);
  return true;
}

const interactionRevisionFloors = new Map<string, number>();

function interactionRevision(item: PendingInteraction): number | null {
  const revision = item.request.revision;
  return typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? revision : null;
}

function pickFresherInteraction(
  incoming: PendingInteraction,
  existing: PendingInteraction | undefined,
): PendingInteraction {
  if (!existing) return incoming;
  const incomingRevision = interactionRevision(incoming);
  const existingRevision = interactionRevision(existing);
  if (existingRevision === null) return incoming;
  if (incomingRevision === null) return existing;
  return incomingRevision < existingRevision ? existing : incoming;
}

function isInteractionResolveSuppressed(sessionId: string, item: PendingInteraction): boolean {
  const requestId = item.request.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) return false;
  const key = interactionResolveKey(sessionId, requestId);
  const flight = inFlightInteractionResolves.get(key);
  if (flight?.question && item.request.kind === 'ask_user_question') flight.question = pickFresherInteraction(item, flight.question);
  if (inFlightInteractionResolves.has(key) || confirmedInteractionDismissals.has(key)) return true;
  const floor = interactionRevisionFloors.get(key);
  if (floor === undefined) return false;
  const revision = interactionRevision(item);
  return revision === null || revision < floor;
}

function interactionsByRequestId(list: readonly PendingInteraction[]): Map<string, PendingInteraction> {
  const byId = new Map<string, PendingInteraction>();
  for (const item of list) {
    const requestId = item.request.requestId;
    if (typeof requestId === 'string' && requestId.length > 0) byId.set(requestId, item);
  }
  return byId;
}
const inputProjections = new Map<string, InputProjection>();
const inputProjectionSubs = new Map<string, Set<(projection: InputProjection) => void>>();
const pendingTitlePreview = new Map<string, string>();
const inputProjectionAuthorityEpochs = new Map<string, number>();
let nextInputProjectionAuthorityEpoch = 0;
let inputProjectionAuthorityEpochFloor = 0;
const inputProjectionRemoteEpochs = new Map<string, number>();
let nextInputProjectionRemoteEpoch = 0;
let inputProjectionRemoteEpochFloor = 0;
const inputProjectionRemoteQueuedEvidence = new Map<string, Map<string, number>>();
const INPUT_PROJECTION_REMOTE_EVIDENCE_LIMIT = 256;
const sessionLiveActivity = new Map<string, RemoteSessionLiveActivity>();
const silentStopPending = new Set<string>();
type StoredSessionActivitySuppression = OptimisticRemoteAttentionSuppression & {
  confirmed: boolean;
  receiptVersion: number;
  previous: RemoteSessionLiveActivity;
  sessionMarker?: string;
};
const suppressedSessionActivity = new Map<string, StoredSessionActivitySuppression>();
let nextSessionAttentionReceiptVersion = 0;
type ManualUnreadHold = {
  token: symbol;
  state: 'pending' | 'bound';
  completionToken?: string;
};
export interface ManualUnreadHoldHandle {
  bind(completionToken?: string): void;
  release(): void;
}
const activeViewedSessionTokens = new Map<string, Set<{ token: symbol; deviceId?: string }>>();
const manualUnreadHolds = new Map<string, Set<ManualUnreadHold>>();

function normalizeManualUnreadToken(completionToken: string | undefined): string | undefined {
  return typeof completionToken === 'string' && completionToken.length > 0 && completionToken.length <= 128
    ? completionToken
    : undefined;
}

function isManualUnreadLiveActivity(activity: RemoteSessionLiveActivity | undefined): boolean {
  return activity?.phase === 'completed'
    && activity.attention === true
    && typeof activity.completionToken === 'string'
    && activity.completionToken.startsWith('manual:');
}

function matchesBoundManualUnreadHold(
  hold: Pick<ManualUnreadHold, 'completionToken'>,
  activity: RemoteSessionLiveActivity | undefined,
): boolean {
  if (!activity || activity.phase !== 'completed' || activity.attention !== true) return false;
  if (hold.completionToken !== undefined) {
    return activity.completionToken === hold.completionToken;
  }
  return activity.completionToken === undefined;
}

function reconcileManualUnreadHoldsForActivity(
  sessionId: string,
  activity: RemoteSessionLiveActivity | undefined,
): void {
  const holds = manualUnreadHolds.get(sessionId);
  if (!holds || holds.size === 0) return;
  for (const hold of holds) {
    if (hold.state === 'bound' && !matchesBoundManualUnreadHold(hold, activity)) {
      holds.delete(hold);
    }
  }
  if (holds.size === 0) manualUnreadHolds.delete(sessionId);
}

function hasActiveViewedSession(sessionId: string, deviceId?: string): boolean {
  const entries = activeViewedSessionTokens.get(sessionId);
  if (!entries || entries.size === 0) return false;
  if (!deviceId) return true;
  for (const entry of entries) {
    if (!entry.deviceId || entry.deviceId === deviceId || sessionStateWriteAllowed(sessionId, deviceId)) {
      return true;
    }
  }
  return false;
}
function readSessionActivityMarker(sessionId: string): string | undefined {
  const deviceId = sessionDeviceIndex.get(sessionId);
  const shard = deviceId ? shards.get(deviceId) : undefined;
  return sessionActivityMarker(shard?.sessions.find((item) => item.id === sessionId));
}

function sessionActivityMarker(session: RemoteSession | undefined): string | undefined {
  if (!session || !session.updatedAt) return undefined;
  return `${session.updatedAt}\u0000${session._count?.messages ?? ''}`;
}
const sessionActivityIncomingEpochs = new Map<string, number>();
let nextSessionActivityIncomingEpoch = 0;
const sessionActivitySupersedeListeners = new Set<(deviceId: string | undefined, sessionId: string) => void>();

function bumpSessionActivityIncomingEpoch(deviceId: string | undefined, sessionId: string): void {
  sessionActivityIncomingEpochs.set(sessionId, ++nextSessionActivityIncomingEpoch);
  for (const listener of [...sessionActivitySupersedeListeners]) {
    listener(deviceId, sessionId);
  }
}

const sessionRunning = new Map<string, boolean>();
const sessionRunStatus = new Map<string, RemoteSessionRunStatus>();
const sessionRuntimeSources = new Map<string, string>();
const sessionInteractionSources = new Map<string, string>();
const sessionMakerActivityEpochs = new Map<string, number>();
const sessionTurnBoundaryEpochs = new Map<string, number>();
let makerActivityEpoch = 0;
const sessionMessageSyncMarkers = new Map<string, SessionMessageSyncMarker>();
type SessionWindowCoverage = {
  since: string;
  until: string;
  liveTailTrusted: boolean;
};
const sessionWindowCoverage = new Map<string, SessionWindowCoverage>();
const sessionLiveStreamAcked = new Set<string>();

function oldestCreatedAt(list: readonly RemoteMessage[]): string | undefined {
  let oldest: string | undefined;
  for (const item of list) {
    if (!item.createdAt) continue;
    if (oldest === undefined || compareCreatedAt(item.createdAt, oldest) < 0) oldest = item.createdAt;
  }
  return oldest;
}

function newestCreatedAt(list: readonly RemoteMessage[]): string | undefined {
  let newest: string | undefined;
  for (const item of list) {
    if (!item.createdAt) continue;
    if (newest === undefined || compareCreatedAt(item.createdAt, newest) > 0) newest = item.createdAt;
  }
  return newest;
}

function forgetWindowCoverage(sessionId: string): void {
  sessionWindowCoverage.delete(sessionId);
}

function narrowWindowCoverageToStart(sessionId: string): void {
  const current = sessionWindowCoverage.get(sessionId);
  if (!current) return;
  sessionWindowCoverage.set(sessionId, { since: current.since, until: current.since, liveTailTrusted: false });
}

function liveTailTrustedForPage(sessionId: string): boolean {
  return sessionLiveStreamAcked.has(sessionId);
}

function coverReplacedWindow(sessionId: string, list: readonly RemoteMessage[]): void {
  const since = oldestCreatedAt(list);
  const until = newestCreatedAt(list);
  if (!since || !until) {
    forgetWindowCoverage(sessionId);
    return;
  }
  sessionWindowCoverage.set(sessionId, {
    since,
    until,
    liveTailTrusted: liveTailTrustedForPage(sessionId),
  });
}

function coverLatestPage(
  sessionId: string,
  pageOldest: string,
  pageNewest: string,
  joined: SessionWindowCoverage | undefined,
): void {
  const since = joined && joined.since.localeCompare(pageOldest) < 0 ? joined.since : pageOldest;
  const until = joined && joined.until.localeCompare(pageNewest) > 0 ? joined.until : pageNewest;
  const inheritsTrustedTail = joined?.liveTailTrusted === true
    && joined.until.localeCompare(pageNewest) >= 0;
  sessionWindowCoverage.set(sessionId, {
    since,
    until,
    liveTailTrusted: inheritsTrustedTail || liveTailTrustedForPage(sessionId),
  });
}

function coverEarlierPage(sessionId: string, pageOldest: string, joinsAt: string | undefined): void {
  const current = sessionWindowCoverage.get(sessionId);
  if (current) {
    if (!joinsAt || joinsAt.localeCompare(current.since) < 0
      || joinsAt.localeCompare(current.until) > 0) return;
    if (pageOldest.localeCompare(current.since) < 0) {
      sessionWindowCoverage.set(sessionId, { ...current, since: pageOldest });
    }
    return;
  }
  if (!joinsAt || pageOldest.localeCompare(joinsAt) > 0) return;
  sessionWindowCoverage.set(sessionId, { since: pageOldest, until: joinsAt, liveTailTrusted: false });
}

function coverLiveRow(sessionId: string, message: RemoteMessage): void {
  const current = sessionWindowCoverage.get(sessionId);
  if (!current || !current.liveTailTrusted) return;
  if (messageKey(message).startsWith('mobile-system-')) return;
  const createdAt = message.createdAt;
  if (!createdAt || createdAt.localeCompare(current.until) <= 0) return;
  sessionWindowCoverage.set(sessionId, { ...current, until: createdAt });
}

function noteLiveStreamInterrupted(sessionId?: string): void {
  if (sessionId !== undefined) {
    sessionLiveStreamAcked.delete(sessionId);
    const current = sessionWindowCoverage.get(sessionId);
    if (current?.liveTailTrusted) {
      sessionWindowCoverage.set(sessionId, { ...current, liveTailTrusted: false });
    }
    return;
  }
  sessionLiveStreamAcked.clear();
  for (const [key, current] of sessionWindowCoverage) {
    if (current.liveTailTrusted) {
      sessionWindowCoverage.set(key, { ...current, liveTailTrusted: false });
    }
  }
}

function joinableWindowCoverage(
  sessionId: string,
  existingIndex: MessageIdentityIndex,
  latestWindow: readonly RemoteMessage[],
  pageOldest: string,
): SessionWindowCoverage | undefined {
  const coverage = sessionWindowCoverage.get(sessionId);
  if (!coverage) return undefined;
  if (pageOldest.localeCompare(coverage.until) > 0) return undefined;
  for (const item of latestWindow) {
    const createdAt = item.createdAt;
    if (!createdAt) continue;
    if (createdAt.localeCompare(coverage.since) < 0) continue;
    if (createdAt.localeCompare(coverage.until) > 0) continue;
    if (!messageIdentityIndexHas(existingIndex, item)) return undefined;
  }
  return coverage;
}
const sessionTaskUpdates = new Map<string, ReadonlyMap<string, AgentTaskUpdate>>();
const streamingAssistantClientIds = new Map<string, string>();
const generatedStreamPriorIdentities = new Map<string, Set<string>>();
const generatedStreamAgentIdentities = new Map<string, {
  agentMessageId: string;
  source: string | null;
  deviceId: string | undefined;
} | null>();
const streamingAssistantDeviceIds = new Map<string, Map<string, string>>();
const pendingLiveAssistantClientIds = new Map<string, Set<string>>();
type PendingHostAnchorIdentity = {
  bindOnMetadata: boolean;
  deviceIds: ReadonlySet<string>;
  unboundRoundId: number | null;
  sendAt: string | null;
};
const pendingHostAnchorLiveAssistantClientIds = new Map<
  string,
  Map<string, PendingHostAnchorIdentity>
>();
const activePendingHostAnchorRoundIds = new Map<string, number>();
let nextPendingHostAnchorRoundId = 0;
let streamingFallbackSequence = 0;
const GENERATED_FALLBACK_MIN_PREFIX_LENGTH = 12;
const INITIAL_TEXT_DELTA_BATCH_INTERVAL_MS = 32;
const VISIBLE_DETAIL_TEXT_DELTA_BATCH_INTERVAL_MS = 32;
const BACKGROUND_TEXT_DELTA_BATCH_INTERVAL_MS = 96;
const DEVICE_LINK_TRUNCATED_FLAG = '__deviceLinkTruncated';
const pendingTextDeltaBatches = new Map<string, {
  chunks: string[];
  persistId?: string;
  deviceId?: string;
  turnScope?: string;
  agentMeta: Record<string, unknown> | null;
  agentMessageId: string | null;
  source: string | null;
}>();
let textDeltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
let textDeltaFlushDeadlineAt: number | null = null;

function streamingAssistantDeviceId(
  sessionId: string,
  clientId: string,
): string | undefined {
  return streamingAssistantDeviceIds.get(sessionId)?.get(clientId);
}

function rememberStreamingAssistantDeviceId(
  sessionId: string,
  clientId: string,
  deviceId: string,
): void {
  const existing = streamingAssistantDeviceIds.get(sessionId) ?? new Map<string, string>();
  existing.set(clientId, deviceId);
  streamingAssistantDeviceIds.set(sessionId, existing);
}

function forgetStreamingAssistantDeviceId(sessionId: string, clientId: string): boolean {
  const existing = streamingAssistantDeviceIds.get(sessionId);
  if (!existing || !existing.delete(clientId)) return false;
  if (existing.size === 0) streamingAssistantDeviceIds.delete(sessionId);
  return true;
}

function clearStreamingAssistantPointer(sessionId: string): boolean {
  generatedStreamPriorIdentities.delete(sessionId);
  generatedStreamAgentIdentities.delete(sessionId);
  return streamingAssistantClientIds.delete(sessionId);
}

function clearStreamingAssistantState(sessionId: string): boolean {
  const clientIdChanged = clearStreamingAssistantPointer(sessionId);
  const deviceIdChanged = streamingAssistantDeviceIds.delete(sessionId);
  return clientIdChanged || deviceIdChanged;
}

const sessionGoalStatus = new Map<string, MobileGoalStatusPayload | null>();
const sessionMakerTurnRunning = new Map<string, boolean>();
const sessionHostTurns = createHostTurnTracker();
const sessionDeviceIndex = new Map<string, string>();
const pendingRefreshSessions = new Map<string, object>();
const reseedHandlers = new Map<string, Set<() => void>>();
const sessionListRefreshListeners = new Set<(deviceId: string, sessionId?: string) => void>();
type SideChatDiscoveryInvalidationListener = (deviceId: string, sessionId: string, reason: 'removed' | 'promoted') => void;
const sideChatDiscoveryInvalidationListeners = new Set<SideChatDiscoveryInvalidationListener>();
const sessionRemovalListeners = new Set<(deviceId: string, sessionId: string) => void>();
const deviceRemovalListeners = new Set<(deviceId: string) => void>();
const sessionListRefreshArmed = new Set<string>();
const sessionListRefreshSeen = new Set<string>();
const subs = new Set<() => void>();
const homeStatusSubs = new Set<() => void>();
const sessionCatalogSubs = new Set<() => void>();
const sessionRunningSubs = new Map<string, Set<() => void>>();
const sessionUsageSubs = new Map<string, Set<() => void>>();
const sessionMessagePreviewSubs = new Map<string, Set<() => void>>();
setRemoteSessionStoreSizeSource(() => {
  let total = 0;
  let max = 0;
  for (const list of messages.values()) {
    total += list.length;
    max = Math.max(max, list.length);
  }
  let previewSubscribers = 0;
  for (const listeners of sessionMessagePreviewSubs.values()) previewSubscribers += listeners.size;
  return {
    sessionCount: messages.size,
    messageCount: total,
    maxSessionMessageCount: max,
    subscriberCount: subs.size,
    homeStatusSubscriberCount: homeStatusSubs.size,
    previewSubscriberCount: previewSubscribers,
  };
});
export function countRemoteSessionStoreSubscribers(): number {
  let count = subs.size + homeStatusSubs.size + sessionCatalogSubs.size;
  for (const perSession of [sessionMessageSubs, sessionRunningSubs, sessionUsageSubs, sessionMessagePreviewSubs]) {
    for (const listeners of perSession.values()) count += listeners.size;
  }
  return count;
}
const pendingMessagePreviewSessionIds = new Set<string>();
const pendingRunningSubSessionIds = new Set<string>();
const pendingUsageSubSessionIds = new Set<string>();
let homeStatusNotifyPending = false;
let sessionCatalogNotifyPending = false;
let notifyAllRunningSubsPending = false;
let notifyAllUsageSubsPending = false;
let notifyAllMessagePreviewsPending = false;
const emptyMessages: RemoteMessage[] = [];
const emptyPendingInteractions: PendingInteraction[] = [];
const EMPTY_TASK_UPDATES: ReadonlyMap<string, AgentTaskUpdate> = new Map();
const REGULAR_SESSION_GLOBAL_MESSAGE_BUDGET = 800;
const REGULAR_SESSION_GLOBAL_MESSAGE_BYTES_BUDGET = 64 * 1024 * 1024;
const MESSAGE_STRUCTURAL_BYTES_ESTIMATE = 512;
const MESSAGE_BYTES_ESTIMATE_LIMIT = REGULAR_SESSION_GLOBAL_MESSAGE_BYTES_BUDGET + 1;
const messageBytesEstimates = new WeakMap<RemoteMessage, number>();
type MessageListBudgetStats = {
  bytes: number;
  count: number;
  hasIntrinsicProtectedRows: boolean;
};
const messageListBudgetStatsCache = new WeakMap<
  readonly RemoteMessage[],
  MessageListBudgetStats
>();
const sessionLastAccessOrder = new Map<string, number>();
let nextSessionAccessOrder = 0;
const sessionsOpenedInDetail = new Set<string>();
const orderedMessageLists = new WeakSet<readonly RemoteMessage[]>();
const messageStructureTokens = new WeakMap<readonly RemoteMessage[], object>();
const messageStructureChangedIndexes = new WeakMap<
  readonly RemoteMessage[],
  ReadonlySet<number>
>();
const messageIdentityIndexes = new WeakMap<
  readonly RemoteMessage[],
  ReadonlyMap<string, number>
>();
const messagePreviewCache = new WeakMap<
  readonly RemoteMessage[],
  { computed: boolean; preview: string | undefined; liveSession?: RemoteSession }
>();
const EMPTY_MESSAGE_STRUCTURE_TOKEN = Object.freeze({ kind: 'empty-message-structure' });
const emptySessionMessageStructureTokens = new Map<string, object>();
const EMPTY_MESSAGE_STRUCTURE_CHANGED_INDEXES: ReadonlySet<number> = new Set();
let homeStatusVersion = 0;

function messageStructureToken(list: readonly RemoteMessage[]): object {
  if (list.length === 0) return EMPTY_MESSAGE_STRUCTURE_TOKEN;
  let token = messageStructureTokens.get(list);
  if (!token) {
    token = {};
    messageStructureTokens.set(list, token);
  }
  return token;
}

function inheritMessageStructure(
  previous: readonly RemoteMessage[],
  next: readonly RemoteMessage[],
  changedIndex: number,
): void {
  messageStructureTokens.set(next, messageStructureToken(previous));
  const previousChangedIndexes = messageStructureChangedIndexes.get(previous)
    ?? EMPTY_MESSAGE_STRUCTURE_CHANGED_INDEXES;
  if (previousChangedIndexes.has(changedIndex)) {
    messageStructureChangedIndexes.set(next, previousChangedIndexes);
    return;
  }
  messageStructureChangedIndexes.set(next, new Set([
    ...previousChangedIndexes,
    changedIndex,
  ]));
}

function messageIdentityIndex(list: readonly RemoteMessage[]): ReadonlyMap<string, number> {
  const cached = messageIdentityIndexes.get(list);
  if (cached) return cached;
  const index = new Map<string, number>();
  for (let position = 0; position < list.length; position += 1) {
    const message = list[position];
    if (message.id && !index.has(message.id)) index.set(message.id, position);
    if (message.clientId && !index.has(message.clientId)) index.set(message.clientId, position);
  }
  messageIdentityIndexes.set(list, index);
  return index;
}

function inheritMessageIdentityIndex(
  previous: readonly RemoteMessage[],
  next: readonly RemoteMessage[],
  position: number,
): void {
  const cached = messageIdentityIndexes.get(previous);
  if (!cached) return;
  const before = previous[position];
  const after = next[position];
  if (before?.id !== after?.id || before?.clientId !== after?.clientId) return;
  messageIdentityIndexes.set(next, cached);
}

function isIntrinsicMessageWindowProtectedRow(message: RemoteMessage): boolean {
  return messageKey(message).startsWith('mobile-system-')
    || (message.role === 'user' && !message.id);
}

function messageListBudgetStats(list: readonly RemoteMessage[]): MessageListBudgetStats {
  const cached = messageListBudgetStatsCache.get(list);
  if (cached) return cached;
  let bytes = 0;
  let hasIntrinsicProtectedRows = false;
  for (const message of list) {
    bytes += estimateMessageBytes(message);
    hasIntrinsicProtectedRows ||= isIntrinsicMessageWindowProtectedRow(message);
  }
  const stats = { bytes, count: list.length, hasIntrinsicProtectedRows };
  messageListBudgetStatsCache.set(list, stats);
  return stats;
}

function inheritMessageListBudgetStats(
  previous: readonly RemoteMessage[],
  next: readonly RemoteMessage[],
  position: number,
): void {
  const cached = messageListBudgetStatsCache.get(previous);
  if (!cached) return;
  const before = previous[position];
  const after = next[position];
  if (!before || !after) return;
  const beforeIntrinsic = isIntrinsicMessageWindowProtectedRow(before);
  const afterIntrinsic = isIntrinsicMessageWindowProtectedRow(after);
  if (beforeIntrinsic && !afterIntrinsic) return;
  messageListBudgetStatsCache.set(next, {
    bytes: cached.bytes - estimateMessageBytes(before) + estimateMessageBytes(after),
    count: cached.count,
    hasIntrinsicProtectedRows: cached.hasIntrinsicProtectedRows || afterIntrinsic,
  });
}

function inheritMessageListBudgetStatsOnAppend(
  previous: readonly RemoteMessage[],
  next: readonly RemoteMessage[],
  appended: RemoteMessage,
): void {
  const cached = messageListBudgetStatsCache.get(previous);
  if (!cached) return;
  messageListBudgetStatsCache.set(next, {
    bytes: cached.bytes + estimateMessageBytes(appended),
    count: cached.count + 1,
    hasIntrinsicProtectedRows: cached.hasIntrinsicProtectedRows || isIntrinsicMessageWindowProtectedRow(appended),
  });
}

function bumpSessionRunning(sessionId?: string): void {
  if (sessionId) pendingRunningSubSessionIds.add(sessionId);
  else notifyAllRunningSubsPending = true;
}

function bumpHomeStatusVersion(): void {
  homeStatusVersion += 1;
  homeStatusNotifyPending = true;
}

function noteSessionStartingChanged(sessionId: string): void {
  bumpHomeStatusVersion();
  bumpSessionRunning(sessionId);
}

function settleSessionStarting(sessionId: string): boolean {
  const settled = startingSessions.settle(sessionId);
  if (settled) noteSessionStartingChanged(sessionId);
  return settled;
}

function settleSessionStartingResult(sessionId: string, completionToken: string | undefined): boolean {
  const settled = startingSessions.settleResult(sessionId, completionToken);
  if (settled) noteSessionStartingChanged(sessionId);
  return settled;
}

function settleSessionStartingTurnEnd(sessionId: string, userSendAt: unknown, turnEndedAtMs: number): boolean {
  const sentAtMs = typeof userSendAt === 'string' ? Date.parse(userSendAt) : Number.NaN;
  const settled = startingSessions.settleTurnEnd(sessionId, sentAtMs, turnEndedAtMs);
  if (settled) noteSessionStartingChanged(sessionId);
  return settled;
}

function recordInteractionChange(sessionId: string, key: string): void {
  const reads = pendingInteractionReads.get(sessionId);
  if (!reads) return;
  reads.version = {};
  reads.lastChangeByKey.set(key, reads.started);
}

function setPendingInteractionState(sessionId: string, next: PendingInteraction[]): void {
  pendingInteractions.set(sessionId, next);
  if (next.length === 0) knownEmptyPendingInteractions.add(sessionId);
  else knownEmptyPendingInteractions.delete(sessionId);
  bumpHomeStatusVersion();
}

function deletePendingInteractionState(sessionId: string): boolean {
  pendingInteractionReads.delete(sessionId);
  const clearedKnownEmpty = knownEmptyPendingInteractions.delete(sessionId);
  const changed = pendingInteractions.delete(sessionId) || clearedKnownEmpty;
  if (changed) bumpHomeStatusVersion();
  return changed;
}

const errorLiveActivityExpiresAt = new Map<string, number>();
const MAX_ERROR_LIVE_ACTIVITY_TIMER_MS = 2_147_483_647;
let errorLiveActivityExpiryTimer: ReturnType<typeof setTimeout> | null = null;

function clearErrorLiveActivityExpiryTimer(): void {
  if (errorLiveActivityExpiryTimer === null) return;
  clearTimeout(errorLiveActivityExpiryTimer);
  errorLiveActivityExpiryTimer = null;
}

function expireStaleErrorLiveActivities(now: number = Date.now()): void {
  clearErrorLiveActivityExpiryTimer();
  let changed = false;
  for (const [sessionId, expiresAt] of [...errorLiveActivityExpiresAt]) {
    if (expiresAt > now) continue;
    errorLiveActivityExpiresAt.delete(sessionId);
    const current = sessionLiveActivity.get(sessionId);
    if (current?.phase === 'error' && current.attention === true) {
      changed = true;
    }
  }
  scheduleErrorLiveActivityExpiryTimer();
  if (changed) {
    bumpHomeStatusVersion();
    emit();
  }
}

function scheduleErrorLiveActivityExpiryTimer(): void {
  clearErrorLiveActivityExpiryTimer();
  if (errorLiveActivityExpiresAt.size === 0) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const expiresAt of errorLiveActivityExpiresAt.values()) {
    if (expiresAt < earliest) earliest = expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.min(MAX_ERROR_LIVE_ACTIVITY_TIMER_MS, Math.max(0, earliest - Date.now()));
  errorLiveActivityExpiryTimer = setTimeout(() => {
    errorLiveActivityExpiryTimer = null;
    expireStaleErrorLiveActivities();
  }, delay);
}

function hasPendingActivityAfterTurn(sessionId: string, event: Record<string, unknown>): boolean {
  const projection = inputProjections.get(sessionId);
  if (event.type === 'error') return !!projection?.autoResumePending;
  const data = isRecord(event.data) ? event.data : null;
  if (data?.cancelled === true || data?.status === 'cancelled') return false;
  if (event.type === 'status' && event.source === 'claude-code' && data?.status === 'Done') return true;
  if (event.type === 'status' && data?.status === 'Done' && silentStopPending.has(sessionId)) return true;
  if (event.type === 'done' && data?.silentStop === true) {
    silentStopPending.add(sessionId);
    return true;
  }
  return !!projection && (!!projection.autoResumePending || projection.compactQueued === true || projection.pendingQueue.length > 0);
}

function deleteSessionLiveActivity(
  sessionId: string,
  options?: { preserveManualUnreadHold?: boolean },
): boolean {
  if (errorLiveActivityExpiresAt.delete(sessionId)) scheduleErrorLiveActivityExpiryTimer();
  if (!options?.preserveManualUnreadHold) {
    reconcileManualUnreadHoldsForActivity(sessionId, undefined);
  }
  silentStopPending.delete(sessionId);
  const changed = sessionLiveActivity.delete(sessionId);
  if (changed) bumpHomeStatusVersion();
  return changed;
}

function sessionById(sessionId: string): RemoteSession | undefined {
  return mergedSessionById.get(sessionId);
}

function readLiveInboxSignals(sessionId: string, deviceId: string): OfflineInboxSignals | undefined {
  const session = sessionById(sessionId);
  if (session && !isTaskListSession(session)) {
    const leadId = session.orcaRemoteLead?.leadSessionId ?? session.orcaLeadSessionId;
    return readWorkerInboxSignals(session, leadId ? sessionById(leadId) : undefined, remoteSessionStore);
  }
  const starting = startingSessions.has(sessionId);
  return readTaskInboxSignals({
    activity: starting ? null : remoteSessionStore.getSessionLiveActivity(sessionId),
    pendingInteractionCount: remoteSessionStore.getPendingInteractions(sessionId, deviceId).length,
    running: starting || remoteSessionStore.isSessionRunning(sessionId),
  });
}

function holdInboxSignals(sessionId: string, deviceId: string, signals: OfflineInboxSignals | undefined): boolean {
  const held = offlineInboxHold.hold(sessionId, deviceId, signals);
  if (held) bumpHomeStatusVersion();
  return held;
}

function releaseInboxSignals(sessionId: string): boolean {
  const released = offlineInboxHold.release(sessionId);
  if (released) bumpHomeStatusVersion();
  return released;
}

function releaseInboxSignalsWhere(matches: (sessionId: string, deviceId: string) => boolean): boolean {
  const released = offlineInboxHold.releaseWhere(matches);
  if (released) bumpHomeStatusVersion();
  return released;
}

function retentionForSession(sessionId: string): SessionRetentionKind {
  return classifySessionRetention(sessionById(sessionId), sessionsOpenedInDetail.has(sessionId));
}

function touchSessionAccess(sessionId: string): void {
  sessionLastAccessOrder.set(sessionId, ++nextSessionAccessOrder);
}

function estimateValueBytes(value: unknown, maxBytes = MESSAGE_BYTES_ESTIMATE_LIMIT): number {
  type ContainerFrame =
    | { kind: 'array'; value: readonly unknown[]; nextIndex: number }
    | { kind: 'object'; value: Record<string, unknown>; keys: string[]; nextIndex: number };

  if (maxBytes <= 0) return 0;
  const seen = new Set<object>();
  const frames: ContainerFrame[] = [];
  let bytes = 0;
  let current: unknown = value;

  while (true) {
    if (current == null) {
    } else if (typeof current === 'string') {
      bytes += current.length * 2;
    } else if (typeof current === 'number' || typeof current === 'boolean') {
      bytes += 16;
    } else if (typeof current !== 'object') {
      bytes += 8;
    } else if (!seen.has(current)) {
      seen.add(current);
      if (Array.isArray(current)) {
        bytes += 24;
        if (current.length > 0) {
          bytes += 8;
          frames.push({ kind: 'array', value: current, nextIndex: 1 });
          current = current[0];
          if (bytes >= maxBytes) return maxBytes;
          continue;
        }
      } else {
        const objectValue = current as Record<string, unknown>;
        const keys = Object.keys(objectValue);
        bytes += 32;
        if (keys.length > 0) {
          const key = keys[0]!;
          bytes += 16 + key.length * 2;
          frames.push({ kind: 'object', value: objectValue, keys, nextIndex: 1 });
          current = objectValue[key];
          if (bytes >= maxBytes) return maxBytes;
          continue;
        }
      }
    }

    if (bytes >= maxBytes) return maxBytes;
    let advanced = false;
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.kind === 'array' && frame.nextIndex < frame.value.length) {
        current = frame.value[frame.nextIndex];
        frame.nextIndex += 1;
        bytes += 8;
        advanced = true;
        break;
      }
      if (frame.kind === 'object' && frame.nextIndex < frame.keys.length) {
        const key = frame.keys[frame.nextIndex]!;
        frame.nextIndex += 1;
        current = frame.value[key];
        bytes += 16 + key.length * 2;
        advanced = true;
        break;
      }
      frames.pop();
    }
    if (!advanced) return bytes;
  }
}

function estimateMessageBytes(message: RemoteMessage): number {
  const cached = messageBytesEstimates.get(message);
  if (cached !== undefined) return cached;
  let bytes = MESSAGE_STRUCTURAL_BYTES_ESTIMATE;
  const addValue = (value: unknown): void => {
    if (value == null || bytes >= MESSAGE_BYTES_ESTIMATE_LIMIT) return;
    bytes += estimateValueBytes(value, MESSAGE_BYTES_ESTIMATE_LIMIT - bytes);
  };
  addValue(message.content);
  addValue(message.agentMeta);
  addValue(message.systemCardData);
  messageBytesEstimates.set(message, bytes);
  return bytes;
}

function isMessageWindowProtectedRow(sessionId: string, message: RemoteMessage): boolean {
  if (messageKey(message).startsWith('mobile-system-')) return true;
  if (isPendingLiveAssistantMessage(sessionId, message)) return true;
  return message.role === 'user' && !message.id;
}

function trimMessageWindow(
  sessionId: string,
  list: readonly RemoteMessage[],
  limit = MESSAGE_PAGE_SIZE,
): RemoteMessage[] {
  if (list.length <= limit) return [...list];
  const protectedRows: RemoteMessage[] = [];
  const evictableRows: RemoteMessage[] = [];
  for (const row of list) {
    if (isMessageWindowProtectedRow(sessionId, row)) protectedRows.push(row);
    else evictableRows.push(row);
  }
  const keepEvictable = Math.max(0, limit - protectedRows.length);
  return normalizeMessages([
    ...protectedRows,
    ...evictableRows.slice(Math.max(0, evictableRows.length - keepEvictable)),
  ]);
}

function hasComposerDraft(sessionId: string): boolean {
  if ((readComposerDraftSync(sessionId) ?? '').trim().length > 0) return true;
  const document = readComposerDocumentDraftSync(sessionId);
  if (document && composerDocumentHasContent(document)) return true;
  return getQuotes(sessionId).length > 0;
}

function sessionStoreProtected(
  sessionId: string,
  includeVisible = true,
  includeDrafts = true,
): boolean {
  if (includeVisible && sessionMessageLifecycle.isVisible(sessionId)) return true;
  if (readSessionRunStatus(sessionId).isRunning) return true;
  if (sessionMakerTurnRunning.get(sessionId) === true) return true;
  if ((pendingInteractions.get(sessionId)?.length ?? 0) > 0) return true;
  if (protectedQuestions.has(sessionId)) return true;
  if ((inputProjections.get(sessionId)?.pendingQueue.length ?? 0) > 0) return true;
  if (sessionMessageLifecycle.hasLocalWork(sessionId)) return true;
  if (includeDrafts && retentionForSession(sessionId) === 'regular' && hasComposerDraft(sessionId)) return true;
  return false;
}

function messageWriteAllowed(
  sessionId: string,
  authority?: SessionMessageAuthority,
): boolean {
  if (authority && (
    authority.sessionId !== sessionId
    || !sessionMessageLifecycle.canCommit(authority)
  )) return false;
  if (
    sessionMessageLifecycle.isVisible(sessionId)
    || sessionMessageLifecycle.hasLocalWork(sessionId)
  ) return true;
  if (retentionForSession(sessionId) === 'schedule') return false;
  return !sessionMessageLifecycle.hasEntered(sessionId);
}

function listMessageWriteAllowed(sessionId: string, deviceId?: string): boolean {
  const session = mergedSessionById.get(sessionId);
  return !!session && session.deviceLinkDeviceId === deviceId && session.status === 'active'
    && retentionForSession(sessionId) === 'regular';
}

function sessionStateWriteAllowed(sessionId: string, deviceId?: string): boolean {
  const indexedDeviceId = sessionDeviceIndex.get(sessionId);
  return !deviceId || !indexedDeviceId || indexedDeviceId === deviceId
    || mergedSessionById.get(sessionId)?.canonicalDeviceId === deviceId;
}

function sessionStateReadAllowed(sessionId: string, deviceId: string | undefined, sources: Map<string, string>): boolean {
  if (!deviceId) return true;
  if (!sessionStateWriteAllowed(sessionId, deviceId)) return false;
  const source = sources.get(sessionId);
  return !source || source === deviceId || (sessionDeviceIndex.has(sessionId) && sessionStateWriteAllowed(sessionId, source));
}

function clearSourcedSessionState(sessionId: string, sources: Map<string, string>): void {
  sources.delete(sessionId);
  if (sources === sessionInteractionSources) {
    prunePluginPublishDrafts(sessionId);
    deletePendingInteractionState(sessionId);
    pendingInteractionsAuthoritative.delete(sessionId);
    clearInteractionDismissals(sessionId);
  } else {
    suppressedSessionActivity.delete(sessionId);
    sessionActivityIncomingEpochs.delete(sessionId);
    deleteSessionLiveActivity(sessionId);
    writeSessionRunStatus(sessionId, EMPTY_SESSION_RUN_STATUS);
    writeMakerTurnRunning(sessionId, false);
    sessionHostTurns.forget(sessionId);
    sessionMakerActivityEpochs.delete(sessionId);
    sessionTurnBoundaryEpochs.delete(sessionId);
  }
}

function acceptSessionStateSource(
  sessionId: string,
  deviceId: string | undefined,
  sources: Map<string, string>,
): boolean {
  if (!sessionStateWriteAllowed(sessionId, deviceId)) return false;
  if (!deviceId) return true;
  const previous = sources.get(sessionId);
  if (previous && previous !== deviceId && !(sessionDeviceIndex.has(sessionId)
    && sessionStateWriteAllowed(sessionId, previous))) {
    clearSourcedSessionState(sessionId, sources);
    emit();
  }
  if (previous !== deviceId) {
    sources.set(sessionId, deviceId);
    if (sources === sessionInteractionSources
      ? pendingInteractions.has(sessionId)
      : sessionLiveActivity.has(sessionId) || sessionRunning.has(sessionId)) {
      bumpHomeStatusVersion();
      if (sources !== sessionInteractionSources && sessionRunning.has(sessionId)) {
        bumpSessionRunning(sessionId);
      }
    }
  }
  return true;
}

function normalizeWindowForRetention(
  sessionId: string,
  list: readonly RemoteMessage[],
): RemoteMessage[] {
  return retentionForSession(sessionId) === 'schedule'
    ? trimMessageWindow(sessionId, list)
    : [...list];
}

function clearSessionMessageCache(sessionId: string, deviceId?: string): void {
  const resolvedDeviceId = deviceId ?? sessionDeviceIndex.get(sessionId);
  if (!resolvedDeviceId) return;
  void replaceCachedSessionMessages(resolvedDeviceId, sessionId, []).catch(() => undefined);
}

function retainListMessageKeys(sessionId: string, added: string): void {
  const present = new Set((messages.get(sessionId) ?? []).map(messageKey));
  const keys = new Set([...(listMessageKeys.get(sessionId) ?? []), added].filter((key) => present.has(key)));
  if (keys.size > 0) listMessageKeys.set(sessionId, keys);
  else listMessageKeys.delete(sessionId);
}

function invalidateSessionMessageWindowState(
  sessionId: string,
  requestRefresh: boolean,
): boolean {
  let changed = messages.delete(sessionId);
  listMessageKeys.delete(sessionId);
  changed = livePlanSnapshots.delete(sessionId) || changed;
  changed = sessionTaskUpdates.delete(sessionId) || changed;
  changed = sessionParkedTaskUpdates.delete(sessionId) || changed;
  changed = sessionMessageSyncMarkers.delete(sessionId) || changed;
  changed = clearStreamingAssistantState(sessionId) || changed;
  changed = pendingLiveAssistantClientIds.delete(sessionId) || changed;
  changed = pendingHostAnchorLiveAssistantClientIds.delete(sessionId) || changed;
  changed = activePendingHostAnchorRoundIds.delete(sessionId) || changed;
  if (pendingTextDeltaBatches.has(sessionId)) {
    discardPendingTextDelta(sessionId);
    changed = true;
  }
  if (sessionWindowCoverage.has(sessionId)) changed = true;
  forgetWindowCoverage(sessionId);
  changed = sessionLiveStreamAcked.delete(sessionId) || changed;
  sessionLastAccessOrder.delete(sessionId);
  if (requestRefresh && !pendingRefreshSessions.has(sessionId)) {
    pendingRefreshSessions.set(sessionId, {});
    changed = true;
  } else if (!requestRefresh) {
    changed = pendingRefreshSessions.delete(sessionId) || changed;
  }
  return changed;
}

function removeSessionRuntimeState(sessionId: string): void {
  prunePluginPublishDrafts(sessionId);
  sessionRuntimeSources.delete(sessionId);
  sessionInteractionSources.delete(sessionId);
  protectedQuestions.delete(sessionId);
  visibleInteractionCache.delete(sessionId);
  clearRemoteHistoryViews(undefined, sessionId);
  void clearHistoryDisk(undefined, sessionId);
  invalidateSessionMessageWindowState(sessionId, false);
  emptySessionMessageStructureTokens.delete(sessionId);
  deletePendingInteractionState(sessionId);
  pendingInteractionsAuthoritative.delete(sessionId);
  inputProjections.delete(sessionId);
  inputProjectionRemoteEpochs.delete(sessionId);
  inputProjectionRemoteQueuedEvidence.delete(sessionId);
  bumpInputProjectionAuthorityEpoch(sessionId);
  suppressedSessionActivity.delete(sessionId);
  sessionActivityIncomingEpochs.delete(sessionId);
  deleteSessionLiveActivity(sessionId);
  if (sessionRunning.delete(sessionId)) {
    bumpHomeStatusVersion();
    bumpSessionRunning(sessionId);
  }
  sessionRunStatus.delete(sessionId);
  sessionMakerActivityEpochs.delete(sessionId);
  sessionTurnBoundaryEpochs.delete(sessionId);
  sessionMakerTurnRunning.delete(sessionId);
  sessionHostTurns.forget(sessionId);
  sessionMessageLifecycle.forget(sessionId);
  sessionsOpenedInDetail.delete(sessionId);
  sessionDeviceIndex.delete(sessionId);
  dropPendingTitlePreview(sessionId);
  const sessionPrefix = interactionResolveKey(sessionId, '');
  for (const key of interactionRevisionFloors.keys()) {
    if (key.startsWith(sessionPrefix)) interactionRevisionFloors.delete(key);
  }
  clearInteractionDismissals(sessionId);
}

function discardInteractionResolve(key: string): boolean {
  const changed = revertUnconfirmedPreview(key);
  inFlightInteractionResolves.delete(key);
  return changed;
}

function revertUnconfirmedPreview(key: string, closedQuestionId?: string): boolean {
  const flight = inFlightInteractionResolves.get(key);
  const entry = optimisticInteractionMessageRollbacks.get(key);
  optimisticInteractionMessageRollbacks.delete(key);
  if (!flight || flight.resolved || !entry || entry.answeredRemotely) return false;
  const rows = messages.get(entry.sessionId);
  const index = rows?.findIndex(row => row.content === entry.preview) ?? -1;
  if (!rows || index < 0) return false;
  const previous = entry.pending ?? (entry.existed ? entry.previous : undefined);
  const next = rows.slice();
  if (previous) {
    const content = closedQuestionId && isPendingInteractionContent(previous.content)
      ? buildResolvedInteractionContent('ask_user_question', closedQuestionId, undefined, { dismissed: true }, previous.content)
      : previous.content;
    next[index] = { ...previous, content, cacheReceipt: nextHistoryCacheReceipt() };
  } else next.splice(index, 1);
  messages.set(entry.sessionId, next);
  bumpMessageVersion(entry.sessionId);
  return true;
}

function clearInteractionDismissals(sessionId: string): void {
  invalidateInteractionBatchWatches(sessionId);
  const sessionPrefix = interactionResolveKey(sessionId, '');
  for (const key of inFlightInteractionResolves.keys()) if (key.startsWith(sessionPrefix)) discardInteractionResolve(key);
  for (const key of confirmedInteractionDismissals) if (key.startsWith(sessionPrefix)) confirmedInteractionDismissals.delete(key);
  for (const key of optimisticInteractionMessageRollbacks.keys()) {
    if (key.startsWith(sessionPrefix)) optimisticInteractionMessageRollbacks.delete(key);
  }
}

const MAX_ORPHAN_SESSION_METADATA_ENTRIES = 256;

function isSessionRetainedForMetadata(sessionId: string): boolean {
  return sessionDeviceIndex.has(sessionId)
    || sessionsOpenedInDetail.has(sessionId)
    || messages.has(sessionId)
    || sessionMessageLifecycle.isVisible(sessionId);
}

function pruneOrphanSessionMap<V>(map: Map<string, V>, onEvict?: (value: V) => void): void {
  if (map.size <= MAX_ORPHAN_SESSION_METADATA_ENTRIES) return;
  for (const [sessionId, value] of [...map]) {
    if (map.size <= MAX_ORPHAN_SESSION_METADATA_ENTRIES) break;
    if (isSessionRetainedForMetadata(sessionId)) continue;
    map.delete(sessionId);
    onEvict?.(value);
  }
}

function pruneOrphanSessionMetadata(): void {
  pruneOrphanSessionMap(sessionRunStatus);
  pruneOrphanSessionMap(sessionMakerActivityEpochs);
  pruneOrphanSessionMap(sessionTurnBoundaryEpochs);
  pruneOrphanSessionMap(sessionActivityIncomingEpochs);
  pruneOrphanSessionMap(inputProjections);
  pruneOrphanSessionMap(inputProjectionRemoteEpochs);
  pruneOrphanSessionMap(inputProjectionRemoteQueuedEvidence);
  pruneOrphanSessionMap(inputProjectionAuthorityEpochs, (epoch) => {
    if (epoch > inputProjectionAuthorityEpochFloor) inputProjectionAuthorityEpochFloor = epoch;
  });
  pruneOrphanSessionMap(emptySessionMessageStructureTokens);
  pruneOrphanSessionMap(sessionMessageSyncMarkers);
  pruneOrphanSessionMap(livePlanSnapshots);
  pruneOrphanSessionMap(sessionTaskUpdates);
  pruneOrphanSessionMap(sessionParkedTaskUpdates);
  if (confirmedInteractionDismissals.size > MAX_ORPHAN_SESSION_METADATA_ENTRIES) {
    for (const key of [...confirmedInteractionDismissals]) {
      if (confirmedInteractionDismissals.size <= MAX_ORPHAN_SESSION_METADATA_ENTRIES) break;
      const sep = key.indexOf('\u0000');
      const sessionId = sep >= 0 ? key.slice(0, sep) : key;
      if (isSessionRetainedForMetadata(sessionId)) continue;
      confirmedInteractionDismissals.delete(key);
    }
  }
  if (interactionRevisionFloors.size > MAX_ORPHAN_SESSION_METADATA_ENTRIES) {
    for (const key of [...interactionRevisionFloors.keys()]) {
      if (interactionRevisionFloors.size <= MAX_ORPHAN_SESSION_METADATA_ENTRIES) break;
      const sep = key.indexOf('\u0000');
      const sessionId = sep >= 0 ? key.slice(0, sep) : key;
      if (isSessionRetainedForMetadata(sessionId)) continue;
      interactionRevisionFloors.delete(key);
    }
  }
}

function discardTransportOwnedPendingSessionState(
  sessionId: string,
  deviceId: string,
): boolean {
  let changed = false;
  const batch = pendingTextDeltaBatches.get(sessionId);
  if (batch?.deviceId === deviceId) {
    discardPendingTextDelta(sessionId);
    changed = true;
  }
  const pendingAnchors = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  const pendingAnchorIds = new Set<string>();
  if (pendingAnchors) {
    for (const [id, identity] of pendingAnchors) {
      if (!identity.deviceIds.has(deviceId)) continue;
      if (identity.deviceIds.size > 1) {
        pendingAnchors.set(id, {
          ...identity,
          deviceIds: new Set([...identity.deviceIds].filter((candidate) => candidate !== deviceId)),
        });
        changed = true;
      } else {
        pendingAnchorIds.add(id);
      }
    }
  }
  const streamingDeviceIds = streamingAssistantDeviceIds.get(sessionId);
  if (streamingDeviceIds) {
    for (const [id, ownerDeviceId] of streamingDeviceIds) {
      if (ownerDeviceId === deviceId) pendingAnchorIds.add(id);
    }
  }
  if (pendingAnchorIds.size === 0) return changed;
  const existingMessages = messages.get(sessionId);
  if (existingMessages && pendingAnchorIds.size > 0) {
    const nextMessages = existingMessages.filter((message) => (
      !pendingAnchorIds.has(message.id) && !pendingAnchorIds.has(message.clientId)
    ));
    if (nextMessages.length !== existingMessages.length) {
      if (nextMessages.length > 0) messages.set(sessionId, nextMessages);
      else {
        messages.delete(sessionId);
        listMessageKeys.delete(sessionId);
      }
      changed = true;
    }
  }
  const pendingLiveIds = pendingLiveAssistantClientIds.get(sessionId);
  if (pendingLiveIds) {
    for (const id of pendingAnchorIds) pendingLiveIds.delete(id);
    if (pendingLiveIds.size === 0) pendingLiveAssistantClientIds.delete(sessionId);
  }
  const streamingClientId = streamingAssistantClientIds.get(sessionId);
  if (streamingClientId && pendingAnchorIds.has(streamingClientId)) {
    clearStreamingAssistantPointer(sessionId);
  }
  for (const id of pendingAnchorIds) forgetStreamingAssistantDeviceId(sessionId, id);
  if (pendingAnchors) {
    for (const id of pendingAnchorIds) pendingAnchors.delete(id);
    if (pendingAnchors.size === 0) {
      pendingHostAnchorLiveAssistantClientIds.delete(sessionId);
      activePendingHostAnchorRoundIds.delete(sessionId);
    } else {
      const activeRoundId = activePendingHostAnchorRoundIds.get(sessionId);
      if (
        activeRoundId !== undefined
        && ![...pendingAnchors.values()].some((identity) => (
          identity.unboundRoundId === activeRoundId
        ))
      ) {
        activePendingHostAnchorRoundIds.delete(sessionId);
      }
    }
  }
  return true;
}

function hasTransportOwnedSessionStateFromOtherDevice(
  sessionId: string,
  deviceId: string,
): boolean {
  const batchDeviceId = pendingTextDeltaBatches.get(sessionId)?.deviceId;
  if (batchDeviceId !== undefined && batchDeviceId !== deviceId) return true;
  const pendingAnchors = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (pendingAnchors && [...pendingAnchors.values()].some((identity) => (
    [...identity.deviceIds].some((ownerDeviceId) => ownerDeviceId !== deviceId)
  ))) return true;
  const streamingDeviceIds = streamingAssistantDeviceIds.get(sessionId);
  return streamingDeviceIds
    ? [...streamingDeviceIds.values()].some((ownerDeviceId) => ownerDeviceId !== deviceId)
    : false;
}

function releaseSessionDetailProjections(sessionId: string): boolean {
  let changed = livePlanSnapshots.delete(sessionId);
  changed = sessionTaskUpdates.delete(sessionId) || changed;
  changed = sessionParkedTaskUpdates.delete(sessionId) || changed;
  changed = sessionGoalStatus.delete(sessionId) || changed;
  changed = inputProjections.delete(sessionId) || changed;
  bumpInputProjectionAuthorityEpoch(sessionId);
  return changed;
}

function reclaimScheduleRuntimeMaps(sessionId: string): boolean {
  clearRemoteHistoryViews(undefined, sessionId);
  let changed = invalidateSessionMessageWindowState(sessionId, false);
  changed = releaseSessionDetailProjections(sessionId) || changed;
  return changed;
}

function enforceRegularMessageBudget(pressure?: { messageCacheMiBTotal: number; evictedCount: number }): boolean {
  const countLimit = pressure ? 0 : REGULAR_SESSION_GLOBAL_MESSAGE_BUDGET;
  const byteLimit = pressure ? 0 : REGULAR_SESSION_GLOBAL_MESSAGE_BYTES_BUDGET;
  let totalCount = 0;
  let totalBytes = 0;
  const candidates: Array<{
    sessionId: string;
    tier: number;
    accessOrder: number;
    count: number;
    bytes: number;
    hasProtectedRows: boolean;
  }> = [];
  for (const [sessionId, list] of messages) {
    if (retentionForSession(sessionId) !== 'regular') continue;
    const stats = messageListBudgetStats(list);
    totalCount += stats.count;
    totalBytes += stats.bytes;
    if (!isFocusedRecoverySession(sessionId) && !sessionStoreProtected(sessionId, true, !!pressure)) {
      candidates.push({
        sessionId,
        tier: hasComposerDraft(sessionId) ? 1 : 0,
        accessOrder: sessionLastAccessOrder.get(sessionId) ?? 0,
        count: stats.count,
        bytes: stats.bytes,
        hasProtectedRows: stats.hasIntrinsicProtectedRows
          || (pendingLiveAssistantClientIds.get(sessionId)?.size ?? 0) > 0,
      });
    }
  }
  if (pressure) pressure.messageCacheMiBTotal = Math.round(totalBytes / (1024 * 1024));
  if (totalCount <= countLimit && totalBytes <= byteLimit) return false;
  candidates.sort((left, right) => (left.tier - right.tier) || (left.accessOrder - right.accessOrder));
  let changed = false;
  for (const candidate of candidates) {
    if (totalCount <= countLimit && totalBytes <= byteLimit) break;
    if (candidate.hasProtectedRows) continue;
    if (!messages.delete(candidate.sessionId)) continue;
    listMessageKeys.delete(candidate.sessionId);
    if (pressure) pressure.evictedCount += 1;
    else clearRemoteHistoryViews(undefined, candidate.sessionId);
    pendingMessagePreviewSessionIds.add(candidate.sessionId);
    forgetWindowCoverage(candidate.sessionId);
    sessionLiveStreamAcked.delete(candidate.sessionId);
    releaseSessionDetailProjections(candidate.sessionId);
    totalCount -= candidate.count;
    totalBytes -= candidate.bytes;
    changed = true;
  }
  return changed;
}

function hiddenRegularWindowOverCap(sessionId: string, list: readonly RemoteMessage[]): boolean {
  return list.length > MESSAGE_PAGE_SIZE
    && retentionForSession(sessionId) === 'regular'
    && !sessionMessageLifecycle.isVisible(sessionId)
    && !sessionMessageLifecycle.hasLocalWork(sessionId);
}

function applyMessageWriteRetention(sessionId: string): void {
  touchSessionAccess(sessionId);
  const current = messages.get(sessionId);
  if (current && (
    retentionForSession(sessionId) === 'schedule'
    || hiddenRegularWindowOverCap(sessionId, current)
  )) {
    const trimmed = trimMessageWindow(sessionId, current);
    if (!remoteMessageListsEqual(current, trimmed)) {
      forgetWindowCoverage(sessionId);
      messages.set(sessionId, trimmed);
    }
  }
  enforceRegularMessageBudget();
}

let mergedSessions: RemoteSession[] = [];
let visibleSessions: RemoteSession[] = [];
const mergedSessionById = new Map<string, RemoteSession>();
const sideChatIdsByParent = new Map<string, string[]>();
const visibleSessionById = new Map<string, RemoteSession>();
const mergedSessionBySource = new WeakMap<RemoteSession, RemoteSession>();
let homeSessions: RemoteSession[] = [];
const SESSION_USAGE_FIELDS = new Set([
  'totalMoney',
  'totalCostUsd',
  'totalCostUsdIsApproximate',
  'totalTokenUsage',
  'contextTokens',
  'contextWindow',
]);
const SESSION_METADATA_FIELDS = new Set([
  'sideChatCount',
  ...SESSION_USAGE_FIELDS,
  'title',
  'updatedAt',
  'userSendAt',
  'preview',
  'summary',
  'lastActivityAt',
  'activeTurnStartedAt',
  'interruptedTurnStartedAt',
  'interruptedAwaitingAnswerAt',
  'lastTurnEndedAt',
  'clearedAt',
  'sdkSessionId',
  '_count',
  'model',
  'providerId',
  'effort',
  'permissionMode',
  'fastMode',
  'planModeEnabled',
  'runtimeGeneration',
  'runtimeBaseline',
  'runtimeEffective',
  'runtimePending',
  'agentSwitchIntent',
  'pluginEngineSwitchIntent',
  'pluginEngineDisplay',
  'remoteModelDisplay',
  'modelGroupBinding',
  'snoozedUntil',
  'snoozedAt',
  'inboxHandledAt',
  'imInboxBound',
  'imAttached',
  'taskMove',
  'imChannel',
  'tags',
  'hasDraft',
  'hasPausedQueue',
  'composerDraft',
]);
const homeSessionProjectionCache = new Map<string, {
  source: RemoteSession;
  intent: OfflineInboxIntent | undefined;
  projected: RemoteSession;
}>();

function reconcileHomeSessions(): void {
  const activeSessionIds = new Set<string>();
  const next = visibleSessions.map((session) => {
    activeSessionIds.add(session.id);
    const intent = getMobileOfflineInboxIntent(
      session.canonicalDeviceId ?? session.deviceLinkDeviceId,
      session.id,
    );
    const cached = homeSessionProjectionCache.get(session.id);
    if (cached?.source === session && cached.intent === intent) return cached.projected;

    let projected = { ...session };
    delete projected.totalMoney;
    delete projected.totalCostUsd;
    delete projected.totalCostUsdIsApproximate;
    delete projected.totalTokenUsage;
    delete projected.contextTokens;
    delete projected.contextWindow;
    projected = projectSessionWithOfflineInboxIntent(projected, intent);
    const stableProjected = cached && remoteSessionEqual(cached.projected, projected)
      ? cached.projected
      : projected;
    homeSessionProjectionCache.set(session.id, { source: session, intent, projected: stableProjected });
    return stableProjected;
  });
  for (const sessionId of homeSessionProjectionCache.keys()) {
    if (!activeSessionIds.has(sessionId)) homeSessionProjectionCache.delete(sessionId);
  }
  if (sameElementRefs(homeSessions, next)) return;
  homeSessions = next;
  bumpHomeStatusVersion();
}

subscribeMobileOfflineInboxIntents(() => {
  reconcileHomeSessions();
  emit();
});
let messageVersion = 0;
let runningStepVersion = 0;
let storeVersion = 0;
let emitBatchDepth = 0;
let emitBatchPending = false;
const RUNNING_ACTIVITY_EMIT_WINDOW_MS = 200;
const TERMINAL_ACTIVITY_BURST_THRESHOLD = 3;
const TERMINAL_ACTIVITY_BURST_RESET_MS = 50;
const TERMINAL_ACTIVITY_EMIT_WINDOW_MS = 100;
const SESSION_PATCH_EMIT_WINDOW_MS = 100;
let runningActivityEmitTimer: ReturnType<typeof setTimeout> | null = null;
let terminalActivityEmitTimer: ReturnType<typeof setTimeout> | null = null;
let sessionPatchEmitTimer: ReturnType<typeof setTimeout> | null = null;
let lastSessionPatchEmitAt = Number.NEGATIVE_INFINITY;
let terminalActivityBurstCount = 0;
let lastTerminalActivityEmitAt = Number.NEGATIVE_INFINITY;

type LiveRowCreatedAtAnchor = {
  createdAt: string | undefined;
  provisional: boolean;
};

function liveRowCreatedAtAnchor(sessionId: string): LiveRowCreatedAtAnchor {
  const pendingHostAnchorIds = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  const session = sessionById(sessionId);
  const authoritativeMessages = (messages.get(sessionId) ?? []).filter((message) => {
    const isPendingHostAnchor = pendingHostAnchorIds?.has(message.id) === true
      || pendingHostAnchorIds?.has(message.clientId) === true;
    const isLocalSystemCard = message.systemCardType !== undefined
      && (message.id.startsWith('mobile-system-') || message.clientId.startsWith('mobile-system-'));
    return !isPendingHostAnchor && !isLocalSystemCard;
  });
  const messageWatermark = newestCreatedAt(authoritativeMessages);
  if (messageWatermark) {
    const latestAuthoritativeMessage = authoritativeMessages[authoritativeMessages.length - 1];
    const newerUserSendAt = session?.userSendAt
      && session.userSendAt.localeCompare(messageWatermark) > 0
      ? session.userSendAt
      : undefined;
    return {
      createdAt: newerUserSendAt ?? messageWatermark,
      provisional: newerUserSendAt !== undefined || latestAuthoritativeMessage?.role !== 'user',
    };
  }
  return {
    createdAt: session?.userSendAt ?? session?.updatedAt ?? session?.createdAt,
    provisional: true,
  };
}

function latestUserSendAt(sessionId: string): string | undefined {
  return sessionById(sessionId)?.userSendAt ?? undefined;
}

function authoritativeSessionDeviceId(sessionId: string): string | undefined {
  if (!deviceList) return undefined;
  const session = sessionById(sessionId);
  const canonicalDeviceId = session?.canonicalDeviceId;
  if (canonicalDeviceId && deviceList.some((device) => device.deviceId === canonicalDeviceId)) {
    return canonicalDeviceId;
  }
  const indexedDeviceId = sessionDeviceIndex.get(sessionId);
  return indexedDeviceId && deviceList.some((device) => device.deviceId === indexedDeviceId)
    ? indexedDeviceId
    : undefined;
}

function userMessageMatchesLatestSend(sessionId: string, message: RemoteMessage): boolean {
  if (message.role !== 'user') return false;
  const userSendAt = latestUserSendAt(sessionId);
  return Boolean(userSendAt && message.createdAt.localeCompare(userSendAt) >= 0);
}

function userMessageCanConsumePendingLiveReply(
  sessionId: string,
  message: RemoteMessage,
): boolean {
  if (message.role !== 'user') return false;
  const userSendAt = latestUserSendAt(sessionId);
  return !userSendAt
    || message.createdAt.localeCompare(userSendAt) >= 0
    || hasOfflineUnboundPendingHostAnchor(sessionId);
}

export interface RemoteDeviceDirectoryEntry {
  deviceId: string;
  name: string;
  online?: boolean;
  isSelf?: boolean;
}

export interface RemoteDeviceDirectorySnapshot {
  devices: readonly RemoteDeviceDirectoryEntry[];
  authoritative: boolean;
  complete: boolean;
}

const EMPTY_DEVICE_IDENTITY: readonly { deviceId: string; name: string }[] = [];
let deviceList: readonly { deviceId: string; name: string }[] | null = null;
let deviceDirectory: RemoteDeviceDirectorySnapshot | null = null;
const pinnedLegacyHistorySessions = new Map<string, string>();

function sessionDeviceIdentity(): {
  devices: readonly { deviceId: string; name: string }[];
  directoryDevices: readonly RemoteDeviceDirectoryEntry[];
  identity: ReturnType<typeof buildDeviceIdentity> | null;
} {
  const directoryDevices = deviceDirectory?.devices ?? [];
  const mergedDevices = deviceDirectory?.authoritative
    ? directoryDevices
    : directoryDevices.length > 0
      ? [
          ...directoryDevices,
          ...(deviceList ?? []).filter(
            (device) => !directoryDevices.some((entry) => entry.deviceId === device.deviceId),
          ),
        ]
      : (deviceList ?? []);
  const rawIdentities = [
    ...[...shards.values()].map((s) => ({ deviceId: s.deviceId, name: s.deviceName })),
    ...(deviceDirectory?.authoritative && deviceList ? deviceList : []),
  ];
  const identity = mergedDevices.length
    ? buildDeviceIdentity(mergedDevices, rawIdentities)
    : null;
  return { devices: mergedDevices, directoryDevices, identity };
}
let conversationSearchDeviceModels: readonly {
  canOpen: boolean;
  deviceId: string;
  name: string | null;
  state: string;
}[] = [];

const HOME_LIST_BACKGROUND_WINDOW_MS = 200;
const HOME_LIST_RESUME_WINDOW_MS = 800;
const HOME_LIST_RESUME_SETTLE_MS = 4_000;
let homeListSettlesAt = 0;
const homeListSubs = new Set<() => void>();
let homeListUpdates: (() => void)[] = [];
let homeListPublishTimer: ReturnType<typeof setTimeout> | null = null;
let publishedHomeSessions = homeSessions;
let publishedHomeStatusVersion = homeStatusVersion;
let backgroundUpdateDepth = 0;

const publishHomeList = timedStallWork('store_notify', function (): void {
  if (homeListPublishTimer !== null) {
    clearTimeout(homeListPublishTimer);
    homeListPublishTimer = null;
  }
  publishedHomeSessions = homeSessions;
  publishedHomeStatusVersion = homeStatusVersion;
  const updates = homeListUpdates;
  homeListUpdates = [];
  for (const update of updates) update();
  for (const sub of homeListSubs) sub();
});

function publishHomeListSoon(): void {
  homeListPublishTimer ??= setTimeout(publishHomeList,
    Date.now() < homeListSettlesAt ? HOME_LIST_RESUME_WINDOW_MS : HOME_LIST_BACKGROUND_WINDOW_MS);
}

function updateInBackground<T>(work: () => T): T {
  backgroundUpdateDepth += 1;
  try {
    return work();
  } finally {
    backgroundUpdateDepth -= 1;
  }
}

const emitNow = timedStallWork('store_notify', function (): void {
  if (runningActivityEmitTimer !== null) {
    clearTimeout(runningActivityEmitTimer);
    runningActivityEmitTimer = null;
  }
  if (terminalActivityEmitTimer !== null) {
    clearTimeout(terminalActivityEmitTimer);
    terminalActivityEmitTimer = null;
  }
  if (sessionPatchEmitTimer !== null) {
    clearTimeout(sessionPatchEmitTimer);
    sessionPatchEmitTimer = null;
  }
  const notifyHomeStatus = homeStatusNotifyPending;
  const notifySessionCatalog = sessionCatalogNotifyPending;
  const notifyAllRunningSubs = notifyAllRunningSubsPending;
  const changedRunningSubSessionIds = [...pendingRunningSubSessionIds];
  const notifyAllUsageSubs = notifyAllUsageSubsPending;
  const changedUsageSubSessionIds = [...pendingUsageSubSessionIds];
  const notifyAllMessagePreviews = notifyAllMessagePreviewsPending;
  const changedPreviewSessionIds = [...pendingMessagePreviewSessionIds];
  const notifyAllMessageSubs = notifyAllMessageSubsPending;
  const changedMessageSubSessionIds = [...pendingMessageSubSessionIds];
  homeStatusNotifyPending = false;
  sessionCatalogNotifyPending = false;
  notifyAllRunningSubsPending = false;
  pendingRunningSubSessionIds.clear();
  notifyAllUsageSubsPending = false;
  pendingUsageSubSessionIds.clear();
  notifyAllMessagePreviewsPending = false;
  pendingMessagePreviewSessionIds.clear();
  notifyAllMessageSubsPending = false;
  pendingMessageSubSessionIds.clear();
  storeVersion += 1;
  for (const sub of subs) sub();
  if (notifyHomeStatus) {
    for (const sub of homeStatusSubs) sub();
    if (backgroundUpdateDepth > 0) publishHomeListSoon();
    else publishHomeList();
  }
  if (notifySessionCatalog) {
    for (const sub of sessionCatalogSubs) sub();
  }
  if (notifyAllRunningSubs || changedRunningSubSessionIds.length > 0) {
    const runningCallbacks = new Set<() => void>();
    if (notifyAllRunningSubs) {
      for (const sessionSubs of sessionRunningSubs.values()) {
        for (const sub of sessionSubs) runningCallbacks.add(sub);
      }
    } else {
      for (const sessionId of changedRunningSubSessionIds) {
        for (const sub of sessionRunningSubs.get(sessionId) ?? []) {
          runningCallbacks.add(sub);
        }
      }
    }
    for (const sub of runningCallbacks) sub();
  }
  if (notifyAllUsageSubs || changedUsageSubSessionIds.length > 0) {
    const usageCallbacks = new Set<() => void>();
    if (notifyAllUsageSubs) {
      for (const sessionSubs of sessionUsageSubs.values()) {
        for (const sub of sessionSubs) usageCallbacks.add(sub);
      }
    } else {
      for (const sessionId of changedUsageSubSessionIds) {
        for (const sub of sessionUsageSubs.get(sessionId) ?? []) {
          usageCallbacks.add(sub);
        }
      }
    }
    for (const sub of usageCallbacks) sub();
  }
  if (notifyAllMessageSubs || changedMessageSubSessionIds.length > 0) {
    const messageCallbacks = new Set<() => void>();
    if (notifyAllMessageSubs) {
      for (const sessionSubs of sessionMessageSubs.values()) {
        for (const sub of sessionSubs) messageCallbacks.add(sub);
      }
    } else {
      for (const sessionId of changedMessageSubSessionIds) {
        for (const sub of sessionMessageSubs.get(sessionId) ?? []) {
          messageCallbacks.add(sub);
        }
      }
    }
    for (const sub of messageCallbacks) sub();
  }
  const previewCallbacks = new Set<() => void>();
  if (notifyAllMessagePreviews) {
    for (const sessionSubs of sessionMessagePreviewSubs.values()) {
      for (const sub of sessionSubs) previewCallbacks.add(sub);
    }
  } else {
    for (const sessionId of changedPreviewSessionIds) {
      for (const sub of sessionMessagePreviewSubs.get(sessionId) ?? []) {
        previewCallbacks.add(sub);
      }
    }
  }
  for (const sub of previewCallbacks) sub();
});

function emit(): void {
  if (emitBatchDepth > 0) {
    emitBatchPending = true;
    return;
  }
  emitNow();
}

function emitRunningActivitySoon(): void {
  if (emitBatchDepth > 0) {
    emitBatchPending = true;
    return;
  }
  if (runningActivityEmitTimer !== null) return;
  runningActivityEmitTimer = setTimeout(() => {
    runningActivityEmitTimer = null;
    emit();
  }, RUNNING_ACTIVITY_EMIT_WINDOW_MS);
}

function emitTerminalActivity(): void {
  if (emitBatchDepth > 0) {
    emitBatchPending = true;
    return;
  }
  const now = Date.now();
  if (now - lastTerminalActivityEmitAt > TERMINAL_ACTIVITY_BURST_RESET_MS) {
    terminalActivityBurstCount = 0;
  }
  terminalActivityBurstCount += 1;
  lastTerminalActivityEmitAt = now;
  if (terminalActivityBurstCount < TERMINAL_ACTIVITY_BURST_THRESHOLD && terminalActivityEmitTimer === null) {
    emit();
    return;
  }
  if (terminalActivityEmitTimer !== null) return;
  terminalActivityEmitTimer = setTimeout(() => {
    terminalActivityEmitTimer = null;
    terminalActivityBurstCount = 0;
    emit();
  }, TERMINAL_ACTIVITY_EMIT_WINDOW_MS);
}

function emitSessionPatch(): void {
  if (sessionPatchEmitTimer !== null) return;
  const now = Date.now();
  const elapsedMs = now - lastSessionPatchEmitAt;
  if (elapsedMs < 0 || elapsedMs >= SESSION_PATCH_EMIT_WINDOW_MS) {
    lastSessionPatchEmitAt = now;
    emitNow();
    return;
  }
  sessionPatchEmitTimer = setTimeout(() => {
    sessionPatchEmitTimer = null;
    lastSessionPatchEmitAt = Date.now();
    emit();
  }, SESSION_PATCH_EMIT_WINDOW_MS - elapsedMs);
}

function batchSessionPatch(work: () => void): void {
  emitBatchDepth += 1;
  try {
    work();
  } finally {
    emitBatchDepth -= 1;
    if (emitBatchDepth === 0 && emitBatchPending) {
      emitBatchPending = false;
      emitSessionPatch();
    }
  }
}

function batch<T>(work: () => T): T {
  emitBatchDepth += 1;
  try {
    return work();
  } finally {
    emitBatchDepth -= 1;
    if (emitBatchDepth === 0 && emitBatchPending) {
      emitBatchPending = false;
      emitNow();
    }
  }
}

function bumpInputProjectionAuthorityEpoch(sessionId: string): number {
  const epoch = ++nextInputProjectionAuthorityEpoch;
  inputProjectionAuthorityEpochs.set(sessionId, epoch);
  return epoch;
}

function recordInputProjectionRemoteEvidence(sessionId: string, clientIds: Iterable<string>, settled = false): void {
  const epoch = ++nextInputProjectionRemoteEpoch;
  inputProjectionRemoteEpochs.set(sessionId, epoch);
  let evidence = inputProjectionRemoteQueuedEvidence.get(sessionId);
  for (const clientId of clientIds) {
    inputProjectionRemoteQueuedEvidence.set(sessionId, evidence ??= new Map<string, number>());
    evidence.delete(clientId);
    evidence.set(clientId, settled ? -epoch : epoch);
  }
  while (evidence && evidence.size > INPUT_PROJECTION_REMOTE_EVIDENCE_LIMIT) evidence.delete(evidence.keys().next().value!);
}

function settleInputProjectionClientIds(
  sessionId: string,
  settledClientIds: ReadonlySet<string>,
): boolean {
  if (settledClientIds.size === 0) return false;
  recordInputProjectionRemoteEvidence(sessionId, settledClientIds, true);
  const current = inputProjections.get(sessionId);
  const pendingQueue = current?.pendingQueue.filter(
    (item) => !settledClientIds.has(item.clientId),
  );
  const projectionChanged = Boolean(current && pendingQueue?.length !== current.pendingQueue.length);
  if (!projectionChanged || !current || !pendingQueue) return false;
  const { queueReceipt, ...rest } = current;
  const next: InputProjection = { ...rest, pendingQueue };
  if (queueReceipt) {
    const clientIds = queueReceipt.clientIds.filter(id => !settledClientIds.has(id));
    if (clientIds.length) next.queueReceipt = { ...queueReceipt, clientIds };
  }
  inputProjections.set(sessionId, next);
  bumpInputProjectionAuthorityEpoch(sessionId);
  return true;
}

function settleInputProjectionFromMessages(
  sessionId: string, list: readonly RemoteMessage[],
): boolean {
  const tracked = new Set(inputProjections.get(sessionId)?.pendingQueue.map((item) => item.clientId) ?? []);
  for (const [clientId, epoch] of inputProjectionRemoteQueuedEvidence.get(sessionId) ?? []) if (epoch > 0) tracked.add(clientId);
  if (tracked.size === 0) return false;
  const settled = new Set(list
    .filter((message) => message.role === 'user' && tracked.has(message.clientId))
    .map((message) => message.clientId));
  return settleInputProjectionClientIds(sessionId, settled);
}

function invalidateInputProjectionForOffline(sessionId: string): boolean {
  recordInputProjectionRemoteEvidence(sessionId, []);
  return inputProjections.delete(sessionId);
}

function commitInputProjection(sessionId: string, next: InputProjection, source?: QueueProjectionSource): boolean {
  const previous = inputProjections.get(sessionId);
  const known = previous?.clearBoundary;
  const incoming = next.clearBoundary;
  if (next.sessionId !== sessionId || !incoming) {
    if (known) next.clearBoundary = known;
    else delete next.clearBoundary;
  } else if (known?.deviceId === incoming.deviceId && known.value !== null) {
    incoming.value = Math.max(known.value, incoming.value ?? 0);
  }
  if (next.sessionId === sessionId && next.restoredQuestionClientIds === undefined && previous?.restoredQuestionClientIds
    && (!known || !incoming || known.deviceId === incoming.deviceId)) {
    next.restoredQuestionClientIds = previous.restoredQuestionClientIds;
    if (previous.restoredQuestionBatch) next.restoredQuestionBatch = previous.restoredQuestionBatch;
  }
  if (next.sessionId === sessionId && next.pendingQueue.length) {
    const ids = next.pendingQueue.map(item => item.clientId);
    if (source) {
      next.queueReceipt = { ...source, clientIds: ids };
    } else if (previous?.queueReceipt) {
      const retained = new Set(previous.queueReceipt.clientIds);
      const clientIds = ids.filter(id => retained.has(id));
      if (clientIds.length) next.queueReceipt = { ...previous.queueReceipt, clientIds };
    }
  }
  const startingSettled = source !== undefined && isInputHeldByHost(next) && settleSessionStarting(sessionId);
  if (deepValueEqual(inputProjections.get(sessionId) ?? EMPTY_INPUT_PROJECTION, next)) {
    if (next.pendingQueue.length === 0) sessionMessageLifecycle.retryPendingReclaim(sessionId);
    if (startingSettled) emit();
    return false;
  }
  inputProjections.set(sessionId, next);
  for (const sub of inputProjectionSubs.get(sessionId) ?? []) sub(next);
  if (next.pendingQueue.length === 0) sessionMessageLifecycle.retryPendingReclaim(sessionId);
  emit();
  return true;
}

function parseIsoTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sessionActivityTimestampMs(session: RemoteSession): number {
  return Math.max(
    parseIsoTimestampMs(session.updatedAt),
    parseIsoTimestampMs(session.userSendAt),
    parseIsoTimestampMs(session.createdAt),
  );
}

function deviceOnlineRank(deviceId: string, canonicalDeviceId: string): number {
  const match = deviceDirectory?.devices.find(
    (device) => device.deviceId === deviceId || device.deviceId === canonicalDeviceId,
  );
  if (match?.online === true) return 2;
  if (match?.online === false) return 0;
  return 1;
}

interface DuplicateSessionCandidate {
  session: RemoteSession;
  physicalDeviceId: string;
  known: boolean;
  live: boolean;
  onlineRank: number;
  canonicalDeviceId: string;
}

function shouldReplaceDuplicateSession(
  existing: DuplicateSessionCandidate,
  incoming: DuplicateSessionCandidate,
): boolean {
  if (incoming.known !== existing.known) return incoming.known;
  const incomingActivityMs = sessionActivityTimestampMs(incoming.session);
  const existingActivityMs = sessionActivityTimestampMs(existing.session);
  if (incomingActivityMs !== existingActivityMs) return incomingActivityMs > existingActivityMs;
  if (incoming.live !== existing.live) return incoming.live;
  if (incoming.onlineRank !== existing.onlineRank) return incoming.onlineRank > existing.onlineRank;
  const incomingCount = incoming.session._count?.messages ?? -1;
  const existingCount = existing.session._count?.messages ?? -1;
  if (incomingCount !== existingCount) return incomingCount > existingCount;
  return false;
}

function mergeSessionSource(
  source: RemoteSession,
  canonicalDeviceId: string,
  prev: RemoteSession | undefined,
): { merged: RemoteSession; same: boolean } {
  const titlePreviewPending = pendingTitlePreview.has(source.id);
  if (prev && !titlePreviewPending && mergedSessionBySource.get(source) === prev
    && prev.canonicalDeviceId === canonicalDeviceId) return { merged: prev, same: true };
  const projected = applyPendingTitlePreview(
    source.canonicalDeviceId === canonicalDeviceId ? source : { ...source, canonicalDeviceId },
  );
  const same = prev !== undefined && remoteSessionEqual(prev, projected);
  const merged = same ? prev : projected;
  if (!titlePreviewPending) mergedSessionBySource.set(source, merged);
  return { merged, same };
}

function applyPendingSideChatCounts(byId: Map<string, DuplicateSessionCandidate>): void {
  if (!pendingSideChatCounts.size) return;
  const updated = new Map<DeviceShard, Map<string, RemoteSession>>();
  for (const [key, pending] of pendingSideChatCounts) {
    const parent = byId.get(pending.parentId);
    if (!parent || (parent.physicalDeviceId !== pending.deviceId && parent.canonicalDeviceId !== pending.deviceId)) continue;
    pendingSideChatCounts.delete(key);
    const shard = shards.get(parent.physicalDeviceId);
    if (!shard || pending.order <= appliedSideChatCountOrder(shard.deviceId, pending.parentId)) continue;
    advanceSideChatCountOrder(shard, pending.parentId, pending.order);
    if (parent.session.sideChatCount === pending.count) continue;
    parent.session = { ...parent.session, sideChatCount: pending.count };
    const rows = updated.get(shard) ?? new Map<string, RemoteSession>();
    rows.set(pending.parentId, parent.session);
    updated.set(shard, rows);
  }
  for (const [shard, rows] of updated) {
    shard.sessions = shard.sessions.map(row => rows.get(row.id) ?? row);
  }
}

function recomputeSessions(): void {
  const previousRetention = new Map(
    mergedSessions.map((session) => [session.id, retentionForSession(session.id)] as const),
  );
  const previousStatusOwnership = new Map<string, { indexed?: string; canonical?: string }>();
  for (const sessionId of pendingInteractions.keys()) {
    previousStatusOwnership.set(sessionId, {
      indexed: sessionDeviceIndex.get(sessionId),
      canonical: mergedSessionById.get(sessionId)?.canonicalDeviceId,
    });
  }
  for (const sessionId of sessionLiveActivity.keys()) {
    if (previousStatusOwnership.has(sessionId)) continue;
    previousStatusOwnership.set(sessionId, {
      indexed: sessionDeviceIndex.get(sessionId),
      canonical: mergedSessionById.get(sessionId)?.canonicalDeviceId,
    });
  }
  sessionDeviceIndex.clear();
  const { identity } = sessionDeviceIdentity();
  const byId = new Map<string, DuplicateSessionCandidate>();
  for (const shard of shards.values()) {
    const canonicalDeviceId = identity
      ? resolveCanonicalDeviceId(shard.deviceId, shard.deviceName, identity) ?? shard.deviceId
      : shard.deviceId;
    const known = identity ? identity.knownDeviceIds.has(shard.deviceId) : false;
    const onlineRank = deviceOnlineRank(shard.deviceId, canonicalDeviceId);
    for (const session of shard.sessions) {
      const candidate: DuplicateSessionCandidate = {
        session,
        physicalDeviceId: shard.deviceId,
        known,
        live: session.cacheSeeded !== true,
        onlineRank,
        canonicalDeviceId,
      };
      const existing = byId.get(session.id);
      if (existing && !shouldReplaceDuplicateSession(existing, candidate)) continue;
      byId.set(session.id, candidate);
    }
  }
  applyPendingSideChatCounts(byId);
  const next: RemoteSession[] = [];
  for (const { session: source, physicalDeviceId, canonicalDeviceId } of byId.values()) {
    const prev = mergedSessionById.get(source.id);
    const { merged: session, same } = mergeSessionSource(source, canonicalDeviceId, prev);
    if (!same) pendingMessagePreviewSessionIds.add(session.id);
    next.push(session);
    sessionDeviceIndex.set(session.id, physicalDeviceId);
    const activity = sessionLiveActivity.get(session.id);
    if (activity?.phase === 'error' && activity.attention && sessionRuntimeSources.get(session.id) === physicalDeviceId) {
      const errorAttention = reconcileLegacySessionErrorDeadline(activity.errorAttention, session);
      if (errorAttention !== activity.errorAttention) {
        const updated = { ...activity, errorAttention };
        sessionLiveActivity.set(session.id, updated);
        syncLiveActivityErrorExpiry(session.id, updated);
        bumpHomeStatusVersion();
      }
    }
  }
  for (const sessionId of [...sessionLiveActivity.keys()]) {
    if (!sessionDeviceIndex.has(sessionId)) {
      const sourceDevice = sessionRuntimeSources.get(sessionId);
      const keepUnlistedRunning = !previousStatusOwnership.get(sessionId)?.indexed
        && sessionRunning.get(sessionId) === true
        && !!sourceDevice
        && shards.has(sourceDevice);
      if (!keepUnlistedRunning) deleteSessionLiveActivity(sessionId);
    }
  }
  const previousSubscribedUsage = sessionUsageSubs.size > 0
    ? new Map<string, RemoteSessionUsage | undefined>(
      [...sessionUsageSubs.keys()].map((id) => {
        const prev = mergedSessionById.get(id);
        return [id, prev ? {
          totalCostUsd: prev.totalCostUsd,
          totalCostUsdIsApproximate: prev.totalCostUsdIsApproximate,
          totalMoney: prev.totalMoney,
          totalTokenUsage: prev.totalTokenUsage,
        } : undefined];
      }),
    )
    : null;
  const sessionsChanged = !sameElementRefs(mergedSessions, next);
  if (sessionsChanged) {
    mergedSessions = next;
    sessionCatalogNotifyPending = true;
    mergedSessionById.clear();
    sideChatIdsByParent.clear();
    for (const session of mergedSessions) {
      mergedSessionById.set(session.id, session);
      if (session.source !== 'side-chat' || !session.parentSessionId) continue;
      const ids = sideChatIdsByParent.get(session.parentSessionId);
      if (ids) ids.push(session.id);
      else sideChatIdsByParent.set(session.parentSessionId, [session.id]);
    }
  }
  reconcileVisibleSessions();
  if (previousSubscribedUsage) {
    for (const [id, prevUsage] of previousSubscribedUsage) {
      const nextSession = mergedSessionById.get(id);
      const nextUsage: RemoteSessionUsage = nextSession
        ? {
          totalCostUsd: nextSession.totalCostUsd,
          totalCostUsdIsApproximate: nextSession.totalCostUsdIsApproximate,
          totalMoney: nextSession.totalMoney,
          totalTokenUsage: nextSession.totalTokenUsage,
        }
        : EMPTY_SESSION_USAGE;
      if (!sessionUsageEqual(prevUsage ?? EMPTY_SESSION_USAGE, nextUsage)) {
        pendingUsageSubSessionIds.add(id);
      }
    }
  }
  for (const [sessionId, previous] of previousStatusOwnership) {
    if (sessionDeviceIndex.get(sessionId) !== previous.indexed
      || mergedSessionById.get(sessionId)?.canonicalDeviceId !== previous.canonical) {
      bumpHomeStatusVersion();
      break;
    }
  }
  for (const sources of [sessionRuntimeSources, sessionInteractionSources]) {
    for (const [sessionId, deviceId] of sources) {
      if (sessionDeviceIndex.has(sessionId) && !sessionStateWriteAllowed(sessionId, deviceId)) {
        clearSourcedSessionState(sessionId, sources);
      }
    }
  }
  releaseInboxSignalsWhere((sessionId, deviceId) =>
    !sessionDeviceIndex.has(sessionId) || !sessionStateWriteAllowed(sessionId, deviceId));
  if (sessionsChanged) {
    reconcileHomeSessions();
    pruneOrphanSessionMetadata();
  }
  let liveRowsReanchored = false;
  for (const session of mergedSessions) {
    bindPendingHostAnchorSendAt(session.id, session.userSendAt);
    liveRowsReanchored = reanchorPendingLiveAssistantRows(
      session.id,
      session.userSendAt ?? session.updatedAt ?? session.createdAt,
      { consumePending: false },
    ) || liveRowsReanchored;
    const nextRetention = retentionForSession(session.id);
    if (nextRetention !== 'schedule' || previousRetention.get(session.id) === 'schedule') continue;
    clearSessionMessageCache(session.id, session.deviceLinkDeviceId);
    const current = messages.get(session.id);
    if (!current) continue;
    if (sessionMessageLifecycle.isVisible(session.id)) {
      const trimmed = trimMessageWindow(session.id, current);
      if (!remoteMessageListsEqual(current, trimmed)) {
        messages.set(session.id, trimmed);
        forgetWindowCoverage(session.id);
        bumpMessageVersion(session.id);
      }
    } else {
      sessionMessageLifecycle.leave(session.id, 'session-switch');
    }
  }
  if (liveRowsReanchored) bumpMessageVersion();
  emit();
}

function sameElementRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function isDetailOnlySession(session: RemoteSession): boolean {
  return session.source === 'side-chat' || (session.source === 'bot' && !isTeammateTask(session));
}

function reconcileVisibleSessions(): void {
  const next = mergedSessions.filter((session) => !session.creationPreviewOnly && !isDetailOnlySession(session)
    && sessionListRemovalPreviews.pendingFields(session.id).length === 0
    && (CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source)));
  if (!sameElementRefs(visibleSessions, next)) {
    visibleSessions = next;
    visibleSessionById.clear();
    for (const session of visibleSessions) visibleSessionById.set(session.id, session);
    sessionCatalogNotifyPending = true;
  }
}

function stamp(session: RemoteSession, deviceId: string, deviceName: string): RemoteSession {
  return { ...session, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceName };
}

function retainUnqueriedSessions(
  shard: DeviceShard,
  deviceName: string,
  incoming: RemoteSession[],
  status: 'active' | 'archived',
): RemoteSession[] {
  const other = status === 'active' ? 'archived' : 'active';
  const received = new Set(incoming.map(row => row.id));
  const merged: RemoteSession[] = [];
  let index = 0;
  for (const row of shard.sessions) {
    if (row.status === other && !row.cacheSeeded && !row.creationPreviewOnly && !received.has(row.id)) {
      merged.push(shard.deviceName === deviceName ? row : stamp(row, shard.deviceId, deviceName));
    } else if (index < incoming.length) {
      merged.push(incoming[index++]);
    }
  }
  return merged.concat(incoming.slice(index));
}

function resolveStoredDeviceName(deviceId: string, incoming: string, existing?: string): string {
  const incomingKnown = knownMobileDeviceName(deviceId, incoming);
  if (incomingKnown) return incomingKnown;
  return knownMobileDeviceName(deviceId, existing)
    ?? knownMobileDeviceName(deviceId, deviceDirectory?.devices.find((device) => device.deviceId === deviceId)?.name)
    ?? knownMobileDeviceName(deviceId, deviceList?.find((device) => device.deviceId === deviceId)?.name)
    ?? '';
}

function dropPendingTitlePreview(sessionId: string): void {
  pendingTitlePreview.delete(sessionId);
}

function isDraftSentinelTitle(title: string | undefined): boolean {
  return !title
    || isDefaultDraftSessionTitle(title)
    || title === 'New remote session';
}

function applyPendingTitlePreview(session: RemoteSession): RemoteSession {
  const preview = pendingTitlePreview.get(session.id);
  if (!preview) return session;
  if (isDraftSentinelTitle(session.title) || session.title === preview) {
    return session.title === preview ? session : { ...session, title: preview };
  }
  dropPendingTitlePreview(session.id);
  return session;
}

function reconcileTaskPageSideChatCount(
  deviceId: string,
  incoming: RemoteSession,
  local: RemoteSession | undefined,
  order: number,
  epochs: Map<string, number>,
): RemoteSession {
  const previous = local ?? linkedSessionRow(incoming.id, deviceId);
  const previousOrder = appliedSideChatCountOrder(previous?.deviceLinkDeviceId ?? deviceId, incoming.id);
  if (typeof incoming.sideChatCount === 'number' && order > previousOrder) {
    epochs.set(incoming.id, order);
    return incoming;
  }
  if (previousOrder > sideChatCountOrderFloor) epochs.set(incoming.id, previousOrder);
  return incoming.sideChatCount === previous?.sideChatCount
    ? incoming
    : { ...incoming, sideChatCount: previous?.sideChatCount };
}

function preserveSessionRuntimeFields(
  fresh: RemoteSession,
  local: RemoteSession | undefined,
): RemoteSession {
  if (!local) return fresh;
  let next = fresh;
  for (const key of [
    'sideChatCount',
    'companion',
    'taskTeammate',
    'agentSwitchIntent',
    'pluginEngineSwitchIntent',
    'pluginEngineDisplay',
    'remoteModelDisplay',
    'modelGroupBinding',
    'runtimeGeneration',
    'runtimeBaseline',
    'runtimeEffective',
    'runtimePending',
  ] as const) {
    if (!Object.prototype.hasOwnProperty.call(fresh, key) && local[key] !== undefined) {
      next = { ...next, [key]: local[key] };
    }
  }
  return next;
}

function isOrderedMessageList(list: readonly RemoteMessage[]): boolean {
  if (orderedMessageLists.has(list)) return true;
  if (!messagesAreOrdered(list)) return false;
  orderedMessageLists.add(list);
  return true;
}

type MessageWriteOrder = 'sort' | 'keep' | 'keep-confirmed';

function messageAppendOrder(base: readonly RemoteMessage[], message: RemoteMessage): MessageWriteOrder {
  if (message.role === 'tool_use' || message.role === 'tool_result') {
    return isOrderedMessageList(base) && messageFitsOrderedList(base, base.length, message) ? 'keep-confirmed' : 'sort';
  }
  if (base.length === 0) return 'keep';
  const tailOrder = compareMessageOrder(base[base.length - 1], message);
  if (tailOrder > 0) return 'sort';
  return orderedMessageLists.has(base) && tailOrderKeepsListOrdered(tailOrder, message) ? 'keep-confirmed' : 'keep';
}

function messageReplacementOrder(
  base: readonly RemoteMessage[],
  index: number,
  replacement: RemoteMessage,
  preserveOrder: boolean,
): MessageWriteOrder {
  const replaced = base[index];
  if (preserveOrder) {
    return orderedMessageLists.has(base)
      && replaced.createdAt === replacement.createdAt
      && replaced.rowid === replacement.rowid ? 'keep-confirmed' : 'keep';
  }
  return replaced.role === 'assistant'
    && replacement.role === 'assistant'
    && isOrderedMessageList(base)
    && messageFitsOrderedList(base, index, replacement) ? 'keep-confirmed' : 'sort';
}

function normalizeMessages(list: readonly RemoteMessage[]): RemoteMessage[] {
  return projectLargeSettledToolInputs(orderMessages(list));
}

function messageKey(message: RemoteMessage): string {
  return message.id || message.clientId || `${message.role}:${message.createdAt}`;
}

function rememberLivePlanSnapshot(sessionId: string, snapshot: LivePlanSnapshot): void {
  let sessionSnapshots = livePlanSnapshots.get(sessionId);
  if (!sessionSnapshots) {
    sessionSnapshots = new Map();
    livePlanSnapshots.set(sessionId, sessionSnapshots);
  }
  sessionSnapshots.set(`tool:${snapshot.toolUseId}`, snapshot);
  if (snapshot.persistId) sessionSnapshots.set(`persist:${snapshot.persistId}`, snapshot);
}

function rememberLivePlanContent(
  sessionId: string,
  toolUseId: string,
  content: Record<string, unknown>,
): void {
  const previous = livePlanSnapshots.get(sessionId)?.get(`tool:${toolUseId}`);
  rememberLivePlanSnapshot(sessionId, {
    content,
    toolUseId,
    ...(previous?.persistId ? { persistId: previous.persistId } : {}),
  });
}

function overlayLivePlanSnapshot(sessionId: string, message: RemoteMessage): RemoteMessage {
  if (message.role !== 'tool_use') return message;
  const sessionSnapshots = livePlanSnapshots.get(sessionId);
  const contentToolUseId = readString(message.content, 'toolUseId');
  const toolUseId = message.toolUseId || contentToolUseId;
  const snapshot = sessionSnapshots?.get(`persist:${message.id}`)
    ?? sessionSnapshots?.get(`persist:${message.clientId}`)
    ?? (toolUseId ? sessionSnapshots?.get(`tool:${toolUseId}`) : undefined);
  if (toolUseId?.startsWith('plan:') && isRecord(message.content) && message.content.toolName === 'update_plan' &&
      (message.content.terminalPlanSnapshot === true || message.content.turnCompleted === false)) {
    rememberLivePlanSnapshot(sessionId, { toolUseId, persistId: message.clientId || message.id, content: message.content });
    return message;
  }
  return snapshot
    ? { ...message, content: snapshot.content, toolUseId: snapshot.toolUseId }
    : message;
}

function completeLivePlanSnapshotOnDone(
  sessionId: string,
  snapshot: unknown,
  turnId: string | null,
  terminalStatus: string | null,
  cancelled: boolean,
  preserveTerminalStamp: boolean,
): boolean {
  if (!turnId) return false;
  const toolUseId = `plan:${turnId}`;
  const liveSnapshot = livePlanSnapshots.get(sessionId)?.get(`tool:${toolUseId}`);
  if (!liveSnapshot) return false;

  const completed = applyCodexPlanSnapshotOnDone(
    [{ role: 'tool_use', toolUseId, content: liveSnapshot.content }],
    snapshot,
    turnId,
    terminalStatus,
    undefined,
    cancelled,
    preserveTerminalStamp,
  );
  const content = completed.messages[0]?.content;
  if (!completed.changed || !isRecord(content)) return false;
  rememberLivePlanContent(sessionId, toolUseId, content);
  return true;
}

function finishMessageStreamingAtCompactBoundary(message: RemoteMessage): RemoteMessage {
  let agentMeta = message.agentMeta;
  let content = message.content;
  let changed = false;
  if (agentMeta?.isStreaming === true || agentMeta?.streaming === true) {
    agentMeta = { ...agentMeta, isStreaming: false, streaming: false };
    changed = true;
  }
  if (isRecord(content) && (content.isStreaming === true || content.streaming === true)) {
    content = { ...content, isStreaming: false, streaming: false };
    changed = true;
  }
  return changed ? { ...message, agentMeta, content } : message;
}

interface LivePlanToolUseResult {
  handled: boolean;
  changed: boolean;
}

function applyLivePlanToolUseMessage(
  sessionId: string,
  event: Record<string, unknown>,
  persistId?: string,
): LivePlanToolUseResult {
  const data = isRecord(event.data) ? event.data : {};
  if (readString(data, 'toolName') !== 'update_plan') return { handled: false, changed: false };

  const toolUseId = readString(data, 'toolUseId');
  if (!toolUseId) return { handled: true, changed: false };
  const previous = livePlanSnapshots.get(sessionId)?.get(`tool:${toolUseId}`)?.content;
  if (event.source == null && data.runtimeActivity === 'snapshot' &&
      (previous?.terminalPlanSnapshot === true || previous?.turnCompleted === false)) {
    return { handled: true, changed: false };
  }
  const content = {
    toolUseId,
    toolName: 'update_plan',
    input: data.input,
  };
  rememberLivePlanSnapshot(sessionId, { content, persistId, toolUseId });
  const existing = messages.get(sessionId) ?? [];
  const targetIndex = existing.findIndex((message) => {
    if (message.role !== 'tool_use') return false;
    if (persistId && (message.id === persistId || message.clientId === persistId)) return true;
    if (message.toolUseId === toolUseId) return true;
    return readString(message.content, 'toolUseId') === toolUseId;
  });
  if (targetIndex < 0) return { handled: true, changed: false };

  const current = existing[targetIndex];
  if (current.toolUseId === toolUseId && deepValueEqual(current.content, content)) {
    return { handled: true, changed: false };
  }

  const next = [...existing];
  next[targetIndex] = { ...current, content, toolUseId };
  messages.set(sessionId, next);
  bumpMessageVersion(sessionId);
  return { handled: true, changed: true };
}

function preferCompleteMessage(existing: RemoteMessage | undefined, incoming: RemoteMessage): RemoteMessage {
  if (!existing) return incoming;
  const incomingTruncated = incoming.agentMeta?.remoteContentTruncated === true;
  const existingTruncated = existing.agentMeta?.remoteContentTruncated === true;
  if (!incomingTruncated) return incoming;
  const winner = existingTruncated ? incoming : existing;
  const other = existingTruncated ? existing : incoming;
  let content = winner.content;
  if (winner.role === 'tool_use' && other.role === 'tool_use' && isRecord(content) && isRecord(other.content)) {
    const primary = { acp: readAcpToolPresentation(content), mcpToolName: readString(content, 'mcpToolName') ?? undefined };
    const secondary = { acp: readAcpToolPresentation(other.content), mcpToolName: readString(other.content, 'mcpToolName') ?? undefined };
    const merged = mergeTruncatedToolPresentation(primary, secondary);
    if (merged.mcpToolName && !primary.mcpToolName) content = { ...content, mcpToolName: merged.mcpToolName };
    else if (merged.acp && merged.acp !== primary.acp) {
      content = {
        ...content,
        ...(merged.acp.kind ? { acpKind: merged.acp.kind } : {}),
        ...(merged.acp.path !== primary.acp?.path ? { acpLocations: other.content.acpLocations } : {}),
      };
    }
  }
  if (existingTruncated) return content === incoming.content ? incoming : { ...incoming, content };
  return {
    ...existing,
    content,
    createdAt: incoming.createdAt,
    agentMeta: {
      ...(existing.agentMeta ?? {}),
      ...(incoming.agentMeta ?? {}),
      remoteContentTruncated: false,
    },
  };
}

function messageIdentityMatches(a: RemoteMessage, b: RemoteMessage): boolean {
  return Boolean(
    (a.id && b.id && a.id === b.id)
      || (a.clientId && b.clientId && a.clientId === b.clientId),
  );
}

function findMessageByIdentity(list: readonly RemoteMessage[], target: RemoteMessage): RemoteMessage | undefined {
  return list.find((item) => messageIdentityMatches(item, target));
}

function findMessageMergeKey(byKey: ReadonlyMap<string, RemoteMessage>, target: RemoteMessage): string | null {
  const directKey = messageKey(target);
  if (byKey.has(directKey)) return directKey;
  for (const [key, item] of byKey) {
    if (messageIdentityMatches(item, target)) return key;
  }
  return null;
}

type MessageIdentityIndex = {
  keys: Set<string>;
  ids: Set<string>;
  clientIds: Set<string>;
};

function buildMessageIdentityIndex(list: readonly RemoteMessage[]): MessageIdentityIndex {
  const index: MessageIdentityIndex = { keys: new Set(), ids: new Set(), clientIds: new Set() };
  for (const message of list) {
    index.keys.add(messageKey(message));
    if (message.id) index.ids.add(message.id);
    if (message.clientId) index.clientIds.add(message.clientId);
  }
  return index;
}

function messageIdentityIndexHas(index: MessageIdentityIndex, message: RemoteMessage): boolean {
  return index.keys.has(messageKey(message))
    || (message.id ? index.ids.has(message.id) : false)
    || (message.clientId ? index.clientIds.has(message.clientId) : false);
}

function messageWindowsOverlap(a: readonly RemoteMessage[], b: readonly RemoteMessage[]): boolean {
  const index = buildMessageIdentityIndex(a);
  return b.some((message) => messageIdentityIndexHas(index, message));
}

function streamingMeta(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return { ...(meta ?? {}), isStreaming: true };
}

function clearStreamingMeta(meta: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!meta) return null;
  const next = { ...meta };
  delete next.isStreaming;
  delete next.streaming;
  return Object.keys(next).length > 0 ? next : null;
}

function isGeneratedStreamingClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && clientId.startsWith('mobile-stream-');
}

function rememberPendingLiveAssistantClientId(sessionId: string, clientId: string | null | undefined): void {
  if (!clientId) return;
  const existing = pendingLiveAssistantClientIds.get(sessionId) ?? new Set<string>();
  existing.add(clientId);
  pendingLiveAssistantClientIds.set(sessionId, existing);
}

function rememberPendingHostAnchorLiveAssistantClientId(
  sessionId: string,
  clientId: string | null | undefined,
  sendAt: string | null = latestUserSendAt(sessionId) ?? null,
  bindOnMetadata = true,
  deviceIds?: string | readonly string[],
  unboundRoundId?: number | null,
): void {
  if (!clientId) return;
  const existing = pendingHostAnchorLiveAssistantClientIds.get(sessionId)
    ?? new Map<string, PendingHostAnchorIdentity>();
  const nextDeviceIds = typeof deviceIds === 'string'
    ? [deviceIds]
    : deviceIds ?? [];
  if (!existing.has(clientId)) {
    let resolvedRoundId = unboundRoundId;
    if (resolvedRoundId === undefined) {
      if (sendAt !== null) {
        resolvedRoundId = null;
      } else if (sessionMakerTurnRunning.get(sessionId) === true) {
        resolvedRoundId = activePendingHostAnchorRoundIds.get(sessionId);
        if (resolvedRoundId === undefined) {
          resolvedRoundId = ++nextPendingHostAnchorRoundId;
          activePendingHostAnchorRoundIds.set(sessionId, resolvedRoundId);
        }
      } else {
        resolvedRoundId = ++nextPendingHostAnchorRoundId;
      }
    }
    existing.set(clientId, {
      bindOnMetadata,
      deviceIds: new Set(nextDeviceIds),
      sendAt,
      unboundRoundId: resolvedRoundId,
    });
  } else if (nextDeviceIds.length > 0) {
    const identity = existing.get(clientId);
    if (identity && nextDeviceIds.some((deviceId) => !identity.deviceIds.has(deviceId))) {
      existing.set(clientId, {
        ...identity,
        deviceIds: new Set([...identity.deviceIds, ...nextDeviceIds]),
      });
    }
  }
  pendingHostAnchorLiveAssistantClientIds.set(sessionId, existing);
}

function pendingHostAnchorIdentity(
  sessionId: string,
  ...ids: Array<string | null | undefined>
): PendingHostAnchorIdentity | undefined {
  const existing = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (!existing) return undefined;
  for (const id of ids) {
    if (id && existing.has(id)) return existing.get(id);
  }
  return undefined;
}

function bindPendingHostAnchorSendAt(sessionId: string, sendAt: string | null | undefined): void {
  if (!sendAt) return;
  const existing = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (!existing) return;
  for (const [id, identity] of existing) {
    if (identity.sendAt === null && identity.bindOnMetadata) {
      existing.set(id, { ...identity, sendAt });
    }
  }
}

function freezeUnboundPendingHostAnchorsForOffline(sessionId: string, deviceId: string): boolean {
  const existing = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (!existing) return false;
  let changed = false;
  for (const [id, identity] of existing) {
    if (!identity.deviceIds.has(deviceId)) continue;
    if (identity.sendAt !== null || !identity.bindOnMetadata) continue;
    existing.set(id, { ...identity, bindOnMetadata: false });
    changed = true;
  }
  return changed;
}

function hasOfflineUnboundPendingHostAnchor(sessionId: string): boolean {
  const existing = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  return existing
    ? [...existing.values()].some((identity) => (
      identity.sendAt === null && !identity.bindOnMetadata
    ))
    : false;
}

function forgetPendingLiveAssistantClientId(sessionId: string, clientId: string | null | undefined): void {
  if (!clientId) return;
  const existing = pendingLiveAssistantClientIds.get(sessionId);
  if (existing) {
    existing.delete(clientId);
    if (existing.size === 0) pendingLiveAssistantClientIds.delete(sessionId);
  }
  const pendingHostAnchorIds = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (pendingHostAnchorIds) {
    pendingHostAnchorIds.delete(clientId);
    if (pendingHostAnchorIds.size === 0) {
      pendingHostAnchorLiveAssistantClientIds.delete(sessionId);
    }
  }
  forgetStreamingAssistantDeviceId(sessionId, clientId);
}

function forgetPendingLiveAssistantMessageIdentity(
  sessionId: string,
  ...ids: Array<string | null | undefined>
): void {
  for (const id of ids) forgetPendingLiveAssistantClientId(sessionId, id);
}

function forgetGeneratedPendingLiveAssistantClientIds(sessionId: string): void {
  const existing = pendingLiveAssistantClientIds.get(sessionId);
  if (!existing) return;
  for (const id of [...existing]) {
    if (isGeneratedStreamingClientId(id)) forgetPendingLiveAssistantClientId(sessionId, id);
  }
}

function reanchorPendingLiveAssistantRows(
  sessionId: string,
  hostCreatedAtWatermark: string | undefined,
  options: {
    consumePending?: boolean;
    afterMessage?: RemoteMessage;
    afterMessages?: readonly RemoteMessage[];
    afterMessagesStartIsComplete?: boolean;
    pairPendingFromEnd?: boolean;
  } = {},
): boolean {
  if (!hostCreatedAtWatermark) return false;
  const pendingIds = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
  if (!pendingIds || pendingIds.size === 0) return false;
  const existing = messages.get(sessionId);
  if (!existing) return false;
  const pendingRows: Array<{
    identity: PendingHostAnchorIdentity;
    message: RemoteMessage;
  }> = [];
  for (const [pendingId, identity] of pendingIds) {
    const match = existing.find((message) => (
      message.role === 'assistant'
      && (message.id === pendingId || message.clientId === pendingId)
    ));
    if (match && !pendingRows.some((row) => row.message === match)) {
      pendingRows.push({ message: match, identity });
    }
  }
  const afterMessages = options.afterMessages
    ?? (options.afterMessage ? [options.afterMessage] : []);
  const pairsPendingFromEnd = options.afterMessages !== undefined
    || options.pairPendingFromEnd === true;
  const latestSendAt = latestUserSendAt(sessionId);
  const knownSendAts = [...new Set([
    ...pendingRows
      .map((row) => row.identity.sendAt)
      .filter((sendAt): sendAt is string => sendAt !== null),
    ...afterMessages
      .filter((message) => message.role === 'user')
      .map((message) => message.createdAt),
    ...(latestSendAt ? [latestSendAt] : []),
  ])].sort((left, right) => left.localeCompare(right));
  const hasOfflineUnboundPendingRow = pendingRows.some((row) => (
    row.identity.sendAt === null && !row.identity.bindOnMetadata
  ));
  const pendingRowCanPairMessage = (
    row: (typeof pendingRows)[number],
    message: RemoteMessage,
  ): boolean => {
    const rowSendAt = row.identity.sendAt;
    if (
      hasOfflineUnboundPendingRow
      && latestSendAt
      && message.createdAt.localeCompare(latestSendAt) < 0
    ) {
      return rowSendAt === null && !row.identity.bindOnMetadata;
    }
    if (rowSendAt === null && !row.identity.bindOnMetadata) {
      return Boolean(latestSendAt && message.createdAt.localeCompare(latestSendAt) < 0);
    }
    if (!rowSendAt || !latestSendAt || rowSendAt.localeCompare(latestSendAt) >= 0) return true;
    const nextSendAt = knownSendAts.find((sendAt) => sendAt.localeCompare(rowSendAt) > 0);
    return message.createdAt.localeCompare(rowSendAt) >= 0
      && (!nextSendAt || message.createdAt.localeCompare(nextSendAt) < 0);
  };
  const pairs: Array<{
    pendingRow: (typeof pendingRows)[number];
    afterMessage: RemoteMessage;
  }> = [];
  const pairsOfflineUnboundFromStart = options.afterMessages === undefined
    && afterMessages.length === 1
    && afterMessages[0].role === 'user'
    && hasOfflineUnboundPendingRow
    && Boolean(latestSendAt)
    && afterMessages[0].createdAt.localeCompare(latestSendAt ?? '') < 0;
  const offlineUnboundRoundGroups = new Map<
    number,
    Array<(typeof pendingRows)[number]>
  >();
  for (const row of pendingRows) {
    if (
      row.identity.sendAt !== null
      || row.identity.bindOnMetadata
      || row.identity.unboundRoundId === null
    ) continue;
    const group = offlineUnboundRoundGroups.get(row.identity.unboundRoundId) ?? [];
    group.push(row);
    offlineUnboundRoundGroups.set(row.identity.unboundRoundId, group);
  }
  const orderedOfflineUnboundRoundGroups = [...offlineUnboundRoundGroups]
    .sort(([leftRoundId], [rightRoundId]) => leftRoundId - rightRoundId)
    .map(([, rows]) => rows);
  const reconnectWindowUsers = afterMessages.filter((message) => (
    message.role === 'user'
    && (!latestSendAt || message.createdAt.localeCompare(latestSendAt) <= 0)
  ));
  const pairsOfflineUnboundWindowInOrder = options.afterMessages !== undefined
    && orderedOfflineUnboundRoundGroups.length > 1
    && orderedOfflineUnboundRoundGroups.reduce((count, rows) => count + rows.length, 0)
      === pendingRows.length
    && reconnectWindowUsers.length > 0;
  if (pairsPendingFromEnd && pairsOfflineUnboundWindowInOrder) {
    if (
      options.afterMessagesStartIsComplete === true
      && reconnectWindowUsers.length === orderedOfflineUnboundRoundGroups.length
    ) {
      const pairedUsers = reconnectWindowUsers;
      for (let index = 0; index < orderedOfflineUnboundRoundGroups.length; index += 1) {
        for (const pendingRow of orderedOfflineUnboundRoundGroups[index]) {
          pairs.push({ pendingRow, afterMessage: pairedUsers[index] });
        }
      }
    }
  } else if (pairsPendingFromEnd && pairsOfflineUnboundFromStart) {
    const afterMessage = afterMessages[0];
    const pendingRow = pendingRows
      .filter((row) => pendingRowCanPairMessage(row, afterMessage))
      .reduce<(typeof pendingRows)[number] | undefined>((oldest, row) => {
        if (!oldest) return row;
        const oldestRoundId = oldest.identity.unboundRoundId ?? Number.MAX_SAFE_INTEGER;
        const rowRoundId = row.identity.unboundRoundId ?? Number.MAX_SAFE_INTEGER;
        return rowRoundId < oldestRoundId ? row : oldest;
      }, undefined);
    if (pendingRow) pairs.push({ pendingRow, afterMessage });
  } else if (pairsPendingFromEnd) {
    let maxRowIndex = pendingRows.length - 1;
    for (let afterIndex = afterMessages.length - 1; afterIndex >= 0 && maxRowIndex >= 0; afterIndex -= 1) {
      let matchedRowIndex = -1;
      for (let rowIndex = maxRowIndex; rowIndex >= 0; rowIndex -= 1) {
        if (pendingRowCanPairMessage(pendingRows[rowIndex], afterMessages[afterIndex])) {
          matchedRowIndex = rowIndex;
          break;
        }
      }
      if (matchedRowIndex < 0) continue;
      pairs.unshift({
        pendingRow: pendingRows[matchedRowIndex],
        afterMessage: afterMessages[afterIndex],
      });
      maxRowIndex = matchedRowIndex - 1;
    }
  } else {
    const pairCount = Math.min(pendingRows.length, afterMessages.length);
    for (let index = 0; index < pairCount; index += 1) {
      pairs.push({ pendingRow: pendingRows[index], afterMessage: afterMessages[index] });
    }
  }
  if (afterMessages.length === 1 && pairs.length === 1) {
    const groupedIdentity = pairs[0].pendingRow.identity;
    if (groupedIdentity.unboundRoundId !== null || groupedIdentity.sendAt !== null) {
      const afterMessage = afterMessages[0];
      const groupedRows = pendingRows.filter((row) => (
        (groupedIdentity.unboundRoundId !== null
          ? row.identity.unboundRoundId === groupedIdentity.unboundRoundId
          : row.identity.sendAt === groupedIdentity.sendAt)
        && pendingRowCanPairMessage(row, afterMessage)
      ));
      pairs.splice(0, pairs.length, ...groupedRows.map((pendingRow) => ({
        pendingRow,
        afterMessage,
      })));
    }
  }
  const pairedCreatedAtById = new Map<string, string>();
  for (const pair of pairs) {
    const pendingRow = pair.pendingRow.message;
    const createdAt = pair.afterMessage.createdAt;
    pairedCreatedAtById.set(pendingRow.id, createdAt);
    pairedCreatedAtById.set(pendingRow.clientId, createdAt);
  }
  const reanchored = existing.map((message) => {
    if (
      message.role !== 'assistant'
      || (!pendingIds.has(message.id) && !pendingIds.has(message.clientId))
    ) return message;
    const pairedCreatedAt = pairedCreatedAtById.get(message.id)
      ?? pairedCreatedAtById.get(message.clientId);
    if (pairsPendingFromEnd && pairedCreatedAt === undefined) return message;
    const pendingIdentity = pendingHostAnchorIdentity(sessionId, message.id, message.clientId);
    if (
      pairedCreatedAt === undefined
      && pendingIdentity?.sendAt === null
      && !pendingIdentity.bindOnMetadata
    ) return message;
    if (
      pairedCreatedAt === undefined
      && pendingIdentity?.sendAt
      && latestSendAt
      && pendingIdentity.sendAt.localeCompare(latestSendAt) < 0
      && hostCreatedAtWatermark.localeCompare(latestSendAt) >= 0
    ) return message;
    const createdAt = pairedCreatedAt ?? hostCreatedAtWatermark;
    return message.createdAt === createdAt ? message : { ...message, createdAt };
  });
  let next = normalizeMessages(reanchored);
  const pairGroups: Array<{
    afterMessage: RemoteMessage;
    pendingRows: Array<(typeof pendingRows)[number]>;
  }> = [];
  for (const pair of pairs) {
    const group = pairGroups.find((candidate) => (
      messageIdentityMatches(candidate.afterMessage, pair.afterMessage)
    ));
    if (group) group.pendingRows.push(pair.pendingRow);
    else pairGroups.push({ afterMessage: pair.afterMessage, pendingRows: [pair.pendingRow] });
  }
  const consumedPendingRows: RemoteMessage[] = [];
  for (const group of pairGroups) {
    const groupedRows = next.filter((message) => group.pendingRows.some((row) => (
      messageIdentityMatches(message, row.message)
    )));
    if (groupedRows.length === 0) continue;
    const withoutPending = next.filter((message) => !group.pendingRows.some((row) => messageIdentityMatches(message, row.message)
    ));
    const anchorIndex = withoutPending.findIndex((message) =>
      messageIdentityMatches(message, group.afterMessage));
    if (anchorIndex < 0) continue;
    next = [
      ...withoutPending.slice(0, anchorIndex + 1),
      ...groupedRows,
      ...withoutPending.slice(anchorIndex + 1),
    ];
    consumedPendingRows.push(...groupedRows);
  }
  if (options.consumePending !== false) {
    if (afterMessages.length > 0) {
      for (const pendingRow of consumedPendingRows) {
        pendingIds.delete(pendingRow.id);
        pendingIds.delete(pendingRow.clientId);
      }
      if (pendingIds.size === 0) {
        pendingHostAnchorLiveAssistantClientIds.delete(sessionId);
      }
    } else {
      pendingHostAnchorLiveAssistantClientIds.delete(sessionId);
    }
  }
  if (remoteMessageListsEqual(existing, next)) return false;
  messages.set(sessionId, next);
  return true;
}

function retireGeneratedStreamingFallback(sessionId: string): void {
  const current = streamingAssistantClientIds.get(sessionId);
  if (isGeneratedStreamingClientId(current)) clearStreamingAssistantPointer(sessionId);
  forgetGeneratedPendingLiveAssistantClientIds(sessionId);
}

function isPersistedAssistantMessage(message: RemoteMessage): boolean {
  return message.role === 'assistant'
    && message.agentMeta?.isStreaming !== true
    && !isGeneratedStreamingClientId(message.id)
    && !isGeneratedStreamingClientId(message.clientId)
    && Boolean(message.id || message.clientId);
}

function findPendingGeneratedStreamingFallbackIndex(
  sessionId: string,
  existing: readonly RemoteMessage[],
): number {
  const pendingIds = pendingLiveAssistantClientIds.get(sessionId);
  if (!pendingIds || pendingIds.size === 0) return -1;
  for (let index = existing.length - 1; index >= 0; index -= 1) {
    const message = existing[index];
    if (
      message.role === 'assistant'
      && isGeneratedStreamingClientId(message.id)
      && pendingIds.has(message.id)
    ) {
      return index;
    }
    if (
      message.role === 'assistant'
      && isGeneratedStreamingClientId(message.clientId)
      && pendingIds.has(message.clientId)
    ) {
      return index;
    }
  }
  return -1;
}

function generatedFallbackMatchesPersistedMessage(
  fallback: RemoteMessage,
  persisted: RemoteMessage,
): boolean {
  const liveText = contentToPreview(fallback.content);
  const persistedText = contentToPreview(persisted.content);
  if (!liveText || !persistedText) return false;
  return liveText.length >= GENERATED_FALLBACK_MIN_PREFIX_LENGTH
    && persistedText.startsWith(liveText);
}

interface StreamingClientIdResolution {
  clientId: string;
  changed: boolean;
}

function migrateGeneratedStreamingClientId(sessionId: string, generatedClientId: string, persistId: string): boolean {
  generatedStreamPriorIdentities.delete(sessionId);
  generatedStreamAgentIdentities.delete(sessionId);
  streamingAssistantClientIds.set(sessionId, persistId);

  const hadPendingLiveId = pendingLiveAssistantClientIds.get(sessionId)?.has(generatedClientId) === true;
  const streamingDeviceId = streamingAssistantDeviceId(sessionId, generatedClientId);
  const neededHostAnchor = pendingHostAnchorLiveAssistantClientIds
    .get(sessionId)
    ?.has(generatedClientId) === true;
  const hostAnchorIdentity = pendingHostAnchorIdentity(sessionId, generatedClientId);
  forgetPendingLiveAssistantClientId(sessionId, generatedClientId);
  if (hadPendingLiveId) rememberPendingLiveAssistantClientId(sessionId, persistId);
  if (streamingDeviceId) {
    rememberStreamingAssistantDeviceId(sessionId, persistId, streamingDeviceId);
  }
  if (neededHostAnchor && hostAnchorIdentity) {
    rememberPendingHostAnchorLiveAssistantClientId(
      sessionId,
      persistId,
      hostAnchorIdentity.sendAt,
      hostAnchorIdentity.bindOnMetadata,
      [...hostAnchorIdentity.deviceIds],
      hostAnchorIdentity.unboundRoundId,
    );
  }

  const existing = messages.get(sessionId);
  if (!existing) return false;
  const generatedIndex = existing.findIndex((message) => (
    message.role === 'assistant'
      && (message.id === generatedClientId || message.clientId === generatedClientId)
  ));
  if (generatedIndex < 0) return false;

  const migrated = {
    ...existing[generatedIndex],
    id: existing[generatedIndex].id === generatedClientId ? persistId : existing[generatedIndex].id,
    clientId: persistId,
  };
  const targetIndex = existing.findIndex((message, index) => (
    index !== generatedIndex && messageIdentityMatches(message, migrated)
  ));
  const next = existing.slice();
  if (targetIndex >= 0) next.splice(generatedIndex, 1);
  else next[generatedIndex] = migrated;
  messages.set(sessionId, normalizeMessages(next));
  bumpMessageVersion(sessionId);
  return true;
}

function excludeFromGeneratedStream(sessionId: string, ...ids: (string | undefined)[]): void {
  const identities = generatedStreamPriorIdentities.get(sessionId);
  if (!identities) return;
  for (const id of ids) if (id) identities.add(id);
}

function streamingClientIdFor(sessionId: string, persistId: string | undefined): StreamingClientIdResolution {
  const normalizedPersistId = persistId?.trim();
  if (normalizedPersistId) {
    const existing = streamingAssistantClientIds.get(sessionId);
    if (existing && isGeneratedStreamingClientId(existing)) {
      return {
        clientId: normalizedPersistId,
        changed: migrateGeneratedStreamingClientId(sessionId, existing, normalizedPersistId),
      };
    }
    generatedStreamPriorIdentities.delete(sessionId);
    generatedStreamAgentIdentities.delete(sessionId);
    streamingAssistantClientIds.set(sessionId, normalizedPersistId);
    return { clientId: normalizedPersistId, changed: false };
  }
  const existing = streamingAssistantClientIds.get(sessionId);
  if (existing) return { clientId: existing, changed: false };
  const generated = `mobile-stream-${++streamingFallbackSequence}`;
  generatedStreamPriorIdentities.set(sessionId, new Set(
    (messages.get(sessionId) ?? []).flatMap((row) => [row.id, row.clientId].filter((id): id is string => Boolean(id))),
  ));
  streamingAssistantClientIds.set(sessionId, generated);
  return { clientId: generated, changed: false };
}

function upsertMessage(
  sessionId: string,
  message: RemoteMessage,
  options: {
    knownIndex?: number;
    retirePendingAssistantIdentityOnEqual?: boolean;
    preserveGeneratedStreamingFallback?: boolean;
    preserveStructureOnReplace?: boolean;
    preserveOrderOnReplace?: boolean;
    skipRetention?: boolean;
  } = {},
): boolean {
  const existing = messages.get(sessionId) ?? [];
  const priorIdentities = generatedStreamPriorIdentities.get(sessionId);
  let preservesGeneratedStream = options.preserveGeneratedStreamingFallback === true
    || priorIdentities?.has(message.id) === true
    || (message.clientId ? priorIdentities?.has(message.clientId) === true : false);
  const candidateIndex = options.knownIndex ?? -1;
  const incomingInteractionReqId = !isSyntheticInteractionMessage(message)
    ? readMessageInteractionRequestId(message)
    : null;
  const directIndex = candidateIndex >= 0
    && candidateIndex < existing.length
    && messageIdentityMatches(existing[candidateIndex], message)
    ? candidateIndex
    : existing.findIndex((item) => messageIdentityMatches(item, message));
  const index = directIndex >= 0
    ? directIndex
    : incomingInteractionReqId
      ? existing.findIndex(
          (item) => isSyntheticInteractionMessage(item) && readMessageInteractionRequestId(item) === incomingInteractionReqId,
        )
      : -1;
  let fallbackIndex = -1;
  if (index < 0 && isPersistedAssistantMessage(message)) {
    fallbackIndex = findPendingGeneratedStreamingFallbackIndex(sessionId, existing);
    if (
      fallbackIndex >= 0
      && !preservesGeneratedStream
      && generatedFallbackMatchesPersistedMessage(existing[fallbackIndex], message)
    ) {
      const next = existing.slice();
      next[fallbackIndex] = message;
      messages.set(sessionId, normalizeMessages(next));
      if (!options.skipRetention) applyMessageWriteRetention(sessionId);
      retireGeneratedStreamingFallback(sessionId);
      bumpMessageVersion(sessionId);
      return true;
    }
  }
  if (isPersistedAssistantMessage(message)
    && isGeneratedStreamingClientId(streamingAssistantClientIds.get(sessionId))) {
    excludeFromGeneratedStream(sessionId, message.id, message.clientId);
    preservesGeneratedStream = true;
  }
  if (index < 0) {
    const base = clearOptimisticAsyncAnswerForReply(existing, message) ?? existing;
    const order = messageAppendOrder(base, message);
    const appended = order === 'sort' ? null : appendWithSettledToolInputs(base, message);
    const committed = appended?.messages ?? normalizeMessages([...base, message]);
    if (order === 'keep-confirmed') orderedMessageLists.add(committed);
    if (appended && !appended.projected && base.length > 0) {
      inheritMessageListBudgetStatsOnAppend(base, committed, message);
    }
    messages.set(sessionId, committed);
    if (!options.skipRetention) applyMessageWriteRetention(sessionId);
    if (isPersistedAssistantMessage(message) && fallbackIndex < 0 && !preservesGeneratedStream) {
      retireGeneratedStreamingFallback(sessionId);
    }
    bumpMessageVersion(sessionId);
    return true;
  }
  const replacement = preserveInFlightOptimisticInteraction(
    sessionId,
    existing[index],
    preferCompleteMessage(existing[index], message),
  );
  if (remoteMessageEqual(existing[index], replacement)) {
    if (
      message.role !== 'assistant'
      || options.retirePendingAssistantIdentityOnEqual !== true
    ) return false;
    const hadPendingIdentity = isPendingLiveAssistantMessage(sessionId, existing[index])
      || pendingHostAnchorIdentity(
        sessionId,
        existing[index].id,
        existing[index].clientId,
        message.id,
        message.clientId,
      ) !== undefined;
    forgetPendingLiveAssistantMessageIdentity(
      sessionId,
      existing[index].id,
      existing[index].clientId,
      message.id,
      message.clientId,
    );
    if (isPersistedAssistantMessage(message) && !preservesGeneratedStream) retireGeneratedStreamingFallback(sessionId);
    return hadPendingIdentity;
  }
  const base = clearOptimisticAsyncAnswerForReply(existing, replacement) ?? existing;
  const next = base.slice();
  next[index] = replacement;
  const order = messageReplacementOrder(base, index, replacement, options.preserveOrderOnReplace === true);
  const keepsOrder = order !== 'sort';
  const committed = keepsOrder ? next : normalizeMessages(next);
  if (order === 'keep-confirmed') orderedMessageLists.add(committed);
  if (options.preserveStructureOnReplace) inheritMessageStructure(existing, committed, index);
  if (keepsOrder) {
    inheritMessageIdentityIndex(existing, committed, index);
    inheritMessageListBudgetStats(existing, committed, index);
  }
  messages.set(sessionId, committed);
  if (!options.skipRetention) applyMessageWriteRetention(sessionId);
  if (message.role === 'assistant') {
    forgetPendingLiveAssistantMessageIdentity(
      sessionId,
      existing[index]?.id,
      existing[index]?.clientId,
      message.id,
      message.clientId,
    );
    if (isPersistedAssistantMessage(message) && !preservesGeneratedStream) retireGeneratedStreamingFallback(sessionId);
  }
  bumpMessageVersion(sessionId);
  return true;
}

function findMessageIndexByIdentity(
  list: readonly RemoteMessage[],
  id: string,
): number {
  const tailIndex = list.length - 1;
  const tail = list[tailIndex];
  if (tail && (tail.id === id || tail.clientId === id)) return tailIndex;
  return messageIdentityIndex(list).get(id) ?? -1;
}

function applyRemoteTextEvent(
  sessionId: string,
  event: Record<string, unknown>,
  persistId?: string,
  deviceId?: string,
): boolean {
  const previous = messages.get(sessionId);
  const changed = mergeRemoteTextEvent(sessionId, event, persistId, deviceId);
  const list = messages.get(sessionId);
  if (list && list !== previous) {
    messagePreviewCache.set(list, {
      computed: false,
      preview: undefined,
      liveSession: sessionById(sessionId),
    });
  }
  return changed;
}

function mergeRemoteTextEvent(
  sessionId: string,
  event: Record<string, unknown>,
  persistId?: string,
  deviceId?: string,
): boolean {
  const data = isRecord(event.data) ? event.data : null;
  const text = typeof data?.text === 'string' ? data.text : '';
  const isFinal = data?.isFinal === true;
  const snapshot = readRemoteTextSnapshot(event);
  if (snapshot?.truncated) return false;
  const isFullText = snapshot !== undefined;
  const snapshotCreatedAt = snapshot?.createdAt;
  if (!text) return false;

  const authoritativeDeviceId = authoritativeSessionDeviceId(sessionId);
  const currentMessages = messages.get(sessionId) ?? [];
  if (isForeignDeviceBlockedByPendingAssembly(sessionId, deviceId, authoritativeDeviceId, currentMessages)) return false;

  const previousStreamingClientId = streamingAssistantClientIds.get(sessionId);
  const normalizedPersistId = persistId?.trim();
  const priorIdentities = generatedStreamPriorIdentities.get(sessionId);
  const finalReusesExistingItem = isFinal && data?.isFullText === true && normalizedPersistId
    && (priorIdentities?.has(normalizedPersistId) === true
      || currentMessages.some((row) => row.role === 'assistant'
        && (row.clientId === normalizedPersistId || row.id === normalizedPersistId)));
  const itemBoundaryClientId = !finalReusesExistingItem && normalizedPersistId
    && previousStreamingClientId
    && !isGeneratedStreamingClientId(previousStreamingClientId)
    && previousStreamingClientId !== normalizedPersistId
    ? previousStreamingClientId
    : undefined;
  const hasGeneratedStream = isGeneratedStreamingClientId(previousStreamingClientId);
  const agentMessageId = data ? readString(data, 'agentMessageId') : null;
  const source = readString(event, 'source');
  const generatedIdentity = generatedStreamAgentIdentities.get(sessionId);
  const finalIdentifiesGeneratedStream = hasGeneratedStream && isFinal && data?.isFullText === true
    && agentMessageId && generatedIdentity?.agentMessageId === agentMessageId
    && generatedIdentity.source === source && generatedIdentity.deviceId === deviceId;
  const clientIdResolution = finalReusesExistingItem && normalizedPersistId && !finalIdentifiesGeneratedStream
    ? { clientId: normalizedPersistId, changed: false }
    : streamingClientIdFor(sessionId, persistId);
  const { clientId } = clientIdResolution;
  if (!isFinal && isGeneratedStreamingClientId(clientId)) {
    if (!generatedStreamAgentIdentities.has(sessionId)) {
      generatedStreamAgentIdentities.set(sessionId, agentMessageId ? { agentMessageId, source, deviceId } : null);
    } else if (generatedIdentity && (generatedIdentity.agentMessageId !== agentMessageId
      || generatedIdentity.source !== source || generatedIdentity.deviceId !== deviceId)) {
      generatedStreamAgentIdentities.set(sessionId, null);
    }
  }
  const previousStreamingDeviceId = streamingAssistantDeviceId(sessionId, clientId);
  const currentAfterClientIdResolution = messages.get(sessionId) ?? [];
  const matchedExistingIndex = findMessageIndexByIdentity(currentAfterClientIdResolution, clientId);
  const matchedExisting = matchedExistingIndex >= 0
    ? currentAfterClientIdResolution[matchedExistingIndex]
    : undefined;
  const matchedHostAnchorIdentity = matchedExisting
    ? pendingHostAnchorIdentity(
        sessionId,
        matchedExisting.id,
        matchedExisting.clientId,
        clientId,
      )
    : undefined;
  const previousTransportWasSoftOffline = previousStreamingDeviceId !== undefined
    && matchedHostAnchorIdentity?.bindOnMetadata === false
    && matchedHostAnchorIdentity.deviceIds.has(previousStreamingDeviceId);
  const matchedExistingIsPending = matchedExisting !== undefined
    && isPendingLiveAssistantMessage(sessionId, matchedExisting);
  const matchedExistingIsPersisted = matchedExisting !== undefined
    && !matchedExistingIsPending
    && isPersistedAssistantMessage(matchedExisting);
  if (isFullText && matchedExistingIsPersisted) return clientIdResolution.changed;
  const rejectsNonAuthoritativeTransportReplay = deviceId !== undefined
    && authoritativeDeviceId !== undefined
    && deviceId !== authoritativeDeviceId
    && (
      matchedExistingIsPersisted
      || (
        previousStreamingDeviceId !== undefined
        && previousStreamingDeviceId !== deviceId
        && previousStreamingDeviceId === authoritativeDeviceId
        && !previousTransportWasSoftOffline
        && matchedExistingIsPending
      )
    );
  if (rejectsNonAuthoritativeTransportReplay) return clientIdResolution.changed;
  const itemBoundaryChanged = itemBoundaryClientId
    ? finalizeRemoteStreamingMessageByClientId(sessionId, itemBoundaryClientId)
    : false;
  const resetsTransportAssembly = previousStreamingDeviceId !== undefined
    && deviceId !== undefined
    && previousStreamingDeviceId !== deviceId
    && matchedExisting !== undefined
    && isPendingLiveAssistantMessage(sessionId, matchedExisting);
  const resetHostAnchorIdentity = resetsTransportAssembly
    ? pendingHostAnchorIdentity(
        sessionId,
        matchedExisting.id,
        matchedExisting.clientId,
        clientId,
      )
    : undefined;
  const existing = resetsTransportAssembly ? undefined : matchedExisting;
  const finalTextWasTruncated = isFinal && (
    hasDeviceLinkTruncationMarker(event) || hasDeviceLinkTruncationMarker(data)
  );
  if (isFinal && !existing) {
    const hostCreatedAtAnchor = liveRowCreatedAtAnchor(sessionId);
    const createdAt = clampLiveRowCreatedAt(
      new Date().toISOString(),
      hostCreatedAtAnchor.createdAt,
    );
    const changed = upsertMessage(sessionId, {
      id: clientId,
      clientId,
      sessionId,
      role: 'assistant',
      content: text,
      toolUseId: null,
      agentMeta: isRecord(event.agentMeta) ? event.agentMeta : null,
      createdAt,
    });
    if (resetsTransportAssembly && !changed) {
      forgetPendingLiveAssistantMessageIdentity(
        sessionId,
        matchedExisting.id,
        matchedExisting.clientId,
        clientId,
      );
    }
    if (changed || resetsTransportAssembly) {
      rememberPendingLiveAssistantClientId(sessionId, clientId);
      if (hostCreatedAtAnchor.provisional || resetHostAnchorIdentity) {
        rememberPendingHostAnchorLiveAssistantClientId(
          sessionId,
          clientId,
          resetHostAnchorIdentity?.sendAt,
          resetHostAnchorIdentity?.bindOnMetadata ?? true,
          deviceId,
          resetHostAnchorIdentity?.unboundRoundId,
        );
      }
    }
    if (
      deviceId !== undefined
      && pendingLiveAssistantClientIds.get(sessionId)?.has(clientId) === true
    ) {
      rememberStreamingAssistantDeviceId(sessionId, clientId, deviceId);
    }
    const applied = changed || clientIdResolution.changed || itemBoundaryChanged;
    clearCompactingStatusOnAcceptedForegroundText(sessionId, event, deviceId, applied);
    return applied;
  }

  const currentText = existing ? contentToPreview(existing.content) : '';
  const nextText = isFinal
    ? (finalTextWasTruncated && existing
      ? currentText
      : data?.isFullText === true
        ? text
        : existing && currentText
        ? (text.startsWith(currentText) ? text : currentText)
        : text)
    : reconcileRemoteText(currentText, text, { snapshot: isFullText, durable: matchedExistingIsPersisted,
      truncated: hasDeviceLinkTruncationMarker(event) || hasDeviceLinkTruncationMarker(data) });
  const nextMeta = isFinal
    ? (isRecord(event.agentMeta)
      ? { ...(existing?.agentMeta ?? {}), ...event.agentMeta }
      : existing?.agentMeta ?? null)
    : streamingMeta(isRecord(event.agentMeta)
      ? { ...(existing?.agentMeta ?? {}), ...event.agentMeta }
      : existing?.agentMeta);
  const hostCreatedAtAnchor = existing ? undefined : liveRowCreatedAtAnchor(sessionId);
  const needsHostAnchor = snapshotCreatedAt ? false : existing
    ? [existing.id, existing.clientId, clientId].some((id) => (
      Boolean(id) && pendingHostAnchorLiveAssistantClientIds.get(sessionId)?.has(id) === true
    ))
    : hostCreatedAtAnchor?.provisional === true || resetHostAnchorIdentity !== undefined;
  const hostAnchorIdentity = existing
    ? pendingHostAnchorIdentity(sessionId, existing.id, existing.clientId, clientId)
    : resetHostAnchorIdentity;
  const changesCreatedAt = snapshotCreatedAt !== undefined && snapshotCreatedAt !== existing?.createdAt;
  const changed = upsertMessage(sessionId, {
    id: existing?.id ?? clientId,
    clientId,
    sessionId,
    role: 'assistant',
    content: nextText,
    toolUseId: null,
    agentMeta: nextMeta,
    createdAt: snapshotCreatedAt ?? existing?.createdAt ?? clampLiveRowCreatedAt(
      new Date().toISOString(),
      hostCreatedAtAnchor?.createdAt,
    ),
  }, {
    knownIndex: matchedExistingIndex,
    preserveGeneratedStreamingFallback: Boolean(finalReusesExistingItem && hasGeneratedStream && !finalIdentifiesGeneratedStream),
    preserveOrderOnReplace: !changesCreatedAt,
    preserveStructureOnReplace: !isFinal && existing !== undefined && !changesCreatedAt,
  });
  if (resetsTransportAssembly && !changed) {
    forgetPendingLiveAssistantMessageIdentity(
      sessionId,
      matchedExisting.id,
      matchedExisting.clientId,
      clientId,
    );
  }
  if (changed || resetsTransportAssembly) {
    rememberPendingLiveAssistantClientId(sessionId, clientId);
  }
  if (snapshotCreatedAt) {
    const anchors = pendingHostAnchorLiveAssistantClientIds.get(sessionId);
    for (const id of [existing?.id, existing?.clientId, clientId]) {
      if (id) anchors?.delete(id);
    }
    if (anchors?.size === 0) pendingHostAnchorLiveAssistantClientIds.delete(sessionId);
  }
  if (needsHostAnchor) {
    rememberPendingHostAnchorLiveAssistantClientId(
      sessionId,
      clientId,
      hostAnchorIdentity?.sendAt ?? latestUserSendAt(sessionId) ?? null,
      hostAnchorIdentity?.bindOnMetadata ?? true,
      deviceId,
      hostAnchorIdentity?.unboundRoundId,
    );
  }
  if (
    deviceId !== undefined
    && pendingLiveAssistantClientIds.get(sessionId)?.has(clientId) === true
  ) {
    rememberStreamingAssistantDeviceId(sessionId, clientId, deviceId);
  }
  const applied = changed || clientIdResolution.changed || itemBoundaryChanged;
  clearCompactingStatusOnAcceptedForegroundText(sessionId, event, deviceId, applied);
  return applied;
}

function clearCompactingStatusOnAcceptedForegroundText(
  sessionId: string,
  event: Record<string, unknown>,
  deviceId: string | undefined,
  applied: boolean,
): void {
  if (
    applied
    && event.turnScope !== 'background'
    && !readString(event.agentMeta, 'parentUuid')
    && sessionStateWriteAllowed(sessionId, deviceId)
  ) {
    clearSessionCompactingStatus(sessionId, 'Generating...');
  }
}

function isForeignDeviceBlockedByPendingAssembly(
  sessionId: string,
  deviceId: string | undefined,
  authoritativeDeviceId = authoritativeSessionDeviceId(sessionId),
  currentMessages = messages.get(sessionId) ?? [],
): boolean {
  if (deviceId === undefined) return false;
  if (authoritativeDeviceId === undefined || deviceId === authoritativeDeviceId) return false;
  return [...(streamingAssistantDeviceIds.get(sessionId) ?? [])].some(([ownedClientId, ownerDeviceId]) => {
    if (ownerDeviceId !== authoritativeDeviceId) return false;
    const ownedIndex = findMessageIndexByIdentity(currentMessages, ownedClientId);
    const ownedMessage = ownedIndex >= 0 ? currentMessages[ownedIndex] : undefined;
    if (!ownedMessage || !isPendingLiveAssistantMessage(sessionId, ownedMessage)) return false;
    const ownedHostAnchorIdentity = pendingHostAnchorIdentity(
      sessionId,
      ownedMessage.id,
      ownedMessage.clientId,
      ownedClientId,
    );
    return !(
      ownedHostAnchorIdentity?.bindOnMetadata === false
      && ownedHostAnchorIdentity.deviceIds.has(ownerDeviceId)
    );
  });
}

function isRemoteTextDeltaEvent(event: Record<string, unknown>): boolean {
  return isRemoteTextDelta(event);
}

function enqueueRemoteTextDelta(
  sessionId: string,
  event: Record<string, unknown>,
  persistId?: string,
  deviceId?: string,
): boolean {
  const data = isRecord(event.data) ? event.data : null;
  const text = typeof data?.text === 'string' ? data.text : '';
  if (!text) return false;

  const incomingMeta = isRecord(event.agentMeta) ? event.agentMeta : null;
  const incomingTurnScope = readString(event, 'turnScope') ?? undefined;
  let changed = false;
  const existing = pendingTextDeltaBatches.get(sessionId);
  if (
    existing
    && (
      (existing.persistId && persistId && existing.persistId !== persistId)
      || existing.deviceId !== deviceId
      || existing.turnScope !== incomingTurnScope
      || Boolean(readString(existing.agentMeta, 'parentUuid')) !== Boolean(readString(incomingMeta, 'parentUuid'))
    )
  ) {
    changed = flushPendingTextDelta(sessionId);
  }
  const current = pendingTextDeltaBatches.get(sessionId);
  const agentMessageId = data ? readString(data, 'agentMessageId') : null;
  const source = readString(event, 'source');
  if (current) {
    current.chunks.push(text);
    if (current.agentMessageId !== agentMessageId || current.source !== source) current.agentMessageId = null;
    if (incomingMeta) current.agentMeta = { ...(current.agentMeta ?? {}), ...incomingMeta };
    if (!current.persistId) current.persistId = persistId;
    if (current.deviceId === undefined) current.deviceId = deviceId;
  } else {
    pendingTextDeltaBatches.set(sessionId, {
      chunks: [text],
      persistId,
      deviceId,
      turnScope: incomingTurnScope,
      agentMeta: incomingMeta,
      agentMessageId,
      source,
    });
  }
  scheduleTextDeltaFlush(sessionId);
  return changed;
}

function flushPendingTextDelta(sessionId: string): boolean {
  const batch = pendingTextDeltaBatches.get(sessionId);
  if (!batch) return false;
  pendingTextDeltaBatches.delete(sessionId);
  if (pendingTextDeltaBatches.size === 0) clearTextDeltaFlushTimer();
  return applyRemoteTextEvent(
    sessionId,
    {
      type: 'text',
      data: { text: batch.chunks.join(''), isFinal: false, agentMessageId: batch.agentMessageId },
      ...(batch.turnScope ? { turnScope: batch.turnScope } : {}),
      ...(batch.source ? { source: batch.source } : {}),
      ...(batch.agentMeta ? { agentMeta: batch.agentMeta } : {}),
    },
    batch.persistId,
    batch.deviceId,
  );
}

function flushAndFinalizeRemoteStreamingMessages(
  sessionId: string,
  boundaryAgentMeta?: Record<string, unknown> | null,
): boolean {
  let changed = flushPendingTextDelta(sessionId);
  changed = finalizeRemoteStreamingMessages(sessionId, boundaryAgentMeta) || changed;
  return changed;
}

function hasLiveAssistantMessage(sessionId: string): boolean {
  return (messages.get(sessionId) ?? []).some((message) => (
    isPendingLiveAssistantMessage(sessionId, message)
  ));
}

function isPendingLiveAssistantMessage(
  sessionId: string,
  message: RemoteMessage,
): boolean {
  const pendingLiveIds = pendingLiveAssistantClientIds.get(sessionId);
  return message.role === 'assistant'
    && pendingLiveIds !== undefined
    && (pendingLiveIds.has(message.clientId) || pendingLiveIds.has(message.id));
}

function flushPendingTextDeltas(): void {
  let changed = false;
  for (const sessionId of [...pendingTextDeltaBatches.keys()]) {
    changed = flushPendingTextDelta(sessionId) || changed;
  }
  if (changed) emit();
}

function scheduleTextDeltaFlush(sessionId: string): void {
  const hasFlushedLiveAssistant = (pendingLiveAssistantClientIds.get(sessionId)?.size ?? 0) > 0;
  const delayMs = !hasFlushedLiveAssistant
    ? INITIAL_TEXT_DELTA_BATCH_INTERVAL_MS
    : sessionMessageLifecycle.isVisible(sessionId)
      ? VISIBLE_DETAIL_TEXT_DELTA_BATCH_INTERVAL_MS
      : BACKGROUND_TEXT_DELTA_BATCH_INTERVAL_MS;
  const deadlineAt = Date.now() + delayMs;
  if (
    textDeltaFlushTimer !== null
    && textDeltaFlushDeadlineAt !== null
    && textDeltaFlushDeadlineAt <= deadlineAt
  ) return;
  if (textDeltaFlushTimer !== null) clearTimeout(textDeltaFlushTimer);
  textDeltaFlushDeadlineAt = deadlineAt;
  textDeltaFlushTimer = setTimeout(() => {
    textDeltaFlushTimer = null;
    textDeltaFlushDeadlineAt = null;
    flushPendingTextDeltas();
  }, Math.max(0, deadlineAt - Date.now()));
}

function clearTextDeltaFlushTimer(): void {
  if (textDeltaFlushTimer === null) return;
  clearTimeout(textDeltaFlushTimer);
  textDeltaFlushTimer = null;
  textDeltaFlushDeadlineAt = null;
}

function discardPendingTextDelta(sessionId: string): void {
  pendingTextDeltaBatches.delete(sessionId);
  if (pendingTextDeltaBatches.size === 0) clearTextDeltaFlushTimer();
}

function finalizeRemoteStreamingMessageByClientId(
  sessionId: string,
  clientId: string,
): boolean {
  const existing = messages.get(sessionId);
  if (!existing) return false;
  let changed = false;
  const next = existing.map((message) => {
    if (
      message.role !== 'assistant'
      || message.agentMeta?.isStreaming !== true
      || (message.id !== clientId && message.clientId !== clientId)
    ) return message;
    changed = true;
    return { ...message, agentMeta: clearStreamingMeta(message.agentMeta) };
  });
  if (!changed) return false;
  const preview = messagePreviewCache.get(existing);
  if (preview) messagePreviewCache.set(next, { ...preview });
  messages.set(sessionId, next);
  bumpMessageVersion(sessionId);
  return true;
}

function finalizeRemoteStreamingMessages(
  sessionId: string,
  boundaryAgentMeta?: Record<string, unknown> | null,
): boolean {
  clearStreamingAssistantPointer(sessionId);
  const existing = messages.get(sessionId);
  if (!existing) return false;
  let changed = false;
  const next = existing.map((message) => {
    if (message.role !== 'assistant' || message.agentMeta?.isStreaming !== true) return message;
    changed = true;
    const mergedMeta = boundaryAgentMeta
      ? { ...boundaryAgentMeta, ...(message.agentMeta ?? {}) }
      : message.agentMeta;
    return { ...message, agentMeta: clearStreamingMeta(mergedMeta) };
  });
  if (!changed) return false;
  const preview = messagePreviewCache.get(existing);
  if (preview) messagePreviewCache.set(next, { ...preview });
  messages.set(sessionId, next);
  bumpMessageVersion(sessionId);
  return true;
}

function bumpMessageVersion(sessionId?: string): void {
  messageVersion += 1;
  if (sessionId === undefined) notifyAllMessagePreviewsPending = true;
  else pendingMessagePreviewSessionIds.add(sessionId);
}

const sessionParkedTaskUpdates = new Map<string, Map<string, AgentTaskUpdate>>();

function sweepStaleTaskUpdates(sessionId: string): boolean {
  sessionParkedTaskUpdates.delete(sessionId);
  const map = sessionTaskUpdates.get(sessionId);
  if (!map || map.size === 0) return false;
  const parked = new Map<string, AgentTaskUpdate>();
  for (const [key, update] of map) {
    if (update.provider === 'codex' && update.status === 'running') parked.set(key, update);
  }
  if (parked.size > 0) sessionParkedTaskUpdates.set(sessionId, parked);
  sessionTaskUpdates.delete(sessionId);
  return true;
}

function recallParkedTaskUpdates(
  sessionId: string,
  data: unknown,
  source: 'claude-code' | 'codex' | 'pi' | undefined,
  prevMap: ReadonlyMap<string, AgentTaskUpdate> | undefined,
): ReadonlyMap<string, AgentTaskUpdate> | undefined {
  const parkedMap = sessionParkedTaskUpdates.get(sessionId);
  if (!parkedMap || parkedMap.size === 0) return prevMap;
  const probe = normalizeAgentTaskUpdate(data, source);
  if (!probe) return prevMap;
  let recalled: Map<string, AgentTaskUpdate> | null = null;
  for (const [key, parked] of parkedMap) {
    if (!isSameAgentTaskAlias(parked, probe)) continue;
    if (!recalled) recalled = new Map(prevMap ?? []);
    recalled.set(key, parked);
    parkedMap.delete(key);
  }
  if (parkedMap.size === 0) sessionParkedTaskUpdates.delete(sessionId);
  return recalled ?? prevMap;
}

function sweepDevicesOffline(deviceIds: readonly string[]): boolean {
  let changed = false;
  const idSet = new Set(deviceIds);
  if (idSet.size === 0) return false;
  invalidateInteractionBatchWatchesForDevices(idSet);
  for (const [key, flight] of inFlightInteractionResolves) {
    if (!flight.question || !flight.deviceId || !idSet.has(flight.deviceId)) continue;
    changed = discardInteractionResolve(key) || changed;
  }
  for (const deviceId of idSet) {
    const shard = shards.get(deviceId);
    if (shard?.pages) {
      delete shard.pages;
      changed = true;
    }
  }
  for (const [sessionId, batch] of [...pendingTextDeltaBatches]) {
    if (batch.deviceId === undefined || !idSet.has(batch.deviceId)) continue;
    changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
    changed = clearStreamingAssistantPointer(sessionId) || changed;
    changed = freezeUnboundPendingHostAnchorsForOffline(sessionId, batch.deviceId) || changed;
  }
  for (const [sessionId, indexedDeviceId] of sessionDeviceIndex) {
    if (!idSet.has(indexedDeviceId)) continue;
    changed = holdInboxSignals(sessionId, indexedDeviceId, readLiveInboxSignals(sessionId, indexedDeviceId)) || changed;
    changed = settleSessionStarting(sessionId) || changed;
    if (sessionMessageSyncMarkers.delete(sessionId)) {
      bumpMessageVersion(sessionId);
      changed = true;
    }
    changed = livePlanSnapshots.delete(sessionId) || changed;
    changed = pendingRefreshSessions.delete(sessionId) || changed;
    changed = deletePendingInteractionState(sessionId) || changed;
    changed = pendingInteractionsAuthoritative.delete(sessionId) || changed;
    changed = invalidateInputProjectionForOffline(sessionId) || changed;
    bumpInputProjectionAuthorityEpoch(sessionId);
    changed = deleteSessionLiveActivity(sessionId, { preserveManualUnreadHold: true }) || changed;
    changed = sessionGoalStatus.delete(sessionId) || changed;
    changed = sessionTaskUpdates.delete(sessionId) || changed;
    changed = sessionParkedTaskUpdates.delete(sessionId) || changed;
    changed = sessionMakerActivityEpochs.delete(sessionId) || changed;
    changed = sessionTurnBoundaryEpochs.delete(sessionId) || changed;
    changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
    changed = clearStreamingAssistantPointer(sessionId) || changed;
    changed = freezeUnboundPendingHostAnchorsForOffline(sessionId, indexedDeviceId) || changed;
    changed = writeMakerTurnRunning(sessionId, false) || changed;
    const terminalError = readSessionRunStatus(sessionId).terminalError;
    changed = writeSessionRunStatus(sessionId, terminalError
      ? { ...EMPTY_SESSION_RUN_STATUS, hasTerminalError: true, terminalError }
      : EMPTY_SESSION_RUN_STATUS) || changed;
  }
  for (const [sessionId, pendingAnchors] of pendingHostAnchorLiveAssistantClientIds) {
    for (const identity of pendingAnchors.values()) {
      for (const deviceId of identity.deviceIds) {
        if (!idSet.has(deviceId)) continue;
        changed = freezeUnboundPendingHostAnchorsForOffline(sessionId, deviceId) || changed;
      }
    }
  }
  return changed;
}

function cleanupRemovedSession(deviceId: string, sessionId: string): void {
  lastCompletionTokens.delete(sessionId);
  clearInteractionDismissals(sessionId);
  pendingInteractionReads.delete(sessionId);
  prunePluginPublishDrafts(sessionId);
  protectedQuestions.delete(sessionId);
  visibleInteractionCache.delete(sessionId);
  clearRemoteHistoryViews(deviceId, sessionId);
  void clearHistoryDisk(deviceId, sessionId);
  deleteSessionLiveActivity(sessionId);
  if (sessionRunning.delete(sessionId)) {
    bumpHomeStatusVersion();
    bumpSessionRunning(sessionId);
  }
  sessionRunStatus.delete(sessionId);
  sessionRuntimeSources.delete(sessionId);
  sessionInteractionSources.delete(sessionId);
  sessionMakerActivityEpochs.delete(sessionId);
  sessionTurnBoundaryEpochs.delete(sessionId);
  sessionActivityIncomingEpochs.delete(sessionId);
  suppressedSessionActivity.delete(sessionId);
  sessionMakerTurnRunning.delete(sessionId);
  sessionGoalStatus.delete(sessionId);
  emptySessionMessageStructureTokens.delete(sessionId);
  inputProjections.delete(sessionId);
  inputProjectionRemoteEpochs.delete(sessionId);
  inputProjectionRemoteQueuedEvidence.delete(sessionId);
  pendingRefreshSessions.delete(sessionId);
  generatedStreamPriorIdentities.delete(sessionId);
  dropPendingTitlePreview(sessionId);
  let messageStateChanged = invalidateSessionMessageWindowState(sessionId, false);
  messageStateChanged = releaseSessionDetailProjections(sessionId) || messageStateChanged;
  sessionMessageLifecycle.forget(sessionId);
  sessionHostTurns.forget(sessionId);
  sessionsOpenedInDetail.delete(sessionId);
  clearSessionMessageCache(sessionId, deviceId);
  if (messageStateChanged) bumpMessageVersion(sessionId);
}

function isBackgroundInteraction(item: PendingInteraction): boolean {
  return item.request.kind === 'phone_diagnostics' || item.request.kind === 'plugin_publish_confirm';
}

export const remoteSessionStore = {
  batch<T>(work: () => T): T {
    return batch(work);
  },

  updateInBackground<T>(work: () => T): T {
    return updateInBackground(work);
  },

  updateWithHomeList(update: () => void): void {
    homeListUpdates.push(update);
    publishHomeListSoon();
  },

  settleHomeListAfterResume(): void {
    homeListSettlesAt = Date.now() + HOME_LIST_RESUME_SETTLE_MS;
  },

  flushHomeList(): boolean {
    if (runningActivityEmitTimer !== null
      || terminalActivityEmitTimer !== null
      || sessionPatchEmitTimer !== null) {
      const publishedStatusVersionBefore = publishedHomeStatusVersion;
      emitNow();
      if (publishedHomeStatusVersion !== publishedStatusVersionBefore) return true;
    }
    if (homeListPublishTimer === null) return false;
    publishHomeList();
    return true;
  },

  setPendingTitlePreview(sessionId: string, title: string): void {
    const next = title.trim();
    if (!sessionId || !next) return;
    if (pendingTitlePreview.get(sessionId) === next) return;
    pendingTitlePreview.set(sessionId, next);
    recomputeSessions();
  },

  clearPendingTitlePreview(sessionId: string): void {
    if (!sessionId || !pendingTitlePreview.has(sessionId)) return;
    dropPendingTitlePreview(sessionId);
    recomputeSessions();
  },

  getDeviceIdentity(): readonly { deviceId: string; name: string }[] {
    return deviceList ?? EMPTY_DEVICE_IDENTITY;
  },

  getDeviceDirectory(): RemoteDeviceDirectorySnapshot | null {
    return deviceDirectory;
  },

  setDeviceDirectory(
    devices: readonly RemoteDeviceDirectoryEntry[],
    authoritative: boolean,
    { complete = authoritative }: { complete?: boolean } = {},
  ): void {
    const normalized = devices.map((device) => ({
      deviceId: device.deviceId,
      name: device.name,
      ...(typeof device.online === 'boolean' ? { online: device.online } : {}),
      ...(typeof device.isSelf === 'boolean' ? { isSelf: device.isSelf } : {}),
    }));
    if (
      deviceDirectory
      && deviceDirectory.authoritative === authoritative
      && deviceDirectory.complete === complete
      && deviceDirectoryEntriesEqual(deviceDirectory.devices, normalized)
    ) return;
    const identityChanged = deviceDirectory?.authoritative !== authoritative
      || !deviceListsEqual(deviceDirectory.devices, normalized);
    deviceDirectory = { devices: normalized, authoritative, complete };
    bumpHomeStatusVersion();
    if (shards.size > 1 || (shards.size === 1 && identityChanged)) recomputeSessions();
    else emit();
  },

  removeDeviceFromDirectory(deviceId: string): void {
    if (!deviceDirectory?.devices.some((device) => device.deviceId === deviceId)) return;
    deviceDirectory = {
      ...deviceDirectory,
      devices: deviceDirectory.devices.filter((device) => device.deviceId !== deviceId),
    };
    bumpHomeStatusVersion();
    recomputeSessions();
  },

  getConversationSearchDeviceModels(): readonly {
    canOpen: boolean;
    deviceId: string;
    name: string | null;
    state: string;
  }[] {
    return conversationSearchDeviceModels;
  },

  setConversationSearchDeviceModels(models: readonly {
    canOpen: boolean;
    deviceId: string;
    name: string | null;
    state: string;
  }[]): void {
    if (conversationSearchDeviceModelsEqual(conversationSearchDeviceModels, models)) return;
    conversationSearchDeviceModels = models.map((item) => ({
      canOpen: item.canOpen,
      deviceId: item.deviceId,
      name: item.name,
      state: item.state,
    }));
    bumpHomeStatusVersion();
    emit();
  },

  getSessionRetention(sessionId: string): SessionRetentionKind {
    return retentionForSession(sessionId);
  },

  enterSessionMessageDetail(sessionId: string): SessionMessageAuthority {
    const retentionBefore = retentionForSession(sessionId);
    sessionsOpenedInDetail.add(sessionId);
    const authority = sessionMessageLifecycle.enter(sessionId);
    touchSessionAccess(sessionId);
    if (enforceRegularMessageBudget() || retentionBefore !== retentionForSession(sessionId)) {
      bumpMessageVersion();
      emit();
    }
    return authority;
  },

  leaveSessionMessageDetail(
    sessionId: string,
    reason: SessionMessageReclaimReason,
    authority?: SessionMessageAuthority | null,
  ): boolean {
    const left = sessionMessageLifecycle.leave(sessionId, reason, authority);
    if (left) {
      noteLiveStreamInterrupted(sessionId);
      discardPendingTextDelta(sessionId);
    }
    return left;
  },

  invalidateSessionMessageWindow(sessionId: string, deviceId?: string): void {
    const removedDraft = protectedQuestions.delete(sessionId);
    visibleInteractionCache.delete(sessionId);
    void clearHistoryDisk(deviceId, sessionId);
    resetRemoteHistoryViews(deviceId, sessionId);
    const changed = invalidateSessionMessageWindowState(sessionId, true) || removedDraft;
    clearSessionMessageCache(sessionId, deviceId);
    if (changed) {
      bumpMessageVersion(sessionId);
      emit();
    }
  },

  captureSessionMessageAuthority(sessionId: string): SessionMessageAuthority {
    return sessionMessageLifecycle.capture(sessionId);
  },

  isSessionMessageAuthorityCurrent(authority: SessionMessageAuthority): boolean {
    return sessionMessageLifecycle.canCommit(authority);
  },

  isSessionMessageDetailVisible(sessionId: string): boolean {
    return sessionMessageLifecycle.isVisible(sessionId);
  },

  hasSessionMessageDetailEntered(sessionId: string): boolean {
    return sessionMessageLifecycle.hasEntered(sessionId);
  },

  captureUnenteredSessionMessageAuthority(sessionId: string): SessionMessageUnenteredAuthority {
    return sessionMessageLifecycle.captureUnentered(sessionId);
  },

  canCommitUnenteredSessionMessageWindow(
    authority: SessionMessageUnenteredAuthority,
    deviceId: string,
  ): boolean {
    return retentionForSession(authority.sessionId) === 'regular'
      && sessionDeviceIndex.get(authority.sessionId) === deviceId
      && sessionMessageLifecycle.canCommitUnentered(authority);
  },

  acquireSessionMessageWork(sessionId: string, active = false): SessionMessageWorkLease {
    return sessionMessageLifecycle.acquireWork(sessionId, active);
  },

  releaseIdleMessageCaches(): { messageCacheMiBTotal: number; evictedCount: number } {
    const stats = { messageCacheMiBTotal: 0, evictedCount: 0 };
    if (enforceRegularMessageBudget(stats)) {
      bumpMessageVersion();
      emit();
    }
    return stats;
  },

  releaseSessionRuntimeState(
    sessionId: string,
    options: { reason: SessionMessageReclaimReason },
  ): boolean {
    if (!sessionId || sessionMessageLifecycle.isVisible(sessionId)) return true;
    if (sessionStoreProtected(sessionId, false)) return false;
    if (retentionForSession(sessionId) === 'schedule') {
      const changed = reclaimScheduleRuntimeMaps(sessionId);
      clearSessionMessageCache(sessionId);
      if (changed) {
        bumpMessageVersion(sessionId);
        emit();
      }
      return true;
    }

    const current = messages.get(sessionId);
    let changed = releaseSessionDetailProjections(sessionId);
    if (current && current.length > MESSAGE_PAGE_SIZE) {
      const compacted = trimMessageWindow(sessionId, current);
      if (!remoteMessageListsEqual(current, compacted)) {
        messages.set(sessionId, compacted);
        forgetWindowCoverage(sessionId);
        changed = true;
      }
    }
    changed = enforceRegularMessageBudget() || changed;
    if (changed) {
      bumpMessageVersion();
      emit();
    }
    void options.reason;
    return true;
  },

  setDeviceIdentity(devices: readonly { deviceId: string; name: string }[]): void {
    if (deviceListsEqual(deviceList, devices)) return;
    deviceList = devices.map((d) => ({ deviceId: d.deviceId, name: d.name }));
    recomputeSessions();
  },

  getDeviceTaskPages(deviceId: string): RemoteTaskPages | undefined {
    return shards.get(deviceId)?.pages;
  },

  appendDeviceTaskPage(
    deviceId: string, expected: RemoteTaskPages, pages: RemoteTaskPages, rows: readonly RemoteSession[],
    sideChatCountOrder = ++nextSideChatCountOrder,
  ): boolean {
    const shard = shards.get(deviceId);
    if (!shard || shard.pages !== expected) return false;
    const indexes = new Map(shard.sessions.map((row, index) => [row.id, index]));
    const seen = new Set<string>();
    const epochs = shard.sideChatCountEpochs ?? new Map<string, number>();
    let next: RemoteSession[] | undefined;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const index = indexes.get(row.id);
      if (index !== undefined) {
        const local = shard.sessions[index];
        const { sideChatCount } = reconcileTaskPageSideChatCount(deviceId, row, local, sideChatCountOrder, epochs);
        if (sideChatCount !== local.sideChatCount) {
          next ??= [...shard.sessions];
          next[index] = { ...local, sideChatCount };
        }
        continue;
      }
      if (sessionPendingWrites.pendingFields(row.id).length) continue;
      next ??= [...shard.sessions];
      next.push(reconcileTaskPageSideChatCount(
        deviceId, stamp(row, deviceId, shard.deviceName), undefined, sideChatCountOrder, epochs,
      ));
    }
    if (epochs.size) shard.sideChatCountEpochs = epochs;
    shard.pages = pages;
    if (next) {
      shard.sessions = next;
      sessionCatalogNotifyPending = true;
      recomputeSessions();
    } else {
      emit();
    }
    return true;
  },

  setDeviceSessions(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly RemoteSession[],
    list?: {
      status: 'active' | 'archived' | 'all';
      subscription: number | null | undefined;
      sideChatCountOrder?: number;
    },
    pages?: RemoteTaskPages,
  ): void {
    const status = list?.status ?? 'all';
    const activeListSubscription = status === 'archived' ? undefined : list?.subscription ?? undefined;
    if (!sessionListRefreshSeen.has(deviceId) || sessionListRefreshArmed.has(deviceId)) {
      sessionListRefreshSeen.add(deviceId);
      sessionListRefreshArmed.delete(deviceId);
      for (const listener of sessionListRefreshListeners) listener(deviceId);
    }
    const existing = shards.get(deviceId);
    const resolvedDeviceName = resolveStoredDeviceName(deviceId, deviceName, existing?.deviceName);
    const countOrder = list?.sideChatCountOrder ?? ++nextSideChatCountOrder;
    const nextSideChatCountEpochs = new Map(existing?.sideChatCountEpochs);
    const localById = new Map(existing?.sessions.map((session) => [session.id, session]));
    let nextSessions = rawSessions.map((raw) => {
      const session = stamp(raw, deviceId, resolvedDeviceName);
      const local = localById.get(session.id);
      const counted = reconcileTaskPageSideChatCount(deviceId, session, local, countOrder, nextSideChatCountEpochs);
      return preserveSessionRuntimeFields(counted, local);
    });
    const pendingRows = existing?.sessions.filter((s) => s.pendingLocalCreation === true) ?? [];
    if (pendingRows.length > 0) {
      const pendingIds = new Set(pendingRows.map((s) => s.id));
      const nextIds = new Set(nextSessions.map((s) => s.id));
      nextSessions = nextSessions.map((s) => (pendingIds.has(s.id) ? { ...s, pendingLocalCreation: true } : s));
      const missingRows = pendingRows.filter((s) => !nextIds.has(s.id));
      if (missingRows.length > 0) nextSessions = [...missingRows, ...nextSessions];
    }
    nextSessions = nextSessions.flatMap((s) => {
      const pendingFields = sessionPendingWrites.pendingFields(s.id);
      if (pendingFields.length === 0) return [s];
      const local = existing?.sessions.find((row) => row.id === s.id);
      if (!local) return [];
      noteModelEffortSnapshot(s, local, pendingFields);
      const overlay: Record<string, unknown> = {};
      for (const field of pendingFields) {
        const localValue = (local as unknown as Record<string, unknown>)[field];
        overlay[field] = localValue;
        sessionPendingWrites.noteMaskedValue(
          s.id,
          field,
          (s as unknown as Record<string, unknown>)[field],
          localValue,
        );
      }
      return [{ ...s, ...overlay } as RemoteSession];
    });
    {
      const snapshotIds = new Set(nextSessions.map((s) => s.id));
      const pendingStatusRows = (existing?.sessions ?? []).filter((row) =>
        !snapshotIds.has(row.id) && (sessionPendingWrites.pendingFields(row.id).includes('status')
          || (isDetailOnlySession(row) && (row.status === 'active' || row.status === 'archived'))));
      if (pendingStatusRows.length > 0) nextSessions = [...pendingStatusRows, ...nextSessions];
    }
    if (existing && status !== 'all') {
      nextSessions = retainUnqueriedSessions(existing, resolvedDeviceName, nextSessions, status);
    }
    const nextSessionIdSet = new Set(nextSessions.map((s) => s.id));
    for (const id of nextSideChatCountEpochs.keys()) {
      if (!nextSessionIdSet.has(id)) nextSideChatCountEpochs.delete(id);
    }
    const sideChatCountEpochs = nextSideChatCountEpochs.size > 0 ? nextSideChatCountEpochs : undefined;
    if (
      existing
      && existing.deviceName === resolvedDeviceName
      && existing.activeListSubscription === activeListSubscription
      && remoteSessionListsEqual(existing.sessions, nextSessions)
    ) {
      existing.sideChatCountEpochs = sideChatCountEpochs;
      if (existing.pages !== pages) {
        existing.pages = pages;
        emit();
      }
      return;
    }
    shards.set(deviceId, { deviceId, deviceName: resolvedDeviceName, sessions: nextSessions, activeListSubscription, pages, sideChatCountEpochs });
    if (existing?.activeListSubscription !== activeListSubscription) bumpHomeStatusVersion();
    sessionCatalogNotifyPending = true;
    recomputeSessions();
  },

  applyDeviceTeammateTaskEnrichment(
    deviceId: string,
    deviceName: string,
    enrichedSessions: readonly RemoteSession[],
    carriedTeammateIds?: ReadonlySet<string>,
    membershipEpochAtStart?: number,
    mutationEpochAtStart?: number,
  ): boolean {
    const existing = shards.get(deviceId);
    if (!existing) return false;
    const resolvedDeviceName = resolveStoredDeviceName(deviceId, deviceName, existing.deviceName);
    const enrichedById = new Map(enrichedSessions.map((session) => [session.id, session]));
    const membershipUnchanged = membershipEpochAtStart === undefined
      || readDeviceSessionListMembershipEpoch(deviceId) === membershipEpochAtStart;
    const replaceCarried = mutationEpochAtStart !== undefined
      && readDeviceSessionListMutationEpoch(deviceId) === mutationEpochAtStart;
    const existingIds = new Set<string>();
    const nextSessions: RemoteSession[] = [];
    for (const session of existing.sessions) {
      existingIds.add(session.id);
      const matched = enrichedById.get(session.id);
      if (!matched) {
        if (membershipUnchanged && carriedTeammateIds?.has(session.id)) continue;
        nextSessions.push(session);
        continue;
      }
      if (
        membershipUnchanged
        && replaceCarried
        && carriedTeammateIds?.has(session.id)
        && sessionPendingWrites.pendingFields(session.id).length === 0
        && !(Date.parse(session.updatedAt) > Date.parse(matched.updatedAt))
      ) {
        nextSessions.push(preserveSessionRuntimeFields(
          stamp(matched, deviceId, resolvedDeviceName),
          session,
        ));
        continue;
      }
      const nextTeammate = matched.taskTeammate;
      const teammateChanged = nextTeammate !== undefined
        && (
          (session.taskTeammate ?? null) !== (nextTeammate ?? null)
          && (
            !session.taskTeammate
            || !nextTeammate
            || session.taskTeammate.id !== nextTeammate.id
            || session.taskTeammate.name !== nextTeammate.name
            || session.taskTeammate.avatar !== nextTeammate.avatar
          )
        );
      const companionChanged = !session.companion && Boolean(matched.companion);
      if (teammateChanged || companionChanged) {
        nextSessions.push({
          ...session,
          ...(teammateChanged ? { taskTeammate: nextTeammate } : {}),
          ...(companionChanged ? { companion: matched.companion } : {}),
        });
      } else {
        nextSessions.push(session);
      }
    }
    if (membershipUnchanged) {
      for (const row of enrichedSessions) {
        if (existingIds.has(row.id) || !isTeammateTask(row)) continue;
        if (sessionPendingWrites.pendingFields(row.id).length > 0) continue;
        nextSessions.push(stamp(row, deviceId, resolvedDeviceName));
      }
    }
    if (remoteSessionListsEqual(existing.sessions, nextSessions)) return false;
    shards.set(deviceId, { ...existing, deviceName: resolvedDeviceName, sessions: nextSessions });
    sessionCatalogNotifyPending = true;
    recomputeSessions();
    return true;
  },

  hydrateDeviceSessionsIfEmpty(
    deviceId: string,
    deviceName: string,
    rawSessions: readonly RemoteSession[],
    inboxSignals?: OfflineInboxSignalIndex,
  ): boolean {
    if (!deviceId || rawSessions.length === 0 || sessionListRefreshSeen.has(deviceId)
      || deviceSessionListMutationEpochs.has(deviceId)) return false;
    const existing = shards.get(deviceId);
    const existingIds = new Set(existing?.sessions.map((session) => session.id));
    const missing = rawSessions.filter((session) => !existingIds.has(session.id)
      && sessionPendingWrites.pendingFields(session.id).length === 0);
    if (missing.length === 0) return false;
    const currentDeviceName = resolveStoredDeviceName(deviceId, existing?.deviceName ?? '', deviceName);
    shards.set(deviceId, {
      deviceId,
      deviceName: currentDeviceName,
      sessions: [...(existing?.sessions ?? []), ...missing.map((s) =>
        stamp({ ...s, cacheSeeded: true }, deviceId, currentDeviceName))],
      sideChatCountEpochs: existing?.sideChatCountEpochs,
    });
    for (const { id } of missing) {
      if (!sessionMakerActivityEpochs.has(id)) holdInboxSignals(id, deviceId, inboxSignals?.get(id));
    }
    recomputeSessions();
    return true;
  },

  upsertDeviceSession(
    deviceId: string,
    deviceName: string,
    rawSession: RemoteSession,
    options?: { preserveFields?: readonly string[] },
  ): void {
    const shard = shards.get(deviceId);
    const resolvedDeviceName = resolveStoredDeviceName(deviceId, deviceName, shard?.deviceName);
    let stamped = stamp(rawSession, deviceId, resolvedDeviceName);
    const existing = shard?.sessions.find((s) => s.id === rawSession.id);
    const pendingFields = sessionPendingWrites.pendingFields(rawSession.id);
    const preserveFields = options?.preserveFields ?? [];
    if (pendingFields.length > 0 || preserveFields.length > 0) {
      if (!existing) {
        if (pendingFields.includes('status')) return;
      } else {
        if (!preserveFields.includes('effort')) noteModelEffortSnapshot(stamped, existing, pendingFields);
        const overlay: Record<string, unknown> = {};
        for (const field of preserveFields) {
          overlay[field] = (existing as unknown as Record<string, unknown>)[field];
        }
        for (const field of pendingFields) {
          const localValue = (existing as unknown as Record<string, unknown>)[field];
          overlay[field] = localValue;
          sessionPendingWrites.noteMaskedValue(
            rawSession.id,
            field,
            (stamped as unknown as Record<string, unknown>)[field],
            localValue,
          );
        }
        stamped = { ...stamped, ...overlay } as RemoteSession;
      }
    }
    if (!shard) {
      shards.set(deviceId, { deviceId, deviceName: resolvedDeviceName, sessions: [stamped] });
      recomputeSessions();
      return;
    }
    const next = shard.sessions.filter((s) => s.id !== rawSession.id);
    stamped = preserveSessionRuntimeFields(stamped, existing);
    if (
      existing
      && shard.deviceName === resolvedDeviceName
      && remoteSessionEqual(existing, stamped)
      && shard.sessions[0]?.id === rawSession.id
    ) {
      return;
    }
    const nameChanged = shard.deviceName !== resolvedDeviceName;
    shard.deviceName = resolvedDeviceName;
    shard.sessions = [
      stamped,
      ...(nameChanged ? next.map((session) => stamp(session, deviceId, resolvedDeviceName)) : next),
    ];
    recomputeSessions();
  },

  pinLegacyHistorySession(sessionId: string, deviceId: string): void {
    if (!sessionId || !deviceId) return;
    pinnedLegacyHistorySessions.set(sessionId, deviceId);
  },

  unpinLegacyHistorySession(sessionId: string, deviceId?: string): void {
    if (!sessionId) return;
    if (deviceId && pinnedLegacyHistorySessions.get(sessionId) !== deviceId) return;
    pinnedLegacyHistorySessions.delete(sessionId);
  },

  isLegacyHistorySessionPinned(sessionId: string, deviceId?: string | null): boolean {
    const pinnedDevice = pinnedLegacyHistorySessions.get(sessionId);
    if (!pinnedDevice) return false;
    return !deviceId || pinnedDevice === deviceId;
  },

  resolveCanonicalDeviceId(deviceId: string | null | undefined, deviceName?: string | null): string | null {
    const raw = deviceId?.trim() ?? '';
    if (!raw) return null;
    const { directoryDevices, identity } = sessionDeviceIdentity();
    if (!identity) return raw;
    const resolvedName = deviceName?.trim()
      || directoryDevices.find((device) => device.deviceId === raw)?.name
      || shards.get(raw)?.deviceName
      || deviceList?.find(device => device.deviceId === raw)?.name
      || null;
    return resolveCanonicalDeviceId(raw, resolvedName, identity) ?? raw;
  },

  getCompanionHomeTarget(
    sessionId: string,
    routeBotId?: string | null,
    collectionOwner?: string,
    connection?: RemoteCollectionConnection,
  ): ResolvedCompanionHomeTarget | null {
    if (!routeBotId && sessionId && pinnedLegacyHistorySessions.has(sessionId)) return null;
    const { devices: identityDevices, directoryDevices, identity } = sessionDeviceIdentity();
    const onlineLookup = (id: string) => {
      const canonical = identity
        ? resolveCanonicalDeviceId(
            id,
            directoryDevices.find((device) => device.deviceId === id)?.name ?? shards.get(id)?.deviceName,
            identity,
          ) ?? id
        : id;
      const matched = directoryDevices.find((device) => device.deviceId === canonical)
        ?? directoryDevices.find((device) => device.deviceId === id);
      return matched?.online ?? null;
    };
    const resolved = readCachedCompanionHomeTarget(sessionId, routeBotId, onlineLookup, collectionOwner, connection);
    if (!resolved || !identity) return resolved;
    const canonicalDeviceId = resolveCanonicalDeviceId(
      resolved.deviceId,
      resolved.deviceName
        ?? directoryDevices.find((device) => device.deviceId === resolved.deviceId)?.name
        ?? shards.get(resolved.deviceId)?.deviceName,
      identity,
    );
    if (!canonicalDeviceId || canonicalDeviceId === resolved.deviceId) return resolved;
    const canonicalName = identityDevices.find((device) => device.deviceId === canonicalDeviceId)?.name;
    return {
      ...resolved,
      deviceId: canonicalDeviceId,
      ...(canonicalName ? { deviceName: canonicalName } : {}),
    };
  },

  getCompanionHomeDeviceId(
    sessionId: string,
    routeBotId?: string | null,
    collectionOwner?: string,
  ): string | null {
    return this.getCompanionHomeTarget(sessionId, routeBotId, collectionOwner)?.deviceId ?? null;
  },

  rebindCompanionSessionDevice(deviceId: string, deviceName: string, rawSession: RemoteSession): boolean {
    if (!deviceId || rawSession.source !== 'bot') return false;
    for (const [shardId, shard] of shards) {
      if (shardId === deviceId) continue;
      const conflict = shard.sessions.find((session) => session.id === rawSession.id);
      if (conflict && conflict.source !== 'bot') return false;
    }
    let evicted = false;
    for (const [shardId, shard] of shards) {
      if (shardId === deviceId) continue;
      const filtered = shard.sessions.filter((session) => session.id !== rawSession.id);
      if (filtered.length !== shard.sessions.length) {
        shard.sessions = filtered;
        evicted = true;
      }
    }
    const targetExisting = shards.get(deviceId)?.sessions.find((session) => session.id === rawSession.id);
    if (rawSession.cacheSeeded === true && targetExisting && targetExisting.cacheSeeded !== true) {
      if (evicted) recomputeSessions();
      return true;
    }
    this.upsertDeviceSession(deviceId, deviceName, rawSession);
    if (evicted && sessionDeviceIndex.get(rawSession.id) !== deviceId) {
      recomputeSessions();
    }
    return true;
  },

  renameDevice(deviceId: string, deviceName: string): void {
    const normalizedName = knownMobileDeviceName(deviceId, deviceName);
    if (!normalizedName) return;
    let directoryChanged = false;
    if (deviceDirectory?.devices.some((device) => device.deviceId === deviceId && device.name !== normalizedName)) {
      deviceDirectory = {
        ...deviceDirectory,
        devices: deviceDirectory.devices.map((device) =>
          device.deviceId === deviceId ? { ...device, name: normalizedName } : device,
        ),
      };
      directoryChanged = true;
    }
    const shard = shards.get(deviceId);
    if (!shard || shard.deviceName === normalizedName) {
      if (directoryChanged) recomputeSessions();
      return;
    }
    shard.deviceName = normalizedName;
    shard.sessions = shard.sessions.map((session) => stamp(session, deviceId, normalizedName));
    recomputeSessions();
  },

  beginSessionListRemovalPreview(sessionId: string): () => void {
    const release = sessionListRemovalPreviews.track(sessionId, ['status']);
    const refresh = () => {
      reconcileVisibleSessions();
      reconcileHomeSessions();
      emit();
    };
    refresh();
    return () => { release(); refresh(); };
  },

  beginInboxCompletePreview(sessionId: string): () => void {
    const counts = inboxCompletePreviewCounts;
    counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
    inboxCompletePreviewIdsSnapshot = new Set(counts.keys());
    bumpHomeStatusVersion();
    emit();
    let released = false;
    return () => {
      if (released || counts !== inboxCompletePreviewCounts) return;
      released = true;
      const remaining = (counts.get(sessionId) ?? 0) - 1;
      if (remaining > 0) counts.set(sessionId, remaining);
      else counts.delete(sessionId);
      inboxCompletePreviewIdsSnapshot = counts.size > 0
        ? new Set(counts.keys())
        : EMPTY_INBOX_COMPLETE_PREVIEWS;
      bumpHomeStatusVersion();
      emit();
    };
  },

  getInboxCompletePreviewIds(): ReadonlySet<string> {
    return inboxCompletePreviewIdsSnapshot;
  },

  clearSessionAttentionIfUnchanged(
    sessionId: string,
    expected: RemoteSessionLiveActivity | null | undefined,
  ): boolean {
    if (!expected || expected.phase === 'running' || expected.phase === 'needs-interaction') {
      return false;
    }
    if (sessionLiveActivity.get(sessionId) !== expected) {
      return false;
    }
    const changed = deleteSessionLiveActivity(sessionId);
    if (changed) emit();
    return changed;
  },

  acknowledgeSessionAttentionOptimistically(
    sessionId: string,
    intent: RemoteAttentionReadIntent,
  ): { cleared: boolean; previous: RemoteSessionLiveActivity | null; incomingEpoch: number; receiptVersion?: number } {
    const incomingEpoch = sessionActivityIncomingEpochs.get(sessionId) ?? 0;
    const previous = this.getSessionLiveActivity(sessionId);
    const suppression = createRemoteAttentionSuppression(
      previous ? { ...previous, attention: previous.attention === true } : null,
      intent,
    );
    if (!suppression || !previous) {
      const existing = suppressedSessionActivity.get(sessionId);
      if (existing && !existing.confirmed && (existing.phase !== 'error' || intent === 'explicit')) {
        const receiptVersion = ++nextSessionAttentionReceiptVersion;
        suppressedSessionActivity.set(sessionId, { ...existing, receiptVersion });
        return { cleared: true, previous: existing.previous, incomingEpoch, receiptVersion };
      }
      return { cleared: false, previous, incomingEpoch };
    }
    markSessionMakerActivity(sessionId);
    manualUnreadHolds.delete(sessionId);
    const receiptVersion = ++nextSessionAttentionReceiptVersion;
    suppressedSessionActivity.set(sessionId, {
      ...suppression,
      confirmed: false,
      receiptVersion,
      previous,
      sessionMarker: readSessionActivityMarker(sessionId),
    });
    const changed = previous.turnInboxPolicy !== undefined
      ? writeSessionLiveActivity(sessionId, { ...previous, attention: false })
      : deleteSessionLiveActivity(sessionId);
    if (changed) emit();
    return { cleared: true, previous, incomingEpoch, receiptVersion };
  },

  isSessionAttentionReceiptCurrent(sessionId: string, incomingEpoch: number, receiptVersion?: number): boolean {
    const suppression = suppressedSessionActivity.get(sessionId);
    return (sessionActivityIncomingEpochs.get(sessionId) ?? 0) === incomingEpoch
      && (suppression?.confirmed ? undefined : suppression?.receiptVersion) === receiptVersion;
  },

  revertOptimisticSessionAttention(
    sessionId: string,
    expectedIncomingEpoch: number,
    receiptVersion?: number,
  ): void {
    if ((sessionActivityIncomingEpochs.get(sessionId) ?? 0) !== expectedIncomingEpoch) return;
    const suppression = suppressedSessionActivity.get(sessionId);
    if (!suppression || suppression.confirmed || suppression.receiptVersion !== receiptVersion) return;
    suppressedSessionActivity.delete(sessionId);
    if (writeSessionLiveActivity(sessionId, suppression.previous)) emit();
  },

  confirmOptimisticSessionAttentionCleared(
    sessionId: string,
    expectedIncomingEpoch?: number,
    receiptVersion?: number,
  ): void {
    if (
      expectedIncomingEpoch !== undefined
      && (sessionActivityIncomingEpochs.get(sessionId) ?? 0) !== expectedIncomingEpoch
    ) {
      return;
    }
    const existing = suppressedSessionActivity.get(sessionId);
    if (!existing || existing.receiptVersion !== receiptVersion) return;
    if (!existing.completionToken) {
      suppressedSessionActivity.delete(sessionId);
    } else {
      existing.confirmed = true;
    }
  },

  getSessionActivityIncomingEpoch(sessionId: string): number {
    return sessionActivityIncomingEpochs.get(sessionId) ?? 0;
  },

  registerViewedSession(sessionId: string, deviceId?: string): () => void {
    if (!sessionId) return () => {};
    const entry = { token: Symbol('viewed-session'), deviceId: deviceId || undefined };
    let entries = activeViewedSessionTokens.get(sessionId);
    if (!entries) {
      entries = new Set();
      activeViewedSessionTokens.set(sessionId, entries);
    }
    entries.add(entry);
    return () => {
      const current = activeViewedSessionTokens.get(sessionId);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        activeViewedSessionTokens.delete(sessionId);
        if (manualUnreadHolds.delete(sessionId)) emit();
      }
    };
  },

  holdManualUnreadWhileViewed(sessionId: string, deviceId?: string): ManualUnreadHoldHandle | null {
    if (!sessionId || !hasActiveViewedSession(sessionId, deviceId)) return null;
    const hold: ManualUnreadHold = { token: Symbol('manual-unread-hold'), state: 'pending' };
    let holds = manualUnreadHolds.get(sessionId);
    if (!holds) {
      holds = new Set();
      manualUnreadHolds.set(sessionId, holds);
    }
    holds.add(hold);
    const release = () => {
      const current = manualUnreadHolds.get(sessionId);
      if (!current || !current.delete(hold)) return;
      if (current.size === 0) manualUnreadHolds.delete(sessionId);
      emit();
    };
    const bind = (completionToken?: string) => {
      const current = manualUnreadHolds.get(sessionId);
      if (!current || !current.has(hold)) return;
      const normalizedToken = normalizeManualUnreadToken(completionToken);
      const liveActivity = sessionLiveActivity.get(sessionId);
      if (!matchesBoundManualUnreadHold({ completionToken: normalizedToken }, liveActivity)) {
        release();
        return;
      }
      hold.state = 'bound';
      hold.completionToken = normalizedToken;
    };
    return { bind, release };
  },

  isManualUnreadHeld(sessionId: string, deviceId?: string): boolean {
    if (!hasActiveViewedSession(sessionId, deviceId)) return false;
    const holds = manualUnreadHolds.get(sessionId);
    if (!holds || holds.size === 0) return false;
    const current = this.getSessionLiveActivity(sessionId, deviceId) ?? undefined;
    for (const hold of holds) {
      if (hold.state === 'pending' || matchesBoundManualUnreadHold(hold, current)) {
        return true;
      }
    }
    return false;
  },

  applyManualSessionUnread(
    deviceId: string | undefined,
    sessionId: string,
    completionToken?: string,
    expectedIncomingEpoch?: number,
  ): boolean {
    if (!sessionId) return false;
    if (!sessionStateWriteAllowed(sessionId, deviceId)) return false;
    if (
      expectedIncomingEpoch !== undefined
      && (sessionActivityIncomingEpochs.get(sessionId) ?? 0) !== expectedIncomingEpoch
    ) {
      return false;
    }
    const existing = this.getSessionLiveActivity(sessionId, deviceId);
    const runStatus = readSessionRunStatus(sessionId);
    if (
      existing?.phase === 'running'
      || existing?.phase === 'needs-interaction'
      || runStatus.isRunning
      || runStatus.sideTaskRunning
      || this.getPendingInteractions(sessionId, deviceId).length > 0
    ) {
      return false;
    }
    if (!acceptSessionStateSource(sessionId, deviceId, sessionRuntimeSources)) return false;
    const normalizedToken = normalizeManualUnreadToken(completionToken);
    suppressedSessionActivity.delete(sessionId);
    markSessionMakerActivity(sessionId);
    const changed = writeSessionLiveActivity(sessionId, {
      sessionId,
      phase: 'completed',
      compactDetail: '',
      attention: true,
      ...(normalizedToken ? { completionToken: normalizedToken } : {}),
    });
    bumpSessionActivityIncomingEpoch(deviceId, sessionId);
    if (changed) emit();
    return true;
  },

  subscribeSessionActivitySuperseded(
    listener: (deviceId: string | undefined, sessionId: string) => void,
  ): () => void {
    sessionActivitySupersedeListeners.add(listener);
    return () => {
      sessionActivitySupersedeListeners.delete(listener);
    };
  },

  applySessionPatch(deviceId: string, sessionId: string, patch: Partial<RemoteSession>): void {
    const removed = patch.status === 'deleted' || patch.status === 'archived';
    if (removed) bumpDeviceSessionListMutationEpoch(deviceId);
    const invalidateDiscovery = removed || patch.sideChatPromoted === true;
    if (invalidateDiscovery) {
      for (const listener of sideChatDiscoveryInvalidationListeners) {
        listener(deviceId, sessionId, removed ? 'removed' : 'promoted');
      }
    }
    if (sessionPatchAffectsListMembership(patch as Record<string, unknown>)) {
      bumpDeviceSessionListMembershipEpoch(deviceId);
    }
    const shard = shards.get(deviceId);
    const idx = shard?.sessions.findIndex((s) => s.id === sessionId) ?? -1;
    if (!shard || idx === -1) {
      if (removed) {
        if (!sessionDeviceIndex.has(sessionId)) {
          const canonicalDeviceId = this.resolveCanonicalDeviceId(deviceId);
          const matchesDeviceSource = (source: string | undefined): boolean =>
            !!source && (source === deviceId
              || (!!canonicalDeviceId && this.resolveCanonicalDeviceId(source) === canonicalDeviceId));
          let cleared = false;
          if (matchesDeviceSource(sessionRuntimeSources.get(sessionId))) {
            clearSourcedSessionState(sessionId, sessionRuntimeSources);
            cleared = true;
          }
          if (matchesDeviceSource(sessionInteractionSources.get(sessionId))) {
            clearSourcedSessionState(sessionId, sessionInteractionSources);
            cleared = true;
          }
          if (cleared) emit();
        }
        sessionRemovalListeners.forEach(listener => listener(deviceId, sessionId));
      }
      if (patch.status === 'active' || invalidateDiscovery) {
        reseedHandlers.get(deviceId)?.forEach((handler) => handler());
      }
      return;
    }
    const countedSideChatParent = (session: RemoteSession | undefined): string | null =>
      session && session.source === 'side-chat' && session.parentSessionId
        && !session.sideChatPromoted && !session.pendingLocalCreation && session.status !== 'deleted'
        ? session.parentSessionId
        : null;
    const previousSideChatParent = countedSideChatParent(shard.sessions[idx]);
    let shouldReseedAfterPatch = false;
    const turnEnded = historyTurnEnded(shard.sessions[idx], patch);
    if (turnEnded) {
      settleSessionStartingTurnEnd(
        sessionId,
        Object.prototype.hasOwnProperty.call(patch, 'userSendAt') ? patch.userSendAt : shard.sessions[idx].userSendAt,
        patch.lastTurnEndedAt as number,
      );
    }
    if (removed) {
      shard.sessions = shard.sessions.filter((s) => s.id !== sessionId);
      if (patch.status === 'deleted' && previousSideChatParent) shouldReseedAfterPatch = true;
      cleanupRemovedSession(deviceId, sessionId);
    } else {
      const wasPinned = shard.sessions[idx].pinnedAt != null;
      const unpinned = Object.prototype.hasOwnProperty.call(patch, 'pinnedAt') && patch.pinnedAt == null;
      const patched = preserveSessionRuntimeFields(
        { ...shard.sessions[idx], ...patch } as RemoteSession,
        shard.sessions[idx],
      );
      if ('effort' in patch) {
        noteModelEffortSnapshot(patched, shard.sessions[idx], sessionPendingWrites.pendingFields(sessionId));
      }
      if (patched.orcaHasPendingQuestion === true && shard.sessions[idx].orcaHasPendingQuestion !== true
        && sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)
        && knownEmptyPendingInteractions.delete(sessionId)) bumpHomeStatusVersion();
      if (remoteSessionEqual(shard.sessions[idx], patched)) return;
      const nextShard = shard.sessions.slice();
      nextShard[idx] = patched;
      shard.sessions = nextShard;
      const nextSideChatParent = countedSideChatParent(patched);
      const sideChatMembershipChanged = previousSideChatParent !== nextSideChatParent;
      if (Object.keys(patch).every((key) => SESSION_USAGE_FIELDS.has(key))) {
        if (sessionDeviceIndex.get(sessionId) === deviceId) {
          const mergedIdx = mergedSessions.findIndex((session) => session.id === sessionId);
          if (mergedIdx >= 0) {
            const updated = { ...mergedSessions[mergedIdx], ...patch };
            const nextMerged = mergedSessions.slice();
            nextMerged[mergedIdx] = updated;
            mergedSessions = nextMerged;
            mergedSessionById.set(sessionId, updated);
          }
          reconcileVisibleSessions();
        }
        pendingUsageSubSessionIds.add(sessionId);
        sessionCatalogNotifyPending = true;
        emit();
        return;
      }
      if (Object.keys(patch).every((key) => SESSION_METADATA_FIELDS.has(key))) {
        const previous = mergedSessionById.get(sessionId);
        if (previous && sessionDeviceIndex.get(sessionId) === deviceId) {
          const updated = applyPendingTitlePreview({ ...patched, canonicalDeviceId: previous.canonicalDeviceId });
          if (!remoteSessionEqual(previous, updated)) {
            const mergedIdx = mergedSessions.findIndex((session) => session.id === sessionId);
            if (mergedIdx >= 0) {
              const nextMerged = mergedSessions.slice();
              nextMerged[mergedIdx] = updated;
              mergedSessions = nextMerged;
            }
            mergedSessionById.set(sessionId, updated);
            pendingMessagePreviewSessionIds.add(sessionId);
            reconcileVisibleSessions();
            reconcileHomeSessions();
          }
          if (Object.prototype.hasOwnProperty.call(patch, 'userSendAt')
            || Object.prototype.hasOwnProperty.call(patch, 'updatedAt')) {
            bindPendingHostAnchorSendAt(sessionId, updated.userSendAt);
            if (reanchorPendingLiveAssistantRows(sessionId,
              updated.userSendAt ?? updated.updatedAt ?? updated.createdAt, { consumePending: false })) {
              bumpMessageVersion();
            }
          }
        }
        sessionCatalogNotifyPending = true;
        emit();
        if (turnEnded) {
          for (const listener of sessionListRefreshListeners) listener(deviceId, sessionId);
        }
        return;
      }
      shouldReseedAfterPatch = (wasPinned && unpinned) || sideChatMembershipChanged;
    }
    recomputeSessions();
    if (removed) {
      sessionRemovalListeners.forEach(listener => listener(deviceId, sessionId));
    }
    if (turnEnded && !removed) {
      for (const listener of sessionListRefreshListeners) listener(deviceId, sessionId);
    }
    if (shouldReseedAfterPatch) this.requestReseed(deviceId);
  },

  setMessages(
    sessionId: string,
    list: readonly RemoteMessage[],
    options: SessionMessageWriteOptions = {},
  ): void {
    if (!messageWriteAllowed(sessionId, options.authority)) return;
    releaseRetainedHistory(sessionId);
    const textFlushed = flushPendingTextDelta(sessionId);
    const next = normalizeWindowForRetention(sessionId, normalizeMessages(list))
      .map(message => overlayLivePlanSnapshot(sessionId, message));
    const projectionSettled = settleInputProjectionFromMessages(sessionId, next);
    coverReplacedWindow(sessionId, next);
    if (next.length === 0) clearSessionMessageCache(sessionId);
    if (remoteMessageListsEqual(messages.get(sessionId) ?? emptyMessages, next)) {
      if (textFlushed || projectionSettled) emit();
      return;
    }
    messages.set(sessionId, next);
    applyMessageWriteRetention(sessionId);
    bumpMessageVersion(sessionId);
    emit();
  },

  hydrateMessagesIfEmpty(
    sessionId: string,
    list: readonly RemoteMessage[],
    options: SessionMessageWriteOptions = {},
  ): void {
    if (retentionForSession(sessionId) === 'schedule') return;
    if (!messageWriteAllowed(sessionId, options.authority)) return;
    const textFlushed = flushPendingTextDelta(sessionId);
    const existing = messages.get(sessionId) ?? [];
    const listKeys = listMessageKeys.get(sessionId);
    listMessageKeys.delete(sessionId);
    const listOnly = existing.length > 0 && !!listKeys
      && existing.every((message) => listKeys.has(messageKey(message)));
    if (existing.length > 0 && !listOnly) {
      list = list.filter(isLocalSessionMessage);
      if (list.length === 0) {
        if (textFlushed) emit();
        return;
      }
    }
    const existingKeys = new Set(existing.map(messageKey));
    const added = list.filter(message => !existingKeys.has(messageKey(message)))
      .map(message => overlayLivePlanSnapshot(sessionId, message));
    const next = normalizeMessages([...added, ...existing]);
    if (next.length === 0) {
      if (textFlushed) emit();
      return;
    }
    messages.set(sessionId, next);
    applyMessageWriteRetention(sessionId);
    bumpMessageVersion(sessionId);
    emit();
  },

  latestMessageWindowNeedsBridge(
    sessionId: string,
    list: readonly RemoteMessage[],
    moreBeyondWindow: boolean,
  ): boolean {
    if (!moreBeyondWindow || retentionForSession(sessionId) === 'schedule') return false;
    if ((messages.get(sessionId) ?? []).length === 0) return false;
    const coverage = sessionWindowCoverage.get(sessionId);
    const pageOldest = oldestCreatedAt(list);
    return coverage !== undefined
      && pageOldest !== undefined
      && pageOldest.localeCompare(coverage.until) > 0;
  },

  setLatestMessageWindow(
    sessionId: string,
    list: readonly RemoteMessage[],
    options: SetLatestMessageWindowOptions = {},
  ): boolean {
    if (!messageWriteAllowed(sessionId, options.authority)) return false;
    const textFlushed = flushPendingTextDelta(sessionId);
    const latestWindow = normalizeWindowForRetention(sessionId, normalizeMessages(list));
    const projectionSettled = settleInputProjectionFromMessages(sessionId, latestWindow);
    if (latestWindow.length === 0) {
      const existing = messages.get(sessionId) ?? [];
      if (hasLiveAssistantMessage(sessionId)) {
        if (textFlushed || projectionSettled) emit();
        return false;
      }
      releaseRetainedHistory(sessionId);
      const preserved = existing.filter((item) => messageKey(item).startsWith('mobile-system-'));
      const next = preserved.length > 0 ? preserved : [];
      if (!remoteMessageListsEqual(existing, next)) {
        forgetWindowCoverage(sessionId);
        messages.set(sessionId, next);
        applyMessageWriteRetention(sessionId);
        if (next.length === 0) clearSessionMessageCache(sessionId);
        bumpMessageVersion(sessionId);
        emit();
      } else if (textFlushed || projectionSettled) {
        emit();
      }
      return true;
    }

    const latestOldestCreatedAt = latestWindow[0].createdAt;
    const latestNewestCreatedAt = latestWindow[latestWindow.length - 1].createdAt;
    const currentCoverage = sessionWindowCoverage.get(sessionId);
    if (currentCoverage && latestNewestCreatedAt.localeCompare(currentCoverage.since) < 0) {
      if (textFlushed || projectionSettled) emit();
      return false;
    }
    releaseRetainedHistory(sessionId);
    const latestTailMessage = latestWindow[latestWindow.length - 1];
    const latestTailIsUser = latestTailMessage.role === 'user';
    const latestSendAt = latestUserSendAt(sessionId);
    const latestTailMatchesSend = userMessageMatchesLatestSend(sessionId, latestTailMessage);
    const latestTailIsKnownStaleUser = latestTailIsUser
      && latestSendAt !== undefined
      && !latestTailMatchesSend;
    const reanchorAfterMerge = latestTailIsUser && !latestTailIsKnownStaleUser;
    const consumeReanchorAfterMerge = reanchorAfterMerge && latestTailMatchesSend;
    const reanchorAfterMessages = consumeReanchorAfterMerge
      ? latestWindow.filter((message) => message.role === 'user')
      : undefined;
    const liveRowsReanchoredBeforeMerge = !reanchorAfterMerge
      && !latestTailIsKnownStaleUser
      && reanchorPendingLiveAssistantRows(
        sessionId,
        latestNewestCreatedAt,
        { consumePending: false },
      );
    const existing = messages.get(sessionId) ?? [];
    const existingIdentityIndex = buildMessageIdentityIndex(existing);
    const hasOverlap = latestWindow.some((item) => messageIdentityIndexHas(existingIdentityIndex, item));
    const byKey = new Map<string, RemoteMessage>();
    const existingByKey = new Map(existing.map((item) => [messageKey(item), item] as const));

    const keepUnverifiedOlderPages = hasOverlap && options.moreBeyondWindow !== true;
    const joinedCoverage = joinableWindowCoverage(
      sessionId,
      existingIdentityIndex,
      latestWindow,
      latestOldestCreatedAt,
    );
    for (const item of existing) {
      const createdAt = item.createdAt;
      const isNewerThanLatestPage = compareCreatedAt(createdAt, latestNewestCreatedAt) >= 0;
      const isVerifiedContiguous = joinedCoverage !== undefined
        && compareCreatedAt(createdAt, joinedCoverage.since) >= 0;
      const isOlderLoadedPage = compareCreatedAt(createdAt, latestOldestCreatedAt) < 0
        && (isVerifiedContiguous || keepUnverifiedOlderPages);
      const isLocalSystemCard = messageKey(item).startsWith('mobile-system-');
      const isPendingLiveAssistant = isPendingLiveAssistantMessage(sessionId, item);
      if (
        isNewerThanLatestPage
        || isOlderLoadedPage
        || isLocalSystemCard
        || isPendingLiveAssistant
      ) {
        byKey.set(messageKey(item), item);
      }
    }
    for (const rawItem of latestWindow) {
      const item = overlayLivePlanSnapshot(sessionId, rawItem);
      if (isPersistedAssistantMessage(item)) {
        const fallbackIndex = findPendingGeneratedStreamingFallbackIndex(sessionId, existing);
        const fallback = fallbackIndex >= 0 ? existing[fallbackIndex] : undefined;
        const priorIdentities = generatedStreamPriorIdentities.get(sessionId);
        const knownSeparateIdentity = priorIdentities?.has(item.id) === true
          || (item.clientId ? priorIdentities?.has(item.clientId) === true : false)
          || messageIdentityIndexHas(existingIdentityIndex, item);
        if (fallback && !knownSeparateIdentity && generatedFallbackMatchesPersistedMessage(fallback, item)) {
          byKey.delete(messageKey(fallback));
          const directKey = messageKey(item);
          const existingMatch = byKey.get(directKey) ?? findMessageByIdentity(existing, item);
          byKey.set(directKey, preferCompleteMessage(existingMatch, item));
          forgetPendingLiveAssistantMessageIdentity(
            sessionId,
            fallback.id,
            fallback.clientId,
            item.id,
            item.clientId,
          );
          retireGeneratedStreamingFallback(sessionId);
          continue;
        }
      }
      if (isPersistedAssistantMessage(item)) excludeFromGeneratedStream(sessionId, item.id, item.clientId);
      const directKey = messageKey(item);
      const identityKey = findMessageMergeKey(byKey, item);
      let key = identityKey ?? directKey;
      let existingMatch = byKey.get(key)
        ?? existingByKey.get(directKey)
        ?? findMessageByIdentity(existing, item);
      const incomingInteractionReqId = !isSyntheticInteractionMessage(item)
        ? readMessageInteractionRequestId(item)
        : null;
      if (incomingInteractionReqId) {
        const syntheticKey = syntheticInteractionClientId(
          item.role === 'ask_user' ? 'ask_user_question' : 'plan_review',
          incomingInteractionReqId,
        );
        const syntheticRow = byKey.get(syntheticKey) ?? existingByKey.get(syntheticKey);
        if (syntheticRow) {
          byKey.delete(syntheticKey);
          if (!existingMatch) existingMatch = syntheticRow;
          key = directKey;
        }
      }
      byKey.set(
        key,
        preserveInFlightOptimisticInteraction(
          sessionId,
          existingMatch,
          preferCompleteMessage(existingMatch, item),
          list,
          options.deviceId,
        ),
      );
      if (item.role === 'assistant') {
        forgetPendingLiveAssistantMessageIdentity(
          sessionId,
          key,
          existingMatch?.id,
          existingMatch?.clientId,
          item.id,
          item.clientId,
        );
      }
    }

    const next = normalizeWindowForRetention(
      sessionId,
      normalizeMessages(clearPairedOptimisticAsyncAnswers([...byKey.values()])),
    );
    const protectedReconciled = reconcileProtectedQuestionsFromMessages(sessionId, latestWindow, options.deviceId);
    coverLatestPage(sessionId, latestOldestCreatedAt, latestNewestCreatedAt, joinedCoverage);
    if (remoteMessageListsEqual(existing, next)) {
      const liveRowsReanchoredAfterMerge = reanchorAfterMerge
        && reanchorPendingLiveAssistantRows(
          sessionId,
          latestNewestCreatedAt,
          {
            afterMessage: consumeReanchorAfterMerge ? undefined : latestTailMessage,
            afterMessages: reanchorAfterMessages,
            afterMessagesStartIsComplete: options.moreBeyondWindow !== true,
            consumePending: consumeReanchorAfterMerge,
          },
        );
      if (liveRowsReanchoredBeforeMerge || liveRowsReanchoredAfterMerge) bumpMessageVersion(sessionId);
      if (textFlushed || protectedReconciled || liveRowsReanchoredBeforeMerge || liveRowsReanchoredAfterMerge) emit();
      return true;
    }
    messages.set(sessionId, next);
    if (reanchorAfterMerge) {
      reanchorPendingLiveAssistantRows(
        sessionId,
        latestNewestCreatedAt,
        {
          afterMessage: consumeReanchorAfterMerge ? undefined : latestTailMessage,
          afterMessages: reanchorAfterMessages,
          afterMessagesStartIsComplete: options.moreBeyondWindow !== true,
          consumePending: consumeReanchorAfterMerge,
        },
      );
    }
    applyMessageWriteRetention(sessionId);
    bumpMessageVersion(sessionId);
    emit();
    return true;
  },

  markSessionMessagesSynced(sessionId: string, session: Pick<RemoteSession, '_count' | 'updatedAt' | 'preview'>): void {
    if (!sessionId) return;
    if (this.isSessionMessageWindowSynced(sessionId, session)
      && sessionMessageSyncMarkers.get(sessionId)?.preview === session.preview) return;
    sessionMessageSyncMarkers.set(sessionId, buildSessionMessageSyncMarker(session));
    bumpMessageVersion(sessionId);
    emit();
  },

  isSessionMessageWindowSynced(sessionId: string, session: Pick<RemoteSession, '_count' | 'updatedAt' | 'preview'>): boolean {
    const marker = sessionMessageSyncMarkers.get(sessionId);
    if (!marker) return false;
    return sessionMessageSyncMarkersEqual(marker, buildSessionMessageSyncMarker(session));
  },

  hasPendingRefresh(sessionId: string): boolean {
    return pendingRefreshSessions.has(sessionId);
  },

  getHistoryInvalidationToken(sessionId: string): object | undefined {
    return pendingRefreshSessions.get(sessionId);
  },

  consumePendingRefresh(sessionId: string): boolean {
    if (!pendingRefreshSessions.has(sessionId)) return false;
    pendingRefreshSessions.delete(sessionId);
    if (sessionMessageSyncMarkers.delete(sessionId)) {
      bumpMessageVersion(sessionId);
      emit();
    }
    return true;
  },

  mergeMessages(
    sessionId: string,
    list: readonly RemoteMessage[],
    options: SessionMessageWriteOptions = {},
  ): void {
    if (!messageWriteAllowed(sessionId, options.authority)) return;
    const textFlushed = flushPendingTextDelta(sessionId);
    const projectionSettled = settleInputProjectionFromMessages(sessionId, list);
    const byKey = new Map<string, RemoteMessage>();
    for (const item of messages.get(sessionId) ?? []) {
      byKey.set(messageKey(item), item);
    }
    for (const rawItem of list) {
      const item = overlayLivePlanSnapshot(sessionId, rawItem);
      const identityKey = findMessageMergeKey(byKey, item);
      let key = identityKey ?? messageKey(item);
      let existingMatch = byKey.get(key);
      const incomingInteractionReqId = !isSyntheticInteractionMessage(item)
        ? readMessageInteractionRequestId(item)
        : null;
      if (incomingInteractionReqId) {
        const syntheticKey = syntheticInteractionClientId(
          item.role === 'ask_user' ? 'ask_user_question' : 'plan_review',
          incomingInteractionReqId,
        );
        const syntheticRow = byKey.get(syntheticKey);
        if (syntheticRow) {
          byKey.delete(syntheticKey);
          if (!existingMatch) existingMatch = syntheticRow;
          key = messageKey(item);
        }
      }
      byKey.set(
        key,
        preserveInFlightOptimisticInteraction(
          sessionId,
          existingMatch,
          preferCompleteMessage(existingMatch, item),
          list,
        ),
      );
      if (item.role === 'assistant') {
        forgetPendingLiveAssistantMessageIdentity(
          sessionId,
          key,
          existingMatch?.id,
          existingMatch?.clientId,
          item.id,
          item.clientId,
        );
      }
    }
    const next = normalizeWindowForRetention(
      sessionId,
      normalizeMessages(clearPairedOptimisticAsyncAnswers([...byKey.values()])),
    );
    if (remoteMessageListsEqual(messages.get(sessionId) ?? emptyMessages, next)) {
      if (textFlushed || projectionSettled) emit();
      return;
    }
    messages.set(sessionId, next);
    applyMessageWriteRetention(sessionId);
    bumpMessageVersion(sessionId);
    emit();
  },

  mergeEarlierMessages(
    sessionId: string,
    list: readonly RemoteMessage[],
    options: SessionMessageWriteOptions & { before?: string } = {},
  ): boolean {
    if (retentionForSession(sessionId) === 'schedule') return false;
    if (!messageWriteAllowed(sessionId, options.authority)) return false;
    const current = messages.get(sessionId) ?? emptyMessages;
    const anchor = options.before ? current.find((row) => row.id === options.before) : undefined;
    if (options.before && !anchor) return false;
    const joinsAt = anchor?.createdAt ?? oldestCreatedAt(current);
    this.mergeMessages(sessionId, list, options);
    const pageOldest = oldestCreatedAt(list);
    if (pageOldest) coverEarlierPage(sessionId, pageOldest, joinsAt);
    return true;
  },

  appendMessage(
    sessionId: string,
    message: RemoteMessage,
    options: SessionMessageWriteOptions = {},
  ): void {
    if (!options.listMessage && !messageWriteAllowed(sessionId, options.authority)) return;
    let changed = flushPendingTextDelta(sessionId);
    changed = settleInputProjectionFromMessages(sessionId, [message]) || changed;
    const reanchorAfterMessage = options.hostTimeAuthoritative !== false && message.role === 'user';
    const userCanReanchorPendingLiveReply = reanchorAfterMessage
      && userMessageCanConsumePendingLiveReply(sessionId, message);
    if (
      options.hostTimeAuthoritative !== false
      && !reanchorAfterMessage
      && reanchorPendingLiveAssistantRows(
        sessionId,
        message.createdAt,
        { consumePending: false },
      )
    ) {
      bumpMessageVersion(sessionId);
      changed = true;
    }
    changed = upsertMessage(
      sessionId,
      overlayLivePlanSnapshot(sessionId, message),
      {
        retirePendingAssistantIdentityOnEqual: options.hostTimeAuthoritative !== false,
        skipRetention: true,
      },
    ) || changed;
    if (
      userCanReanchorPendingLiveReply
      && reanchorPendingLiveAssistantRows(
        sessionId,
        message.createdAt,
        {
          afterMessage: message,
          consumePending: true,
          pairPendingFromEnd: latestUserSendAt(sessionId) !== undefined,
        },
      )
    ) {
      bumpMessageVersion(sessionId);
      changed = true;
    }
    coverLiveRow(sessionId, message);
    if (changed) {
      applyMessageWriteRetention(sessionId);
      emit();
    }
    if (options.listMessage) retainListMessageKeys(sessionId, messageKey(message));
  },

  noteLiveStreamAcked(sessionId: string): void {
    if (sessionId) sessionLiveStreamAcked.add(sessionId);
  },

  noteLiveStreamInterrupted(sessionId?: string): void {
    noteLiveStreamInterrupted(sessionId);
  },

  trackMessageReplacement(deviceId: string, sessionId: string) {
    const read = { deviceId, sessionId, deleted: new Set<string>(), recreated: new Map<string, string>() };
    const matches = (row: RemoteMessage) => read.deleted.has(row.id) || read.deleted.has(row.clientId);
    const release = () => {
      pendingMessageReplacements.delete(read);
      read.deleted.clear();
      read.recreated.clear();
    };
    return {
      begin() {
        release();
        pendingMessageReplacements.add(read);
      },
      reconcile(rows: RemoteMessage[]) {
        if (!pendingMessageReplacements.has(read) || !read.deleted.size) return rows;
        const next = rows.filter(row => !matches(row));
        for (const row of messages.get(sessionId) ?? []) {
          if (matches(row) && read.recreated.get(row.id) === row.clientId) next.push(row);
        }
        return next;
      },
      release,
    };
  },

  trackMessageDeletion(deviceId: string, sessionId: string, clientId: string): MessageDeletionReceipt {
    const authority = sessionMessageLifecycle.capture(sessionId);
    return trackMessageDeletion({
      deviceId, sessionId, clientId,
      isPageCurrent: () => sessionMessageLifecycle.canCommit(authority),
      subscribePage: listener => sessionMessageLifecycle.subscribe(listener),
      getMessages: () => messages.get(sessionId) ?? emptyMessages,
      subscribeMessages: listener => this.subscribeSessionMessages(sessionId, listener),
    });
  },

  removeMessages(
    sessionId: string,
    clientIds: readonly string[],
    deviceId?: string,
    options?: { keepReadingPosition: boolean },
  ): void {
    const deletedClientIds = new Set(clientIds.filter(Boolean));
    if (!sessionId || deletedClientIds.size === 0) return;
    for (const read of pendingMessageReplacements) {
      if (read.deviceId !== deviceId || read.sessionId !== sessionId) continue;
      for (const key of deletedClientIds) read.deleted.add(key);
      for (const [id, clientId] of read.recreated) {
        if (deletedClientIds.has(id) || deletedClientIds.has(clientId)) read.recreated.delete(id);
      }
    }
    void clearHistoryDisk(deviceId, sessionId);
    const tracked = new Set(inputProjections.get(sessionId)?.pendingQueue.map((item) => item.clientId) ?? []);
    for (const [clientId, epoch] of inputProjectionRemoteQueuedEvidence.get(sessionId) ?? []) if (epoch > 0) tracked.add(clientId);
    const settled = new Set([...deletedClientIds].filter((clientId) => tracked.has(clientId)));
    const projectionSettled = settleInputProjectionClientIds(sessionId, settled);
    const existing = messages.get(sessionId) ?? emptyMessages;
    const removed = existing.filter((message) => (
      deletedClientIds.has(message.clientId) || deletedClientIds.has(message.id)
    ));
    const next = existing.filter((message) => (
      !deletedClientIds.has(message.clientId) && !deletedClientIds.has(message.id)
    ));
    const resolvedDeviceId = deviceId ?? sessionDeviceIndex.get(sessionId);
    if (resolvedDeviceId) {
      const scope = companionReplyQuoteScope(resolvedDeviceId, sessionId);
      const pendingQuote = getPendingCompanionReplyQuote(scope);
      if (pendingQuote && deletedClientIds.has(pendingQuote.clientId)) {
        setPendingCompanionReplyQuote(scope, null);
      }
    }
    const syncMarkerChanged = sessionMessageSyncMarkers.delete(sessionId);
    forgetWindowCoverage(sessionId);
    const messagesChanged = next.length !== existing.length;
    if (messagesChanged) messages.set(sessionId, next);
    const deletedTaskAliases = new Set<string>(deletedClientIds);
    for (const message of removed) {
      if (message.toolUseId) deletedTaskAliases.add(message.toolUseId);
      const parentToolUseId = message.agentMeta?.parentUuid;
      if (typeof parentToolUseId === 'string') deletedTaskAliases.add(parentToolUseId);
    }
    let tasksChanged = false;
    for (const taskMap of [sessionTaskUpdates, sessionParkedTaskUpdates]) {
      const existingTasks = taskMap.get(sessionId);
      if (!existingTasks) continue;
      const nextTasks = new Map<string, AgentTaskUpdate>();
      for (const [key, task] of existingTasks) {
        if (
          deletedTaskAliases.has(key) ||
          deletedTaskAliases.has(task.taskId) ||
          (task.parentToolUseId !== undefined &&
            deletedTaskAliases.has(task.parentToolUseId))
        ) {
          continue;
        }
        nextTasks.set(key, task);
      }
      if (nextTasks.size !== existingTasks.size) {
        tasksChanged = true;
        if (nextTasks.size === 0) taskMap.delete(sessionId);
        else taskMap.set(sessionId, nextTasks);
      }
    }
    for (const deletedClientId of deletedClientIds) {
      forgetPendingLiveAssistantMessageIdentity(sessionId, deletedClientId);
    }
    if (retentionForSession(sessionId) === 'schedule' || !messagesChanged) {
      clearSessionMessageCache(sessionId, deviceId);
    } else if (resolvedDeviceId) {
      void replaceCachedSessionMessages(resolvedDeviceId, sessionId, next).catch(() => undefined);
    }
    if (messagesChanged) {
      applyMessageWriteRetention(sessionId);
    }
    resetRemoteHistoryViews(deviceId, sessionId, options);
    if (!messagesChanged && !tasksChanged && !projectionSettled && !syncMarkerChanged) return;
    bumpMessageVersion(sessionId);
    emit();
  },

  removeMessage(sessionId: string, clientId: string, deviceId?: string): void {
    this.removeMessages(sessionId, [clientId], deviceId);
  },

  appendLocalSystemCard(
    sessionId: string,
    cardType: MobileSystemCardType,
    data: Record<string, unknown> = {},
    createdAt = new Date(),
    deviceId = sessionDeviceIndex.get(sessionId),
  ): string {
    const clientId = `mobile-system-${cardType}-${createdAt.getTime()}-${Math.random().toString(36).slice(2, 8)}`;
    const message: RemoteMessage = {
      id: clientId,
      clientId,
      sessionId,
      role: 'system',
      content: '',
      toolUseId: null,
      agentMeta: null,
      createdAt: createdAt.toISOString(),
      systemCardType: cardType,
      systemCardData: data,
    };
    this.appendMessage(sessionId, message, { hostTimeAuthoritative: false });
    if (deviceId && retentionForSession(sessionId) === 'regular') {
      void cacheSessionListMessage(deviceId, sessionId, message);
    }
    return clientId;
  },

  patchMessageAgentMeta(sessionId: string, clientId: string, patch: Record<string, unknown>): void {
    const existing = messages.get(sessionId);
    if (!existing) return;
    let changed = false;
    const next = existing.map((message) => {
      if (message.clientId !== clientId && message.id !== clientId) return message;
      changed = true;
      return { ...message, agentMeta: { ...(message.agentMeta ?? {}), ...patch } };
    });
    if (!changed) return;
    messages.set(sessionId, next);
    emit();
  },

  async syncPendingInteractions(
    sessionId: string,
    deviceId: string,
    read: (version: object) => Promise<PendingInteraction[]>,
    isCurrent: () => boolean,
    options: { finalizeStreaming?: boolean } = {},
  ): Promise<boolean> {
    const reads = pendingInteractionReads.get(sessionId) ?? {
      version: {}, started: 0, committed: 0, active: 0, lastChangeByKey: new Map<string, number>(),
    };
    pendingInteractionReads.set(sessionId, reads);
    const generation = ++reads.started;
    reads.active++;
    try {
      const list = await read(reads.version);
      if (!Array.isArray(list) || !isCurrent() || pendingInteractionReads.get(sessionId) !== reads
        || generation < reads.committed || !sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)) {
        return false;
      }
      reads.committed = generation;
      reads.version = {};
      const changedDuringRead = reads.lastChangeByKey.size
        ? (key: string) => (reads.lastChangeByKey.get(key) ?? 0) >= generation
        : undefined;
      this.setPendingInteractions(sessionId, list, { deviceId, ...options, changedDuringRead });
      return true;
    } finally {
      if (--reads.active === 0 && pendingInteractionReads.get(sessionId) === reads) {
        pendingInteractionReads.delete(sessionId);
      }
    }
  },

  setPendingInteractions(
    sessionId: string,
    list: readonly PendingInteraction[],
    options: {
      finalizeStreaming?: boolean;
      deviceId?: string;
      changedDuringRead?: (key: string) => boolean;
    } = {},
  ): void {
    if (!acceptSessionStateSource(sessionId, options.deviceId, sessionInteractionSources)) return;
    const sessionPrefix = interactionResolveKey(sessionId, '');
    const presentIds = new Set(list
      .map((item) => item.request.requestId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0));
    for (const key of [...confirmedInteractionDismissals]) {
      if (!key.startsWith(sessionPrefix)) continue;
      const id = key.slice(sessionPrefix.length);
      if (!presentIds.has(id) && !options.changedDuringRead?.(`request:${id}`)) confirmedInteractionDismissals.delete(key);
    }
    const current = pendingInteractions.get(sessionId) ?? emptyPendingInteractions;
    const currentByRequestId = interactionsByRequestId(current);
    const snapshot = options.changedDuringRead
      ? reconcilePendingInteractionChanges(list, current, options.changedDuringRead)
      : list;
    const next = dedupeInteractions(snapshot
      .filter((item) => !isInteractionResolveSuppressed(sessionId, item))
      .map((item) => {
        const requestId = item.request.requestId;
        const normalized =
          typeof item.persistId === 'string' && item.persistId.trim()
            ? item
            : (() => {
                const fromReq = readString(item.request, 'persistId');
                return fromReq ? { ...item, persistId: fromReq } : item;
              })();
        return pickFresherInteraction(
          normalized,
          typeof requestId === 'string' ? currentByRequestId.get(requestId) : undefined,
        );
      }));
    prunePluginPublishDrafts(sessionId, new Set(next.flatMap(({ request }) =>
      request.kind === 'plugin_publish_confirm' && typeof request.requestId === 'string' ? [request.requestId] : [])));
    const streamingChanged = options.finalizeStreaming === true && next.some(item => !isBackgroundInteraction(item))
      ? flushAndFinalizeRemoteStreamingMessages(sessionId)
      : false;
    const authorityChanged = !pendingInteractionsAuthoritative.has(sessionId);
    pendingInteractionsAuthoritative.add(sessionId);
    if (next.length === 0) sessionMessageLifecycle.retryPendingReclaim(sessionId);
    if (deepValueEqual(pendingInteractions.get(sessionId) ?? emptyPendingInteractions, next)) {
      const learnedEmpty = next.length === 0 && !knownEmptyPendingInteractions.has(sessionId);
      if (learnedEmpty) knownEmptyPendingInteractions.add(sessionId);
      if (authorityChanged || learnedEmpty) bumpHomeStatusVersion();
      if (streamingChanged || homeStatusNotifyPending) emit();
      return;
    }
    setPendingInteractionState(sessionId, next);
    emit();
  },

  setInputProjection(sessionId: string, projection: unknown, source?: { deviceId: string; connectionEpoch?: number }): void {
    const next = normalizeInputProjection(projection, sessionId, source?.deviceId ?? sessionDeviceIndex.get(sessionId));
    bumpInputProjectionAuthorityEpoch(sessionId);
    recordInputProjectionRemoteEvidence(sessionId, next.pendingQueue.map((item) => item.clientId));
    commitInputProjection(sessionId, next, source?.connectionEpoch === undefined
      ? undefined : { deviceId: source.deviceId, connectionEpoch: source.connectionEpoch });
  },

  setInputProjectionOptimistically(sessionId: string, projection: unknown): void {
    const next = normalizeInputProjection(projection, sessionId);
    bumpInputProjectionAuthorityEpoch(sessionId);
    commitInputProjection(sessionId, next);
  },

  withdrawInputProjectionClientId(
    sessionId: string,
    clientId: string,
    options: { deviceId?: string } = {},
  ): boolean {
    if (!sessionStateWriteAllowed(sessionId, options.deviceId)) return false;
    const current = inputProjections.get(sessionId);
    if (!current) return false;
    const pendingQueue = current.pendingQueue.filter((item) => item.clientId !== clientId);
    const unsentInputs = current.unsentInputs?.filter(({ item }) => item.clientId !== clientId);
    const removedUnsent = unsentInputs?.length !== current.unsentInputs?.length;
    const alreadyWithdrawn = current.withdrawnQueueClientIds?.includes(clientId) === true;
    if (pendingQueue.length === current.pendingQueue.length && !removedUnsent && alreadyWithdrawn) return false;
    const withdrawnQueueClientIds = alreadyWithdrawn
      ? current.withdrawnQueueClientIds
      : [...(current.withdrawnQueueClientIds ?? []), clientId];
    const { queueReceipt: _queueReceipt, unsentInputs: _unsentInputs, ...rest } = current;
    bumpInputProjectionAuthorityEpoch(sessionId);
    commitInputProjection(sessionId, {
      ...rest,
      ...(rest.clearBoundary ? { clearBoundary: { ...rest.clearBoundary } } : {}),
      pendingQueue,
      ...(unsentInputs?.length ? { unsentInputs } : {}),
      withdrawnQueueClientIds,
    });
    return true;
  },

  captureInputProjectionAuthorityEpoch(sessionId: string): number {
    return inputProjectionAuthorityEpochs.get(sessionId) ?? inputProjectionAuthorityEpochFloor;
  },

  captureInputProjectionRemoteEpoch(sessionId: string): number {
    return inputProjectionRemoteEpochs.get(sessionId) ?? inputProjectionRemoteEpochFloor;
  },

  hasAuthoritativeQueuedItemSince(sessionId: string, clientId: string, expectedRemoteEpoch: number): boolean {
    return Math.abs(inputProjectionRemoteQueuedEvidence.get(sessionId)?.get(clientId) ?? 0)
      > expectedRemoteEpoch;
  },

  setInputProjectionIfCurrent(
    sessionId: string,
    projection: unknown,
    expectedEpoch: number,
    options: {
      expectedRemoteEpoch?: number;
      expectedDeviceId?: string;
      acceptedClientId?: string;
      source?: QueueProjectionSource;
    } = {},
  ): boolean {
    if (!sessionStateWriteAllowed(sessionId, options.expectedDeviceId)) return false;
    const { expectedRemoteEpoch, acceptedClientId, source } = options;
    const remoteEpoch = inputProjectionRemoteEpochs.get(sessionId) ?? inputProjectionRemoteEpochFloor;
    const currentEpoch = inputProjectionAuthorityEpochs.get(sessionId) ?? inputProjectionAuthorityEpochFloor;
    const authorityStale = currentEpoch !== expectedEpoch;
    const remoteStale = expectedRemoteEpoch !== undefined && remoteEpoch !== expectedRemoteEpoch;
    if (authorityStale || remoteStale) {
      if (acceptedClientId) {
        recordInputProjectionRemoteEvidence(sessionId, [acceptedClientId]);
      }
      return false;
    }
    const deviceId = source?.deviceId ?? options.expectedDeviceId ?? sessionDeviceIndex.get(sessionId);
    const next = normalizeInputProjection(projection, sessionId, deviceId);
    const queuedClientIds = new Set(next.pendingQueue.map((item) => item.clientId));
    if (acceptedClientId) queuedClientIds.add(acceptedClientId);
    recordInputProjectionRemoteEvidence(sessionId, queuedClientIds);
    bumpInputProjectionAuthorityEpoch(sessionId);
    commitInputProjection(sessionId, next, source);
    return true;
  },

  invalidateInputProjectionAuthority(sessionId: string): void {
    bumpInputProjectionAuthorityEpoch(sessionId);
  },

  setSessionRunning(
    sessionId: string,
    running: boolean,
    boundaryAgentMeta?: Record<string, unknown> | null,
  ): void {
    if (!sessionId) return;
    recordInputProjectionRemoteEvidence(sessionId, []);
    bumpInputProjectionAuthorityEpoch(sessionId);
    let continuationOwnerCleared = false;
    if (!running) {
      const currentProjection = inputProjections.get(sessionId);
      if (currentProjection?.continuationTurnClientId) {
        const nextProjection: InputProjection = {
          ...currentProjection,
          continuationTurnClientId: null,
        };
        continuationOwnerCleared = !deepValueEqual(currentProjection, nextProjection);
        if (continuationOwnerCleared) inputProjections.set(sessionId, nextProjection);
      }
    }
    const streamingChanged = running
      ? false
      : flushAndFinalizeRemoteStreamingMessages(sessionId, boundaryAgentMeta);
    markSessionTurnBoundary(sessionId);
    const inboxSignalsReleased = releaseInboxSignals(sessionId);
    const turnBoundaryChanged = writeMakerTurnRunning(sessionId, running);
    const current = readSessionRunStatus(sessionId);
    const next = clearLiveGenerationOnWideRunStart(current, {
      ...current,
      isRunning: running,
      runtimeTurnRunning: running,
      reconnectAttempt: running ? current.reconnectAttempt : null,
      sideTaskRunning: running ? current.sideTaskRunning : false,
      startedAt: running ? (current.startedAt ?? Date.now()) : null,
    });
    if (writeSessionRunStatus(sessionId, next)
      || turnBoundaryChanged
      || streamingChanged
      || inboxSignalsReleased
      || continuationOwnerCleared) emit();
  },

  captureActiveSessionSnapshotEpoch(): number {
    return makerActivityEpoch;
  },

  captureDeviceSessionListMutationEpoch(deviceId: string): number {
    return readDeviceSessionListMutationEpoch(deviceId);
  },

  noteLocalSessionMutation(deviceId: string): void {
    bumpDeviceSessionListMutationEpoch(deviceId);
  },

  isDeviceSessionListMutationEpochCurrent(deviceId: string, epoch: number): boolean {
    return readDeviceSessionListMutationEpoch(deviceId) === epoch;
  },

  captureDeviceSessionListMembershipEpoch(deviceId: string): number {
    return readDeviceSessionListMembershipEpoch(deviceId);
  },

  setActiveSessionSnapshots(
    deviceId: string,
    response: unknown,
    activityEpochAtFetchStart = makerActivityEpoch,
    scope?: { sessionIds: ReadonlySet<string>; freshSessions: ReadonlyMap<string, RemoteSession> },
  ): void {
    const completeResponse = isRecord(response) && response.format === 'active-sessions-v2'
      && Array.isArray(response.sessions) ? response : null;
    const list: readonly unknown[] = completeResponse
      ? completeResponse.sessions as unknown[]
      : (Array.isArray(response) ? response : []);
    const snapshotStates = new Map<string, {
      running: boolean;
      activityPhase: string | null;
      activityAttention: unknown;
      activityLastActivityAtMs: unknown;
      activityStartedAtMs: unknown;
      activityCompletionToken: string | null;
    }>();
    for (const item of list) {
      if (!isRecord(item)) continue;
      const sessionId = readString(item, 'sessionId');
      if (scope && (!sessionId || !scope.sessionIds.has(sessionId))) continue;
      if (sessionId && typeof item.isTurnRunning === 'boolean') {
        if (!sessionStateWriteAllowed(sessionId, deviceId)) continue;
        snapshotStates.set(sessionId, {
          running: item.isTurnRunning,
          activityPhase: readString(item, 'activityPhase'),
          activityAttention: item.activityAttention,
          activityLastActivityAtMs: item.worktreeProvisioningStatus === 'failed' ? undefined : item.activityLastActivityAtMs,
          activityStartedAtMs: item.activityStartedAtMs,
          activityCompletionToken: readString(item, 'activityCompletionToken') ?? readString(item, 'completionToken'),
        });
      }
    }
    let changed = false;
    for (const [sessionId, { running, activityPhase, activityAttention, activityCompletionToken, activityLastActivityAtMs, activityStartedAtMs }] of snapshotStates) {
      const hasNewerMakerActivity = (sessionMakerActivityEpochs.get(sessionId) ?? 0)
        > activityEpochAtFetchStart;
      const hasNewerTurnBoundary = (sessionTurnBoundaryEpochs.get(sessionId) ?? 0)
        > activityEpochAtFetchStart;
      const skipRunStatus = hasNewerTurnBoundary || (!running && hasNewerMakerActivity);
      acceptSessionStateSource(sessionId, deviceId, sessionRuntimeSources);
      if (!running && !skipRunStatus) {
        changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
        changed = writeMakerTurnRunning(sessionId, false) || changed;
      }
      const current = readSessionRunStatus(sessionId);
      if (!hasNewerMakerActivity && typeof activityAttention === 'boolean'
        && (isRemoteSessionLiveActivityPhase(activityPhase) || activityPhase === 'idle')) {
        if (activityPhase === 'running' || activityPhase === 'needs-interaction') {
          suppressedSessionActivity.delete(sessionId);
          const previous = sessionLiveActivity.get(sessionId);
          const activityChanged = writeSessionLiveActivity(sessionId, {
            sessionId,
            phase: activityPhase,
            compactDetail: previous?.phase === activityPhase ? previous.compactDetail : '',
            workingPhase: previous?.phase === activityPhase ? previous.workingPhase : undefined,
            interactionKind: previous?.phase === activityPhase ? previous.interactionKind : undefined,
            attention: activityAttention,
          });
          if (activityChanged) bumpSessionActivityIncomingEpoch(deviceId, sessionId);
          changed = activityChanged || changed;
        } else if (activityAttention && activityPhase !== 'idle') {
          const suppression = suppressedSessionActivity.get(sessionId);
          let shouldSuppress = false;
          if (suppression) {
            if (activityCompletionToken) {
              shouldSuppress = isRemoteActivitySuppressed(
                { phase: activityPhase, attention: true, compactDetail: '', completionToken: activityCompletionToken },
                suppression,
              );
            } else if (!suppression.confirmed && suppression.phase === activityPhase && suppression.sessionMarker) {
              const liveMarker = scope ? sessionActivityMarker(scope.freshSessions.get(sessionId)) : readSessionActivityMarker(sessionId);
              shouldSuppress = liveMarker !== undefined && liveMarker === suppression.sessionMarker;
            }
          }
          if (!shouldSuppress) {
            suppressedSessionActivity.delete(sessionId);
            const previous = sessionLiveActivity.get(sessionId);
            const activityChanged = writeSessionLiveActivity(sessionId, {
              ...(activityCompletionToken ? { completionToken: activityCompletionToken } : {}),
              sessionId,
              phase: activityPhase,
              compactDetail: previous?.phase === activityPhase ? previous.compactDetail : '',
              workingPhase: previous?.phase === activityPhase ? previous.workingPhase : undefined,
              interactionKind: previous?.phase === activityPhase ? previous.interactionKind : undefined,
              attention: activityAttention,
            }, {
              occurredAtMs: activityLastActivityAtMs,
              turnStartedAtMs: activityStartedAtMs ?? (scope?.freshSessions.get(sessionId) ?? sessionById(sessionId))?.activeTurnStartedAt,
            });
            if (activityChanged) bumpSessionActivityIncomingEpoch(deviceId, sessionId);
            changed = activityChanged || changed;
          }
        } else {
          suppressedSessionActivity.delete(sessionId);
          changed = deleteSessionLiveActivity(sessionId) || changed;
        }
      }
      if (!skipRunStatus) {
        const keepProviderGuidance = current.isRunning
          && activityPhase !== 'needs-interaction'
          && Boolean(current.reconnectAttempt?.providerGuidance);
        const next = clearLiveGenerationOnWideRunStart(current, {
          ...current,
          isRunning: running,
          runtimeTurnRunning: running,
          reconnectAttempt: running && (hasNewerMakerActivity || keepProviderGuidance)
            ? current.reconnectAttempt
            : null,
          sideTaskRunning: running ? current.sideTaskRunning : false,
          startedAt: running ? (current.startedAt ?? Date.now()) : null,
        });
        changed = writeSessionRunStatus(sessionId, next) || changed;
      }
    }
    if (completeResponse) {
      const candidateIds = scope?.sessionIds ?? new Set([
        ...sessionDeviceIndex.keys(),
        ...[...sessionRuntimeSources.entries()]
          .filter(([sessionId, sourceDeviceId]) => !sessionDeviceIndex.has(sessionId) && sourceDeviceId === deviceId)
          .map(([sessionId]) => sessionId),
      ]);
      for (const sessionId of candidateIds) {
        if (!sessionStateWriteAllowed(sessionId, deviceId)
          || (!sessionDeviceIndex.has(sessionId) && sessionRuntimeSources.has(sessionId)
            && sessionRuntimeSources.get(sessionId) !== deviceId)
          || snapshotStates.has(sessionId)
          || (sessionMakerActivityEpochs.get(sessionId) ?? 0) > activityEpochAtFetchStart) continue;
        changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
        changed = writeMakerTurnRunning(sessionId, false) || changed;
        if (!isManualUnreadLiveActivity(sessionLiveActivity.get(sessionId))) {
          suppressedSessionActivity.delete(sessionId);
          changed = deleteSessionLiveActivity(sessionId, { preserveManualUnreadHold: true }) || changed;
        }
        const current = readSessionRunStatus(sessionId);
        changed = writeSessionRunStatus(sessionId, {
          ...current,
          isRunning: false,
          reconnectAttempt: null,
          sideTaskRunning: false,
          startedAt: null,
        }) || changed;
        if (!sessionDeviceIndex.has(sessionId) && !sessionLiveActivity.has(sessionId)) {
          sessionRuntimeSources.delete(sessionId);
        }
      }
    }
    if (completeResponse || Array.isArray(response)) {
      changed = releaseInboxSignalsWhere((sessionId) => sessionStateWriteAllowed(sessionId, deviceId)
        && (!scope || scope.sessionIds.has(sessionId))) || changed;
    }
    if (changed) emit();
  },

  applyInteractionRequest(sessionId: string, item: PendingInteraction): void {
    if (isInteractionResolveSuppressed(sessionId, item)) return;
    recordInteractionChange(sessionId, interactionDedupeKey(item));
    const background = isBackgroundInteraction(item);
    const streamingChanged = !background && flushAndFinalizeRemoteStreamingMessages(sessionId);
    const reconnectCleared = !background && clearSessionReconnectAttempt(sessionId);
    const existing = pendingInteractions.get(sessionId) ?? [];
    const requestId = item.request.requestId;
    const fresher = pickFresherInteraction(
      item,
      typeof requestId === 'string' && requestId.length > 0
        ? existing.find((candidate) => candidate.request.requestId === requestId)
        : undefined,
    );
    const next = dedupeInteractions([...existing, fresher]);
    if (deepValueEqual(existing, next)) {
      if (streamingChanged || reconnectCleared) emit();
      return;
    }
    setPendingInteractionState(sessionId, next);
    emit();
  },

  dismissInteraction(sessionId: string, requestId: string): void {
    recordInteractionChange(sessionId, `request:${requestId}`);
    const existing = pendingInteractions.get(sessionId) ?? [];
    const next = existing.filter((i) => i.request.requestId !== requestId);
    if (next.length === existing.length) return;
    setPendingInteractionState(sessionId, next);
    if (next.length === 0) sessionMessageLifecycle.retryPendingReclaim(sessionId);
    emit();
  },

  beginInteractionBatchSource(sessionId: string, deviceId?: string): { isCurrent(): boolean; close(): void } {
    const watch: InteractionBatchWatch = { sessionId, deviceId, valid: true };
    const existing = activeInteractionBatches.get(sessionId);
    if (existing) existing.add(watch);
    else activeInteractionBatches.set(sessionId, new Set([watch]));
    return {
      isCurrent: () => watch.valid && this.isInteractionSourceCurrent(sessionId, deviceId),
      close: () => {
        watch.valid = false;
        const watches = activeInteractionBatches.get(sessionId);
        if (!watches) return;
        watches.delete(watch);
        if (watches.size === 0) activeInteractionBatches.delete(sessionId);
      },
    };
  },

  beginOptimisticInteractionDismiss(
    sessionId: string,
    requestId: string,
    optimistic?: { item: PendingInteraction; decision: Record<string, unknown> },
  ): () => boolean {
    if (!requestId) return () => false;
    const key = interactionResolveKey(sessionId, requestId);
    const item = optimistic?.item ?? pendingInteractions.get(sessionId)?.find(i => i.request.requestId === requestId);
    const deviceId = sessionInteractionSources.get(sessionId) ?? sessionDeviceIndex.get(sessionId);
    const flight = { deviceId, question: item?.request.kind === 'ask_user_question' ? item : undefined };
    inFlightInteractionResolves.set(key, flight);
    const messageChanged = optimistic
      ? applyInteractionResolutionToMessages(sessionId, requestId, {
          item: optimistic.item,
          decision: optimistic.decision,
          optimistic: true,
          recordRollback: true,
        })
      : false;
    const hadPending = (pendingInteractions.get(sessionId) ?? []).some(
      (i) => i.request.requestId === requestId,
    );
    this.dismissInteraction(sessionId, requestId);
    if (messageChanged && !hadPending) emit();
    return () => inFlightInteractionResolves.get(key) === flight && this.isInteractionSourceCurrent(sessionId, deviceId);
  },

  applyOptimisticInteractionResolution(
    sessionId: string,
    requestId: string,
    item: PendingInteraction,
    decision: Record<string, unknown>,
  ): void {
    if (!sessionId || !requestId) return;
    if (applyInteractionResolutionToMessages(sessionId, requestId, { item, decision, optimistic: true })) {
      emit();
    }
  },

  settleOptimisticInteractionDismiss(
    sessionId: string,
    requestId: string,
    outcome:
      | { kind: 'confirmed'; accepted?: AcceptedInteractionResolution }
      | { kind: 'restore'; item: PendingInteraction },
  ): void {
    const key = interactionResolveKey(sessionId, requestId);
    const flight = inFlightInteractionResolves.get(key);
    const rollback = optimisticInteractionMessageRollbacks.get(key);
    inFlightInteractionResolves.delete(key);
    if (outcome.kind === 'restore' && !flight?.resolved && !rollback?.answeredRemotely) {
      const rolledBack = rollbackOptimisticInteractionMessage(sessionId, requestId);
      const before = pendingInteractions.get(sessionId);
      this.applyInteractionRequest(sessionId, flight?.question ?? outcome.item);
      if (rolledBack && pendingInteractions.get(sessionId) === before) emit();
    } else {
      optimisticInteractionMessageRollbacks.delete(key);
      confirmedInteractionDismissals.add(key);
      if (
        outcome.kind === 'confirmed'
        && outcome.accepted
        && !flight?.resolved
        && !rollback?.answeredRemotely
        && applyAcceptedInteractionResolution(sessionId, requestId, outcome.accepted) === 'applied'
      ) {
        emit();
      }
    }
  },

  markInteractionRevisionResolved(sessionId: string, requestId: string, revision: number): void {
    if (!requestId || !Number.isInteger(revision) || revision < 0) return;
    const key = interactionResolveKey(sessionId, requestId);
    const floor = revision + 1;
    const current = interactionRevisionFloors.get(key);
    if (current !== undefined && current >= floor) return;
    interactionRevisionFloors.set(key, floor);
    const existing = pendingInteractions.get(sessionId);
    if (!existing?.length) return;
    const next = existing.filter((item) => item.request.requestId !== requestId
      || !isInteractionResolveSuppressed(sessionId, item));
    if (next.length === existing.length) return;
    const reads = pendingInteractionReads.get(sessionId);
    if (reads) reads.version = {};
    setPendingInteractionState(sessionId, next);
    if (next.length === 0) sessionMessageLifecycle.retryPendingReclaim(sessionId);
    emit();
  },

  applyMakerEventPush(payload: Record<string, unknown>, deviceId?: string): void {
    const sessionId = readString(payload, 'sessionId');
    const event = isRecord(payload.event) ? payload.event : null;
    const persistId = readString(payload, 'persistId') ?? undefined;
    const fromList = payload.listMessage === true;
    if (fromList && (!sessionId || !listMessageWriteAllowed(sessionId, deviceId))) return;
    if (sessionId && event) this.applyMakerEvent(sessionId, event, persistId, deviceId, fromList);
  },

  applyRemotePush(deviceId: string, channel: string, payload: unknown, connectionEpoch?: number): void {
    updateInBackground(() => this.applyRemotePushPayload(deviceId, channel, payload, connectionEpoch));
  },

  applyRemotePushPayload(deviceId: string, channel: string, payload: unknown, connectionEpoch?: number): void {
    if (channel === SESSION_SYNC_CHANNEL) {
      consumeRemoteSessionSync(payload, {
        applyEvent: (event) => this.applyRemotePushPayload(deviceId, 'maker:event', {
          ...event, ...(isRecord(payload) && payload.listMessage === true ? { listMessage: true } : {}),
        }),
        invalidateHistory: (sessionId) => {
          sessionMessageSyncMarkers.delete(sessionId);
          narrowWindowCoverageToStart(sessionId);
          pendingRefreshSessions.set(sessionId, {});
          bumpMessageVersion(sessionId);
          emit();
        },
      });
      return;
    }
    if (channel === SESSION_ACTIVITY_CHANNEL) {
      this.applySessionActivity(deviceId, payload);
      return;
    }
    if (channel === 'maker:new-maker-draft:changed') {
      const pref = readPushedNewMakerWorktreePreference(payload);
      if (pref) this.setNewMakerWorktreePreference(deviceId, pref.enabled, pref.onDemand);
      applyNewSessionHostModelGroupPush(deviceId, payload);
      return;
    }
    if (channel === 'maker:new-maker-worktree-branch:changed') {
      const snapshot = readPushedNewMakerWorktreeBranchPreference(payload);
      if (snapshot !== null) this.setNewMakerWorktreeBranchPreference(deviceId, snapshot);
      return;
    }
    if (channel === 'local-db:sessions:created') {
      bumpDeviceSessionListMutationEpoch(deviceId);
      bumpDeviceSessionListMembershipEpoch(deviceId);
      reseedHandlers.get(deviceId)?.forEach((handler) => handler());
      return;
    }
    if (channel === 'maker:session-model-pref:changed') {
      applySessionModelPrefPush(deviceId, payload);
      return;
    }
    if (channel === 'local-db:task-tags:changed' && isRecord(payload)) {
      bumpDeviceSessionListMutationEpoch(deviceId);
      bumpDeviceSessionListMembershipEpoch(deviceId);
      const shard = shards.get(deviceId);
      if (!shard) return;
      const catalog = normalizeTaskTags(payload.tags, 256);
      shard.sessions = shard.sessions.map((session) => ({
        ...session,
        tags: reconcileTaskTags(session.tags, catalog),
      }));
      recomputeSessions();
      return;
    }
    if (channel === 'local-db:sessions:patched' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const patch = isRecord(payload.patch) ? payload.patch : null;
      if (sessionId && patch) {
        applyMobileSessionRebalancePreferencePatch(deviceId, sessionId, patch);
        bumpDeviceSessionListMutationEpoch(deviceId);
        const localRow = shards.get(deviceId)?.sessions.find((s) => s.id === sessionId);
        if (!localRow || sessionPatchAffectsListMembership(patch)) {
          bumpDeviceSessionListMembershipEpoch(deviceId);
        }
        const expandedPatch = Object.prototype.hasOwnProperty.call(patch, 'agentSwitchIntent')
          ? { ...patch, ...sessionAgentSwitchIntentPatch(patch.agentSwitchIntent) }
          : patch;
        const filtered = sessionPendingWrites.filterPatch(
          sessionId,
          expandedPatch,
          localRow as unknown as Record<string, unknown> | undefined,
        );
        if (Object.keys(filtered).length > 0) {
          sessionMetaWriteGuard.advanceSnapshotFences(sessionId, Object.keys(filtered));
          const applyPatch = () => this.applySessionPatch(deviceId, sessionId, filtered as Partial<RemoteSession>);
          if (filtered.status === undefined) batchSessionPatch(applyPatch);
          else applyPatch();
          if (filtered.status === 'archived' || filtered.status === 'active') {
            const owner = getMobileAuthOwner();
            const scopeKey = owner.accountKey ? getHomeDeviceDirectoryScopeKey(owner.accountKey) : owner.accountId;
            void cacheConfirmedHomeSessionStatus(owner.accountId, deviceId, sessionId, filtered,
              () => isMobileAuthOwnerCurrent(owner), scopeKey);
          }
        }
      }
      return;
    }
    if (channel === 'local-db:messages:created' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const message = isRecord(payload.message) ? (payload.message as unknown as RemoteMessage) : null;
      const fromList = payload.listMessage === true;
      if (fromList && (!sessionId || !listMessageWriteAllowed(sessionId, deviceId))) return;
      if (sessionId && message) {
        const stampReceipt = fromList
          || message.role === 'ask_user'
          || message.role === 'plan_review'
          || (message.role === 'user' && isAnsweredAsyncQuestionClientId(message.clientId));
        const received = stampReceipt ? { ...message, cacheReceipt: nextHistoryCacheReceipt() } : message;
        for (const read of pendingMessageReplacements) {
          if (read.deviceId === deviceId && read.sessionId === sessionId
            && (read.deleted.has(message.id) || read.deleted.has(message.clientId))) {
            read.recreated.set(message.id, message.clientId);
          }
        }
        this.appendMessage(sessionId, received, { listMessage: fromList });
        if (fromList) void cacheSessionListMessage(deviceId, sessionId, received);
      }
      return;
    }
    if (channel === 'local-db:messages:deleted' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const clientId = readString(payload, 'clientId');
      const clientIds = Array.isArray(payload.clientIds)
        ? payload.clientIds.filter((value): value is string =>
            typeof value === 'string' && value.length > 0,
          )
        : clientId
          ? [clientId]
          : [];
      if (sessionId && clientIds.length > 0) {
        const keepReadingPosition = claimMessageDeletionReadingPosition(deviceId, sessionId, payload);
        this.removeMessages(
          sessionId,
          clientIds,
          deviceId,
          ...(keepReadingPosition ? [{ keepReadingPosition: true }] : []),
        );
        observeMessageDeletion(deviceId, sessionId, payload);
      }
      return;
    }
    if (channel === 'local-db:session:error-persisted' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      if (sessionId) {
        if (messages.has(sessionId)) {
          sessionMessageSyncMarkers.delete(sessionId);
          forgetWindowCoverage(sessionId);
          pendingRefreshSessions.set(sessionId, {});
        } else {
          messages.delete(sessionId);
          listMessageKeys.delete(sessionId);
          sessionMessageSyncMarkers.delete(sessionId);
          forgetWindowCoverage(sessionId);
          pendingRefreshSessions.set(sessionId, {});
        }
        bumpMessageVersion(sessionId);
        emit();
      }
      return;
    }
    if (channel === 'maker:event' && isRecord(payload)) {
      this.applyMakerEventPush(payload, deviceId);
      return;
    }
    if (channel === MAKER_EVENT_BATCH_CHANNEL) {
      const events = expandMakerEventBatchPayload(payload);
      if (events.length === 0) return;
      this.batch(() => {
        for (const event of events) {
          if (!isRecord(event)) continue;
          this.applyMakerEventPush(event, deviceId);
        }
      });
      return;
    }
    if (channel === 'maker:status-changed' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const status = readString(payload, 'status');
      if (sessionId && status === 'closed' && acceptSessionStateSource(sessionId, deviceId, sessionRuntimeSources)) this.setSessionRunning(sessionId, false);
      return;
    }
    if (channel === 'usage:message-turn-cost' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const clientId = readString(payload, 'clientId');
      const turnMoney = normalizeRemoteMoney(payload.turnMoney);
      const turnCostUsd = readNumber(payload, 'turnCostUsd');
      const turnUsageDetails = isRecord(payload.turnUsageDetails)
        ? payload.turnUsageDetails
        : undefined;
      const userTurnMoney = normalizeRemoteMoney(payload.userTurnMoney);
      const userTurnCostUsd = readNumber(payload, 'userTurnCostUsd');
      const userTurnCostIsEstimate = payload.userTurnCostIsEstimate === true;
      const basePatch: Record<string, unknown> = {
        ...(turnUsageDetails ? { turnUsageDetails } : {}),
      };
      if (userTurnMoney && userTurnMoney.amount > 0) {
        basePatch.userTurnCost = userTurnMoney;
        if (userTurnMoney.currency === 'USD') {
          basePatch.userTurnCostUsd = userTurnMoney.amount;
        }
        basePatch.userTurnCostIsEstimate =
          userTurnCostIsEstimate || userTurnMoney.kind === 'value-estimate';
      } else if (userTurnCostUsd !== null && userTurnCostUsd > 0) {
        basePatch.userTurnCostUsd = userTurnCostUsd;
        basePatch.userTurnCostIsEstimate = userTurnCostIsEstimate;
      }
      if (sessionId && clientId && turnMoney && turnMoney.amount > 0) {
        this.patchMessageAgentMeta(sessionId, clientId, {
          ...basePatch,
          turnCost: turnMoney,
          ...(turnMoney.currency === 'USD' ? { turnCostUsd: turnMoney.amount } : {}),
          turnCostIsEstimate: turnMoney.kind === 'value-estimate',
        });
      } else if (sessionId && clientId && turnCostUsd !== null && turnCostUsd > 0) {
        this.patchMessageAgentMeta(sessionId, clientId, {
          ...basePatch,
          turnCostUsd,
          turnCostIsEstimate: payload.turnCostIsEstimate === true,
        });
      } else if (sessionId && clientId && Object.keys(basePatch).length > 0) {
        this.patchMessageAgentMeta(sessionId, clientId, basePatch);
      }
      return;
    }
    if (channel === 'usage:session-spend-changed' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const totalMoney = normalizeRemoteMoney(payload.totalMoney);
      const totalCostUsd = readNumber(payload, 'totalCostUsd');
      if (sessionId && totalMoney) {
        bumpDeviceSessionListMutationEpoch(deviceId);
        this.applySessionPatch(deviceId, sessionId, {
          totalMoney,
          ...(totalMoney.currency === 'USD' ? { totalCostUsd: totalMoney.amount }
            : totalCostUsd !== null && totalCostUsd >= 0 ? { totalCostUsd } : {}),
          ...(typeof payload.totalCostUsdIsApproximate === 'boolean' && {
            totalCostUsdIsApproximate: payload.totalCostUsdIsApproximate,
          }),
        });
      } else if (sessionId && totalCostUsd !== null && totalCostUsd >= 0) {
        bumpDeviceSessionListMutationEpoch(deviceId);
        this.applySessionPatch(deviceId, sessionId, { totalCostUsd });
      }
      return;
    }
    if (channel === 'usage:session-tokens-changed' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const totalTokens = readNumber(payload, 'totalTokens');
      if (sessionId && totalTokens !== null && totalTokens >= 0) {
        bumpDeviceSessionListMutationEpoch(deviceId);
        this.applySessionPatch(deviceId, sessionId, { totalTokenUsage: totalTokens });
      }
      return;
    }
    if (channel === 'usage:message-model-mismatch' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const clientId = readString(payload, 'clientId');
      const mm = isRecord(payload.modelMismatch) ? payload.modelMismatch : null;
      const selected = mm ? readString(mm, 'selected') : null;
      const actual = mm ? readString(mm, 'actual') : null;
      const providerName = mm ? readString(mm, 'providerName')?.trim() || undefined : undefined;
      if (sessionId && clientId && selected && actual) {
        this.patchMessageAgentMeta(sessionId, clientId, {
          modelMismatch: { selected, actual, ...(providerName ? { providerName } : {}) },
        });
      }
      return;
    }
    if (channel === 'maker:interaction-request' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const request = isRecord(payload.request) ? payload.request : null;
      if (sessionId && request && acceptSessionStateSource(sessionId, deviceId, sessionInteractionSources)) {
        this.applyInteractionRequest(sessionId, {
          request: request as PendingInteraction['request'],
          persistId: readString(payload, 'persistId') ?? readString(request, 'persistId') ?? undefined,
        });
      }
      return;
    }
    if (channel === 'maker:interaction-dismissed' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      const requestId = readString(payload, 'requestId');
      if (sessionId && requestId && acceptSessionStateSource(sessionId, deviceId, sessionInteractionSources)) {
        const pendingItem = (pendingInteractions.get(sessionId) ?? []).find(
          (item) => item.request.requestId === requestId,
        );
        let messageChanged = false;
        if (payload.reason === 'resolved' && isRecord(payload.decision)) {
          messageChanged = applyInteractionResolutionToMessages(sessionId, requestId, {
            item: pendingItem,
            decision: payload.decision,
          });
        } else if (payload.reason === 'question_withdrawn' && typeof payload.withdrawalReason === 'string') {
          messageChanged = applyInteractionResolutionToMessages(sessionId, requestId, {
            item: pendingItem,
            withdrawalReason: payload.withdrawalReason,
          });
        }
        if (payload.reason === 'question_withdrawn' && typeof payload.withdrawalReason === 'string') {
          this.settleOptimisticInteractionDismiss(sessionId, requestId, { kind: 'confirmed' });
          const retained = protectedQuestions.get(sessionId);
          if (retained?.some((item) => item.request.requestId === requestId)) {
            protectedQuestions.set(sessionId, retained.map((item) => item.request.requestId === requestId
              ? { ...item, request: { ...item.request, withdrawalReason: payload.withdrawalReason as string } } : item));
            visibleInteractionCache.delete(sessionId);
            emit();
          }
        }
        if (payload.reason === 'resolved' || payload.reason === 'superseded' || payload.reason === 'session_closed') {
          const key = interactionResolveKey(sessionId, requestId);
          const flight = inFlightInteractionResolves.get(key);
          if (flight?.question) {
            if (payload.reason === 'session_closed' || payload.reason === 'superseded') {
              messageChanged = revertUnconfirmedPreview(key, requestId) || messageChanged;
            }
            flight.resolved = true;
          }
          this.confirmProtectedQuestion(sessionId, requestId);
          clearAskUserDraft(requestId);
        }
        clearIssueConfirmDraft(requestId);
        clearPluginPublishDraft(requestId);
        this.dismissInteraction(sessionId, requestId);
        if (messageChanged && !pendingItem) emit();
      }
      return;
    }
    if (channel === 'maker:input:projection' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      if (sessionId) this.setInputProjection(sessionId, payload, { deviceId, connectionEpoch });
      return;
    }
    if (channel === 'maker:goal:status-changed' && isRecord(payload)) {
      const sessionId = readString(payload, 'sessionId');
      if (sessionId) {
        const goal = isRecord(payload.goal) ? (payload.goal as unknown as MobileGoalStatusPayload) : null;
        if (goal && goal.sessionId !== sessionId) return;
        const startingDeviceId = startingSessions.deviceId(sessionId);
        if (!sessionStateWriteAllowed(sessionId, deviceId)) return;
        if (startingDeviceId && startingDeviceId !== deviceId) return;
        const existing = sessionGoalStatus.get(sessionId);
        const statusChanged = !(sessionGoalStatus.has(sessionId) && deepValueEqual(existing, goal));
        if (statusChanged) sessionGoalStatus.set(sessionId, goal);
        const settled = goal ? startingSessions.settleGoalTerminal(sessionId, goal, deviceId) : false;
        if (settled) noteSessionStartingChanged(sessionId);
        if (statusChanged || settled) emit();
      }
    }
  },

  setGoalStatus(sessionId: string, goal: MobileGoalStatusPayload | null): void {
    const existing = sessionGoalStatus.get(sessionId);
    if (sessionGoalStatus.has(sessionId) && deepValueEqual(existing, goal)) return;
    sessionGoalStatus.set(sessionId, goal);
    emit();
  },

  applySessionActivity(deviceId: string, payload: unknown): void {
    if (!isRecord(payload)) return;
    const sessionId = readString(payload, 'sessionId');
    const phase = readString(payload, 'phase');
    if (!sessionId || !isRemoteSessionLiveActivityPhase(phase)) return;
    const turnInboxPolicy = phase === 'completed' && (payload.turnInboxPolicy === 'silent' || payload.turnInboxPolicy === 'notify')
      ? payload.turnInboxPolicy : undefined;
    if (
      phase === 'completed'
      && payload.attention !== true
      && turnInboxPolicy === undefined
      && !sessionById(sessionId)
      && !sessionLiveActivity.has(sessionId)
      && !suppressedSessionActivity.has(sessionId)
      && !sessionRunning.has(sessionId)
      && !sessionRunStatus.has(sessionId)
      && !streamingAssistantClientIds.has(sessionId)
      && !pendingTextDeltaBatches.has(sessionId)
      && !sessionMakerTurnRunning.has(sessionId)
    ) {
      return;
    }
    if (!acceptSessionStateSource(sessionId, deviceId, sessionRuntimeSources)) return;
    markSessionMakerActivity(sessionId);
    const compactDetail = typeof payload.compactDetail === 'string' ? payload.compactDetail : '';
    const rawCompletionToken = readString(payload, 'completionToken');
    const completionToken = rawCompletionToken && rawCompletionToken.length <= 128 ? rawCompletionToken : undefined;
    const interactionKind = readString(payload, 'interactionKind') ?? undefined;
    const previous = sessionLiveActivity.get(sessionId);
    let changed = (phase !== 'needs-interaction' || previous?.phase !== 'needs-interaction'
      || previous.interactionKind !== interactionKind)
      && sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)
      && knownEmptyPendingInteractions.delete(sessionId);
    if (changed) bumpHomeStatusVersion();
    changed = releaseInboxSignals(sessionId) || changed;
    if (phase === 'running' || phase === 'needs-interaction') {
      suppressedSessionActivity.delete(sessionId);
      const next: RemoteSessionLiveActivity = {
        ...(completionToken ? { completionToken } : {}),
        sessionId,
        phase,
        compactDetail,
        workingPhase: readString(payload, 'workingPhase') ?? undefined,
        interactionKind,
        attention: payload.attention === true,
      };
      changed = writeSessionLiveActivity(sessionId, next) || changed;
      bumpSessionActivityIncomingEpoch(deviceId, sessionId);
      const current = readSessionRunStatus(sessionId);
      changed = writeSessionRunStatus(sessionId, phase === 'needs-interaction' && payload.isTurnRunning === false
        ? { ...current, isRunning: false }
        : clearLiveGenerationOnWideRunStart(current, {
          ...current,
          isRunning: true,
          sideTaskRunning: current.sideTaskRunning,
          startedAt: current.startedAt ?? Date.now(),
        })) || changed;
      if (phase === 'needs-interaction') {
        changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
      }
    } else {
      if (phase === 'error' || payload.attention === true) {
        changed = settleSessionStartingResult(sessionId, completionToken) || changed;
      }
      const suppression = suppressedSessionActivity.get(sessionId);
      const candidate: RemoteSessionLiveActivity = {
        ...(completionToken ? { completionToken } : {}),
        sessionId,
        phase,
        compactDetail,
        interactionKind,
        attention: payload.attention === true,
        turnInboxPolicy,
      };
      if (payload.attention === true) {
        if (suppression && isRemoteActivitySuppressed({ ...candidate, attention: true }, suppression)) {
          changed = (turnInboxPolicy !== undefined
            ? writeSessionLiveActivity(sessionId, { ...candidate, attention: false })
            : deleteSessionLiveActivity(sessionId)) || changed;
        } else {
          suppressedSessionActivity.delete(sessionId);
          changed = writeSessionLiveActivity(sessionId, candidate, {
            occurredAtMs: payload.lastActivityAtMs,
            turnStartedAtMs: sessionById(sessionId)?.activeTurnStartedAt,
          }) || changed;
          bumpSessionActivityIncomingEpoch(deviceId, sessionId);
        }
      } else {
        suppressedSessionActivity.delete(sessionId);
        if (turnInboxPolicy !== undefined) {
          changed = writeSessionLiveActivity(sessionId, candidate) || changed;
        } else {
          changed = deleteSessionLiveActivity(sessionId) || changed;
        }
      }
      markSessionTurnBoundary(sessionId);
      changed = flushAndFinalizeRemoteStreamingMessages(sessionId) || changed;
      changed = writeMakerTurnRunning(sessionId, false) || changed;
      const current = readSessionRunStatus(sessionId);
      changed = writeSessionRunStatus(sessionId, {
        ...current,
        isRunning: false,
        ...(phase === 'error' ? { hasTerminalError: true } : {}),
        reconnectAttempt: null,
        sideTaskRunning: false,
        startedAt: null,
      }) || changed;
    }
    if (!changed) return;
    if (phase === 'running') emitRunningActivitySoon();
    else if (phase === 'needs-interaction') emit();
    else emitTerminalActivity();
  },

  applyMakerEvent(
    sessionId: string,
    event: Record<string, unknown>,
    persistId?: string,
    deviceId?: string,
    fromList = false,
  ): void {
    const type = readString(event, 'type');
    if (type === 'error' && event.turnScope === 'background' && !isTerminalMakerErrorEvent(event)) return;
    if ((type === 'status' || type === 'done' || type === 'error')
      && !acceptSessionStateSource(sessionId, deviceId, sessionRuntimeSources)) return;
    const turnBoundaryEvent = isProductTurnDoneEvent(event)
      || (!isTurnContinuationBoundaryEvent(event) && isTerminalMakerErrorEvent(event));
    const endsHostTurn = turnBoundaryEvent || (type === 'status' && isRecord(event.data)
      && event.data.isRunning === false && !isTurnContinuationBoundaryEvent(event));
    const hostTurn = event.turnScope === 'background'
      ? 'unstamped'
      : sessionHostTurns.observe(sessionId, event, endsHostTurn);
    const staleHostTurn = hostTurn === 'stale';
    if (staleHostTurn && !turnBoundaryEvent) return;
    const newHostTurn = hostTurn === 'replaced' || hostTurn === 'next';
    if (!staleHostTurn && event.turnScope !== 'background'
      && (newHostTurn || turnBoundaryEvent || (type === 'status' && isRecord(event.data) && event.data.isRunning === true))) {
      silentStopPending.delete(sessionId);
    }
    const endedRunningActivity = endsHostTurn && !staleHostTurn && event.turnScope !== 'background'
      && (turnBoundaryEvent || isProductTurnCompletionTailEvent(event))
      && sessionLiveActivity.get(sessionId)?.phase === 'running'
      && !hasPendingActivityAfterTurn(sessionId, event)
      && deleteSessionLiveActivity(sessionId);
    const previousTurnEndSeen = sessionMakerTurnRunning.get(sessionId) !== true;
    const hostTurnReset = newHostTurn
      && resetRunStateForNewHostTurn(sessionId, hostTurn === 'replaced', isTurnContinuationBoundaryEvent(event));
    if (!staleHostTurn) markSessionMakerActivity(sessionId);
    const hasRetryRecoveryOutput = readSessionRunStatus(sessionId).reconnectAttempt && event.turnScope !== 'background' && (
      ((type === 'text' || type === 'thinking') && !!readString(event.data, 'text')?.trim())
      || (type === 'tool_use' && !readString(event.data, 'toolName')?.startsWith('collab:'))
      || type === 'compact_boundary'
    );
    const reconnectCleared = !!hasRetryRecoveryOutput && clearSessionReconnectAttempt(sessionId);
    const isSubagentProgressEvent = Boolean(readString(event.agentMeta, 'parentUuid'));
    const stateSourceAllowed = sessionStateWriteAllowed(sessionId, deviceId);
    const thinkingStage = type === 'thinking' ? readString(event.data, 'stage') : null;
    const isActiveThinkingEvent =
      type === 'thinking'
      && (
        thinkingStage === 'start'
        || ((thinkingStage === 'delta' || thinkingStage === 'final') && Boolean(readString(event.data, 'text')?.trim()))
      );
    const compactingCleared =
      stateSourceAllowed
      && event.turnScope !== 'background'
      && !isSubagentProgressEvent
      && isActiveThinkingEvent
      && clearSessionCompactingStatus(sessionId, 'Thinking...');
    const fullMessageWriteAllowed = fromList || messageWriteAllowed(sessionId);
    if (type === 'text') {
      if (!fullMessageWriteAllowed) {
        const textData = isRecord(event.data) ? event.data : null;
        const hasVisibleText = typeof textData?.text === 'string' && textData.text.length > 0;
        const snapshot = readRemoteTextSnapshot(event);
        const snapshotTruncated = snapshot?.truncated === true;
        const completedRowReplay = Boolean(
          snapshot
          && persistId
          && (messages.get(sessionId) ?? []).some((message) => (
            (message.clientId === persistId || message.id === persistId)
            && message.role === 'assistant'
            && message.agentMeta?.isStreaming !== true
          )),
        );
        const listTextCompactingCleared =
          stateSourceAllowed
          && event.turnScope !== 'background'
          && !isSubagentProgressEvent
          && hasVisibleText
          && !snapshotTruncated
          && !completedRowReplay
          && !isForeignDeviceBlockedByPendingAssembly(sessionId, deviceId)
          && clearSessionCompactingStatus(sessionId, 'Generating...');
        if (reconnectCleared || listTextCompactingCleared) emit();
        return;
      }
      if (isRemoteTextDeltaEvent(event)) {
        if (enqueueRemoteTextDelta(sessionId, event, persistId, deviceId) || reconnectCleared) emit();
        return;
      }
      let changed = flushPendingTextDelta(sessionId);
      changed = applyRemoteTextEvent(sessionId, event, persistId, deviceId) || changed;
      changed = reconnectCleared || changed;
      if (changed) emit();
      return;
    }

    if (turnBoundaryEvent) {
      let terminalPlanChanged = false;
      const acpPlan = readAcpPlanTerminal(event);
      const data = isRecord(event.data) ? event.data : null;
      const rawTurn = isRecord(data?.raw) ? data.raw : null;
      const turnId = acpPlan?.turnId ?? readString(rawTurn, 'id');
      if (
        fullMessageWriteAllowed
        && (acpPlan || (type === 'done' && readString(event, 'source') === 'codex'))
        && (!staleHostTurn || turnId)
      ) {
        const turnStatus = acpPlan?.status ?? readString(rawTurn, 'status');
        const turnCancelled = data?.cancelled === true;
        const currentMessages = messages.get(sessionId) ?? [];
        const completed = applyCodexPlanSnapshotOnDone(
          currentMessages,
          data?.plan,
          turnId,
          turnStatus,
          undefined,
          turnCancelled,
          Boolean(acpPlan),
        );
        completeLivePlanSnapshotOnDone(
          sessionId,
          data?.plan,
          turnId,
          turnStatus,
          turnCancelled,
          Boolean(acpPlan),
        );
        terminalPlanChanged = completed.changed;
        if (completed.changed) {
          messages.set(sessionId, [...completed.messages]);
          const completedMessage = completed.messages.find((message) => {
            if (message.toolUseId === completed.toolUseId) return true;
            return readString(message.content, 'toolUseId') === completed.toolUseId;
          });
          if (completed.toolUseId && isRecord(completedMessage?.content)) {
            rememberLivePlanContent(
              sessionId,
              completed.toolUseId,
              completedMessage.content,
            );
          }
        }
      } else if (!staleHostTurn && fullMessageWriteAllowed && readString(event, 'source') === 'codex') {
        const currentMessages = messages.get(sessionId) ?? [];
        const failed = markCodexPlanTurnFailed(currentMessages);
        terminalPlanChanged = failed.changed;
        if (failed.changed) {
          messages.set(sessionId, [...failed.messages]);
          const failedMessage = failed.messages.find((message) => {
            if (message.toolUseId === failed.toolUseId) return true;
            return readString(message.content, 'toolUseId') === failed.toolUseId;
          });
          if (failed.toolUseId && isRecord(failedMessage?.content)) {
            rememberLivePlanContent(sessionId, failed.toolUseId, failedMessage.content);
          }
        }
      }
      const terminalErrorChanged = !staleHostTurn && isTerminalMakerErrorEvent(event)
        && writeSessionRunStatus(sessionId, {
          ...readSessionRunStatus(sessionId),
          hasTerminalError: true,
          terminalError: persistId && readString(event.data, 'message')
            ? { clientId: persistId, message: readString(event.data, 'message')! }
            : null,
        });
      this.batch(() => {
        if (!staleHostTurn) {
          this.setSessionRunning(
            sessionId,
            false,
            isRecord(event.agentMeta) ? event.agentMeta : null,
          );
        }
        if (terminalPlanChanged) bumpMessageVersion(sessionId);
        if (endedRunningActivity || terminalPlanChanged || terminalErrorChanged || hostTurnReset) emit();
      });
      return;
    }

    const textFlushed = fullMessageWriteAllowed ? flushPendingTextDelta(sessionId) : false;
    if (type === 'error') {
      const data = isRecord(event.data) ? event.data : null;
      const current = readSessionRunStatus(sessionId);
      if (!newHostTurn && !current.isRunning && (current.runtimeTurnRunning === false || current.hasTerminalError)) {
        if (hostTurnReset || textFlushed) emit();
        return;
      }
      const retry = readModelRequestRetry(data, event.source);
      const counts = modelRetryCounts(retry?.attempt, retry?.maxAttempts);
      const reconnectAttempt = data?.willRetry === true
        ? parseReconnectAttemptMessage(readString(data, 'message') ?? '', readString(data, 'reason'), counts)
          ?? (retry ? { kind: 'retry' as const, ...retry } : null)
        : null;
      const opensHostTurn = newHostTurn || hostTurn === 'first';
      const turnOpened = opensHostTurn && writeMakerTurnRunning(sessionId, true);
      const taskUpdatesCleared = turnOpened && newHostTurn && previousTurnEndSeen && sweepStaleTaskUpdates(sessionId);
      const changed = writeSessionRunStatus(sessionId, {
        ...current,
        isRunning: true,
        ...(opensHostTurn ? { runtimeTurnRunning: true } : {}),
        reconnectAttempt,
        startedAt: current.startedAt ?? Date.now(),
      });
      if (changed || turnOpened || taskUpdatesCleared || textFlushed || hostTurnReset) emit();
      return;
    }
    if (type === 'tool_use') {
      const canClearToolCompacting =
        stateSourceAllowed && event.turnScope !== 'background' && !isSubagentProgressEvent;
      if (!fullMessageWriteAllowed) {
        const toolCompactingCleared =
          canClearToolCompacting && clearSessionCompactingStatus(sessionId, 'Working...');
        if (reconnectCleared || toolCompactingCleared) emit();
        return;
      }
      const streamingChanged = finalizeRemoteStreamingMessages(
        sessionId,
        isRecord(event.agentMeta) ? event.agentMeta : null,
      );
      const livePlan = applyLivePlanToolUseMessage(sessionId, event, persistId);
      const toolCompactingCleared =
        canClearToolCompacting
        && (!livePlan.handled || livePlan.changed)
        && clearSessionCompactingStatus(sessionId, 'Working...');
      if (livePlan.handled) {
        if (textFlushed || streamingChanged || livePlan.changed || reconnectCleared || toolCompactingCleared) emit();
        return;
      }
      if (textFlushed || streamingChanged || reconnectCleared || toolCompactingCleared) emit();
      return;
    }
    if (type === 'agent_task_update') {
      if (!fullMessageWriteAllowed) {
        if (reconnectCleared || compactingCleared) emit();
        return;
      }
      const rawSource = readString(event, 'source');
      const source = rawSource === 'codex' || rawSource === 'claude-code' || rawSource === 'pi'
        ? rawSource
        : undefined;
      const next = applyAgentTaskUpdateEvent(
        recallParkedTaskUpdates(sessionId, event.data, source, sessionTaskUpdates.get(sessionId)),
        event.data,
        source,
        new Date().toISOString(),
      );
      if (next) {
        sessionTaskUpdates.set(sessionId, next);
        emit();
      } else if (textFlushed || reconnectCleared || compactingCleared) {
        emit();
      }
      return;
    }
    if (type === 'compact_boundary') {
      const data = isRecord(event.data) ? event.data : {};
      const boundaryId = readString(data, 'boundaryId');
      const clientId = boundaryId
        ? `mobile-system-compact:${boundaryId}`
        : `mobile-system-compact:fallback:${compactBoundaryFingerprint(data)}`;
      const existing = messages.get(sessionId) ?? [];
      if (existing.some((message) => messageKey(message) === clientId)) {
        if (textFlushed || reconnectCleared) emit();
        return;
      }
      const canClearBoundaryCompacting = stateSourceAllowed && !isSubagentProgressEvent;
      if (!fullMessageWriteAllowed) {
        const boundaryCompactingCleared =
          canClearBoundaryCompacting && clearSessionCompactingStatus(sessionId, 'Thinking...');
        if (textFlushed || reconnectCleared || boundaryCompactingCleared) emit();
        return;
      }
      if (canClearBoundaryCompacting) {
        clearSessionCompactingStatus(sessionId, 'Thinking...');
      }
      const backgroundCompact = readString(event, 'turnScope') === 'background';
      if (!backgroundCompact) {
        clearStreamingAssistantPointer(sessionId);
      }
      const nextMessages = backgroundCompact
        ? existing
        : existing.map(finishMessageStreamingAtCompactBoundary);
      const createdAt = new Date().toISOString();
      messages.set(sessionId, normalizeMessages([
        ...nextMessages,
        {
          id: clientId,
          clientId,
          sessionId,
          role: 'assistant',
          content: '',
          toolUseId: null,
          agentMeta: null,
          createdAt,
          systemCardType: 'compact',
          systemCardData: data,
        },
      ]));
      bumpMessageVersion(sessionId);
      emit();
      return;
    }
    if (type === 'status') {
      const data = isRecord(event.data) ? event.data : null;
      const current = readSessionRunStatus(sessionId);
      if (readString(event, 'turnScope') === 'background') {
        const rawStatus = readString(data, 'status') ?? '';
        const status = !rawStatus
          ? current.status
          : rawStatus === 'Done' && current.isRunning
            ? (isCompactingWorkingStatus(current.status) ? 'Thinking...' : current.status)
            : rawStatus;
        const changed = writeSessionRunStatus(sessionId, { ...current, status });
        if (changed || textFlushed || reconnectCleared || compactingCleared) emit();
        return;
      }
      const isRunning = typeof data?.isRunning === 'boolean' ? data.isRunning : current.isRunning;
      if (!isRunning && isTurnContinuationBoundaryEvent(event)) {
        if (textFlushed || reconnectCleared || hostTurnReset) emit();
        return;
      }
      const rawTokenUsage = readNumber(data, 'tokenUsage');
      const rawStatus = readString(data, 'status');
      const isTurnStart = isRunning
        && (hostTurn === 'replaced' || hostTurn === 'next' || sessionMakerTurnRunning.get(sessionId) !== true);
      const turnBoundaryChanged = writeMakerTurnRunning(sessionId, isRunning);
      const tokenUsage = rawTokenUsage !== null && rawTokenUsage > 0
        ? rawTokenUsage
        : (isTurnStart ? 0 : current.tokenUsage);
      const rawOutputTokens = readNumber(data, 'outputTokens');
      const rawGenerationDurationMs = readNumber(data, 'generationDurationMs');
      const hasLiveFields =
        rawOutputTokens !== null ||
        rawGenerationDurationMs !== null ||
        typeof data?.generationActive === 'boolean' ||
        typeof data?.generationReliable === 'boolean';
      const outputTokens = rawOutputTokens !== null
        ? rawOutputTokens
        : (isTurnStart ? 0 : current.outputTokens);
      const generationDurationMs = rawGenerationDurationMs !== null
        ? rawGenerationDurationMs
        : (isTurnStart ? 0 : current.generationDurationMs);
      const generationActive = !isRunning
        ? false
        : typeof data?.generationActive === 'boolean'
          ? data.generationActive
          : (isTurnStart || hasLiveFields ? false : current.generationActive);
      const generationReliable = typeof data?.generationReliable === 'boolean'
        ? data.generationReliable
        : (isTurnStart ? true : current.generationReliable);
      const tokenSpeed = receiveTokenSpeedSnapshot(data?.tokenSpeed, isTurnStart ? undefined : current.tokenSpeed)
        ?? (isTurnStart || data?.generationReliable === false ? undefined : current.tokenSpeed);
      let taskUpdatesCleared = false;
      if (isRunning && previousTurnEndSeen) {
        taskUpdatesCleared = sweepStaleTaskUpdates(sessionId);
      }
      let streamingChanged = false;
      if (!isRunning) {
        streamingChanged = finalizeRemoteStreamingMessages(
          sessionId,
          isRecord(event.agentMeta) ? event.agentMeta : null,
        );
      }
      let inboxSignalsReleased = false;
      if (typeof data?.isRunning === 'boolean') {
        markSessionTurnBoundary(sessionId);
        inboxSignalsReleased = releaseInboxSignals(sessionId);
      }
      const next: RemoteSessionRunStatus = {
        isRunning,
        runtimeTurnRunning: typeof data?.isRunning === 'boolean' ? data.isRunning : current.runtimeTurnRunning,
        ...(current.hasTerminalError !== undefined ? { hasTerminalError: current.hasTerminalError } : {}),
        ...(current.terminalError !== undefined ? { terminalError: current.terminalError } : {}),
        reconnectAttempt: isRunning && !isTurnStart && current.reconnectAttempt?.providerGuidance
          ? current.reconnectAttempt : null,
        sideTaskRunning: isRunning ? data?.skipTurnReset === true : false,
        startedAt: isRunning ? (current.startedAt ?? Date.now()) : null,
        status: rawStatus ?? current.status,
        tokenUsage,
        outputTokens,
        generationDurationMs,
        generationActive,
        generationReliable,
        tokenSpeed,
      };
      if (
        writeSessionRunStatus(sessionId, next)
        || endedRunningActivity
        || taskUpdatesCleared
        || turnBoundaryChanged
        || textFlushed
        || streamingChanged
        || reconnectCleared
        || compactingCleared
        || hostTurnReset
        || inboxSignalsReleased
      ) emit();
      return;
    }
    if (textFlushed || reconnectCleared || compactingCleared || hostTurnReset) emit();
  },

  markDeviceOffline(deviceId: string): void {
    if (!sweepDevicesOffline([deviceId])) return;
    emit();
  },

  markDevicesOffline(deviceIds: readonly string[]): void {
    if (!sweepDevicesOffline(deviceIds)) return;
    emit();
  },

  removeDevice(deviceId: string): void {
    clearRemoteHistoryViews(deviceId);
    void clearHistoryDisk(deviceId);
    bumpDeviceSessionListMutationEpoch(deviceId);
    bumpDeviceSessionListMembershipEpoch(deviceId);
    this.clearPendingSideChatCounts(id => id === deviceId);
    const hadShard = shards.delete(deviceId);
    const hadWorktreePreference = newMakerWorktreePreferences.delete(deviceId);
    const hadWorktreeBranchPreferences = newMakerWorktreeBranchPreferences.delete(deviceId);
    const indexedDeviceSessionIds = new Set<string>();
    const transportOwnedSessionIds = new Set<string>();
    for (const [sessionId, indexedDeviceId] of sessionDeviceIndex) {
      if (indexedDeviceId === deviceId) indexedDeviceSessionIds.add(sessionId);
    }
    for (const [sessionId, batch] of pendingTextDeltaBatches) {
      if (batch.deviceId === deviceId) transportOwnedSessionIds.add(sessionId);
    }
    for (const [sessionId, pendingAnchors] of pendingHostAnchorLiveAssistantClientIds) {
      if ([...pendingAnchors.values()].some((identity) => identity.deviceIds.has(deviceId))) {
        transportOwnedSessionIds.add(sessionId);
      }
    }
    for (const [sessionId, streamingDeviceIds] of streamingAssistantDeviceIds) {
      if ([...streamingDeviceIds.values()].some((ownerDeviceId) => ownerDeviceId === deviceId)) {
        transportOwnedSessionIds.add(sessionId);
      }
    }
    let removedTransportState = false;
    for (const sessionId of indexedDeviceSessionIds) {
      pendingInteractionsAuthoritative.delete(sessionId);
      if (hasTransportOwnedSessionStateFromOtherDevice(sessionId, deviceId)) {
        sessionDeviceIndex.delete(sessionId);
        removedTransportState = discardTransportOwnedPendingSessionState(
          sessionId,
          deviceId,
        ) || removedTransportState;
        continue;
      }
      removeSessionRuntimeState(sessionId);
    }
    for (const sessionId of transportOwnedSessionIds) {
      if (indexedDeviceSessionIds.has(sessionId)) continue;
      removedTransportState = discardTransportOwnedPendingSessionState(
        sessionId,
        deviceId,
      ) || removedTransportState;
      if (
        !sessionDeviceIndex.has(sessionId)
        && !pendingTextDeltaBatches.has(sessionId)
        && !pendingHostAnchorLiveAssistantClientIds.has(sessionId)
        && !streamingAssistantDeviceIds.has(sessionId)
      ) {
        pendingInteractionsAuthoritative.delete(sessionId);
        removeSessionRuntimeState(sessionId);
        removedTransportState = true;
      }
    }
    const removedSession = indexedDeviceSessionIds.size > 0 || removedTransportState;
    deviceRemovalListeners.forEach((listener) => listener(deviceId));
    if (
      !hadShard
      && !removedSession
      && !hadWorktreePreference
      && !hadWorktreeBranchPreferences
    ) {
      return;
    }
    bumpMessageVersion();
    recomputeSessions();
  },

  clear(): void {
    if (runningActivityEmitTimer !== null) {
      clearTimeout(runningActivityEmitTimer);
      runningActivityEmitTimer = null;
    }
    if (terminalActivityEmitTimer !== null) {
      clearTimeout(terminalActivityEmitTimer);
      terminalActivityEmitTimer = null;
    }
    terminalActivityBurstCount = 0;
    lastTerminalActivityEmitAt = Number.NEGATIVE_INFINITY;
    homeListUpdates = [];
    clearAllInteractionDrafts();
    clearRemoteHistoryViews();
    deviceSessionListMutationEpochFloor = ++nextDeviceSessionListMutationEpoch;
    deviceSessionListMutationEpochs.clear();
    deviceSessionListMembershipEpochFloor = ++nextDeviceSessionListMembershipEpoch;
    deviceSessionListMembershipEpochs.clear();
    sideChatCountOrderFloor = ++nextSideChatCountOrder;
    pendingSideChatCounts.clear();
    shards.clear();
    newMakerWorktreePreferences.clear();
    orcaWorkerActivityHosts.clear();
    newMakerWorktreeBranchPreferences.clear();
    messages.clear();
    listMessageKeys.clear();
    emptySessionMessageStructureTokens.clear();
    livePlanSnapshots.clear();
    protectedQuestions.clear();
    visibleInteractionCache.clear();
    if (pendingInteractions.size > 0) {
      pendingInteractions.clear();
      bumpHomeStatusVersion();
    }
    pendingInteractionReads.clear();
    pendingInteractionsAuthoritative.clear();
    knownEmptyPendingInteractions.clear();
    inFlightInteractionResolves.clear();
    invalidateAllInteractionBatchWatches();
    confirmedInteractionDismissals.clear();
    optimisticInteractionMessageRollbacks.clear();
    interactionRevisionFloors.clear();
    inputProjections.clear();
    inputProjectionAuthorityEpochFloor = ++nextInputProjectionAuthorityEpoch;
    inputProjectionAuthorityEpochs.clear();
    inputProjectionRemoteEpochFloor = ++nextInputProjectionRemoteEpoch;
    inputProjectionRemoteEpochs.clear();
    inputProjectionRemoteQueuedEvidence.clear();
    if (sessionLiveActivity.size > 0 || sessionRunning.size > 0) {
      const hadRunning = sessionRunning.size > 0;
      silentStopPending.clear();
      sessionLiveActivity.clear();
      sessionRunning.clear();
      bumpHomeStatusVersion();
      if (hadRunning) bumpSessionRunning();
    }
    releaseInboxSignalsWhere(() => true);
    startingSessions.reset();
    lastCompletionTokens.clear();
    errorLiveActivityExpiresAt.clear();
    clearErrorLiveActivityExpiryTimer();
    suppressedSessionActivity.clear();
    activeViewedSessionTokens.clear();
    manualUnreadHolds.clear();
    sessionActivityIncomingEpochs.clear();
    sessionRunStatus.clear();
    sessionRuntimeSources.clear();
    sessionInteractionSources.clear();
    sessionMakerActivityEpochs.clear();
    sessionTurnBoundaryEpochs.clear();
    makerActivityEpoch = 0;
    sessionMessageSyncMarkers.clear();
    pendingRefreshSessions.clear();
    sessionWindowCoverage.clear();
    sessionLiveStreamAcked.clear();
    sessionTaskUpdates.clear();
    streamingAssistantClientIds.clear();
    generatedStreamPriorIdentities.clear();
    generatedStreamAgentIdentities.clear();
    streamingAssistantDeviceIds.clear();
    pendingLiveAssistantClientIds.clear();
    pendingHostAnchorLiveAssistantClientIds.clear();
    activePendingHostAnchorRoundIds.clear();
    nextPendingHostAnchorRoundId = 0;
    pendingTextDeltaBatches.clear();
    clearTextDeltaFlushTimer();
    sessionMakerTurnRunning.clear();
    sessionHostTurns.clear();
    sessionParkedTaskUpdates.clear();
    pendingMessageReplacements.clear();
    sessionMessageLifecycle.reset();
    sessionLastAccessOrder.clear();
    nextSessionAccessOrder = 0;
    sessionsOpenedInDetail.clear();
    sessionDeviceIndex.clear();
    reseedHandlers.clear();
    sessionListRefreshArmed.clear();
    sessionListRefreshSeen.clear();
    pendingTitlePreview.clear();
    sessionListRemovalPreviews = createPendingWriteTracker();
    inboxCompletePreviewCounts = new Map();
    inboxCompletePreviewIdsSnapshot = EMPTY_INBOX_COMPLETE_PREVIEWS;
    mergedSessions = [];
    sideChatIdsByParent.clear();
    visibleSessions = [];
    mergedSessionById.clear();
    visibleSessionById.clear();
    notifyAllUsageSubsPending = true;
    sessionCatalogNotifyPending = true;
    homeSessionProjectionCache.clear();
    if (homeSessions.length > 0) {
      homeSessions = [];
      bumpHomeStatusVersion();
    }
    deviceList = null;
    deviceDirectory = null;
    pinnedLegacyHistorySessions.clear();
    homeListSettlesAt = 0;
    lastSessionPatchEmitAt = Number.NEGATIVE_INFINITY;
    bumpMessageVersion();
    emit();
  },

  registerReseedHandler(deviceId: string, handler: () => void): () => void {
    let set = reseedHandlers.get(deviceId);
    if (!set) {
      set = new Set();
      reseedHandlers.set(deviceId, set);
    }
    set.add(handler);
    return () => {
      const current = reseedHandlers.get(deviceId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) reseedHandlers.delete(deviceId);
    };
  },

  requestReseed(deviceId: string): void {
    sessionListRefreshArmed.add(deviceId);
    reseedHandlers.get(deviceId)?.forEach((handler) => handler());
  },

  onSessionHistoryPrefetchRequested(listener: (deviceId: string, sessionId?: string) => void): () => void {
    sessionListRefreshListeners.add(listener);
    return () => { sessionListRefreshListeners.delete(listener); };
  },

  onSideChatDiscoveryInvalidated(listener: SideChatDiscoveryInvalidationListener): () => void {
    sideChatDiscoveryInvalidationListeners.add(listener);
    return () => { sideChatDiscoveryInvalidationListeners.delete(listener); };
  },

  onSessionRemoved(listener: (deviceId: string, sessionId: string) => void): () => void {
    sessionRemovalListeners.add(listener);
    return () => { sessionRemovalListeners.delete(listener); };
  },

  onDeviceRemoved(listener: (deviceId: string) => void): () => void {
    deviceRemovalListeners.add(listener);
    return () => { deviceRemovalListeners.delete(listener); };
  },

  captureSideChatCountOrder(): number {
    return ++nextSideChatCountOrder;
  },

  captureSideChatCountGuard(parentId: string): (() => boolean) & { order?: number } {
    const ownerId = sessionById(parentId)?.canonicalDeviceId ?? sessionDeviceIndex.get(parentId);
    const order = ++nextSideChatCountOrder;
    const guard: (() => boolean) & { order?: number } = () => {
      const currentDeviceId = sessionDeviceIndex.get(parentId);
      if (ownerId && (!currentDeviceId || !linkedSessionRow(parentId, ownerId))) return false;
      return order > appliedSideChatCountOrder(currentDeviceId, parentId);
    };
    guard.order = order;
    return guard;
  },

  clearPendingSideChatCounts(matches?: (deviceId: string) => boolean): void {
    for (const [key, pending] of pendingSideChatCounts) {
      if (!matches || matches(pending.deviceId)) pendingSideChatCounts.delete(key);
    }
  },

  setSideChatCount(deviceId: string, parentId: string, count: number, order = ++nextSideChatCountOrder): void {
    const parent = sessionById(parentId);
    if (!parent) {
      const key = JSON.stringify([deviceId, parentId]);
      if (order <= (pendingSideChatCounts.get(key)?.order ?? sideChatCountOrderFloor)) return;
      pendingSideChatCounts.delete(key);
      pendingSideChatCounts.set(key, { deviceId, parentId, count, order });
      if (pendingSideChatCounts.size > MAX_PENDING_SIDE_CHAT_COUNTS) {
        const oldest = pendingSideChatCounts.keys().next().value;
        if (oldest !== undefined) pendingSideChatCounts.delete(oldest);
      }
      return;
    }
    if (!parent.deviceLinkDeviceId
      || (parent.deviceLinkDeviceId !== deviceId && parent.canonicalDeviceId !== deviceId)) return;
    const shard = shards.get(parent.deviceLinkDeviceId);
    if (!shard || order <= appliedSideChatCountOrder(shard.deviceId, parentId)) return;
    advanceSideChatCountOrder(shard, parentId, order);
    if (parent.sideChatCount === count) return;
    bumpDeviceSessionListMutationEpoch(parent.deviceLinkDeviceId);
    if (deviceId !== parent.deviceLinkDeviceId) bumpDeviceSessionListMutationEpoch(deviceId);
    this.applySessionPatch(parent.deviceLinkDeviceId, parentId, { sideChatCount: count });
  },

  addRunningSideChat(deviceId: string, row: RemoteSession): void {
    if (row.source !== 'side-chat' || row.status !== 'active' || row.sideChatPromoted || !row.parentSessionId
      || sessionById(row.id) || !this.isSessionRunning(row.id, deviceId)) return;
    const parent = sessionById(row.parentSessionId);
    if (!parent || parent.userId !== row.userId || parent.status !== 'active'
      || !sessionStateWriteAllowed(parent.id, deviceId)) return;
    this.upsertDeviceSession(deviceId, parent.deviceLinkDeviceName ?? '', row);
  },

  unlistedRunningSessions(): Map<string, string> {
    const missing = new Map<string, string>();
    for (const id of sessionRunning.keys()) {
      const deviceId = sessionRuntimeSources.get(id);
      if (deviceId && !sessionById(id)) missing.set(id, deviceId);
    }
    return missing;
  },

  getSessionDeviceId(sessionId: string): string | undefined {
    return sessionDeviceIndex.get(sessionId);
  },

  getSessions(): RemoteSession[] {
    return mergedSessions;
  },

  getPluginSessionOnDevice(deviceId: string, sessionId: string): RemoteSession | undefined {
    return shards.get(deviceId)?.sessions.find(session => session.id === sessionId && session.source === 'plugin-page');
  },

  getDeviceSessions(deviceId: string): readonly RemoteSession[] {
    const direct = shards.get(deviceId);
    const { identity } = sessionDeviceIdentity();
    if (!identity) return direct?.sessions ?? [];
    const sessions = new Map((direct?.sessions ?? []).map(row => [row.id, row]));
    for (const shard of shards.values()) {
      if (shard === direct || resolveCanonicalDeviceId(shard.deviceId, shard.deviceName, identity) !== deviceId) continue;
      for (const row of shard.sessions) {
        if (!sessions.has(row.id)) sessions.set(row.id, row);
      }
    }
    return [...sessions.values()];
  },

  hasLoadedDeviceSessions(deviceId: string): boolean {
    if (sessionListRefreshSeen.has(deviceId)) return true;
    const { identity } = sessionDeviceIdentity();
    if (!identity) return false;
    for (const shard of shards.values()) {
      if (
        resolveCanonicalDeviceId(shard.deviceId, shard.deviceName, identity) === deviceId
        && sessionListRefreshSeen.has(shard.deviceId)
      ) {
        return true;
      }
    }
    return false;
  },

  getVisibleSessions(): RemoteSession[] {
    return visibleSessions;
  },

  getHomeSessions(): RemoteSession[] {
    return homeSessions;
  },

  getActiveDeviceSessionListSubscription(deviceId: string): number | undefined {
    return shards.get(deviceId)?.activeListSubscription;
  },

  getMessages(sessionId: string): RemoteMessage[] {
    return messages.get(sessionId) ?? emptyMessages;
  },

  getSessionMessageStructureToken(sessionId: string): object {
    const list = messages.get(sessionId) ?? emptyMessages;
    if (list.length > 0) return messageStructureToken(list);
    const existing = emptySessionMessageStructureTokens.get(sessionId);
    if (existing) return existing;
    const token = Object.freeze({ kind: 'empty-message-structure', sessionId });
    emptySessionMessageStructureTokens.set(sessionId, token);
    return token;
  },

  getSessionMessageStructureChangedIndexes(sessionId: string): ReadonlySet<number> {
    return messageStructureChangedIndexes.get(messages.get(sessionId) ?? emptyMessages)
      ?? EMPTY_MESSAGE_STRUCTURE_CHANGED_INDEXES;
  },

  getSessionMessagePreview(sessionId: string): string | undefined {
    const list = messages.get(sessionId) ?? emptyMessages;
    const cached = messagePreviewCache.get(list);
    if (cached?.computed) return cached.preview;
    const preview = buildSessionMessagePreviewIndex([sessionId], () => list).get(sessionId);
    if (cached) {
      cached.preview = preview;
      cached.computed = true;
    } else {
      messagePreviewCache.set(list, { computed: true, preview });
    }
    return preview;
  },

  getSessionListMessagePreview(sessionId: string, session = sessionById(sessionId)): string | undefined {
    const loaded = this.getSessionMessagePreview(sessionId);
    if (!session || (this.isSessionMessageWindowSynced(sessionId, session)
      && sessionMessageSyncMarkers.get(sessionId)?.preview === session.preview)) return loaded;
    const cached = messagePreviewCache.get(messages.get(sessionId) ?? emptyMessages);
    if (cached?.liveSession === session) return loaded;
    return sessionRowMessagePreview(session) ?? (typeof session.preview === 'string' ? '' : loaded);
  },

  getSessionListMessagePreviewIndex(sessions: readonly RemoteSession[]): Map<string, string> {
    const index = new Map<string, string>();
    for (const session of sessions) {
      const preview = this.getSessionListMessagePreview(session.id, session);
      if (preview) index.set(session.id, preview);
    }
    return index;
  },

  getMessageVersion(): number {
    return messageVersion;
  },

  getRunningStepVersion(): number {
    return runningStepVersion;
  },

  getStoreVersion(): number {
    return storeVersion;
  },

  getHomeStatusVersion(): number {
    return homeStatusVersion;
  },

  setNewMakerWorktreePreference(deviceId: string, enabled: boolean, onDemand = false): void {
    if (!deviceId) return;
    const current = newMakerWorktreePreferences.get(deviceId);
    newMakerWorktreePreferences.set(deviceId, {
      ...(enabled && onDemand ? { onDemand: true } : {}),
      enabled,
      revision: (current?.revision ?? 0) + 1,
    });
    emit();
  },

  getNewMakerWorktreePreference(
    deviceId: string | null | undefined,
  ): RemoteNewMakerWorktreePreference {
    if (!deviceId) return EMPTY_NEW_MAKER_WORKTREE_PREFERENCE;
    return newMakerWorktreePreferences.get(deviceId)
      ?? EMPTY_NEW_MAKER_WORKTREE_PREFERENCE;
  },

  setNewMakerWorktreeBranchPreference(
    deviceId: string,
    snapshot: RemoteNewMakerWorktreeBranchPreference,
  ): void {
    if (!deviceId || snapshot === null) return;
    const baseRepo = snapshot.baseRepo.trim();
    const sourceBranch = snapshot.sourceBranch.trim();
    if (
      !baseRepo
      || !sourceBranch
      || !Number.isInteger(snapshot.revision)
      || snapshot.revision < 0
    ) return;

    let byRepo = newMakerWorktreeBranchPreferences.get(deviceId);
    const current = byRepo?.get(baseRepo);
    if (current) {
      if (snapshot.revision < current.revision) return;
      if (snapshot.revision === current.revision) return;
    }
    if (!byRepo) {
      byRepo = new Map();
      newMakerWorktreeBranchPreferences.set(deviceId, byRepo);
    }
    byRepo.set(baseRepo, {
      baseRepo,
      sourceBranch,
      revision: snapshot.revision,
    });
    emit();
  },

  clearNewMakerWorktreeBranchPreference(
    deviceId: string,
    baseRepo: string,
  ): void {
    const normalizedBaseRepo = baseRepo.trim();
    if (!deviceId || !normalizedBaseRepo) return;
    const byRepo = newMakerWorktreeBranchPreferences.get(deviceId);
    if (!byRepo?.delete(normalizedBaseRepo)) return;
    if (byRepo.size === 0) newMakerWorktreeBranchPreferences.delete(deviceId);
    emit();
  },

  getNewMakerWorktreeBranchPreference(
    deviceId: string | null | undefined,
    baseRepo: string | null | undefined,
  ): RemoteNewMakerWorktreeBranchPreference {
    if (!deviceId || !baseRepo?.trim()) return null;
    return newMakerWorktreeBranchPreferences.get(deviceId)?.get(baseRepo.trim()) ?? null;
  },

  getPendingInteractions(sessionId: string, deviceId?: string): PendingInteraction[] {
    if (!sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)) return emptyPendingInteractions;
    return pendingInteractions.get(sessionId) ?? emptyPendingInteractions;
  },

  protectAsyncQuestion(sessionId: string, item: PendingInteraction): void {
    if (item.request.kind !== 'ask_user_question' || item.request.delivery !== 'async') return;
    const retained = protectedQuestions.get(sessionId) ?? [];
    if (retained.some((q) => q.request.requestId === item.request.requestId)) return;
    protectedQuestions.set(sessionId, [...retained, { ...item, retainedDraft: true }]);
    emit();
  },

  releaseProtectedQuestion(sessionId: string, requestId: string): void {
    const retained = protectedQuestions.get(sessionId);
    if (!retained?.some((q) => q.request.requestId === requestId)) return;
    const rest = retained.filter((q) => q.request.requestId !== requestId);
    if (rest.length > 0) protectedQuestions.set(sessionId, rest);
    else protectedQuestions.delete(sessionId);
    visibleInteractionCache.delete(sessionId);
    emit();
  },

  confirmProtectedQuestion(
    sessionId: string,
    requestId: string,
    accepted?: { deviceId: string; decision: Record<string, unknown> },
  ): void {
    const item = protectedQuestions.get(sessionId)?.find((q) => q.request.requestId === requestId);
    if (!item) return;
    if (accepted && applyAcceptedInteractionResolution(sessionId, requestId, { ...accepted, item }) === 'stale') {
      return;
    }
    this.settleOptimisticInteractionDismiss(sessionId, requestId, { kind: 'confirmed' });
    clearAskUserDraft(requestId);
    this.dismissInteraction(sessionId, requestId);
    this.releaseProtectedQuestion(sessionId, requestId);
  },

  hasKnownPendingInteractions(sessionId: string, deviceId?: string): boolean {
    return sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources)
      && ((pendingInteractions.get(sessionId)?.length ?? 0) > 0 || knownEmptyPendingInteractions.has(sessionId));
  },

  isInteractionSourceCurrent(sessionId: string, deviceId?: string): boolean {
    return sessionStateReadAllowed(sessionId, deviceId, sessionInteractionSources);
  },

  findBulkDismissTarget(sessionId: string, deviceId: string, original: PendingInteraction): PendingInteraction | undefined {
    const visible = this.getVisiblePendingInteractions(sessionId, deviceId);
    const current = visible.find(item => item.request.requestId === original.request.requestId);
    if (!current || current === original) return current;
    if (original.retainedDraft || current.retainedDraft || current.persistId !== original.persistId) return undefined;
    return canonicalJson(current.request) === canonicalJson(original.request) ? current : undefined;
  },

  getVisiblePendingInteractions(sessionId: string, deviceId?: string): PendingInteraction[] {
    if (!this.isInteractionSourceCurrent(sessionId, deviceId)) return emptyPendingInteractions;
    const raw = this.getPendingInteractions(sessionId);
    const retained = protectedQuestions.get(sessionId);
    if (!retained) return raw;
    const cached = visibleInteractionCache.get(sessionId);
    if (cached?.raw === raw && cached.protected === retained) return cached.result;
    const kept = new Set(retained.map((item) => item.request.requestId));
    const result = [...retained, ...raw.filter((item) => !kept.has(item.request.requestId))];
    visibleInteractionCache.set(sessionId, { raw, protected: retained, result });
    return result;
  },

  hasAuthoritativePendingInteractions(sessionId: string): boolean {
    return pendingInteractionsAuthoritative.has(sessionId);
  },

  getInputProjection(sessionId: string): InputProjection {
    return inputProjections.get(sessionId) ?? EMPTY_INPUT_PROJECTION;
  },

  getInputClearBoundary(deviceId: string, sessionId: string): number | null | undefined {
    const boundary = inputProjections.get(sessionId)?.clearBoundary;
    const projected = boundary?.deviceId === deviceId ? boundary.value : undefined;
    const session = sessionById(sessionId);
    const clearedAt = session?.deviceLinkDeviceId === deviceId || session?.canonicalDeviceId === deviceId
      ? session.clearedAt : undefined;
    const parsed = typeof clearedAt === 'string' ? Date.parse(clearedAt) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) return Math.max(parsed, projected ?? 0);
    if (projected !== undefined) return projected;
    return clearedAt === null ? null : undefined;
  },

  getSessionLiveActivity(sessionId: string, deviceId?: string): RemoteSessionLiveActivity | null {
    if (!sessionStateReadAllowed(sessionId, deviceId, sessionRuntimeSources)) return null;
    const activity = sessionLiveActivity.get(sessionId) ?? null;
    if (!activity) return null;
    if (activity.phase === 'error' && activity.attention === true) {
      const expiresAt = activity.errorAttention?.expiresAtMs;
      if (expiresAt !== undefined && expiresAt <= Date.now()) return null;
    }
    return activity;
  },

  isSessionRunning(sessionId: string, deviceId?: string): boolean {
    return sessionStateReadAllowed(sessionId, deviceId, sessionRuntimeSources) && sessionRunning.get(sessionId) === true;
  },

  markSessionStarting(sessionId: string, clientId: string, meta?: SessionStartMeta): void {
    if (!sessionId || !clientId || sessionRunning.get(sessionId) === true) return;
    const sentAt = sessionById(sessionId)?.userSendAt;
    const baseline = {
      completionToken: sessionLiveActivity.get(sessionId)?.completionToken ?? lastCompletionTokens.get(sessionId),
      userSendAtMs: (typeof sentAt === 'string' ? Date.parse(sentAt) : 0) || 0,
    };
    if (!startingSessions.mark(sessionId, clientId, baseline, meta)) return;
    noteSessionStartingChanged(sessionId);
    emit();
  },

  clearSessionStarting(sessionId: string, clientId?: string): void {
    if (!startingSessions.clear(sessionId, clientId)) return;
    noteSessionStartingChanged(sessionId);
    emit();
  },

  isSessionStarting(sessionId: string): boolean {
    return startingSessions.has(sessionId);
  },

  isSessionRunningOrStarting(sessionId: string, deviceId?: string): boolean {
    return startingSessions.has(sessionId) || this.isSessionRunning(sessionId, deviceId);
  },

  setOrcaWorkerActivityHost(deviceId: string, supported: boolean): void {
    if (!deviceId || orcaWorkerActivityHosts.has(deviceId) === supported) return;
    if (supported) {
      orcaWorkerActivityHosts.add(deviceId);
    } else {
      for (const session of mergedSessions) {
        if (session.deviceLinkDeviceId !== deviceId || isTaskListSession(session)) continue;
        holdInboxSignals(session.id, deviceId, readLiveInboxSignals(session.id, deviceId));
      }
      orcaWorkerActivityHosts.delete(deviceId);
    }
    bumpHomeStatusVersion();
    emit();
  },

  hasOrcaWorkerActivity(deviceId: string | null | undefined): boolean {
    return !!deviceId && orcaWorkerActivityHosts.has(deviceId);
  },

  getOfflineInboxSignals(): OfflineInboxSignalIndex {
    return offlineInboxHold.index();
  },

  captureInboxSignals(): OfflineInboxSignalIndex {
    const signals = new Map(offlineInboxHold.index());
    for (const [sessionId, deviceId] of sessionDeviceIndex) {
      const seen = mergeOfflineInboxSignals(signals.get(sessionId), readLiveInboxSignals(sessionId, deviceId));
      if (seen) signals.set(sessionId, seen);
    }
    return projectUncachedOrcaWorkerInboxSignals(visibleSessions, signals);
  },

  isCurrentReplyStreaming(sessionId: string, since?: number): boolean {
    const clientId = streamingAssistantClientIds.get(sessionId);
    if (!clientId) return false;
    const rows = messages.get(sessionId) ?? emptyMessages;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.role === 'user' || (since !== undefined && Date.parse(row.createdAt) < since)) break;
      if (row.clientId === clientId || row.id === clientId) {
        return row.agentMeta?.isStreaming === true && isPendingLiveAssistantMessage(sessionId, row);
      }
    }
    return false;
  },

  getSessionRunStatus(sessionId: string): RemoteSessionRunStatus {
    return readSessionRunStatus(sessionId);
  },

  getSessionTaskUpdates(sessionId: string): ReadonlyMap<string, AgentTaskUpdate> {
    return sessionTaskUpdates.get(sessionId) ?? EMPTY_TASK_UPDATES;
  },

  getGoalStatus(sessionId: string): MobileGoalStatusPayload | null | undefined {
    return sessionGoalStatus.get(sessionId);
  },

  isSessionMakerTurnRunning(sessionId: string): boolean {
    return sessionMakerTurnRunning.get(sessionId) === true;
  },

  subscribe(cb: () => void): () => void {
    subs.add(cb);
    return () => subs.delete(cb);
  },

  subscribeHomeList(cb: () => void): () => void {
    homeListSubs.add(cb);
    return () => homeListSubs.delete(cb);
  },

  subscribeHomeStatus(cb: () => void): () => void {
    homeStatusSubs.add(cb);
    return () => homeStatusSubs.delete(cb);
  },

  subscribeSessionCatalog(cb: () => void): () => void {
    sessionCatalogSubs.add(cb);
    return () => sessionCatalogSubs.delete(cb);
  },

  subscribeSessionRunning(sessionId: string, cb: () => void): () => void {
    const listeners = sessionRunningSubs.get(sessionId) ?? new Set<() => void>();
    listeners.add(cb);
    sessionRunningSubs.set(sessionId, listeners);
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0) sessionRunningSubs.delete(sessionId);
    };
  },

  subscribeInputProjection(sessionId: string, cb: (projection: InputProjection) => void): () => void {
    const existing = inputProjectionSubs.get(sessionId) ?? new Set<(projection: InputProjection) => void>();
    existing.add(cb);
    inputProjectionSubs.set(sessionId, existing);
    return () => {
      existing.delete(cb);
      if (existing.size === 0 && inputProjectionSubs.get(sessionId) === existing) inputProjectionSubs.delete(sessionId);
    };
  },

  subscribeSessionUsage(sessionId: string, cb: () => void): () => void {
    const listeners = sessionUsageSubs.get(sessionId) ?? new Set<() => void>();
    listeners.add(cb);
    sessionUsageSubs.set(sessionId, listeners);
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0) sessionUsageSubs.delete(sessionId);
    };
  },

  subscribeSessionMessages(sessionId: string, cb: () => void): () => void {
    const listeners = sessionMessageSubs.get(sessionId) ?? new Set<() => void>();
    listeners.add(cb);
    sessionMessageSubs.set(sessionId, listeners);
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0) sessionMessageSubs.delete(sessionId);
    };
  },

  subscribeSessionMessagePreview(sessionId: string, cb: () => void): () => void {
    const listeners = sessionMessagePreviewSubs.get(sessionId) ?? new Set<() => void>();
    listeners.add(cb);
    sessionMessagePreviewSubs.set(sessionId, listeners);
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0) sessionMessagePreviewSubs.delete(sessionId);
    };
  },
};

sessionMessageLifecycle.setReclaimer((sessionId, reason) =>
  remoteSessionStore.releaseSessionRuntimeState(sessionId, { reason }));

function reconcilePendingInteractionChanges(
  list: readonly PendingInteraction[],
  current: readonly PendingInteraction[],
  changed: (key: string) => boolean,
): PendingInteraction[] {
  const incoming = interactionsByRequestId(list);
  const result = list.filter(item => !changed(interactionDedupeKey(item)));
  for (const item of current) {
    if (!changed(interactionDedupeKey(item))) continue;
    const id = item.request.requestId;
    result.push(pickFresherInteraction(item, id ? incoming.get(id) : undefined));
  }
  return result;
}

function dedupeInteractions(list: readonly PendingInteraction[]): PendingInteraction[] {
  const byId = new Map<string, PendingInteraction>();
  for (const item of list) {
    byId.set(interactionDedupeKey(item), item);
  }
  return sortPendingInteractions([...byId.values()]);
}

function remoteSessionListsEqual(a: readonly RemoteSession[], b: readonly RemoteSession[]): boolean {
  return recordListsEqual(a, b, remoteSessionEqual);
}

function remoteMessageListsEqual(a: readonly RemoteMessage[], b: readonly RemoteMessage[]): boolean {
  return recordListsEqual(a, b, remoteMessageEqual);
}

function recordListsEqual<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (left: T, right: T) => boolean,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!equal(a[i], b[i])) return false;
  }
  return true;
}

function remoteSessionEqual(a: RemoteSession, b: RemoteSession): boolean {
  return shallowRecordEqual(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>);
}

function remoteMessageEqual(a: RemoteMessage, b: RemoteMessage): boolean {
  return shallowRecordEqual(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>);
}

function deviceListsEqual(
  a: readonly { deviceId: string; name: string }[] | null,
  b: readonly { deviceId: string; name: string }[],
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].deviceId !== b[i].deviceId || a[i].name !== b[i].name) return false;
  }
  return true;
}

function deviceDirectoryEntriesEqual(
  a: readonly RemoteDeviceDirectoryEntry[],
  b: readonly RemoteDeviceDirectoryEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].deviceId !== b[i].deviceId
      || a[i].name !== b[i].name
      || a[i].online !== b[i].online
      || a[i].isSelf !== b[i].isSelf
    ) return false;
  }
  return true;
}

function conversationSearchDeviceModelsEqual(
  a: readonly { canOpen: boolean; deviceId: string; name: string | null; state: string }[],
  b: readonly { canOpen: boolean; deviceId: string; name: string | null; state: string }[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].deviceId !== b[i].deviceId
      || a[i].name !== b[i].name
      || a[i].canOpen !== b[i].canOpen
      || a[i].state !== b[i].state
    ) {
      return false;
    }
  }
  return true;
}

function readSessionRunStatus(sessionId: string): RemoteSessionRunStatus {
  return sessionRunStatus.get(sessionId) ?? EMPTY_SESSION_RUN_STATUS;
}

function clearSessionReconnectAttempt(sessionId: string): boolean {
  const current = readSessionRunStatus(sessionId);
  if (!current.reconnectAttempt) return false;
  return writeSessionRunStatus(sessionId, { ...current, reconnectAttempt: null });
}

function clearSessionCompactingStatus(sessionId: string, fallbackRunningStatus: string): boolean {
  const current = readSessionRunStatus(sessionId);
  if (!isCompactingWorkingStatus(current.status)) return false;
  const nextStatus = current.isRunning ? fallbackRunningStatus : 'Done';
  return writeSessionRunStatus(sessionId, { ...current, status: nextStatus });
}

function markSessionMakerActivity(sessionId: string): void {
  makerActivityEpoch += 1;
  sessionMakerActivityEpochs.set(sessionId, makerActivityEpoch);
}

function markSessionTurnBoundary(sessionId: string): void {
  makerActivityEpoch += 1;
  sessionMakerActivityEpochs.set(sessionId, makerActivityEpoch);
  sessionTurnBoundaryEpochs.set(sessionId, makerActivityEpoch);
}

function parseAttemptPair(
  match: RegExpExecArray | null,
): { attempt: number; maxAttempts: number } | null {
  return match ? modelRetryCounts(Number(match[1]), Number(match[2])) : null;
}

const TERMINAL_RATE_LIMIT_RETRY_REASON = 'terminal-rate-limit-retry';

function parseReconnectAttemptMessage(
  message: string,
  reason?: string | null,
  counts?: { attempt: number; maxAttempts: number } | null,
): RemoteSessionReconnectAttempt | null {
  if (reason === TERMINAL_RATE_LIMIT_RETRY_REASON) {
    const rateLimit = parseAttemptPair(
      /\(rate-limit-retry\s+(\d+)\s*\/\s*(\d+)\)\s*$/i.exec(message),
    ) ?? counts;
    return rateLimit ? { ...rateLimit, kind: 'rate-limit' } : null;
  }
  const reconnect = parseAttemptPair(
    /\bReconnecting(?:\.{3}|…)\s*(\d+)\s*\/\s*(\d+)\b/i.exec(message),
  );
  if (reconnect) return reconnect;
  const overload = parseAttemptPair(/\(auto-retry\s+(\d+)\s*\/\s*(\d+)\)\s*$/i.exec(message));
  if (overload) return { ...overload, kind: 'overload' };
  if (isMobileOverloadError(message, reason)) return { kind: 'overload', ...counts };
  return null;
}

function clearLiveGenerationOnWideRunStart(
  current: RemoteSessionRunStatus,
  next: RemoteSessionRunStatus,
): RemoteSessionRunStatus {
  if (current.isRunning || !next.isRunning) return next;
  return {
    ...next,
    outputTokens: 0,
    tokenSpeed: undefined,
    generationDurationMs: 0,
    generationActive: false,
    generationReliable: true,
  };
}

function resetRunStateForNewHostTurn(
  sessionId: string,
  previousEndMissed: boolean,
  continuesTurn: boolean,
): boolean {
  const previousStillOpen = previousEndMissed && sessionMakerTurnRunning.get(sessionId) === true;
  const turnClosed = previousStillOpen && !continuesTurn && writeMakerTurnRunning(sessionId, false);
  const { tokenSpeed: _previousTokenSpeed, ...current } = readSessionRunStatus(sessionId);
  return writeSessionRunStatus(sessionId, {
    ...current,
    hasTerminalError: false,
    terminalError: null,
    tokenUsage: 0,
    outputTokens: 0,
    generationDurationMs: 0,
    generationActive: false,
    generationReliable: true,
    startedAt: previousStillOpen ? (continuesTurn ? Date.now() : null) : current.startedAt,
  }) || turnClosed;
}

function writeMakerTurnRunning(sessionId: string, running: boolean): boolean {
  const prev = sessionMakerTurnRunning.get(sessionId) === true;
  if (!running) activePendingHostAnchorRoundIds.delete(sessionId);
  if (running === prev) return false;
  if (running) sessionMakerTurnRunning.set(sessionId, true);
  else {
    sessionMakerTurnRunning.delete(sessionId);
    sessionMessageLifecycle.retryPendingReclaim(sessionId);
  }
  return true;
}

function writeSessionRunStatus(sessionId: string, next: RemoteSessionRunStatus): boolean {
  const current = readSessionRunStatus(sessionId);
  if (!next.isRunning && next.runtimeTurnRunning) next = { ...next, runtimeTurnRunning: false };
  if (next.isRunning && !current.isRunning && current.hasTerminalError) {
    next = { ...next, hasTerminalError: false, terminalError: null };
  }
  if (shallowRecordEqual(current as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>)) {
    return false;
  }
  const wasRunning = sessionRunning.get(sessionId) === true;
  sessionRunStatus.set(sessionId, next);
  if (next.isRunning) {
    sessionRunning.set(sessionId, true);
    settleSessionStarting(sessionId);
  } else {
    sessionRunning.delete(sessionId);
    sessionMessageLifecycle.retryPendingReclaim(sessionId);
  }
  if (wasRunning !== next.isRunning) {
    bumpHomeStatusVersion();
    bumpSessionRunning(sessionId);
  }
  return true;
}

function buildSessionMessageSyncMarker(session: Pick<RemoteSession, '_count' | 'updatedAt' | 'preview'>): SessionMessageSyncMarker {
  const count = session._count?.messages;
  return {
    updatedAt: session.updatedAt,
    preview: session.preview,
    messageCount: typeof count === 'number' && Number.isFinite(count) ? count : null,
  };
}

function canonicalSyncPreview(preview: RemoteSession['preview']): string | null {
  return preview?.trim() ? preview : null;
}

function sessionMessageSyncMarkersEqual(
  marker: SessionMessageSyncMarker,
  next: SessionMessageSyncMarker,
): boolean {
  if (marker.updatedAt !== next.updatedAt) return false;
  if (canonicalSyncPreview(marker.preview) !== canonicalSyncPreview(next.preview)) return false;
  if (next.messageCount === null) return true;
  return marker.messageCount === next.messageCount;
}

function writeSessionLiveActivity(
  sessionId: string,
  next: RemoteSessionLiveActivity,
  evidence: Parameters<typeof resolveSessionErrorAttentionDeadline>[0] = {},
): boolean {
  const current = sessionLiveActivity.get(sessionId);
  if (next.completionToken) lastCompletionTokens.set(sessionId, next.completionToken);
  if (next.phase === 'error' && next.attention === true && !next.errorAttention) {
    next = { ...next, errorAttention: resolveSessionErrorAttentionDeadline(evidence, next.errorAttention ?? current?.errorAttention) };
  }
  if (current && shallowRecordEqual(
    current as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
  )) {
    return false;
  }
  if (next.phase !== 'running') silentStopPending.delete(sessionId);
  sessionLiveActivity.set(sessionId, next);
  if (current && isRunningStepTextChange(current, next)) {
    runningStepVersion += 1;
    pendingMessagePreviewSessionIds.add(sessionId);
    return true;
  }
  reconcileManualUnreadHoldsForActivity(sessionId, next);
  syncLiveActivityErrorExpiry(sessionId, next);
  bumpHomeStatusVersion();
  return true;
}

function isRunningStepTextChange(current: RemoteSessionLiveActivity, next: RemoteSessionLiveActivity): boolean {
  return current.phase === 'running' && next.phase === 'running' && shallowRecordEqual(
    { ...current, compactDetail: '', workingPhase: undefined },
    { ...next, compactDetail: '', workingPhase: undefined },
  );
}

function syncLiveActivityErrorExpiry(sessionId: string, next: RemoteSessionLiveActivity): void {
  const expiresAt = next.errorAttention?.expiresAtMs;
  if (next.phase === 'error' && next.attention === true && expiresAt !== undefined && expiresAt > Date.now()) {
    errorLiveActivityExpiresAt.set(sessionId, expiresAt);
    scheduleErrorLiveActivityExpiryTimer();
  } else if (errorLiveActivityExpiresAt.delete(sessionId)) {
    scheduleErrorLiveActivityExpiryTimer();
  }
}

function isRemoteSessionLiveActivityPhase(value: string | null): value is SessionActivityPayload['phase'] {
  return value === 'running' || value === 'needs-interaction' || value === 'completed' || value === 'error';
}

function isTerminalMakerErrorEvent(event: Record<string, unknown>): boolean {
  if (readString(event, 'type') !== 'error') return false;
  const data = isRecord(event.data) ? event.data : null;
  if (!data) return true;
  if (typeof data.isTerminal === 'boolean') return data.isTerminal;
  if (typeof data.willRetry === 'boolean') return !data.willRetry;
  return true;
}

function shallowRecordEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepValueEqual(a[key], b[key])) return false;
  }
  return true;
}

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || isRecord(a)) {
    return safeStableStringify(a) === safeStableStringify(b);
  }
  if (Array.isArray(b) || isRecord(b)) return false;
  return false;
}

function interactionDedupeKey(item: PendingInteraction): string {
  const requestId = item.request.requestId;
  if (typeof requestId === 'string' && requestId.length > 0) return `request:${requestId}`;
  if (item.persistId) return `persist:${item.persistId}`;
  return `request-shape:${safeStableStringify(item.request)}`;
}

function safeStableStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function compactBoundaryFingerprint(data: Record<string, unknown>): string {
  const canonical = canonicalJson(data);
  return `${fnv1aHex(canonical, 0x811c9dc5)}${fnv1aHex(canonical, 0x9e3779b9)}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

function fnv1aHex(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readPushedNewMakerWorktreePreference(payload: unknown): { enabled: boolean; onDemand: boolean } | null {
  if (!isRecord(payload)) return null;
  for (const slot of ['claudeCode', 'codex'] as const) {
    const defaults = payload[slot];
    if (!isRecord(defaults)) continue;
    const enabled = defaults.worktreeEnabled;
    if (typeof enabled === 'boolean') return { enabled, onDemand: enabled && defaults.worktreeMode === 'on-demand' };
  }
  return null;
}

function readPushedNewMakerWorktreeBranchPreference(
  payload: unknown,
): RemoteNewMakerWorktreeBranchPreference {
  if (!isRecord(payload)) return null;
  const baseRepo = payload.baseRepo;
  const sourceBranch = payload.sourceBranch;
  const revision = payload.revision;
  if (
    typeof baseRepo !== 'string'
    || !baseRepo.trim()
    || typeof sourceBranch !== 'string'
    || !sourceBranch.trim()
    || !Number.isInteger(revision)
    || (revision as number) < 0
  ) return null;
  return {
    baseRepo: baseRepo.trim(),
    sourceBranch: sourceBranch.trim(),
    revision: revision as number,
  };
}

function hasDeviceLinkTruncationMarker(value: Record<string, unknown> | null): boolean {
  return value?.[DEVICE_LINK_TRUNCATED_FLAG] === true;
}

function readString(value: unknown, key: string): string | null {
  const raw = isRecord(value) ? value[key] : null;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function readNumber(value: unknown, key: string): number | null {
  const raw = isRecord(value) ? value[key] : null;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

const RemoteSessionStoreSubscriptionContext = createContext<PausableSubscriptions | null>(null);

export function RemoteSessionStoreSubscriptionGate({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const gateRef = useRef<PausableSubscriptions | null>(null);
  if (!gateRef.current) gateRef.current = new PausableSubscriptions(enabled);
  const gate = gateRef.current;
  useLayoutEffect(() => {
    gate.setEnabled(enabled);
    return () => gate.setEnabled(false);
  }, [gate, enabled]);
  return createElement(
    RemoteSessionStoreSubscriptionContext.Provider,
    { value: gate },
    children,
  );
}

const NOOP_SUBSCRIBE = () => () => undefined;

export function useRemoteSessionStoreVisibility(): {
  isActive: () => boolean;
  onResume: (callback: () => void) => () => void;
} {
  const gate = useContext(RemoteSessionStoreSubscriptionContext);
  return useMemo(() => ({
    isActive: () => (gate ? gate.enabled : true),
    onResume: (callback: () => void) => (gate ? gate.subscribe(NOOP_SUBSCRIBE, callback) : () => undefined),
  }), [gate]);
}

export function useDeviceTaskPages(deviceId: string) {
  return usePausableRemoteSessionStoreSnapshot(deviceId, () => remoteSessionStore.getDeviceTaskPages(deviceId));
}

function usePausableRemoteSessionStoreSnapshot<T>(
  identity: unknown,
  getSnapshot: () => T,
  subscribe: (cb: () => void) => () => void = remoteSessionStore.subscribe,
): T {
  const gate = useContext(RemoteSessionStoreSubscriptionContext);
  const frozenSnapshotRef = useRef<{ identity: unknown; value: T } | null>(null);
  const readSnapshot = useCallback(() => {
    const frozen = frozenSnapshotRef.current;
    if (!gate || gate.enabled || frozen === null || !Object.is(frozen.identity, identity)) {
      const next = { identity, value: getSnapshot() };
      frozenSnapshotRef.current = next;
      return next.value;
    }
    return frozen.value;
  }, [gate, getSnapshot, identity]);
  const subscribeWhileActive = useCallback(
    (notify: () => void) => gate ? gate.subscribe(subscribe, notify) : subscribe(notify),
    [gate, subscribe],
  );
  return useSyncExternalStore(
    subscribeWhileActive,
    readSnapshot,
  );
}

function stringRecordEqual(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function useRemoteSessions(): RemoteSession[] {
  return usePausableRemoteSessionStoreSnapshot(
    'sessions',
    remoteSessionStore.getVisibleSessions,
    remoteSessionStore.subscribeSessionCatalog,
  );
}

export function useRemoteSessionLinkTarget(sessionId: string): RemoteSession | null {
  const read = useCallback(() => sessionById(sessionId) ?? null, [sessionId]);
  return usePausableRemoteSessionStoreSnapshot(read, read, remoteSessionStore.subscribeSessionCatalog);
}

export function useRemoteSessionTitles(ids: readonly string[]): Record<string, string> | undefined {
  const previousRef = useRef<Record<string, string> | undefined>(undefined);
  const read = useCallback(() => {
    if (ids.length === 0) {
      previousRef.current = undefined;
      return undefined;
    }
    let titles: Record<string, string> | undefined;
    for (const id of ids) {
      const title = visibleSessionById.get(id)?.title?.trim();
      if (title) {
        if (!titles) titles = {};
        titles[id] = title;
      }
    }
    if (stringRecordEqual(previousRef.current, titles)) return previousRef.current;
    previousRef.current = titles;
    return titles;
  }, [ids]);
  return usePausableRemoteSessionStoreSnapshot(
    read,
    read,
    ids.length > 0 ? remoteSessionStore.subscribeSessionCatalog : NOOP_SUBSCRIBE,
  );
}

export function useRemoteSessionDetail(deviceId: string, sessionId: string): RemoteSession | null {
  const read = useCallback(() => {
    const match = sessionById(sessionId);
    if (
      match
      && (match.deviceLinkDeviceId === deviceId
        || (match.source !== 'plugin-page' && match.canonicalDeviceId === deviceId))
    ) {
      return match;
    }
    return remoteSessionStore.getPluginSessionOnDevice(deviceId, sessionId) ?? null;
  }, [deviceId, sessionId]);
  return usePausableRemoteSessionStoreSnapshot(read, read, remoteSessionStore.subscribeSessionCatalog);
}

function linkedTaskStatus(sessionId: string, deviceId: string | undefined, session: RemoteSession | undefined): MobileLinkedTaskStatus | null {
  if (session?.status === 'archived' || session?.status === 'deleted') return null;
  const phase = remoteSessionStore.getSessionLiveActivity(sessionId, deviceId)?.phase;
  const sameDevice = sessionStateReadAllowed(sessionId, deviceId, sessionRuntimeSources);
  if (phase === 'needs-interaction' || (sameDevice && remoteSessionStore.getVisiblePendingInteractions(sessionId).length)) return 'needs-action';
  if (phase === 'running' || remoteSessionStore.isSessionRunning(sessionId, deviceId)) return 'running';
  if (phase === 'error' || (session && sameDevice && remoteSessionStore.getSessionRunStatus(sessionId).hasTerminalError)) return 'error';
  return session?.status === 'active' || phase === 'completed' ? 'idle' : null;
}

function subscribeSideChatActivity(notify: () => void): () => void {
  const offStatus = remoteSessionStore.subscribeHomeStatus(notify);
  const offCatalog = remoteSessionStore.subscribeSessionCatalog(notify);
  return () => { offStatus(); offCatalog(); };
}

export function runningSideChatIds(
  deviceId: string, parentId: string, candidates?: ReadonlySet<string>,
): string[] {
  const ids: string[] = [];
  const parent = sessionById(parentId);
  if (!deviceId || !parentId || (parent && (parent.status !== 'active'
    || (parent.deviceLinkDeviceId !== deviceId && parent.canonicalDeviceId !== deviceId)))) return ids;
  for (const id of candidates ?? sideChatIdsByParent.get(parentId) ?? []) {
    const row = sessionById(id);
    if (!row && !candidates) continue;
    if (row && (row.source !== 'side-chat' || row.parentSessionId !== parentId || row.sideChatPromoted
      || row.pendingLocalCreation || row.status !== 'active' || (parent && row.userId !== parent.userId)
      || (row.deviceLinkDeviceId !== deviceId && row.canonicalDeviceId !== deviceId))) continue;
    if (linkedTaskStatus(id, deviceId, row) === 'running') ids.push(id);
  }
  return ids;
}

export function useRunningSideChatIds(
  deviceId: string, parentId: string, candidates?: ReadonlySet<string>,
): readonly string[] {
  const last = useRef<readonly string[]>([]);
  const read = useCallback(() => {
    const ids = runningSideChatIds(deviceId, parentId, candidates);
    if (!sameElementRefs(last.current, ids)) last.current = ids;
    return last.current;
  }, [deviceId, parentId, candidates]);
  return usePausableRemoteSessionStoreSnapshot(read, read, parentId ? subscribeSideChatActivity : NOOP_SUBSCRIBE);
}

function linkedSessionRow(sessionId: string, deviceId: string | undefined): RemoteSession | undefined {
  const row = sessionById(sessionId);
  return !deviceId || row?.deviceLinkDeviceId === deviceId || row?.canonicalDeviceId === deviceId ? row : undefined;
}

export function useLinkedSession(sessionId: string | undefined, deviceId: string | undefined, showStatus: boolean) {
  const snapshot = useRef<{ title: string | null; status: MobileLinkedTaskStatus | null }>({ title: null, status: null });
  const read = useCallback(() => {
    const session = sessionId ? linkedSessionRow(sessionId, deviceId) : undefined;
    const title = session?.title?.trim() || null;
    const status = showStatus && sessionId ? linkedTaskStatus(sessionId, deviceId, session) : null;
    if (title !== snapshot.current.title || status !== snapshot.current.status) snapshot.current = { title, status };
    return snapshot.current;
  }, [deviceId, sessionId, showStatus]);
  return usePausableRemoteSessionStoreSnapshot(read, read, sessionId ? remoteSessionStore.subscribe : NOOP_SUBSCRIBE);
}

export function useLinkedTasksAttention(
  targets: readonly { sessionId: string; deviceId: string | undefined }[],
): 'needs-action' | 'error' | null {
  const read = useCallback(() => {
    let attention: 'error' | null = null;
    for (const { sessionId, deviceId } of targets) {
      const status = linkedTaskStatus(sessionId, deviceId, linkedSessionRow(sessionId, deviceId));
      if (status === 'needs-action') return status;
      if (status === 'error') attention = status;
    }
    return attention;
  }, [targets]);
  return usePausableRemoteSessionStoreSnapshot(read, read, targets.length ? remoteSessionStore.subscribe : NOOP_SUBSCRIBE);
}

const readPublishedHomeSessions = () => publishedHomeSessions;
const readPublishedHomeStatusVersion = () => publishedHomeStatusVersion;

export function useRemoteHomeSessions(): RemoteSession[] {
  return usePausableRemoteSessionStoreSnapshot(
    'home-sessions', readPublishedHomeSessions, remoteSessionStore.subscribeHomeList,
  );
}

const EMPTY_WORKSPACE_SESSIONS: readonly RemoteSession[] = [];

function workspaceSessionsEqual(a: readonly RemoteSession[], b: readonly RemoteSession[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id
      || left.status !== right.status
      || left.workspaceKind !== right.workspaceKind
      || left.orcaRole !== right.orcaRole
      || left.orcaRemoteLead !== right.orcaRemoteLead
      || left.projectDir !== right.projectDir
      || left.workingDir !== right.workingDir
      || left.remoteHostId !== right.remoteHostId
      || left.lastActivityAt !== right.lastActivityAt
      || left.userSendAt !== right.userSendAt
      || left.updatedAt !== right.updatedAt
      || left.createdAt !== right.createdAt
    ) {
      return false;
    }
  }
  return true;
}

export function useRemoteDeviceWorkspaceSessions(deviceId: string): readonly RemoteSession[] {
  const previousRef = useRef<readonly RemoteSession[]>(EMPTY_WORKSPACE_SESSIONS);
  const read = useCallback(() => {
    if (!deviceId) {
      previousRef.current = EMPTY_WORKSPACE_SESSIONS;
      return EMPTY_WORKSPACE_SESSIONS;
    }
    const all = remoteSessionStore.getSessions();
    const filtered: RemoteSession[] = [];
    for (const session of all) {
      if (
        session.deviceLinkDeviceId === deviceId
        && !session.cacheSeeded
        && session.status !== 'deleted'
        && session.workspaceKind === 'project'
        && isTaskListSession(session)
      ) {
        filtered.push(session);
      }
    }
    const next = filtered.length === 0 ? EMPTY_WORKSPACE_SESSIONS : filtered;
    if (workspaceSessionsEqual(previousRef.current, next)) return previousRef.current;
    previousRef.current = next;
    return next;
  }, [deviceId]);
  return usePausableRemoteSessionStoreSnapshot(
    read,
    read,
    deviceId ? remoteSessionStore.subscribeSessionCatalog : NOOP_SUBSCRIBE,
  );
}

export type RemoteSessionUsage = Pick<RemoteSession, 'totalMoney' | 'totalCostUsd' | 'totalCostUsdIsApproximate' | 'totalTokenUsage'>;
const EMPTY_SESSION_USAGE: RemoteSessionUsage = {};

function sessionUsageEqual(a: RemoteSessionUsage, b: RemoteSessionUsage): boolean {
  return a.totalTokenUsage === b.totalTokenUsage
    && a.totalCostUsd === b.totalCostUsd
    && a.totalCostUsdIsApproximate === b.totalCostUsdIsApproximate
    && a.totalMoney?.amount === b.totalMoney?.amount
    && a.totalMoney?.currency === b.totalMoney?.currency
    && a.totalMoney?.kind === b.totalMoney?.kind
    && a.totalMoney?.approximate === b.totalMoney?.approximate;
}

export function useRemoteSessionUsage(sessionId: string, enabled = true): RemoteSessionUsage {
  const previousRef = useRef<RemoteSessionUsage>(EMPTY_SESSION_USAGE);
  const subscribe = useCallback(
    (cb: () => void) => (enabled ? remoteSessionStore.subscribeSessionUsage(sessionId, cb) : () => {}),
    [enabled, sessionId],
  );
  const readUsage = useCallback(() => {
    const session = enabled ? sessionById(sessionId) : undefined;
    const next: RemoteSessionUsage = session
      ? { totalCostUsd: session.totalCostUsd, totalCostUsdIsApproximate: session.totalCostUsdIsApproximate, totalMoney: session.totalMoney, totalTokenUsage: session.totalTokenUsage }
      : EMPTY_SESSION_USAGE;
    if (sessionUsageEqual(previousRef.current, next)) return previousRef.current;
    previousRef.current = next;
    return next;
  }, [enabled, sessionId]);
  return usePausableRemoteSessionStoreSnapshot(
    readUsage,
    readUsage,
    subscribe,
  );
}

export function useRemoteDeviceIdentity() {
  return usePausableRemoteSessionStoreSnapshot('device-identity', remoteSessionStore.getDeviceIdentity);
}

export function useRemoteDeviceDirectory() {
  return usePausableRemoteSessionStoreSnapshot('device-directory', remoteSessionStore.getDeviceDirectory);
}

export function useRemoteConversationSearchDeviceModels() {
  return usePausableRemoteSessionStoreSnapshot(
    'conversation-search-devices',
    remoteSessionStore.getConversationSearchDeviceModels,
  );
}

export function useRemoteSessionMessages(sessionId: string): RemoteMessage[] {
  const subscribe = useCallback(
    (cb: () => void) => remoteSessionStore.subscribeSessionMessages(sessionId, cb),
    [sessionId],
  );
  return useSyncExternalStore(
    subscribe,
    () => remoteSessionStore.getMessages(sessionId),
  );
}

export function useRemoteSessionMessagePreview(sessionId: string): string | undefined {
  const subscribe = useCallback(
    (cb: () => void) => remoteSessionStore.subscribeSessionMessagePreview(sessionId, cb),
    [sessionId],
  );
  return usePausableRemoteSessionStoreSnapshot(
    `message-preview:${sessionId}`,
    useCallback(() => remoteSessionStore.getSessionListMessagePreview(sessionId), [sessionId]),
    subscribe,
  );
}

export function useRemoteSessionRunningStep(sessionId: string, enabled: boolean): string | undefined {
  const subscribe = useCallback(
    (cb: () => void) => enabled ? remoteSessionStore.subscribeSessionMessagePreview(sessionId, cb) : NOOP_SUBSCRIBE(),
    [enabled, sessionId],
  );
  return usePausableRemoteSessionStoreSnapshot(
    `running-step:${sessionId}:${enabled}`,
    useCallback(() => {
      const activity = enabled ? remoteSessionStore.getSessionLiveActivity(sessionId) : null;
      return activity?.phase === 'running' ? activity.compactDetail : undefined;
    }, [enabled, sessionId]),
    subscribe,
  );
}

export function useRemoteRunningStepVersion(enabled: boolean): number {
  return usePausableRemoteSessionStoreSnapshot(
    enabled ? 'running-step-version' : 'running-step-version-disabled',
    useCallback(() => enabled ? remoteSessionStore.getRunningStepVersion() : 0, [enabled]),
  );
}

const SESSION_MESSAGE_CACHE_PERSIST_DEBOUNCE_MS = 600;

export function useSessionMessages(sessionId: string, deviceId?: string): RemoteMessage[] {
  const messages = useRemoteSessionMessages(sessionId);
  useSessionMessageCacheSync(sessionId, deviceId, messages);
  return messages;
}

let sessionMessageFlusherSeq = 0;

function isHistoryViewOwned(deviceId: string | undefined, sessionId: string): boolean {
  if (!deviceId || !sessionId) return false;
  const snapshot = findRemoteHistoryView(deviceId, sessionId)?.getSnapshot();
  return snapshot?.ready === true && !isHistoryViewUnavailable(snapshot.error);
}

function useSessionMessageCacheSync(
  sessionId: string,
  deviceId: string | undefined,
  messages: RemoteMessage[],
): void {
  const hydratedKeyRef = useRef<string | null>(null);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistDeferredWhileStreamingRef = useRef(false);
  const retention = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionRetention(sessionId),
  );
  const authoritySnapshot = useSyncExternalStore(
    sessionMessageLifecycle.subscribe,
    () => sessionMessageLifecycle.getSnapshot(sessionId),
  );
  const ctxRef = useRef<{ deviceId?: string; sessionId: string; messages: RemoteMessage[] }>({
    deviceId,
    sessionId,
    messages,
  });
  ctxRef.current = { deviceId, sessionId, messages };

  useEffect(() => {
    if (!deviceId || !sessionId || retention !== 'regular') return;
    const authority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    if (!remoteSessionStore.isSessionMessageAuthorityCurrent(authority)) return;
    const cacheAuthority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
    if (!cacheAuthority) return;
    const key = `${deviceId}::${sessionId}`;
    if (hydratedKeyRef.current === key) return;
    hydratedKeyRef.current = key;
    let cancelled = false;
    void getCachedSessionMessages(deviceId, sessionId)
      .then((cached) => {
        if (cancelled || cached.length === 0) return;
        if (!isSessionMessageCacheWriteAuthorityCurrent(cacheAuthority)) return;
        if (remoteSessionStore.getSessionRetention(sessionId) !== 'regular') return;
        if (!remoteSessionStore.isSessionMessageAuthorityCurrent(authority)) return;
        remoteSessionStore.hydrateMessagesIfEmpty(sessionId, cached, { authority });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (hydratedKeyRef.current === key) hydratedKeyRef.current = null;
    };
  }, [authoritySnapshot, deviceId, retention, sessionId]);

  useEffect(() => {
    if (!deviceId || !sessionId || retention !== 'schedule') return;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
    void replaceCachedSessionMessages(deviceId, sessionId, []).catch(() => undefined);
  }, [deviceId, retention, sessionId]);

  useEffect(() => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
    persistDeferredWhileStreamingRef.current = false;
    if (!deviceId || !sessionId || retention !== 'regular') return;
    if (isHistoryViewOwned(deviceId, sessionId)) return;
    const key = `${deviceId}::${sessionId}`;
    if (messages.length === 0) return;
    if (messages.some((message) => message.agentMeta?.isStreaming === true)) {
      persistDeferredWhileStreamingRef.current = true;
      return;
    }
    const cacheAuthority = captureSessionMessageCacheWriteAuthority(deviceId, sessionId);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      const ctx = ctxRef.current;
      if (!ctx.deviceId || !ctx.sessionId || ctx.messages.length === 0) return;
      if (`${ctx.deviceId}::${ctx.sessionId}` !== key) return;
      if (remoteSessionStore.getSessionRetention(ctx.sessionId) !== 'regular') return;
      if (isHistoryViewOwned(ctx.deviceId, ctx.sessionId)) return;
      void cacheSessionMessagesIfCurrent(cacheAuthority, ctx.messages).catch(() => undefined);
    }, SESSION_MESSAGE_CACHE_PERSIST_DEBOUNCE_MS);
  }, [deviceId, messages, retention, sessionId]);

  useEffect(() => {
    const flushPending = () => {
      if (!persistTimerRef.current && !persistDeferredWhileStreamingRef.current) return;
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
      persistDeferredWhileStreamingRef.current = false;
      const ctx = ctxRef.current;
      if (!ctx.deviceId || !ctx.sessionId) return;
      if (remoteSessionStore.getSessionRetention(ctx.sessionId) !== 'regular') return;
      if (isHistoryViewOwned(ctx.deviceId, ctx.sessionId)) return;
      const latestMessages = remoteSessionStore.getMessages(ctx.sessionId);
      if (latestMessages.length === 0) return;
      const cacheAuthority = captureSessionMessageCacheWriteAuthority(ctx.deviceId, ctx.sessionId);
      return cacheSessionMessagesIfCurrent(cacheAuthority, latestMessages).catch(() => undefined);
    };
    const unregister = registerBackgroundCacheFlusher(
      `session-messages:${deviceId ?? ''}:${sessionId ?? ''}:${++sessionMessageFlusherSeq}`,
      flushPending,
    );
    return () => {
      unregister();
      void flushPending();
    };
  }, [deviceId, sessionId]);
}

export function useRemoteMessageVersion(enabled = true): number {
  return usePausableRemoteSessionStoreSnapshot(
    enabled ? 'message-version' : 'message-version-disabled',
    useCallback(
      () => enabled ? remoteSessionStore.getMessageVersion() : 0,
      [enabled],
    ),
  );
}

export function useRemoteHomeStatusVersion(): number {
  return usePausableRemoteSessionStoreSnapshot(
    'home-status-version',
    readPublishedHomeStatusVersion,
    remoteSessionStore.subscribeHomeList,
  );
}

export function useRemoteSessionStoreVersion(): number {
  return usePausableRemoteSessionStoreSnapshot(
    'store-version',
    remoteSessionStore.getStoreVersion,
  );
}

export function useRemoteNewMakerWorktreePreference(
  deviceId: string | null | undefined,
): RemoteNewMakerWorktreePreference {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getNewMakerWorktreePreference(deviceId),
  );
}

export function useRemoteNewMakerWorktreeBranchPreference(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
): RemoteNewMakerWorktreeBranchPreference {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getNewMakerWorktreeBranchPreference(deviceId, baseRepo),
  );
}

export function useSessionPendingInteractions(sessionId: string): PendingInteraction[] {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getVisiblePendingInteractions(sessionId),
  );
}

export function useSessionPendingInteractionsAuthoritative(sessionId: string): boolean {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.hasAuthoritativePendingInteractions(sessionId),
  );
}

export function useSessionInputProjection(sessionId: string): InputProjection {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getInputProjection(sessionId),
  );
}

setSessionStartingSink({
  mark: (sessionId, clientId, meta) => remoteSessionStore.markSessionStarting(sessionId, clientId, meta),
  clear: (sessionId, clientId) => remoteSessionStore.clearSessionStarting(sessionId, clientId),
});

if (typeof subscribeRemoteHistoryViewPage === 'function') {
  subscribeRemoteHistoryViewPage((deviceId, sessionId, rows) => {
    reconcileProtectedQuestionsFromMessages(sessionId, rows, deviceId);
  });
}

export function useSessionRunning(sessionId: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => remoteSessionStore.subscribeSessionRunning(sessionId, cb),
    [sessionId],
  );
  return usePausableRemoteSessionStoreSnapshot(
    sessionId,
    () => remoteSessionStore.isSessionRunning(sessionId),
    subscribe,
  );
}

export function useSessionStarting(sessionId: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => remoteSessionStore.subscribeSessionRunning(sessionId, cb),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, () => remoteSessionStore.isSessionStarting(sessionId));
}

export function useSessionRunningOrStarting(sessionId: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => remoteSessionStore.subscribeSessionRunning(sessionId, cb),
    [sessionId],
  );
  return usePausableRemoteSessionStoreSnapshot(
    sessionId,
    () => remoteSessionStore.isSessionRunningOrStarting(sessionId),
    subscribe,
  );
}

export function useSessionRunStatus(sessionId: string): RemoteSessionRunStatus {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionRunStatus(sessionId),
  );
}

export function useSessionTaskUpdates(sessionId: string): ReadonlyMap<string, AgentTaskUpdate> {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionTaskUpdates(sessionId),
  );
}

export function useSessionGoalStatus(sessionId: string): MobileGoalStatusPayload | null | undefined {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getGoalStatus(sessionId),
  );
}

export function useSessionMakerTurnRunning(sessionId: string): boolean {
  return useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.isSessionMakerTurnRunning(sessionId),
  );
}
