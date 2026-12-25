import type { ReviewStartReceipt, ReviewStartTransaction } from '../../worker/opHandlers/reviewStartReceiptTx.js';
import type { ProjectArchiveGuard } from '../../projectArchiveGuard.js';
import type { PluginUsageTransaction, PluginUsageHandle } from '../../../../shared/pluginUsage.js';
import type { TaskTagRequest, TaskTagResult } from '@cindy/maker-shared';
import type { ChatCacheTransaction, ChatCacheResult } from '../../worker/opHandlers/chatCacheTx.js';
import type {
  PruneCompanionHotWindowArgs,
  PruneCompanionHotWindowResult,
} from '../../worker/opHandlers/companionHotWindowPruneTx.js';

export type DbTxName =
  | 'mcpApps.viewState.save'
  | 'pluginTasks.createPage'
  | 'pluginTasks.updatePage'
  | 'usage.recordModelUsage'
  | 'usage.recordPiUsage'
  | 'chatCache.execute'
  | 'usage.recordMediaSpend'
  | 'usage.writeVideoSettlement'
  | 'authorization.readProjection'
  | 'pluginUsage.execute'
  | 'sessionImport.execute'
  | 'taskTags.execute'
  | 'rewind.commit'
  | 'session.treeRehydrate'
  | 'fork.session'
  | 'embedding.markDone'
  | 'embedding.commit'
  | 'embedding.recordFailures'
  | 'embedding.enqueue'
  | 'orca.reserveWorkerCreation'
  | 'orca.renewWorkerCreationReservation'
  | 'orca.releaseWorkerCreationReservation'
  | 'orca.upsertWorker'
  | 'orca.updateWorkerIdentity'
  | 'orca.markMemberRole'
  | 'orca.promoteSideChatLead'
  | 'orca.setWorkerFocus'
  | 'orca.removeWorker'
  | 'orca.cancelStaleTeams'
  | 'orca.archiveWorkersByTeam'
  | 'orca.reconcileInactiveTeamWorkersForLead'
  | 'sessions.renameTitles'
  | 'sessions.setStatus'
  | 'sessions.setTerminalStatus'
  | 'recentWorkdirs.mergeWindowsIdentity'
  | 'recentWorkdirs.removeWindowsIdentity'
  | 'projectAliases.replaceIdentity'
  | 'toolResults.compactSession'
  | 'session.agentSwitchFallback'
  | 'session.agentSwitchWithBoundary'
  | 'context.rebuild'
  | 'goal.edit'
  | 'message.insert'
  | 'message.updateContent'
  | 'reviewStart.receipt'
  | 'message.leaseMutate'
  | 'message.rewindUserAfterClear'
  | 'message.purgeRewoundSchedulerPrompts'
  | 'message.deleteTarget'
  | 'message.delete'
  | 'messages.pruneCompanionHotWindow'
  | 'im.deleteBindings'
  | 'im.replaceBinding'
  | 'bots.createProfile'
  | 'bots.updateProfile'
  | 'bots.updateAttention'
  | 'bots.reconcileCanonicalLink'
  | 'bots.replaceCanonicalSession'
  | 'bots.restoreRotatedCanonicalSession'
  | 'bots.prepareRuntime'
  | 'bots.finishRuntime'
  | 'bots.pauseLifecycle'
  | 'bots.resumeLifecycle'
  | 'bots.archiveLifecycle'
  | 'bots.retireCloudCopy'
  | 'bots.deleteProfile'
  | 'bots.prepareProfileDeletion'
  | 'bots.reconcileLanePermission'
  | 'bots.persistSessionPermission'
  | 'bots.createGroupLane'
  | 'bots.createChannelLane'
  | 'bots.createThreadLane'
  | 'bots.archiveChannelLanes'
  | 'bots.pruneEmptyLegacyRoutineHistory'
  | 'botGroups.create'
  | 'botGroups.setMembers'
  | 'botGroups.delete'
  | 'botGroups.archiveLanes'
  | 'botGroups.appendMessage'
  | 'botGroups.createPlan'
  | 'botGroups.settleStep'
  | 'botGroups.removePlanStep'
  | 'im.rotateSession'
  | 'wechatActivateBindingEpoch'
  | 'wechatCommitPollBatch'
  | 'wechatExpirePendingTasks'
  | 'wechatLeaseNextTask'
  | 'wechatReleaseDispatch'
  | 'wechatMarkAccepted'
  | 'wechatSetWaitingDesktop'
  | 'wechatCommitPreDispatchFailure'
  | 'wechatCancelForCommand'
  | 'wechatCommitInterrupted'
  | 'wechatCommitTerminal'
  | 'wechatMarkOutboxDelivered'
  | 'wechatRecordOutboxFailure'
  | 'wechatStopAll'
  | 'wechatCloseBindingEpoch'
  | 'wechatPromoteTaskAttachments'
  | 'wechatRefreshOutboxContexts'
  | 'wechatUnbindCleanup'
  | 'skillUsage.applyMutation'
  | 'session.importShare';

export interface RewindCommitArgs {
  requireHistoryWriter?: true;
  requireLatestUser?: boolean;
  sessionId: string;
  targetCreatedAt: number;
  targetMessageId?: string;
  targetClientId?: string;
  targetMessageUuid?: string;
  preserveMessageUuid?: string;
  sdkSessionId?: string;
  nativeForkAnchorSessionMap?: Array<[string, string]>;
  expectedClearedAt?: number | null;
  nativeContextReset?: {
    markerId: string;
    markerClientId: string;
    markerContent: string;
  };
  now: number;
}

export interface SessionTreeRehydrateArgs {
  sessionId: string;
  now: number;
  contextTokens: number;
  contextWindow: number;
  messages: Array<{
    id: string;
    clientId: string;
    role: string;
    content: string;
    toolUseId?: string | null;
    agentMeta?: string | null;
    agentKind: string;
    createdAt: number;
  }>;
}

