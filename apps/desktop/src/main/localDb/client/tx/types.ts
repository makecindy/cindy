import type { ProjectArchiveGuard } from '../../projectArchiveGuard.js';
import type { PluginUsageTransaction, PluginUsageHandle } from '../../../../shared/pluginUsage.js';
import type { TaskTagRequest, TaskTagResult } from '@cindy/maker-shared';
import type { ChatCacheTransaction, ChatCacheResult } from '../../worker/opHandlers/chatCacheTx.js';

export type DbTxName =
  | 'mcpApps.viewState.save'
  | 'pluginTasks.createPage'
  | 'pluginTasks.updatePage'
  | 'usage.recordModelUsage'
  | 'usage.recordPiUsage'
  | 'chatCache.execute'
  | 'usage.recordMediaSpend'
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
  | 'context.rebuild'
  | 'message.insert'
  | 'message.updateContent'
  | 'message.leaseMutate'
  | 'message.rewindUserAfterClear'
  | 'message.purgeRewoundSchedulerPrompts'
  | 'message.delete'
  | 'im.deleteBindings'
  | 'im.replaceBinding'
  | 'bots.createProfile'
  | 'bots.updateProfile'
  | 'bots.updateAttention'
  | 'bots.reconcileCanonicalLink'
  | 'bots.replaceCanonicalSession'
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
  sessionId: string;
  targetCreatedAt: number;
  /** Exact DB message id for ordering ties at the same createdAt millisecond. */
  targetMessageId?: string;
  /** Exact DB client_id for the user message that starts the rewind branch. */
  targetClientId?: string;
  /** SDK uuid for the target user message, when available. */
  targetMessageUuid?: string;
  /** SDK uuid for the prior assistant anchor that must remain visible. */
  preserveMessageUuid?: string;
  /** Replacement SDK session/thread id to persist atomically with rewind. */
  sdkSessionId?: string;
  /**
   * Codex thread/rollback 或分页 fork 换出新 thread 时,把保留消息 agent_meta 里
   * `nativeForkAnchor.sdkSessionId` 从旧 thread 重映射到新 thread(pairs,语义同
   * fork.session 的同名字段),否则后续回退/fork 会把这些锚点当异线程丢弃。
   */
  nativeForkAnchorSessionMap?: Array<[string, string]>;
  /**
   * 读历史时看到的 sessions.cleared_at。提交时必须仍相同，否则 /clear 竞态整单回滚。
   * 省略或 null 表示当时会话未被清空。
   */
  expectedClearedAt?: number | null;
  /**
   * Claude 目标之前没有可续接的回复：与软删同一事务清掉 sdk_session_id，并追加隐藏
   * context_rebuild 标记(内容含交接文本)，下次发送开全新原生会话并注入保留下来的历史。
   */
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
  /** Optional v1 request fence: selected message must still be visible at commit. */
  sourceAnchorClientId?: string;
  /** Reject edits to the ordered history selected before the native fork awaited. */
  sourceMessagesDigest?: string;
  sourceSessionId: string;
  /** /clear 之前的行不属于当前可见/原生上下文，fork 时不得重新带回。 */
  sourceClearedAt?: number | null;
  targetCreatedAt: number;
  /** 与 targetCreatedAt 同毫秒时按 SQLite 插入顺序截断；null/缺省表示整毫秒前缀。 */
  targetRowid?: number | null;
  newSession: {
    source?: string;
    id: string;
    title: string;
    workingDir: string | null;
    model: string;
    /** 凭证形态来源。fork 必须继承 source 的值(null = 跟随系统默认),否则新会话首发会触发共享 codex 进程重启。 */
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
  /** Rebind copied provider-native fork anchors to the child vendor session. */
  nativeForkAnchorSessionMap?: Array<[string, string]> | Record<string, string>;
  /** Legacy Claude imports may have stored transcript parentage in parentUuid. */
  legacyTranscriptParentUuids?: string[];
  /** Imported Claude assistant rows may retain an external tool-use parent id. */
  toolParentUuids?: string[];
  /**
   * 复制的 agent_switch 只保留展示/交接信息，不继承父会话的停泊原生 session。
   * 否则父子分支稍后切回旧引擎时会共同续写同一个 vendor session。
   */
  detachAgentSwitchSessions?: boolean;
  /**
   * user 目标恰好是切换后的首条消息时，该消息不会被复制；把对应边界恢复为
   * consumed=false，使新分支首次发送时重新注入同一份 handoff。
   */
  resetHandoffBoundaryClientId?: string | null;
  /**
   * main 侧预生成的新 message id 列表,顺序对应 source 消息按 created_at ASC 的遍历顺序。
   * 长度必须等于 source message 数。
   */
  newMessageIds: Array<{ id: string; clientId: string }>;
  /** Persist a native-history recovery handoff atomically with the child and copied history. */
  recoveryMarker?: {
    id: string;
    clientId: string;
    content: string;
    createdAt: number;
    /** Digest of the raw ordered prefix used to prepare content; checked inside the transaction. */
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
  /** #3416:确定性失败(INVALID_MODEL 等)整批直接进 'failed' 终态,不走退避。 */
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

/**
 * F-COLLAB: orca worker 的 upsert(含 focus 互斥清理)。事务体在 worker 内复刻
 * orcaTeamStore.addOrUpdateWorker 原同步事务逻辑。可选字段值为 undefined 表示
 * "保留 existing 行的当前值",与原 drizzle 写法语义一致。
 */
export interface OrcaRemoteWorkerProxySessionSeed {
  title: string;
  agentKind: string;
  model: string;
  effort: string | null;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  providerId?: string | null;
  agentDeviceId?: string | null;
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
    /** 新建代理与 Worker 路由一起提交；已有代理的更新可省略。 */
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

/** F-COLLAB: 原子切换 team 内 focused worker(清旧 + set 新)。 */
export interface OrcaSetWorkerFocusArgs {
  teamId: string;
  workerId: string;
  now: number;
}

/** F-COLLAB: create_worker 派发失败时移除 worker link，并归档对应 session。 */
export interface OrcaRemoveWorkerArgs {
  workerId: string;
  now: number;
}

/**
 * F-COLLAB: 取消同一 lead 下除 keepTeamId 外的所有 active team(partial unique 约束
 * 缺失时的 read-time dedup 兜底)。用 `id != keepTeamId` 而非显式 staleIds,避免
 * read(main 侧 async select) 与 cancel(本事务) 之间的 TOCTOU 窗口误伤新写入。
 */
export interface OrcaCancelStaleTeamsArgs {
  leadSessionId: string;
  keepTeamId: string;
  now: number;
}

/** Archive every still-active worker session linked to one team. */
export interface OrcaArchiveWorkersByTeamArgs {
  teamId: string;
  sessionIds: string[];
  now: number;
}

/** Repair active worker sessions left behind under a lead's inactive teams. */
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
  /** Trusted host request only, recorded in the same transaction as the archive. */
  sideChatCloseParentId?: string;
  /** Internal automatic housekeeping only; never accepted as renderer metadata. */
  idleArchiveCutoff?: number;
  /** Internal automatic housekeeping only: null leaves archived_at unset; a finite unix-ms number restores a prior value. */
  archivedAt?: number | null;
  unusedOnly?: boolean;
}

export interface SessionsSetTerminalStatusResult extends Omit<SessionsSetStatusResultItem, 'status'> {
  status: 'archived' | 'deleted';
  deletedSideChats: Array<Omit<SessionsSetStatusResultItem, 'status'>>;
}

/** resume 停泊失败后的原子回落:清失效绑定并把边界改成全量交接。 */
export interface SessionAgentSwitchFallbackArgs {
  sessionId: string;
  boundaryClientId: string;
  boundaryContent: string;
  updatedAt: number;
}

/** 上下文超限后同一任务换干净原生会话：清 sdk 绑定并追加隐藏 context_rebuild。 */
export interface ContextRebuildArgs {
  sessionId: string;
  markerId: string;
  markerClientId: string;
  markerContent: string;
  markerCreatedAt: number;
  updatedAt: number;
  /** 读历史时看到的 sessions.cleared_at；提交时必须仍相同，否则 /clear 竞态整单回滚。 */
  expectedClearedAt?: number | null;
  /** Resume recovery clears only this rejected native ID; it never rewrites route settings. */
  expectedSdkSessionId?: string;
  /** Same transaction as the durable handoff; source SDK ownership must still match. */
  replacementRoute?: {
    expectedSdkSessionId: string;
    model: string;
    providerId: string | null;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
  };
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
  /** Host-only opening guard, evaluated atomically with the insert. */
  requireNoUserMessage?: boolean;
  /** Host-only publication; stages belong to a connection-local TEMP table. */
  publication?: 'stage' | 'publish' | 'discard' | 'rollback';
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
  /** 上一批返回的 cursor（窗口末尾 rewind_at）；省略从头扫。 */
  cursor?: number;
}

export interface MessagePurgeRewoundSchedulerPromptsResult {
  deleted: number;
  sessionIds: string[];
  /** 下一批的起点；null 表示所有隐藏行已扫完。 */
  cursor: number | null;
}

/**
 * 一次消息删除动作涉及的全部本地记录。删除 assistant 时，这里会包含同一真实
 * 用户轮中的 thinking / tool / 自动续跑 / 多段 assistant；删除 user 时只有目标行。
 * 正文/元数据清空为最小 tombstone、清原生会话绑定、写入隐藏的上下文重建标记
 * 必须在同一事务内提交，避免崩溃后继续 resume 含被删消息的旧 transcript。
 */
export interface MessageDeleteArgs {
  sessionId: string;
  clientIds: string[];
  /**
   * Parentless Claude observations cannot be joined to a tool message. For an
   * assistant-round deletion, the caller supplies the surrounding real-user
   * time boundaries so the same transaction can retire those durable copies.
   */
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
}

export interface CompactSessionToolResultsResult {
  compactedRows: number;
  originalBytes: number;
}

/** session.importShare 的单条 session 行(lead 与协同 Worker 共用形状)。 */
export interface SessionImportShareSessionRow {
  id: string;
  title: string;
  workingDir: string | null;
  workspaceKind: string;
  /** 导入时勾选"在 worktree 中创建"产出的 worktree 路径快照;null = 未用 worktree。 */
  worktreePath: string | null;
  model: string;
  effort: string;
  permissionMode: string;
  /** 来源(供应商)显式选择;null = 跟随该 agent 默认路由。与 sessions.provider_id 同语义。 */
  providerId: string | null;
  status: string;
  sdkSessionId: string | null;
  totalTokenUsage: number;
  totalCostUsd: number;
  contextTokens: number;
  contextWindow: number;
  fastMode: boolean | 'ultrafast';
  planModeEnabled: boolean;
  agentKind: string;
  /** Orca 角色标记:协同包导入时 lead='lead'、Worker='worker';普通导入缺省(NULL)。 */
  orcaRole?: 'lead' | 'worker' | null;
  source: string;
  extraDirs: string;
  codexHistoryHasProductPrompt: boolean | null;
  /** /clear 边界(unix ms):不携带会让导入端把 pre-clear 历史重新显示出来。 */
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
  /** 产出该行的 agent；旧分享包缺失时导入为 NULL。 */
  agentKind?: string | null;
  createdAt: number;
  rewindAt: number | null;
}

/**
 * 会话分享(.xdtshare)导入落库:单事务插入 session 行 + 全量 messages。
 * session id / message id 均由 main 侧预生成(message id 重新生成防 PK 撞库);
 * content / agentMeta 传已完成媒体 URL 重写的 JSON 字符串,事务体不再加工。
 * 任一行非法或 PK/UNIQUE 冲突 → 整体回滚,零写入。
 * 协同包经可选 orca 段把 Worker 会话 + orca_teams/orca_workers 关系图放进
 * 同一事务:任一子会话失败整包回滚,不留半截协同。
 */
export interface SessionImportShareArgs {
  session: SessionImportShareSessionRow;
  messages: SessionImportShareMessageRow[];
  /**
   * 覆盖导入命中的完整旧会话图（冲突会话 + 若其为 Orca lead，则含 team Workers）。
   * 与新会话/消息/Orca 关系在同一事务先标 deleted；事务失败时旧状态自动回滚。
   */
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

/**
 * Atomically replace every persisted owner of a desktop session with one IM
 * identity. The same identity may already point at another session.
 */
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
  /** Main-owned, already shadowed copies that do not run on this computer; not a public input. */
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
  /** Cloud restore only: recheck the effective Cindy singleton atomically with the profile write. */
  inactiveCindyIds?: string[];
  /** A saved model choice supersedes automation restores in the same commit. */
  clearScheduledModelBaseline?: boolean;
  /** Explicit settings changes also update the permanent chat in this transaction. */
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
  /** Avatar-only edits do not advance the profile version; migrations also compare the address. */
  expectedAvatar?: string;
  /** Storage-only compatibility changes must not reorder the teammate list. */
  preserveUpdatedAt?: boolean;
  /** Inserted and made authoritative in the same tx as the avatar address. */
  botAvatarRef?: { id: string; hash: string; createdAt: number };
  clearBotAvatarRefs?: boolean;
  now: number;
}

export interface BotsUpdateAttentionArgs {
  botId: string;
  /** Null means a successful observation is clearing prior attention. */
  reason: string | null;
  observedAt: number;
}

export interface BotsReplaceCanonicalSessionArgs {
  botId: string;
  expectedCanonicalSessionId: string | null;
  /** One-time compatibility evidence already validated by reconcileCanonicalLink. */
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
  /** Only archive the lane the caller inspected, even when requests arrive concurrently. */
  replaceSessionId?: string;
}

export interface BotGroupsCreateLaneResult {
  sessionId: string;
  created: boolean;
  /** The lane archived because it worked in another folder. */
  replacedSessionId?: string;
  /** Existing runtimes must follow a canonical permission repaired during creation. */
  permissionRepairCanonicalSessionId?: string;
}

/** 伙伴接管的个人 IM 群 / 话题专线(`role = 'channel'`)。 */
export interface BotsCreateChannelLaneArgs {
  botId: string;
  routeKey: string;
  session: BotsReplaceCanonicalSessionArgs['session'];
}

/**
 * 本人私聊里的话题(`role = 'thread'`)。根消息必须是这位伙伴当前主任务里可见的
 * user / assistant 消息;`routeKey` 由调用方按 `botDmThreadRouteKey` 生成。
 */
export interface BotsCreateThreadLaneArgs {
  botId: string;
  routeKey: string;
  rootSessionId: string;
  rootClientId: string;
  session: BotsReplaceCanonicalSessionArgs['session'];
}

/**
 * 归档 IM 连接的伙伴专线: 精确 routeKey 或 routeKey 前缀(整条连接)二选一;
 * exceptBotId 非空时保留该伙伴的专线(改绑时只收旧伙伴的)。
 */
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
  /** 分工 Sessions (`<prefix><planId>`) of removed members are archived with their lanes. */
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
  /** null archives every member's lane in the group. */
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

/** Posts a 安排卡: supersedes the group's other proposed plans in the same transaction. */
export interface BotGroupsCreatePlanArgs {
  plan: {
    id: string;
    groupId: string;
    requestText: string;
    /** The request's attachments, handed to every step. */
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

/**
 * Settles one step and the plan together, optionally posting the step's hand-off or a
 * notice. Guarded by the expected plan status so a stopped plan never flips back.
 */
export interface BotGroupsSettleStepArgs {
  planId: string;
  position: number;
  expectedPlanStatus: 'running';
  stepStatus: 'done' | 'failed';
  planStatus: 'waiting' | 'done';
  message: BotGroupsMessageRow | null;
  /** Appended after `message` when the last step finishes. */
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
  /** Tasks in the teammate's own project (automation runs, tasks it opened there); kept or deleted like its own. */
  projectSessionIds?: string[];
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
    /** 跟随渠道默认的记录(JSON, 见 im/shared/channelDefaultRoute.ts)。 */
    imDefaultRoute?: string | null;
    imBotContextId: string;
    imUserId: string;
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
  /** Per-batch main/worker linearization fence: open=0, invalid=1, committed=2. */
  commitFence?: Int32Array;
  outboxContexts?: WechatRefreshOutboxContextsArgs[];
  controlCommands?: { commandTaskId: string; peerId?: string }[];
  /** Set for a nonempty poll, including batches containing only interaction replies. */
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
      reason: 'stale-epoch' | 'stale-cursor' | 'invalidated';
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
}

export interface WechatRecordOutboxFailureResult {
  changed: boolean;
  taskId: string | null;
  taskFailed: boolean;
}

export interface WechatStopAllArgs {
  expiryNotice: string;
  bindingEpoch: string;
  now: number;
  errorCode: string;
  /** Permanent companion deletion cancels pre-accepted work instead of replaying it. */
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
  'context.rebuild': ContextRebuildArgs;
  'message.insert': MessageInsertArgs;
  'message.updateContent': MessageUpdateContentArgs;
  'message.leaseMutate': MessageLeaseMutateArgs;
  'message.rewindUserAfterClear': MessageRewindUserAfterClearArgs;
  'message.purgeRewoundSchedulerPrompts': MessagePurgeRewoundSchedulerPromptsArgs;
  'message.delete': MessageDeleteArgs;
  'im.deleteBindings': ImDeleteBindingsArgs;
  'im.replaceBinding': ImReplaceBindingArgs;
  'bots.createProfile': BotsCreateProfileArgs;
  'bots.updateProfile': BotsUpdateProfileArgs;
  'bots.updateAttention': BotsUpdateAttentionArgs;
  'bots.reconcileCanonicalLink': BotsReconcileCanonicalLinkArgs;
  'bots.replaceCanonicalSession': BotsReplaceCanonicalSessionArgs;
  'bots.prepareRuntime': BotsPrepareRuntimeArgs;
  'bots.finishRuntime': BotsFinishRuntimeArgs;
  'bots.pauseLifecycle': BotsLifecycleTransitionArgs;
  'bots.resumeLifecycle': BotsLifecycleTransitionArgs;
  'bots.archiveLifecycle': BotsArchiveLifecycleArgs;
  'bots.retireCloudCopy': { botId: string; at: number };
  'bots.deleteProfile': BotsDeleteProfileArgs;
  'bots.prepareProfileDeletion': { botId: string };
  'bots.reconcileLanePermission': { sessionId: string };
  'bots.persistSessionPermission': { sessionId: string; mode: string };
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

export type DbTxResultByName = {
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
  'context.rebuild': undefined;
  'message.insert': { changes: number };
  'message.updateContent': { changes: number };
  'message.leaseMutate': { changes: number };
  'message.rewindUserAfterClear': { changes: number };
  'message.purgeRewoundSchedulerPrompts': MessagePurgeRewoundSchedulerPromptsResult;
  'message.delete': MessageDeleteResult;
  'im.deleteBindings': undefined;
  'im.replaceBinding': undefined;
  'bots.createProfile': undefined;
  'bots.updateProfile': { currentVersion: number };
  'bots.updateAttention': { changed: boolean };
  'bots.reconcileCanonicalLink': BotsReconcileCanonicalLinkResult;
  'bots.replaceCanonicalSession': BotsReplaceCanonicalSessionResult;
  'bots.prepareRuntime': undefined;
  'bots.finishRuntime': boolean;
  'bots.pauseLifecycle': undefined;
  'bots.resumeLifecycle': undefined;
  'bots.archiveLifecycle': { sessions: number };
  'bots.retireCloudCopy': { changed: boolean };
  'bots.deleteProfile': { sessionIds: string[]; status: 'archived' | 'deleted' };
  'bots.prepareProfileDeletion': undefined;
  'bots.reconcileLanePermission': { mode: string | null; changed: boolean; canonicalSessionId?: string };
  'bots.persistSessionPermission': { updated: boolean };
  'bots.createGroupLane': BotGroupsCreateLaneResult;
  'bots.createChannelLane': BotGroupsCreateLaneResult;
  'bots.createThreadLane': BotGroupsCreateLaneResult;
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

/** session-import 事务（实现见 worker/opHandlers/sessionImportTx.ts）。 */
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