export interface ForkSessionArgs {
  sourceAnchorClientId?: string;
  sourceMessagesDigest?: string;
  sourceSessionId: string;
  sourceClearedAt?: number | null;
  targetCreatedAt: number;
  targetRowid?: number | null;
  newSession: {
    source?: string;
    id: string;
    title: string;
    workingDir: string | null;
    model: string;
    providerId: string | null;
    effort: string;
    permissionMode: string;
    status: string;
    sdkSessionId: string | null;
    totalTokenUsage: number;
    totalCostUsd: number;
    contextTokens: number;
    contextWindow: number;
    contextWindowRuntime?: number | null;
    fastMode: boolean | 'ultrafast' | number;
    clearedAt: number | null;
    pinnedAt: number | null;
    userSendAt: number | null;
    agentKind: string;
    workspaceKind: string;
    codexHistoryHasProductPrompt: boolean | null;
    parentSessionId: string | null;
    forkedAtMessageId: string | null;
    createdAt: number;
    updatedAt: number;
  };
  uuidMap: Array<[string, string]> | Record<string, string>;
  nativeForkAnchorSessionMap?: Array<[string, string]> | Record<string, string>;
  legacyTranscriptParentUuids?: string[];
  toolParentUuids?: string[];
  detachAgentSwitchSessions?: boolean;
  resetHandoffBoundaryClientId?: string | null;
  newMessageIds: Array<{ id: string; clientId: string }>;
  recoveryMarker?: {
    id: string;
    clientId: string;
    content: string;
    createdAt: number;
    sourceMessagesDigest: string;
  };
}

export interface EmbeddingMarkDoneArgs {
  rowids: number[];
}

export interface EmbeddingCommitArgs {
  items: Array<{
    rowid: number;
    vecTable: string;
    embedding: Float32Array;
  }>;
}

export interface EmbeddingRecordFailuresArgs {
  jobs: Array<{ rowid: number; attempts: number }>;
  errMsg: string;
  now: number;
  terminal?: boolean;
}

export interface EmbeddingEnqueueArgs {
  source: string;
  now: number;
  items: Array<{
    sourceId: string;
    chunkIndex?: number;
    modelId: string;
    vecTable: string;
  }>;
}

export interface OrcaRemoteWorkerProxySessionSeed {
  title: string;
  agentKind: string;
  model: string;
  effort: string | null;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  providerId?: string | null;
  agentDeviceId?: string | null;
  hiddenAt?: number | null;
}

export interface OrcaUpsertWorkerArgs {
  id: string;
  teamId: string;
  sessionId: string;
  status?: string;
  label?: string | null;
  worktreeBranch?: string | null;
  role?: string;
  focused?: boolean;
  idleSince?: number | null;
  remoteExecution?: {
    deviceId: string;
    remoteSessionId: string;
    proxySession?: OrcaRemoteWorkerProxySessionSeed;
  };
  now: number;
}

export interface OrcaReserveWorkerCreationArgs {
  reservationId: string;
  teamId: string;
  label: string;
  hardLimit: number;
  now: number;
  expiresAt: number;
}

export type OrcaReserveWorkerCreationResult =
  | { ok: true; occupiedSlotsBefore: number }
  | {
      ok: false;
      errorCode: 'DUPLICATE_LABEL' | 'WORKER_CREATION_IN_PROGRESS' | 'WORKER_LIMIT_HARD_EXCEEDED';
    };

export interface OrcaReleaseWorkerCreationReservationArgs {
  reservationId: string;
}

export interface OrcaRenewWorkerCreationReservationArgs {
  reservationId: string;
  now: number;
  expiresAt: number;
}

export interface OrcaSetWorkerFocusArgs {
  leadSessionId?: string;
  teamId: string;
  workerId: string;
  now: number;
}

export interface OrcaRemoveWorkerArgs {
  workerId: string;
  now: number;
}

export interface OrcaCancelStaleTeamsArgs {
  leadSessionId: string;
  keepTeamId: string;
  now: number;
}

export interface OrcaArchiveWorkersByTeamArgs {
  teamId: string;
  sessionIds: string[];
  now: number;
}

export interface OrcaReconcileInactiveTeamWorkersForLeadArgs {
  leadSessionId: string;
  sessionIds: string[];
  now: number;
}

export interface SessionsRenameTitleChange {
  sessionId: string;
  title: string;
  expectedCurrentTitle?: string;
  expectedUpdatedAt?: string;
}

export interface SessionsRenameTitlesArgs {
  changes: SessionsRenameTitleChange[];
}

export interface SessionsRenameTitleResult {
  sessionId: string;
  currentTitle: string | null;
  newTitle: string;
  workingDir: string | null;
  updatedAt: string;
}

export interface SessionsSetStatusArgs {
  projectGuard?: ProjectArchiveGuard;
  sessionIds: string[];
  status: 'active' | 'archived';
  closeSharedTasks?: boolean;
}

export interface SessionsSetTerminalStatusArgs {
  projectGuard?: ProjectArchiveGuard;
  sessionId: string;
  status: 'archived' | 'deleted';
  deleteTarget?: 'side-chat' | 'task';
  sideChatCloseParentId?: string;
  idleArchiveCutoff?: number;
  botGroupIdleCutoff?: number;
  archivedAt?: number | null;
  unusedOnly?: boolean;
}

export interface SessionsSetTerminalStatusResult extends Omit<SessionsSetStatusResultItem, 'status'> {
  status: 'archived' | 'deleted';
  deletedSideChats: Array<Omit<SessionsSetStatusResultItem, 'status'>>;
}

export interface SessionAgentSwitchFallbackArgs {
  sessionId: string;
  boundaryClientId: string;
  boundaryContent: string;
  updatedAt: number;
}

export interface SessionAgentSwitchWithBoundaryArgs {
  sessionId: string;
  row: { sql: string; params: unknown[] };
  boundary: { id: string; clientId: string; content: string; createdAt: number };
}

export interface ContextRebuildArgs {
  manualAcp?: { sdkSessionId: string | null };
  sessionId: string;
  markerId: string;
  markerClientId: string;
  markerContent: string;
  markerCreatedAt: number;
  updatedAt: number;
  expectedClearedAt?: number | null;
  expectedSdkSessionId?: string;
  replacementRoute?: {
    expectedSdkSessionId: string;
    model: string;
    providerId: string | null;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
  };
}

export interface MessagePublicationGuard {
  sdkSessionId: string | null;
  clearedAt: number | null;
}

export interface MessageInsertArgs {
  id: string;
  clientId: string;
  sessionId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind: string | null;
  createdAt: number;
  guarded: boolean;
  expectedClearBoundaryMs?: number | null;
  requireNoUserMessage?: boolean;
  publication?: 'stage' | 'publish' | 'discard' | 'rollback';
  publicationGuard?: MessagePublicationGuard;
}

export interface MessageUpdateContentArgs {
  sessionId: string;
  clientId: string;
  content: string;
}

export interface MessageLeaseMutateArgs {
  op: 'insert' | 'deleteByContent' | 'deleteById';
  sessionId: string;
  clientId: string;
  id?: string;
  content?: string;
  agentMeta?: string | null;
  createdAt?: number;
}

export interface MessageRewindUserAfterClearArgs {
  sessionId: string;
  clientId: string;
  rewoundAt: number;
  discard?: boolean;
}

export interface MessagePurgeRewoundSchedulerPromptsArgs {
  limit: number;
  cursor?: number;
}

export interface MessagePurgeRewoundSchedulerPromptsResult {
  deleted: number;
  sessionIds: string[];
  cursor: number | null;
}

export interface MessageDeleteArgs {
  requestedClientId?: string;
  sessionId: string;
  clientIds: string[];
  subagentTurnWindow?: {
    startedAtInclusive: number;
    startedAtExclusive?: number;
  };
  contextMarker: {
    id: string;
    clientId: string;
    content: string;
    createdAt: number;
  };
  updatedAt: number;
}

export interface MessageDeleteResult {
  messages: Array<{
    messageId: string;
    clientId: string;
  }>;
  subagentRunIds: string[];
}

export interface SessionsSetStatusResultItem {
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  workspaceKind: string | null;
  remoteHostId: string | null;
  source: string | null;
  archivedAt: number | null;
  status: 'active' | 'archived';
}

export interface RecentWorkdirsMergeWindowsIdentityArgs {
  path: string;
  lastUsedAt: number;
}

export interface RecentWorkdirsRemoveWindowsIdentityArgs {
  path: string;
}

export interface ProjectAliasesReplaceIdentityArgs {
  projectKey: string;
  comparisonKey: string;
  foldCase: boolean;
  alias: string | null;
  updatedAt: number;
}

export interface CompactSessionToolResultsArgs {
  sessionId: string;
  now: number;
  allowActive?: boolean;
  beforeCreatedAt?: number;
  afterCreatedAt?: number;
  afterRowid?: number;
  maxScanRows?: number;
  maxCompactRows?: number;
  minBytes?: number;
  skipMessageScan?: boolean;
  pruneSubagentTranscripts?: boolean;
  maxDeleteTranscriptRows?: number;
}

export interface CompactSessionToolResultsResult {
  compactedRows: number;
  originalBytes: number;
  deletedSubagentTranscriptRows?: number;
  hasMore?: boolean;
  nextAfterCreatedAt?: number;
  nextAfterRowid?: number;
}

export interface SessionImportShareSessionRow {
  id: string;
  title: string;
  workingDir: string | null;
  workspaceKind: string;
  worktreePath: string | null;
  model: string;
  effort: string;
  permissionMode: string;
  providerId: string | null;
  status: string;
  shareOriginId?: string;
  sdkSessionId: string | null;
  totalTokenUsage: number;
  totalCostUsd: number;
  contextTokens: number;
  contextWindow: number;
  fastMode: boolean | 'ultrafast';
  planModeEnabled: boolean;
  agentKind: string;
  orcaRole?: 'lead' | 'worker' | null;
  source: string;
  extraDirs: string;
  codexHistoryHasProductPrompt: boolean | null;
  clearedAt: number | null;
  userSendAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionImportShareMessageRow {
  id: string;
  clientId: string;
  role: string;
  content: string;
  toolUseId: string | null;
  agentMeta: string | null;
  agentKind?: string | null;
  createdAt: number;
  rewindAt: number | null;
}

export interface SessionImportShareArgs {
  taskImages?: import('../../worker/opHandlers/taskImageRefsCore.js').TaskImageRef[];
  session: SessionImportShareSessionRow;
  messages: SessionImportShareMessageRow[];
  replaceSessions?: Array<{ id: string; status: 'active' | 'archived' }>;
  orca?: {
    team: {
      id: string;
      leadSessionId: string;
      status: string;
      completedAt: number | null;
      createdAt: number;
      updatedAt: number;
    };
    workers: Array<{
      record: {
        id: string;
        teamId: string;
        sessionId: string;
        status: string;
        label: string | null;
        role: string;
        focused: boolean;
        createdAt: number;
        updatedAt: number;
      };
      session: SessionImportShareSessionRow;
      messages: SessionImportShareMessageRow[];
    }>;
  };
}

export interface ImReplaceBindingArgs {
  channel: string;
  botContextId: string;
  userId: string;
  scopeKey: string;
  targetSessionId: string;
  attachedAt: number;
  attachedViaCardMessageId: string | null;
}

export interface ImDeleteBindingsArgs {
  identities: Array<{
    channel: string;
    botContextId: string;
    userId: string;
    scopeKey: string;
  }>;
}

export interface BotsCreateProfileArgs {
  id: string;
  inactiveCindyIds?: string[];
  displayName: string;
  description: string;
  avatar: string;
  avatarColor: string;
  identitySource: string;
  capabilitiesJson: string;
  eventSubscription?: {
    id: string;
    name: string;
    status: 'active' | 'paused';
    ruleJson: string;
  };
  now: number;
}

export interface BotsUpdateProfileArgs {
  id: string;
  inactiveCindyIds?: string[];
  clearScheduledModelBaseline?: boolean;
  canonicalPermissionMode?: 'ask' | 'auto' | 'bypassPermissions';
  displayName?: string;
  description?: string;
  avatar?: string;
  avatarColor?: string;
  status?: string;
  hiddenAt?: number | null;
  pinnedAt?: number | null;
  identitySource: string;
  capabilitiesJson: string;
  profileContentChanged: boolean;
  expectedCurrentVersion: number;
  expectedAvatar?: string;
  preserveUpdatedAt?: boolean;
  botAvatarRef?: { id: string; hash: string; createdAt: number };
  clearBotAvatarRefs?: boolean;
  now: number;
}

export interface BotsUpdateAttentionArgs {
  botId: string;
  reason: string | null;
  observedAt: number;
}

export interface BotsReplaceCanonicalSessionArgs {
  botId: string;
  expectedCanonicalSessionId: string | null;
  compatibilityMissingCanonicalSessionId?: string | null;
  expectedProfileVersion: number;
  session: {
    id: string;
    title: string;
    workingDir: string | null;
    projectDir?: string | null;
    workspaceKind: string;
    model: string;
    effort: string;
    permissionMode: string;
    agentKind: string;
    remoteHostId: string | null;
    providerId: string | null;
    agentDeviceId?: string | null;
    parentSessionId?: string | null;
    extraDirs: string;
    fastMode?: boolean | 'ultrafast';
    source: string;
    createdAt: number;
    updatedAt: number;
  };
  now: number;
}

export interface BotsReconcileCanonicalLinkArgs {
  botId: string;
  now: number;
}

export interface BotsReconcileCanonicalLinkResult {
  status:
    | 'unchanged'
    | 'repaired-mirror'
    | 'migrated'
    | 'missing-pointer'
    | 'missing-session'
    | 'conflict';
  canonicalSessionId: string | null;
}

export interface BotsReplaceCanonicalSessionResult {
  created: boolean;
  canonicalSessionId: string | null;
  archivedCanonicalSessionId: string | null;
}

export interface CanonicalScheduleOrigin {
  scheduleId: string;
  previousSessionId: string;
  digest: string;
  clientId: string | null;
}

export interface BotsRestoreRotatedCanonicalSessionArgs {
  scheduleOrigins?: CanonicalScheduleOrigin[];
  botId: string;
  currentCanonicalSessionId: string;
  targetCanonicalSessionId: string;
  transientSessionIds: string[];
  handoffMarker?: {
    id: string;
    clientId: string;
    content: string;
    expectedClearedAt?: number | null;
  } | null;
  now: number;
}

export type BotsRestoreRotatedCanonicalSessionPatch = {
  title?: string;
  workingDir?: string | null;
  projectDir?: string | null;
  workspaceKind?: 'project' | 'dialogue';
  model?: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  permissionMode?: string;
  planModeEnabled?: boolean;
  agentKind?: string;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  extraDirs?: string[];
  writableDirs?: string[];
  notificationsMuted?: boolean;
  pinnedAt?: string | null;
  summary?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  usedProjectContext?: boolean;
  inboxHandledAt?: string | null;
  hiddenAt?: string | null;
  archivedAt?: string | null;
  clearedAt?: string | null;
  userSendAt?: string | null;
  lastActivityAt?: string | null;
  lastTurnEndedAt?: number | null;
  activeTurnStartedAt?: number | null;
  contextWindow?: number;
  preview?: string | null;
};

export interface BotsRestoreRotatedCanonicalSessionResult {
  restored: boolean;
  canonicalSessionId: string | null;
  restoredMessageCount: number;
  updatedAt?: number;
  clearedAt?: number | null;
  restoredPatch?: BotsRestoreRotatedCanonicalSessionPatch;
  restoredRuntimeInputs?: {
    scheduledModelBaseline?: string | null;
    pendingModelChoice?: string | null;
  };
  retargetedScheduleIds?: string[];
  retargetedImBindings?: number;
  retargetedDelegations?: number;
}

export interface BotsPrepareRuntimeArgs {
  snapshot: {
    id: string;
    botId: string;
    sessionId: string;
    profileVersion: number;
    agentKind: string;
    workingDir: string;
    memoryScopeKey: string | null;
    configuredJson: string;
    resolvedJson: string;
    preparedAt: number;
  };
  eventId: string;
  eventPayloadJson: string;
}

export interface BotsFinishRuntimeArgs {
  snapshotId: string;
  botId: string;
  sessionId: string;
  status: 'applied' | 'degraded' | 'failed';
  finishedAt: number;
  failureJson: string | null;
  eventId: string;
  eventType: 'runtime-applied' | 'runtime-failed';
  eventPayloadJson: string;
}

export interface BotGroupsCreateLaneArgs {
  botId: string;
  groupId: string;
  routeKey: string;
  session: BotsReplaceCanonicalSessionArgs['session'];
  replaceSessionId?: string;
}

export interface BotGroupsCreateLaneResult {
  sessionId: string;
  created: boolean;
  replacedSessionId?: string;
  permissionRepairCanonicalSessionId?: string;
}

export interface BotsCreateChannelLaneArgs {
  botId: string;
  routeKey: string;
  session: BotsReplaceCanonicalSessionArgs['session'];
}

export interface BotsCreateThreadLaneArgs {
  botId: string;
  routeKey: string;
  rootSessionId: string;
  rootClientId: string;
  caller?: { sessionId: string; clearedAt: number | null };
  anchor?: { id: string; summary: string };
  session: BotsReplaceCanonicalSessionArgs['session'];
}

export interface BotsArchiveChannelLanesArgs {
  botId?: string;
  routeKey: string | null;
  routeKeyPrefix: string | null;
  exceptBotId: string | null;
  now: number;
}

export interface BotGroupsCreateArgs {
  groupId: string;
  name: string;
  botIds: string[];
  now: number;
}

export interface BotGroupsSetMembersArgs {
  groupId: string;
  botIds: string[];
  routeKey: string;
  planRouteKeyPrefix?: string;
  now: number;
}

export interface BotGroupsSetMembersResult {
  archivedSessionIds: string[];
}

export interface BotGroupsDeleteArgs {
  groupId: string;
  routeKey: string;
  planRouteKeyPrefix?: string;
  now: number;
}

export interface BotGroupsArchiveLanesArgs {
  routeKey: string;
  routeKeyPrefix?: string | null;
  botIds: string[] | null;
  now: number;
}

export interface BotGroupsAppendMessageArgs {
  message: BotGroupsMessageRow;
}

export interface BotGroupsMessageRow {
  id: string;
  groupId: string;
  kind: 'message' | 'round-end' | 'notice' | 'plan' | 'plan-end';
  authorKind: 'user' | 'bot' | 'system';
  authorBotId: string | null;
  authorName: string;
  content: string;
  mentionsJson: string;
  noticeCode: string | null;
  clientId: string | null;
  planId?: string | null;
  filesJson?: string;
  attachmentsJson?: string;
  createdAt: number;
}

export interface BotGroupsCreatePlanArgs {
  plan: {
    id: string;
    groupId: string;
    requestText: string;
    attachmentsJson?: string;
    organizerBotId: string;
    organizerName: string;
  };
  steps: Array<{ botId: string; botName: string; task: string }>;
  message: BotGroupsMessageRow;
  now: number;
}

export interface BotGroupsCreatePlanResult {
  messageId: string;
  sequence: number;
  supersededPlanIds: string[];
}

export interface BotGroupsSettleStepArgs {
  planId: string;
  position: number;
  expectedPlanStatus: 'running';
  stepStatus: 'done' | 'failed';
  planStatus: 'waiting' | 'done';
  message: BotGroupsMessageRow | null;
  endMessage: BotGroupsMessageRow | null;
  now: number;
}

export interface BotGroupsSettleStepResult {
  settled: boolean;
}

export interface BotGroupsRemovePlanStepArgs {
  planId: string;
  position: number;
  now: number;
}

export interface BotGroupsAppendMessageResult {
  id: string;
  sequence: number;
  created: boolean;
}

export interface BotsLifecycleTransitionArgs {
  botId: string;
  canonicalSessionId: string | null;
  expectedProfileStatus: string;
  at: number;
  eventId: string;
}
export interface BotsArchiveLifecycleArgs extends BotsLifecycleTransitionArgs {
  expectedProfileStatus: string;
  worktreeDisposition: string;
}
export interface BotsDeleteProfileArgs {
  botId: string;
  sessionIds: string[];
  keepTaskHistory: boolean;
  at: number;
  projectSessionIds?: string[];
  preserveProjectSessions?: boolean;
  oldProjectDir?: string;
  retainedProjectDir?: string;
}
export interface ImRotateSessionArgs {
  previousSessionId: string | null;
  detachBinding: {
    channel: string;
    botContextId: string;
    userId: string;
    scopeKey: string;
    targetSessionId: string;
  } | null;
  session: {
    id: string;
    title: string;
    workingDir: string;
    workspaceKind: 'project' | 'dialogue';
    model: string;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    agentKind: string;
    source: string;
    providerId: string | null;
    agentDeviceId?: string | null;
    imDefaultRoute?: string | null;
    imBotContextId?: string | null;
    imUserId?: string | null;
    feishuBotAppId?: string | null;
    feishuOpenId?: string | null;
  };
  now: number;
}

export interface ImRotateSessionResult {
  previousStatus: 'active' | 'archived' | 'deleted' | null;
}

export type WechatInboxStatus =
  | 'pending'
  | 'dispatching'
  | 'accepted_running'
  | 'waiting_desktop'
  | 'delivery_pending'
  | 'completed'
  | 'interrupted'
  | 'cancelled'
  | 'expired'
  | 'failed_terminal'
  | 'rejected_overload';

export type WechatOutboxKind = 'final' | 'error' | 'interrupted' | 'overload';

export interface WechatEncryptedContext {
  nonce: string;
  ciphertext: string;
  tag: string;
}

export interface WechatActivateBindingEpochArgs {
  bindingEpoch: string;
  expectedActiveEpoch: string | null;
  initialCursor: string;
  now: number;
}

export interface WechatActivateBindingEpochResult {
  activated: boolean;
  previousActiveEpoch: string | null;
  activeBindingEpoch: string | null;
}

export interface WechatPollInboxInput {
  id: string;
  platformMessageId: string;
  platformSeq: number;
  peerId: string;
  receivedAt: number;
  platformCreatedAt: number;
  expiresAt: number;
  sessionId: string;
  conversationEpoch: number;
  payloadJson: string;
  context: WechatEncryptedContext;
  overloadReply?: {
    outboxId: string;
    clientId: string;
    text: string;
  };
}

export interface WechatPollMediaBlobInput {
  hash: string;
  ext: string;
  mimeType: string;
  bytes: number;
  isCache: boolean;
  createdAt: number;
  lastAccessAt: number;
}

export interface WechatPollMediaRefInput {
  id: string;
  hash: string;
  taskId: string;
  label: string | null;
  createdAt: number;
}

export interface WechatPollFileAttachmentInput {
  id: string;
  taskId: string;
  sessionId: string;
  absPath: string;
  originalName: string;
  mimeType: string;
  bytes: number;
  createdAt: number;
}

export interface WechatCommitPollBatchArgs {
  expiryNotice?: string;
  bindingEpoch: string;
  expectedCursor: string;
  nextCursor: string;
  now: number;
  messages: WechatPollInboxInput[];
  mediaBlobs: WechatPollMediaBlobInput[];
  mediaRefs: WechatPollMediaRefInput[];
  fileAttachments: WechatPollFileAttachmentInput[];
  maxQueuedTasks?: number;
}

export type WechatCommitPollBatchResult =
  | {
      committed: true;
      insertedTaskIds: string[];
      duplicateTaskIds: string[];
      rejectedTaskIds: string[];
      history?: WechatExpiryHistoryRow[];
    }
  | {
      committed: false;
      reason: 'stale-epoch' | 'stale-cursor';
      activeBindingEpoch: string | null;
      currentCursor: string | null;
    };

export interface WechatLeaseNextTaskArgs {
  bindingEpoch: string;
  now: number;
  leaseUntil: number;
}

export interface WechatLeasedTask {
  id: string;
  bindingEpoch: string;
  peerId: string;
  sessionId: string;
  conversationEpoch: number;
  payloadJson: string;
  context: WechatEncryptedContext;
  attempts: number;
  receivedAt: number;
  expiresAt: number;
}

export interface WechatMarkAcceptedArgs {
  bindingEpoch: string;
  taskId: string;
}

export interface WechatReleaseDispatchArgs {
  bindingEpoch: string;
  taskId: string;
}

export interface WechatSetWaitingDesktopArgs {
  bindingEpoch: string;
  taskId: string;
  waiting: boolean;
}

export interface WechatOutboxChunkInput {
  id: string;
  clientId: string;
  kind: WechatOutboxKind;
  chunkIndex: number;
  text: string;
  mediaJson?: string;
}

export interface WechatCommitInterruptedArgs {
  bindingEpoch: string;
  taskId: string;
  now: number;
  errorCode: string;
  outbox?: WechatOutboxChunkInput[];
  context?: WechatEncryptedContext;
}

export interface WechatCommitPreDispatchFailureArgs {
  bindingEpoch: string;
  taskId: string;
  now: number;
  errorCode: string;
  outbox: WechatOutboxChunkInput[];
}

export interface WechatCancelForCommandArgs {
  bindingEpoch: string;
  commandTaskId: string;
  peerId?: string;
  now: number;
}

export interface WechatCancelForCommandResult {
  cancelled: number;
  interrupted: number;
}

export interface WechatCommitTerminalArgs {
  bindingEpoch: string;
  taskId: string;
  now: number;
  outbox: WechatOutboxChunkInput[];
}

export interface WechatCommitTerminalResult {
  committed: boolean;
  alreadyCommitted: boolean;
}

export interface WechatMarkOutboxDeliveredArgs {
  bindingEpoch: string;
  outboxId: string;
  deliveredAt: number;
}

export interface WechatMarkOutboxDeliveredResult {
  changed: boolean;
  taskId: string | null;
  taskCompleted: boolean;
}

export interface WechatRecordOutboxFailureArgs {
  bindingEpoch: string;
  outboxId: string;
  nextRetryAt: number;
  terminal: boolean;
  errorCode: string;
  now?: number;
  fromPending?: boolean;
  terminalIfBlocking?: { now: number; contextNonce?: string };
}

export interface WechatRecordOutboxFailureResult {
  changed: boolean;
  taskId: string | null;
  taskFailed: boolean;
  retryWithFreshContext?: boolean;
}

export interface WechatStopAllArgs {
  expiryNotice: string;
  bindingEpoch: string;
  now: number;
  errorCode: string;
  cancelPending?: boolean;
}

export interface WechatExpiryHistoryRow {
  id: string;
  sessionId: string;
  text: string;
  createdAt: number;
  rowid: number;
}

export interface WechatExpiryScanResult {
  nextExpiryAt: number | null;
  history: WechatExpiryHistoryRow[];
}

export interface WechatStopAllResult {
  history: WechatExpiryHistoryRow[];
  requeued: number;
  cancelled: number;
  interrupted: number;
  expired: number;
  repaired: number;
}

export interface WechatCloseBindingEpochArgs {
  bindingEpoch: string;
  now: number;
}

export interface WechatCloseBindingEpochResult {
  closed: boolean;
}

export interface WechatPromoteTaskAttachmentsArgs {
  bindingEpoch: string;
  taskId: string;
  sessionId: string;
  now: number;
}

export interface WechatPromoteTaskAttachmentsResult {
  eligible: boolean;
  promotedMediaRefs: number;
  promotedFiles: number;
}

export const WECHAT_CONTEXT_BATCH_SIZE = 100;
export const WECHAT_REFRESHABLE_OUTBOX_STATUSES_SQL = "('pending', 'sending')";
export const WECHAT_OUTBOX_ATTEMPT_LIMIT = 8;
export const WECHAT_OUTBOX_AGE_LIMIT_MS = 60 * 60_000;

export interface WechatRefreshOutboxContextsArgs {
  bindingEpoch: string;
  peerId: string;
  now: number;
  contexts: Array<{
    taskId: string;
    context: WechatEncryptedContext;
  }>;
}

export interface WechatRefreshOutboxContextsResult {
  refreshedTasks: number;
  outboxWoken: number;
}

export interface WechatUnbindCleanupArgs {
  bindingEpoch: string;
}

export interface WechatUnbindCleanupResult {
  deletedTasks: number;
  deletedMediaRefs: number;
  filePaths: string[];
}

export type SkillUsageApplyMutationArgs =
  | {
      kind: 'persist';
      source: {
        rawFilePath: string;
        analyzerVersion: string;
        agentKind: string;
        sessionId: string;
        sdkSessionId: string;
        mtimeMs: number;
        sizeBytes: number;
        scannedAt: number;
      };
      exposures: Array<{
        id: string;
        rawFilePath: string;
        rawLineNo: number;
        sessionId: string;
        sdkSessionId: string;
        agentKind: string;
        skillName: string;
        skillPath: string | null;
        skillDocumentHash: string | null;
        exposureContentHash: string;
        documentHashSource: string;
        source: string;
        toolUseId: string | null;
        seenAt: number;
        toolCallCount: number;
        repeatedToolCallCount: number;
        toolErrorCount: number;
        commandCallCount: number;
        commandFailureCount: number;
      }>;
    }
  | { kind: 'deleteBefore'; analyzerVersion: string; recentSince: number }
  | { kind: 'promote'; analyzerVersion: string };

export interface MediaSpendArgs {
  approximate?: boolean;
  providerName?: string;
  day: string;
  model: string;
  amount: number;
  currency: 'USD' | 'CNY';
  sessionId?: string;
  userClientId?: string;
  now: number;
}

export type DbTxArgsByName = {
  'pluginTasks.createPage': import('../../worker/opHandlers/pluginPageRegistration.js').PluginPageRegistration;
  'pluginTasks.updatePage': import('../../worker/opHandlers/pluginPageRegistration.js').PluginPageUpdate;
  'mcpApps.viewState.save': { binding: import('../../worker/opHandlers/mcpAppViewState.js').ViewStateBinding; json: string | null; bytes: number };
  'usage.recordMediaSpend': MediaSpendArgs;
  'usage.writeVideoSettlement': import('../../worker/opHandlers/videoSettlementTx.js').VideoSettlementWriteArgs;
  'usage.recordModelUsage': import('../../worker/opHandlers/modelUsageTx.js').ModelUsageWrite;
  'usage.recordPiUsage': import('../../worker/opHandlers/piUsageTx.js').PiUsageWrite[];
  'authorization.readProjection': { sessionId: string; leadId: string };
  'rewind.commit': RewindCommitArgs;
  'session.treeRehydrate': SessionTreeRehydrateArgs;
  'fork.session': ForkSessionArgs;
  'embedding.markDone': EmbeddingMarkDoneArgs;
  'embedding.commit': EmbeddingCommitArgs;
  'embedding.recordFailures': EmbeddingRecordFailuresArgs;
  'embedding.enqueue': EmbeddingEnqueueArgs;
  'orca.reserveWorkerCreation': OrcaReserveWorkerCreationArgs;
  'orca.renewWorkerCreationReservation': OrcaRenewWorkerCreationReservationArgs;
  'orca.releaseWorkerCreationReservation': OrcaReleaseWorkerCreationReservationArgs;
  'orca.upsertWorker': OrcaUpsertWorkerArgs;
  'orca.updateWorkerIdentity': import('../../worker/opHandlers/orcaMemberTx.js').OrcaIdentityWrite;
  'orca.markMemberRole': { sessionId: string; role: 'lead' | 'worker' };
  'orca.promoteSideChatLead': { sessionId: string; teamId: string; workerId: string };
  'orca.setWorkerFocus': OrcaSetWorkerFocusArgs;
  'orca.removeWorker': OrcaRemoveWorkerArgs;
  'orca.cancelStaleTeams': OrcaCancelStaleTeamsArgs;
  'orca.archiveWorkersByTeam': OrcaArchiveWorkersByTeamArgs;
  'orca.reconcileInactiveTeamWorkersForLead': OrcaReconcileInactiveTeamWorkersForLeadArgs;
  'sessions.renameTitles': SessionsRenameTitlesArgs;
  'sessions.setStatus': SessionsSetStatusArgs;
  'sessions.setTerminalStatus': SessionsSetTerminalStatusArgs;
  'recentWorkdirs.mergeWindowsIdentity': RecentWorkdirsMergeWindowsIdentityArgs;
  'recentWorkdirs.removeWindowsIdentity': RecentWorkdirsRemoveWindowsIdentityArgs;
  'pluginUsage.execute': PluginUsageTransaction;
  'sessionImport.execute': SessionImportTransactionArgs;
  'chatCache.execute': ChatCacheTransaction;
  'taskTags.execute': TaskTagRequest & { newId?: string; toolCaller?: { sessionId?: string } };
  'projectAliases.replaceIdentity': ProjectAliasesReplaceIdentityArgs;
  'toolResults.compactSession': CompactSessionToolResultsArgs;
  'session.agentSwitchFallback': SessionAgentSwitchFallbackArgs;
  'session.agentSwitchWithBoundary': SessionAgentSwitchWithBoundaryArgs;
  'context.rebuild': ContextRebuildArgs;
  'goal.edit': import('../../worker/opHandlers/goalEditTx.js').GoalEditArgs;
  'message.insert': MessageInsertArgs;
  'message.updateContent': MessageUpdateContentArgs;
  'reviewStart.receipt': ReviewStartTransaction;
  'message.leaseMutate': MessageLeaseMutateArgs;
  'message.rewindUserAfterClear': MessageRewindUserAfterClearArgs;
  'message.purgeRewoundSchedulerPrompts': MessagePurgeRewoundSchedulerPromptsArgs;
  'message.deleteTarget': { sessionId: string; clientId: string };
  'message.delete': MessageDeleteArgs;
  'messages.pruneCompanionHotWindow': PruneCompanionHotWindowArgs;
  'im.deleteBindings': ImDeleteBindingsArgs;
  'im.replaceBinding': ImReplaceBindingArgs;
  'bots.createProfile': BotsCreateProfileArgs;
  'bots.updateProfile': BotsUpdateProfileArgs;
  'bots.updateAttention': BotsUpdateAttentionArgs;
  'bots.reconcileCanonicalLink': BotsReconcileCanonicalLinkArgs;
  'bots.replaceCanonicalSession': BotsReplaceCanonicalSessionArgs;
  'bots.restoreRotatedCanonicalSession': BotsRestoreRotatedCanonicalSessionArgs;
  'bots.prepareRuntime': BotsPrepareRuntimeArgs;
  'bots.finishRuntime': BotsFinishRuntimeArgs;
  'bots.pauseLifecycle': BotsLifecycleTransitionArgs;
  'bots.resumeLifecycle': BotsLifecycleTransitionArgs;
  'bots.archiveLifecycle': BotsArchiveLifecycleArgs;
  'bots.retireCloudCopy': { botId: string; at: number };
  'bots.deleteProfile': BotsDeleteProfileArgs;
  'bots.prepareProfileDeletion': { botId: string };
  'bots.reconcileLanePermission': { sessionId: string };
  'bots.persistSessionPermission': {
    sessionId: string;
    mode: string;
    expected?: import('../../../../shared/batchPermission.js').BatchPermissionExpectation;
  };
  'bots.createGroupLane': BotGroupsCreateLaneArgs;
  'bots.createChannelLane': BotsCreateChannelLaneArgs;
  'bots.createThreadLane': BotsCreateThreadLaneArgs;
  'bots.archiveChannelLanes': BotsArchiveChannelLanesArgs;
  'bots.pruneEmptyLegacyRoutineHistory': { neverDispatchedSessionIds: string[] };
  'botGroups.create': BotGroupsCreateArgs;
  'botGroups.setMembers': BotGroupsSetMembersArgs;
  'botGroups.delete': BotGroupsDeleteArgs;
  'botGroups.archiveLanes': BotGroupsArchiveLanesArgs;
  'botGroups.appendMessage': BotGroupsAppendMessageArgs;
  'botGroups.createPlan': BotGroupsCreatePlanArgs;
  'botGroups.settleStep': BotGroupsSettleStepArgs;
  'botGroups.removePlanStep': BotGroupsRemovePlanStepArgs;
  'im.rotateSession': ImRotateSessionArgs;
  wechatActivateBindingEpoch: WechatActivateBindingEpochArgs;
  wechatCommitPollBatch: WechatCommitPollBatchArgs;
  wechatExpirePendingTasks: { bindingEpoch: string; now: number; expiryNotice: string };
  wechatLeaseNextTask: WechatLeaseNextTaskArgs;
  wechatReleaseDispatch: WechatReleaseDispatchArgs;
  wechatMarkAccepted: WechatMarkAcceptedArgs;
  wechatSetWaitingDesktop: WechatSetWaitingDesktopArgs;
  wechatCommitPreDispatchFailure: WechatCommitPreDispatchFailureArgs;
  wechatCancelForCommand: WechatCancelForCommandArgs;
  wechatCommitInterrupted: WechatCommitInterruptedArgs;
  wechatCommitTerminal: WechatCommitTerminalArgs;
  wechatMarkOutboxDelivered: WechatMarkOutboxDeliveredArgs;
  wechatRecordOutboxFailure: WechatRecordOutboxFailureArgs;
  wechatStopAll: WechatStopAllArgs;
  wechatCloseBindingEpoch: WechatCloseBindingEpochArgs;
  wechatPromoteTaskAttachments: WechatPromoteTaskAttachmentsArgs;
  wechatRefreshOutboxContexts: WechatRefreshOutboxContextsArgs;
  wechatUnbindCleanup: WechatUnbindCleanupArgs;
  'skillUsage.applyMutation': SkillUsageApplyMutationArgs;
  'session.importShare': SessionImportShareArgs;
};

export type BotProfileDeletionSessionState = {
  id: string;
  status: 'archived' | 'deleted';
  source: string;
};

export type BotsDeleteProfileResult = {
  sessionIds: string[];
  status: 'archived' | 'deleted';
  sessionStates: BotProfileDeletionSessionState[];
};

export type DbTxResultByName = {
  'usage.writeVideoSettlement': import('../../worker/opHandlers/videoSettlementTx.js').VideoSettlementWriteResult;
  'pluginTasks.createPage': void;
  'pluginTasks.updatePage': ReturnType<typeof import('../../worker/opHandlers/pluginPageRegistration.js').updatePluginPage>;
  'mcpApps.viewState.save': void;
  'usage.recordModelUsage': void;
  'usage.recordPiUsage': { changed: boolean };
  'usage.recordMediaSpend': {
    legacyUsd: number;
    usdApproximate: number;
    amount: number;
    currency: 'USD' | 'CNY';
    approximate: number;
  } | null;
  'authorization.readProjection': import('../../autoReviewProjection.js').StoredAutoReviewProjection;
  'rewind.commit': string[];
  'session.treeRehydrate': { messageCount: number; hiddenClientIds: string[] };
  'fork.session': { messageCount: number };
  'embedding.markDone': undefined;
  'embedding.commit': undefined;
  'embedding.recordFailures': { failCount: number };
  'embedding.enqueue': { inserted: number; skipped: number };
  'orca.reserveWorkerCreation': OrcaReserveWorkerCreationResult;
  'orca.renewWorkerCreationReservation': boolean;
  'orca.releaseWorkerCreationReservation': undefined;
  'orca.upsertWorker': undefined;
  'orca.updateWorkerIdentity': ReturnType<typeof import('../../worker/opHandlers/orcaMemberTx.js').updateOrcaIdentity>;
  'orca.markMemberRole': { changed: boolean; lead: string };
  'orca.promoteSideChatLead': { parentSessionId: string | null } | undefined;
  'orca.setWorkerFocus': undefined;
  'orca.removeWorker': string | null;
  'orca.cancelStaleTeams': undefined;
  'orca.archiveWorkersByTeam': string[];
  'orca.reconcileInactiveTeamWorkersForLead': string[];
  'sessions.renameTitles': SessionsRenameTitleResult[];
  'sessions.setStatus': SessionsSetStatusResultItem[];
  'sessions.setTerminalStatus': SessionsSetTerminalStatusResult;
  'recentWorkdirs.mergeWindowsIdentity': undefined;
  'recentWorkdirs.removeWindowsIdentity': { changes: number };
  'pluginUsage.execute': PluginUsageHandle | null;
  'sessionImport.execute': SessionImportTransactionResult;
  'chatCache.execute': ChatCacheResult;
  'taskTags.execute': TaskTagResult;
  'projectAliases.replaceIdentity': {
    projectKey: string;
    alias: string;
    updatedAt: number;
  } | null;
  'toolResults.compactSession': CompactSessionToolResultsResult;
  'session.agentSwitchFallback': undefined;
  'session.agentSwitchWithBoundary': undefined;
  'context.rebuild': { updatedAt: number; reused?: true } | undefined;
  'goal.edit': import('../../../goal-host/goalEditCore.js').CommittedGoalEdit;
  'message.insert': { changes: number };
  'message.updateContent': { changes: number };
  'reviewStart.receipt': ReviewStartReceipt | null;
  'message.leaseMutate': { changes: number };
  'message.rewindUserAfterClear': { changes: number };
  'message.purgeRewoundSchedulerPrompts': MessagePurgeRewoundSchedulerPromptsResult;
  'message.deleteTarget': { role: 'user' | 'assistant'; deletedClientIds: string[] } | null;
  'message.delete': MessageDeleteResult;
  'messages.pruneCompanionHotWindow': PruneCompanionHotWindowResult;
  'im.deleteBindings': undefined;
  'im.replaceBinding': undefined;
  'bots.createProfile': undefined;
  'bots.updateProfile': { currentVersion: number };
  'bots.updateAttention': { changed: boolean };
  'bots.reconcileCanonicalLink': BotsReconcileCanonicalLinkResult;
  'bots.replaceCanonicalSession': BotsReplaceCanonicalSessionResult;
  'bots.restoreRotatedCanonicalSession': BotsRestoreRotatedCanonicalSessionResult;
  'bots.prepareRuntime': undefined;
  'bots.finishRuntime': boolean;
  'bots.pauseLifecycle': undefined;
  'bots.resumeLifecycle': undefined;
  'bots.archiveLifecycle': { sessions: number };
  'bots.retireCloudCopy': { changed: boolean };
  'bots.deleteProfile': BotsDeleteProfileResult;
  'bots.prepareProfileDeletion': undefined;
  'bots.reconcileLanePermission': { mode: string | null; changed: boolean; canonicalSessionId?: string };
  'bots.persistSessionPermission': { updated: boolean };
  'bots.createGroupLane': BotGroupsCreateLaneResult;
  'bots.createChannelLane': BotGroupsCreateLaneResult;
  'bots.createThreadLane': BotGroupsCreateLaneResult & { anchorCreated?: boolean };
  'bots.archiveChannelLanes': { archivedSessionIds: string[] };
  'bots.pruneEmptyLegacyRoutineHistory': { removed: number; botIds: string[] };
  'botGroups.create': undefined;
  'botGroups.setMembers': BotGroupsSetMembersResult;
  'botGroups.delete': { archivedSessionIds: string[] };
  'botGroups.archiveLanes': { archivedSessionIds: string[] };
  'botGroups.appendMessage': BotGroupsAppendMessageResult;
  'botGroups.createPlan': BotGroupsCreatePlanResult;
  'botGroups.settleStep': BotGroupsSettleStepResult;
  'botGroups.removePlanStep': { removed: boolean };
  'im.rotateSession': ImRotateSessionResult;
  wechatActivateBindingEpoch: WechatActivateBindingEpochResult;
  wechatCommitPollBatch: WechatCommitPollBatchResult;
  wechatExpirePendingTasks: WechatExpiryScanResult;
  wechatLeaseNextTask: WechatLeasedTask | null;
  wechatReleaseDispatch: boolean;
  wechatMarkAccepted: boolean;
  wechatSetWaitingDesktop: boolean;
  wechatCommitPreDispatchFailure: boolean;
  wechatCancelForCommand: WechatCancelForCommandResult;
  wechatCommitInterrupted: boolean;
  wechatCommitTerminal: WechatCommitTerminalResult;
  wechatMarkOutboxDelivered: WechatMarkOutboxDeliveredResult;
  wechatRecordOutboxFailure: WechatRecordOutboxFailureResult;
  wechatStopAll: WechatStopAllResult;
  wechatCloseBindingEpoch: WechatCloseBindingEpochResult;
  wechatPromoteTaskAttachments: WechatPromoteTaskAttachmentsResult;
  wechatRefreshOutboxContexts: WechatRefreshOutboxContextsResult;
  wechatUnbindCleanup: WechatUnbindCleanupResult;
  'skillUsage.applyMutation': undefined;
  'session.importShare': { messageCount: number };
};

export type SessionImportTransactionArgs =
  | {
      action: 'begin';
      now: number;
      session: {
        id: string;
        title: string;
        workingDir: string | null;
        workspaceKind: 'project' | 'dialogue';
        model: string;
        providerId: string | null;
        effort: string;
        permissionMode: string;
        status: 'active' | 'archived';
        tokensUsed: number;
        userSendAt: number;
        agentKind: 'cc' | 'codex' | 'pi' | 'acp';
        createdAt: number;
        updatedAt: number;
      };
      record: {
        source: string;
        sourceSessionId: string;
        fingerprint: string | null;
        version: string | null;
        mode: 'native' | 'handoff';
        originalCwd: string | null;
        requestId: string | null;
      };
    }
  | {
      action: 'messages';
      sessionId: string;
      clientIdPrefix: string;
      idPrefix: string;
      rows: Array<{
        key: string;
        role: string;
        content: string;
        toolUseId: string | null;
        agentMeta: string | null;
        agentKind: string | null;
        createdAt: number;
      }>;
    }
  | {
      action: 'commit';
      sessionId: string;
      now: number;
      status: 'ready' | 'action' | 'failed';
      mode?: 'native' | 'handoff';
      issue: string | null;
      unhide: boolean;
      sessionPatch?: { sdkSessionId?: string | null; workingDir?: string };
      marker?: { id: string; clientId: string; content: string; createdAt: number };
    }
  | { action: 'adopt'; sessionId: string; source: string; sourceSessionId: string; now: number }
  | { action: 'abort'; sessionId: string; requestId?: string };

export type SessionImportTransactionResult =
  | { created: boolean }
  | { changed: number }
  | { ok: true }
  | { removed: number }
  | { adopted: boolean };
