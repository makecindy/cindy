import { sql } from 'drizzle-orm';
import { fastModeFromStorage, fastModeToStorage, type FastMode } from '@cindy/maker-shared';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  customType,
} from 'drizzle-orm/sqlite-core';

import type { MrRunObservation } from '@cindy/maker-scheduler';
import type { SessionSource } from '../../shared/sessionSource.js';

export const chatCacheRooms = sqliteTable('chat_cache_rooms', {
  namespace: text('namespace').notNull(),
  roomId: text('room_id').notNull(),
  state: text('state').notNull(),
  version: integer('version').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.namespace, t.roomId] }) }));

export const chatCacheMessages = sqliteTable('chat_cache_messages', {
  namespace: text('namespace').notNull(),
  roomId: text('room_id').notNull(),
  messageId: text('message_id').notNull(),
  payload: text('payload').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.namespace, t.roomId, t.messageId] }) }));

const speedSetting = customType<{ data: FastMode; driverData: number }>({
  dataType: () => 'integer',
  toDriver: fastModeToStorage,
  fromDriver: fastModeFromStorage,
});

export const pluginUsageSubjects = sqliteTable('plugin_usage_subjects', {
  id: text('id').primaryKey(),
  stableKey: text('stable_key'),
  sourceKind: text('source_kind').notNull(),
  pluginId: text('plugin_id'),
  organizationId: text('organization_id'),
  sourceKey: text('source_key'),
  serverRoot: text('server_root'),
  ghostId: text('ghost_id').notNull(),
  displayName: text('display_name').notNull(),
  bindingRevision: text('binding_revision'),
  recordingStartedAt: integer('recording_started_at').notNull(),
  historyGeneration: integer('history_generation').notNull().default(0),
}, (t) => ({
  bySource: uniqueIndex('plugin_usage_subjects_source_idx').on(t.stableKey),
  byBinding: index('plugin_usage_subjects_binding_idx').on(t.ghostId, t.bindingRevision),
}));

export const pluginUsageEvents = sqliteTable('plugin_usage_events', {
  callId: text('call_id').primaryKey(),
  subjectId: text('subject_id').notNull().references(() => pluginUsageSubjects.id),
  historyGeneration: integer('history_generation').notNull(),
  occurredAt: integer('occurred_at').notNull(),
  toolName: text('tool_name').notNull(),
  entryKind: text('entry_kind').notNull().default('tool'),
  sessionId: text('session_id'),
  version: text('version'),
  releaseId: text('release_id'),
  outcome: text('outcome').notNull().default('unknown'),
  reportTarget: text('report_target'),
  reportState: text('report_state').notNull().default('not-applicable'),
  nextAttemptAt: integer('next_attempt_at'),
  attemptCount: integer('attempt_count').notNull().default(0),
}, (t) => ({
  byTime: index('plugin_usage_events_time_idx').on(t.subjectId, t.occurredAt),
  byTask: index('plugin_usage_events_task_idx').on(t.subjectId, t.sessionId, t.occurredAt),
  pendingReports: index('plugin_usage_events_pending_idx').on(t.nextAttemptAt, t.occurredAt).where(sql`${t.reportState} = 'pending'`),
}));

export const sharedTaskEvents = sqliteTable('shared_task_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sharedTaskId: text('shared_task_id').notNull(),
  sessionId: text('session_id').notNull().references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
  revision: integer('revision').notNull(),
  kind: text('kind', { enum: ['authority', 'local-close'] }).notNull(),
  terminal: integer('terminal', { mode: 'boolean' }).notNull(),
  snapshot: text('snapshot'),
  recordedAt: integer('recorded_at').notNull(),
}, (table) => ({
  uniqueRevision: uniqueIndex('shared_task_events_revision_idx').on(table.sharedTaskId, table.kind, table.revision),
  bySession: index('shared_task_events_session_idx').on(table.sessionId, table.id),
}));

const SESSION_SOURCES = [
  'desktop',
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'taptap-hook',
  'imessage',
  'scheduler',
  'learn',
  'review',
  'side-chat',
  'shared',
  'plugin',
  'plugin-page',
  'bot',
  'cindy-make',
  'cindy-make-merge',
] as const satisfies readonly SessionSource[];

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull().default('New Maker'),
    titleSource: text('title_source', { enum: ['default', 'auto', 'user'] }),
    workingDir: text('working_dir'),
    projectDir: text('project_dir'),
    workspaceKind: text('workspace_kind', { enum: ['project', 'dialogue'] })
      .notNull()
      .default('project'),
    model: text('model').notNull().default('claude-sonnet-4-6'),
    scheduledModelBaseline: text('scheduled_model_baseline'),
    pendingModelChoice: text('pending_model_choice'),
    effort: text('effort', {
      enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    })
      .notNull()
      .default('high'),
    permissionMode: text('permission_mode', {
      enum: ['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    })
      .notNull()
      .default('ask'),
    status: text('status', { enum: ['active', 'archived', 'deleted'] })
      .notNull()
      .default('active'),
    sdkSessionId: text('sdk_session_id'),
    totalTokenUsage: integer('total_token_usage').notNull().default(0),
    totalCostUsd: real('total_cost_usd').notNull().default(0),
    totalCostUsdIsApproximate: integer('total_cost_usd_is_approximate', { mode: 'boolean' }).notNull().default(false),
    totalCostAmount: real('total_cost_amount').notNull().default(0),
    totalCostCurrency: text('total_cost_currency', { enum: ['CNY', 'USD'] }),
    totalCostIsApproximate: integer('total_cost_is_approximate', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    contextTokens: integer('context_tokens').notNull().default(0),
    contextWindow: integer('context_window').notNull().default(0),
    contextWindowRuntime: integer('context_window_runtime'),
    fastMode: speedSetting('fast_mode').notNull().default(false),
    planModeEnabled: integer('plan_mode_enabled', { mode: 'boolean' }).notNull().default(false),
    clearedAt: integer('cleared_at'),
    pinnedAt: integer('pinned_at'),
    snoozedUntil: integer('snoozed_until'),
    snoozedAt: integer('snoozed_at'),
    archivedAt: integer('archived_at'),
    inboxHandledAt: integer('inbox_handled_at'),
    hiddenAt: integer('hidden_at'),
    notificationsMuted: integer('notifications_muted', { mode: 'boolean' })
      .notNull()
      .default(false),
    summary: text('summary'),
    providerId: text('provider_id'),
    userSendAt: integer('user_send_at'),
    lastActivityAt: integer('last_activity_at'),
    agentKind: text('agent_kind').notNull().default('cc'),
    orcaRole: text('orca_role', { enum: ['lead', 'worker'] }),
    parentSessionId: text('parent_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    forkedAtMessageId: text('forked_at_message_id'),
    worktreePath: text('worktree_path'),
    source: text('source', { enum: SESSION_SOURCES }).notNull().default('desktop'),
    imChannel: text('im_channel'),
    sideChatPromoted: integer('side_chat_promoted', { mode: 'boolean' }).notNull().default(false),
    sideChatClosePending: integer('side_chat_close_pending', { mode: 'boolean' }).notNull().default(false),
    feishuOpenId: text('feishu_open_id'),
    feishuBotAppId: text('feishu_bot_app_id'),
    imBotContextId: text('im_bot_context_id'),
    imUserId: text('im_user_id'),
    imDefaultRoute: text('im_default_route'),
    usedProjectContext: integer('used_project_context', { mode: 'boolean' })
      .notNull()
      .default(false),
    codexHistoryHasProductPrompt: integer('codex_history_has_product_prompt', { mode: 'boolean' }),
    codexPlanJson: text('codex_plan_json'),
    extraDirs: text('extra_dirs').notNull().default('[]'),
    writableDirs: text('writable_dirs').notNull().default('[]'),
    remoteHostId: text('remote_host_id'),
    agentDeviceId: text('agent_device_id'),
    orcaRemoteLead: text('orca_remote_lead'),
    createdBySession: text('created_by_session'),
    activeTurnStartedAt: integer('active_turn_started_at'),
    activeTurnPid: integer('active_turn_pid'),
    lastTurnEndedAt: integer('last_turn_ended_at'),
    lastTurnInboxPolicy: text('last_turn_inbox_policy', { enum: ['silent', 'notify'] }),
    listPreview: text('list_preview'),
    listPreviewRole: text('list_preview_role'),
    listMessageCount: integer('list_message_count'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxUpdatedAt: index('idx_sessions_updated_at').on(t.updatedAt),
    idxUserSendAt: index('idx_sessions_user_send_at').on(t.userSendAt),
    idxSdkSessionId: index('idx_sessions_sdk_session_id').on(t.sdkSessionId),
    idxWorkdirCreated: index('idx_sessions_workdir_created').on(t.workingDir, t.createdAt, t.id),
    idxCreatedAtId: index('idx_sessions_created_at').on(t.createdAt, t.id),
    idxWorkspaceKind: index('idx_sessions_workspace_kind').on(t.workspaceKind),
    idxParentSessionId: index('idx_sessions_parent_session_id').on(t.parentSessionId),
    idxOrcaRole: index('idx_sessions_orca_role').on(t.orcaRole),
    idxWorktreePath: index('idx_sessions_worktree_path').on(t.worktreePath),
    idxFeishuLookup: index('idx_sessions_feishu_lookup').on(
      t.source,
      t.feishuBotAppId,
      t.feishuOpenId,
    ),
    idxImLookup: index('idx_sessions_im_lookup').on(t.source, t.imBotContextId, t.imUserId),
  }),
);

export const botProfiles = sqliteTable(
  'bot_profiles',
  {
    id: text('id').primaryKey(),
    displayName: text('display_name').notNull(),
    description: text('description').notNull().default(''),
    avatar: text('avatar').notNull().default('🤖'),
    avatarColor: text('avatar_color').notNull().default('violet'),
    status: text('status', { enum: ['active', 'paused', 'error', 'archived', 'deleting'] })
      .notNull()
      .default('active'),
    hiddenAt: integer('hidden_at'),
    pinnedAt: integer('pinned_at'),
    attentionReason: text('attention_reason'),
    attentionAt: integer('attention_at'),
    currentVersion: integer('current_version').notNull().default(1),
    canonicalSessionId: text('canonical_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxStatusUpdated: index('idx_bot_profiles_status_updated').on(t.status, t.updatedAt),
    idxCanonicalSession: index('idx_bot_profiles_canonical_session').on(t.canonicalSessionId),
  }),
);

export const botProfileVersions = sqliteTable(
  'bot_profile_versions',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    identitySource: text('identity_source').notNull().default(''),
    capabilitiesJson: text('capabilities_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    uniqBotVersion: uniqueIndex('uniq_bot_profile_versions_bot_version').on(t.botId, t.version),
    idxBotCreated: index('idx_bot_profile_versions_bot_created').on(t.botId, t.createdAt),
  }),
);

export const botSessionLinks = sqliteTable(
  'bot_session_links',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    profileVersion: integer('profile_version').notNull().default(1),
    role: text('role', { enum: ['canonical', 'history', 'delegation', 'group', 'channel', 'thread', 'routine', 'collab'] }).notNull(),
    routeKey: text('route_key'),
    createdAt: integer('created_at').notNull(),
    archivedAt: integer('archived_at'),
  },
  (t) => ({
    uniqSession: uniqueIndex('uniq_bot_session_links_session').on(t.sessionId),
    uniqCanonicalPerBot: uniqueIndex('uniq_bot_session_links_canonical_per_bot')
      .on(t.botId)
      .where(sql`${t.role} = 'canonical'`),
    idxBotRole: index('idx_bot_session_links_bot_role').on(t.botId, t.role),
  }),
);

export const botRuntimeSnapshots = sqliteTable(
  'bot_runtime_snapshots',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    profileVersion: integer('profile_version').notNull(),
    agentKind: text('agent_kind', { enum: ['claude-code', 'codex', 'pi'] }).notNull(),
    workingDir: text('working_dir').notNull(),
    memoryScopeKey: text('memory_scope_key'),
    configuredJson: text('configured_json').notNull().default('{}'),
    resolvedJson: text('resolved_json').notNull().default('{}'),
    status: text('status', { enum: ['prepared', 'applied', 'degraded', 'failed'] }).notNull(),
    preparedAt: integer('prepared_at').notNull().default(0),
    appliedAt: integer('applied_at'),
    failedAt: integer('failed_at'),
    failureJson: text('failure_json'),
  },
  (t) => ({
    idxBotPrepared: index('idx_bot_runtime_snapshots_bot_prepared').on(t.botId, t.preparedAt),
    idxSessionPrepared: index('idx_bot_runtime_snapshots_session_prepared').on(
      t.sessionId,
      t.preparedAt,
    ),
  }),
);

export const botLifecycleEvents = sqliteTable(
  'bot_lifecycle_events',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    eventType: text('event_type').notNull(),
    payloadJson: text('payload_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    idxBotCreated: index('idx_bot_lifecycle_events_bot_created').on(t.botId, t.createdAt),
    idxSessionCreated: index('idx_bot_lifecycle_events_session_created').on(
      t.sessionId,
      t.createdAt,
    ),
  }),
);

export const botDelegations = sqliteTable(
  'bot_delegations',
  {
    id: text('id').primaryKey(),
    requestingBotId: text('requesting_bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    targetBotId: text('target_bot_id').references(() => botProfiles.id, {
      onDelete: 'cascade',
    }),
    parentSessionId: text('parent_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    childSessionId: text('child_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    objective: text('objective').notNull(),
    contextRefsJson: text('context_refs_json').notNull().default('[]'),
    artifactRefsJson: text('artifact_refs_json').notNull().default('[]'),
    permissionSnapshotJson: text('permission_snapshot_json').notNull().default('{}'),
    groupTaskPostsJson: text('group_task_posts_json').notNull().default('{}'),
    lineageJson: text('lineage_json').notNull().default('[]'),
    targetProfileVersion: integer('target_profile_version'),
    depth: integer('depth').notNull().default(1),
    budgetTokens: integer('budget_tokens'),
    tokensUsed: integer('tokens_used').notNull().default(0),
    status: text('status', {
      enum: ['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'timed-out'],
    })
      .notNull()
      .default('queued'),
    resultSummary: text('result_summary'),
    outputArtifactsJson: text('output_artifacts_json').notNull().default('[]'),
    pendingInteractionJson: text('pending_interaction_json'),
    lastError: text('last_error'),
    runSequence: integer('run_sequence').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    acceptedAt: integer('accepted_at'),
    completedAt: integer('completed_at'),
    completionDeliveredAt: integer('completion_delivered_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxRequesterStatus: index('idx_bot_delegations_requester_status').on(
      t.requestingBotId,
      t.status,
    ),
    idxTargetStatus: index('idx_bot_delegations_target_status').on(t.targetBotId, t.status),
    idxParentSession: index('idx_bot_delegations_parent_session').on(t.parentSessionId),
    uniqChildSession: uniqueIndex('uniq_bot_delegations_child_session').on(t.childSessionId),
  }),
);

export const botDirectMessageThreads = sqliteTable(
  'bot_direct_message_threads',
  {
    id: text('id').primaryKey(),
    botAId: text('bot_a_id').notNull(),
    botBId: text('bot_b_id').notNull(),
    status: text('status', { enum: ['active', 'closed'] })
      .notNull()
      .default('active'),
    closeReason: text('close_reason', { enum: ['message-limit', 'idle-timeout'] }),
    messageCount: integer('message_count').notNull().default(0),
    maxMessages: integer('max_messages').notNull(),
    expiresAt: integer('expires_at').notNull(),
    blockedUntil: integer('blocked_until'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    closedAt: integer('closed_at'),
  },
  (t) => ({
    uniqActivePair: uniqueIndex('uniq_bot_dm_threads_active_pair')
      .on(t.botAId, t.botBId)
      .where(sql`${t.status} = 'active'`),
    idxPairUpdated: index('idx_bot_dm_threads_pair_updated').on(t.botAId, t.botBId, t.updatedAt),
  }),
);

export const botDirectMessages = sqliteTable(
  'bot_direct_messages',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => botDirectMessageThreads.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    senderBotId: text('sender_bot_id').notNull(),
    recipientBotId: text('recipient_bot_id').notNull(),
    senderSessionId: text('sender_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    recipientSessionId: text('recipient_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    deliveryStatus: text('delivery_status', {
      enum: ['pending', 'delivered', 'failed'],
    })
      .notNull()
      .default('pending'),
    senderName: text('sender_name'),
    recipientName: text('recipient_name'),
    bridgeSessionId: text('bridge_session_id'),
    content: text('content').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    uniqThreadSequence: uniqueIndex('uniq_bot_direct_messages_thread_sequence').on(
      t.threadId,
      t.sequence,
    ),
    idxThreadCreated: index('idx_bot_direct_messages_thread_created').on(t.threadId, t.createdAt),
  }),
);

export const botGroups = sqliteTable(
  'bot_groups',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    replyMode: text('reply_mode', { enum: ['all', 'mentioned'] })
      .notNull()
      .default('all'),
    speakingMode: text('speaking_mode', { enum: ['auto', 'sequential'] })
      .notNull()
      .default('auto'),
    organizerBotId: text('organizer_bot_id'),
    projectDir: text('project_dir'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxUpdated: index('idx_bot_groups_updated').on(t.updatedAt),
  }),
);

export const botGroupMembers = sqliteTable(
  'bot_group_members',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => botGroups.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => botProfiles.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    lastSeenSequence: integer('last_seen_sequence').notNull().default(0),
    joinedAt: integer('joined_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.groupId, t.botId] }),
    idxBot: index('idx_bot_group_members_bot').on(t.botId),
  }),
);

export const botGroupMessages = sqliteTable(
  'bot_group_messages',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => botGroups.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    kind: text('kind', { enum: ['message', 'round-end', 'notice', 'plan', 'plan-end'] })
      .notNull()
      .default('message'),
    authorKind: text('author_kind', { enum: ['user', 'bot', 'system'] }).notNull(),
    authorBotId: text('author_bot_id'),
    authorName: text('author_name').notNull().default(''),
    content: text('content').notNull().default(''),
    mentionsJson: text('mentions_json').notNull().default('{"all":false,"botIds":[]}'),
    noticeCode: text('notice_code'),
    clientId: text('client_id'),
    planId: text('plan_id'),
    filesJson: text('files_json').notNull().default('[]'),
    attachmentsJson: text('attachments_json').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    uniqGroupSequence: uniqueIndex('uniq_bot_group_messages_group_sequence').on(
      t.groupId,
      t.sequence,
    ),
    uniqGroupClient: uniqueIndex('uniq_bot_group_messages_group_client')
      .on(t.groupId, t.clientId)
      .where(sql`${t.clientId} IS NOT NULL`),
  }),
);

export const botGroupPlans = sqliteTable(
  'bot_group_plans',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => botGroups.id, { onDelete: 'cascade' }),
    status: text('status', {
      enum: ['proposed', 'running', 'waiting', 'done', 'stopped', 'dismissed', 'superseded'],
    }).notNull(),
    requestText: text('request_text').notNull(),
    attachmentsJson: text('attachments_json').notNull().default('[]'),
    organizerBotId: text('organizer_bot_id').notNull(),
    organizerName: text('organizer_name').notNull(),
    currentStep: integer('current_step'),
    workDir: text('work_dir'),
    branch: text('branch'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxGroupCreated: index('idx_bot_group_plans_group_created').on(t.groupId, t.createdAt),
  }),
);

export const botGroupPlanSteps = sqliteTable(
  'bot_group_plan_steps',
  {
    planId: text('plan_id')
      .notNull()
      .references(() => botGroupPlans.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    botId: text('bot_id').notNull(),
    botName: text('bot_name').notNull(),
    task: text('task').notNull(),
    status: text('status', { enum: ['pending', 'running', 'done', 'failed'] })
      .notNull()
      .default('pending'),
    resultMessageId: text('result_message_id'),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.planId, t.position] }),
  }),
);

export const orcaTeams = sqliteTable(
  'orca_teams',
  {
    id: text('id').primaryKey(),
    leadSessionId: text('lead_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['active', 'completed', 'cancelled', 'failed'] })
      .notNull()
      .default('active'),
    workerPermissionMode: text('worker_permission_mode', {
      enum: ['auto', 'bypassPermissions'],
    }),
    boardChangeSeq: integer('board_change_seq').notNull().default(0),
    boardEpoch: integer('board_epoch').notNull().default(1),
    peerCollabDisableEpoch: integer('peer_collab_disable_epoch').notNull().default(0),
    completedAt: integer('completed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    uniqActiveTeamPerLead: uniqueIndex('uniq_active_team_per_lead')
      .on(t.leadSessionId)
      .where(sql`${t.status} = 'active'`),
    idxStatus: index('idx_orca_teams_status').on(t.status),
  }),
);

export const orcaRemoteOpens = sqliteTable('orca_remote_opens', {
  remoteSessionId: text('remote_session_id').primaryKey(),
  deviceId: text('device_id').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const orcaWorkers = sqliteTable(
  'orca_workers',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => orcaTeams.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['idle', 'running', 'done', 'error'] })
      .notNull()
      .default('idle'),
    label: text('label'),
    worktreeBranch: text('worktree_branch'),
    role: text('role').notNull().default('developer'),
    focused: integer('focused', { mode: 'boolean' }).notNull().default(false),
    idleSince: integer('idle_since'),
    executionDeviceId: text('execution_device_id'),
    remoteSessionId: text('remote_session_id'),
    lastBridgedMessageId: text('last_bridged_message_id'),
    remoteReleasedAt: integer('remote_released_at'),
    pendingRemoteReport: text('pending_remote_report'),
    remoteStopConfirmedAt: integer('remote_stop_confirmed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    uniqSessionId: uniqueIndex('uniq_orca_workers_session_id').on(t.sessionId),
    uniqTeamLabel: uniqueIndex('uniq_orca_workers_team_label').on(t.teamId, sql`lower(${t.label})`),
    uniqFocusedPerTeam: uniqueIndex('uniq_orca_workers_focused_per_team')
      .on(t.teamId)
      .where(sql`${t.focused} = true`),
    idxTeamId: index('idx_orca_workers_team_id').on(t.teamId),
    idxStatus: index('idx_orca_workers_status').on(t.status),
  }),
);

export const orcaWorkerCreationReservations = sqliteTable(
  'orca_worker_creation_reservations',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => orcaTeams.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => ({
    uniqTeamLabel: uniqueIndex('uniq_orca_worker_creation_reservations_team_label').on(
      t.teamId,
      sql`lower(${t.label})`,
    ),
    idxExpiresAt: index('idx_orca_worker_creation_reservations_expires_at').on(t.expiresAt),
  }),
);

export const orcaTeamLinks = sqliteTable(
  'orca_team_links',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => orcaTeams.id, { onDelete: 'cascade' }),
    memberASessionId: text('member_a_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    memberBSessionId: text('member_b_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['active', 'disconnected'] })
      .notNull()
      .default('active'),
    decisionSource: text('decision_source', { enum: ['user', 'lead'] })
      .notNull()
      .default('lead'),
    linkEpoch: integer('link_epoch').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pairOrderCheck: check('orca_team_links_pair_order', sql`${t.memberASessionId} < ${t.memberBSessionId}`),
    uniqTeamPair: uniqueIndex('uniq_orca_team_links_pair').on(t.teamId, t.memberASessionId, t.memberBSessionId),
    idxTeamStatus: index('idx_orca_team_links_team_status').on(t.teamId, t.status),
    idxMemberAStatus: index('idx_orca_team_links_a_status').on(t.memberASessionId, t.status),
    idxMemberBStatus: index('idx_orca_team_links_b_status').on(t.memberBSessionId, t.status),
  }),
);

export const orcaTeamMessages = sqliteTable(
  'orca_team_messages',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => orcaTeams.id, { onDelete: 'cascade' }),
    senderSessionId: text('sender_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    recipientSessionId: text('recipient_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull(),
    channelKind: text('channel_kind', { enum: ['peer', 'lead_report'] })
      .notNull()
      .default('peer'),
    linkEpoch: integer('link_epoch'),
    messageKind: text('message_kind', { enum: ['request', 'notice', 'reply', 'correction', 'report'] })
      .notNull()
      .default('request'),
    expectsReply: integer('expects_reply', { mode: 'boolean' }).notNull().default(true),
    referencesJson: text('references_json'),
    assignmentId: text('assignment_id'),
    body: text('body').notNull(),
    deliveryMode: text('delivery_mode', { enum: ['queue', 'steer'] })
      .notNull()
      .default('queue'),
    deliveryStatus: text('delivery_status', {
      enum: [
        'pending',
        'queued',
        'accepted',
        'delivered',
        'uncertain',
        'rejected',
        'cancelled',
        'voided_disconnected',
        'merged',
        'recorded',
      ],
    })
      .notNull()
      .default('pending'),
    mergedIntoMessageId: text('merged_into_message_id'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    voidNotifiedAt: integer('void_notified_at'),
    revision: integer('revision').notNull().default(1),
    changeSeq: integer('change_seq').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    channelEpochCheck: check(
      'orca_team_messages_channel_epoch',
      sql`(${t.channelKind} = 'peer' AND ${t.linkEpoch} IS NOT NULL AND ${t.linkEpoch} > 0) OR (${t.channelKind} = 'lead_report' AND ${t.linkEpoch} IS NULL)`,
    ),
    uniqSenderRequest: uniqueIndex('uniq_orca_team_messages_sender_request').on(
      t.teamId,
      t.senderSessionId,
      t.requestId,
    ),
    idxTeamChannelRequest: index('idx_orca_team_messages_team_channel_request').on(
      t.teamId,
      t.channelKind,
      t.requestId,
    ),
    idxRecipientStatus: index('idx_orca_team_messages_recipient_status').on(
      t.teamId,
      t.recipientSessionId,
      t.deliveryStatus,
      t.createdAt,
    ),
    idxSenderCreated: index('idx_orca_team_messages_sender_created').on(
      t.teamId,
      t.senderSessionId,
      t.createdAt,
    ),
    idxRecipientEpoch: index('idx_orca_team_messages_recipient_epoch').on(
      t.teamId,
      t.recipientSessionId,
      t.linkEpoch,
      t.deliveryStatus,
    ),
    idxMergedInto: index('idx_orca_team_messages_merged_into').on(t.mergedIntoMessageId),
    idxTeamCreatedId: index('idx_orca_team_messages_team_created_id').on(
      t.teamId,
      t.createdAt,
      t.id,
    ),
    idxTeamChangeSeq: index('idx_orca_team_messages_team_change_seq').on(
      t.teamId,
      t.changeSeq,
      t.id,
    ),
  }),
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    role: text('role', {
      enum: [
        'user',
        'assistant',
        'tool_use',
        'tool_result',
        'ask_user',
        'plan_review',
        'thinking',
        'error',
        'agent_switch',
        'context_rebuild',
        'message_tombstone',
      ],
    }).notNull(),
    content: text('content').notNull(),
    toolUseId: text('tool_use_id'),
    agentMeta: text('agent_meta'),
    agentKind: text('agent_kind'),
    createdAt: integer('created_at').notNull(),
    rewindAt: integer('rewind_at'),
  },
  (t) => ({
    uniqSessionClient: uniqueIndex('uniq_messages_session_client').on(t.sessionId, t.clientId),
    idxSessionCreated: index('idx_messages_session_created').on(t.sessionId, t.createdAt),
    idxCreatedAtId: index('idx_messages_created_at').on(t.createdAt, t.id),
    idxRewindAt: index('idx_messages_rewind_at')
      .on(t.rewindAt)
      .where(sql`${t.rewindAt} IS NOT NULL`),
    idxActiveErrorTail: index('idx_messages_active_error_tail')
      .on(t.sessionId, t.createdAt)
      .where(sql`${t.role} = 'error' AND ${t.rewindAt} IS NULL`),
    idxSessionBoundary: index('idx_messages_session_boundary')
      .on(t.sessionId, t.createdAt)
      .where(sql`${t.role} IN ('context_rebuild', 'agent_switch')`),
    idxSessionVisible: index('idx_messages_session_visible')
      .on(t.sessionId, t.createdAt)
      .where(sql`${t.role} IN ('user', 'assistant') AND ${t.rewindAt} IS NULL`),
    idxSessionAuthority: index('idx_messages_session_authority')
      .on(t.sessionId, t.createdAt)
      .where(sql`${t.role} IN ('user', 'ask_user', 'plan_review') AND ${t.rewindAt} IS NULL`),
  }),
);

export const reviewStartReceipts = sqliteTable('review_start_receipts', {
  sourceSessionId: text('source_session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  operationId: text('operation_id').notNull(),
  childId: text('child_id').notNull(),
  cardId: text('card_id').notNull(),
  ownerScope: text('owner_scope').notNull(),
  originalToken: text('original_token').notNull(),
  holderToken: text('holder_token'),
  phase: text('phase').notNull(),
  revision: integer('revision').notNull(),
  createdAt: integer('created_at').notNull(),
  publishBasis: text('publish_basis'),
  outcome: text('outcome'),
}, t => ({
  pk: primaryKey({ columns: [t.sourceSessionId, t.operationId] }),
  child: uniqueIndex('uniq_review_start_receipts_child').on(t.childId),
  basisEnvelope: check('review_start_basis_envelope', sql`${t.publishBasis} IS NULL OR (
    length(CAST(${t.publishBasis} AS BLOB)) <= 1048576 AND json_valid(${t.publishBasis})
    AND json_type(${t.publishBasis}, '$.version') IS 'integer' AND json_extract(${t.publishBasis}, '$.version') > 0)`),
  outcomeEnvelope: check('review_start_outcome_envelope', sql`${t.outcome} IS NULL OR (
    length(CAST(${t.outcome} AS BLOB)) <= 1048576 AND json_valid(${t.outcome})
    AND json_type(${t.outcome}, '$.version') IS 'integer' AND json_extract(${t.outcome}, '$.version') > 0)`),
}));

export const mcpAppViewStates = sqliteTable('mcp_app_view_states', {
  messageId: text('message_id').primaryKey().references(() => messages.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  serverId: text('server_id').notNull(),
  serverRevision: text('server_revision').notNull(),
  pluginInstance: text('plugin_instance'),
  stateJson: text('state_json').notNull(),
  byteLength: integer('byte_length').notNull(),
}, t => ({ bySession: index('idx_mcp_app_view_states_session').on(t.sessionId) }));

export const messagesFtsRows = sqliteTable(
  'messages_fts_rows',
  {
    ftsRowid: integer('fts_rowid').primaryKey({ autoIncrement: true }),
    messageId: text('message_id').notNull(),
  },
  (t) => ({
    byMessageId: uniqueIndex('messages_fts_rows_message_id_idx').on(t.messageId),
  }),
);

export const subagentRuns = sqliteTable(
  'subagent_runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    logicalAgentId: text('logical_agent_id').notNull(),
    parentToolUseId: text('parent_tool_use_id'),
    aliases: text('aliases').notNull().default('[]'),
    providerRunIds: text('provider_run_ids').notNull().default('[]'),
    status: text('status', {
      enum: ['running', 'completed', 'failed', 'stopped'],
    })
      .notNull()
      .default('running'),
    title: text('title'),
    description: text('description'),
    summary: text('summary'),
    returnedResult: text('returned_result'),
    returnedResultEmpty: integer('returned_result_empty'),
    returnedResultTruncated: integer('returned_result_truncated'),
    model: text('model'),
    reasoningEffort: text('reasoning_effort'),
    totalTokens: integer('total_tokens'),
    toolUses: integer('tool_uses'),
    durationMs: integer('duration_ms'),
    costUsd: real('cost_usd'),
    capabilities: text('capabilities').notNull().default('{}'),
    activity: text('activity').notNull().default('[]'),
    startedAt: integer('started_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    endedAt: integer('ended_at'),
    rewindAt: integer('rewind_at'),
    deletedAt: integer('deleted_at'),
  },
  (t) => ({
    byLogicalAgent: index('subagent_runs_logical_idx').on(
      t.sessionId,
      t.provider,
      t.logicalAgentId,
    ),
    bySession: index('subagent_runs_session_idx').on(
      t.sessionId,
      t.rewindAt,
      t.deletedAt,
      t.startedAt,
    ),
    byParentToolUse: index('subagent_runs_parent_tool_use_idx').on(t.sessionId, t.parentToolUseId),
  }),
);

export const subagentTranscriptEntries = sqliteTable('subagent_transcript_entries', {
  sequence: integer('sequence').primaryKey({ autoIncrement: true }),
  runId: text('run_id').notNull().references(() => subagentRuns.id, { onDelete: 'cascade' }),
  eventId: text('event_id').notNull(),
  revision: integer('revision').notNull(),
  entry: text('entry').notNull(),
}, t => [
  uniqueIndex('subagent_transcript_event_idx').on(t.runId, t.eventId),
  index('subagent_transcript_page_idx').on(t.runId, t.revision),
]);

export const subagentRunAliases = sqliteTable(
  'subagent_run_aliases',
  {
    sessionId: text('session_id')
      .notNull()
      .references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    alias: text('alias').notNull(),
    runId: text('run_id')
      .notNull()
      .references((): AnySQLiteColumn => subagentRuns.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.alias] }),
    byAlias: index('subagent_run_aliases_lookup_idx').on(
      t.sessionId,
      t.provider,
      t.alias,
      t.createdAt,
    ),
  }),
);

export const sessionPrRefs = sqliteTable(
  'session_pr_refs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['github', 'gitlab'] })
      .notNull()
      .default('github'),
    host: text('host').notNull().default('github.com'),
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    url: text('url').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    priority: integer('priority').notNull().default(0),
    manuallyAdded: integer('manually_added', { mode: 'boolean' }).notNull().default(false),
    associationSource: text('association_source').notNull().default('legacy'),
    associationOrigin: text('association_origin'),
    removedAt: integer('removed_at'),
  },
  (t) => ({
    uniqRef: uniqueIndex('uniq_session_pr_refs').on(
      t.sessionId,
      t.provider,
      t.host,
      t.owner,
      t.repo,
      t.prNumber,
    ),
    idxSessionLastSeen: index('idx_session_pr_refs_session_last_seen').on(
      t.sessionId,
      t.lastSeenAt,
    ),
  }),
);

export const sessionImports = sqliteTable(
  'session_imports',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    sourceSessionId: text('source_session_id').notNull(),
    sourceFingerprint: text('source_fingerprint'),
    sourceVersion: text('source_version'),
    mode: text('mode', { enum: ['native', 'handoff'] }).notNull(),
    status: text('status', { enum: ['importing', 'ready', 'action', 'failed'] }).notNull(),
    issue: text('issue'),
    originalCwd: text('original_cwd'),
    requestId: text('request_id'),
    importedAt: integer('imported_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    uniqSource: uniqueIndex('uniq_session_imports_source').on(t.source, t.sourceSessionId),
  }),
);

export const migrationMeta = sqliteTable('migration_meta', {
  key: text('key').primaryKey(),
  value: text('value'),
});

export const autoReviewProjections = sqliteTable('auto_review_projections', {
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  leadId: text('lead_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  revision: integer('revision').notNull().default(0),
  projectedRevision: integer('projected_revision').notNull().default(-1),
  version: integer('version').notNull().default(1),
  payload: text('payload'),
}, (t) => ({
  pk: primaryKey({ columns: [t.sessionId, t.leadId] }),
  byLead: index('auto_review_projections_lead_idx').on(t.leadId),
}));

export const migrationHistory = sqliteTable('migration_history', {
  seq: integer('seq').primaryKey(),
  fileName: text('file_name').notNull(),
  contentHash: text('content_hash').notNull(),
  appliedAt: integer('applied_at').notNull(),
});

export const accountUsageSnapshots = sqliteTable('account_usage_snapshots', {
  agentKind: text('agent_kind').primaryKey(),
  snapshot: text('snapshot').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const imNotificationOrigins = sqliteTable(
  'im_notification_origins',
  {
    channel: text('channel').notNull(),
    botContextId: text('bot_context_id').notNull(),
    userId: text('user_id').notNull(),
    messageId: text('message_id').notNull(),
    chatId: text('chat_id').notNull(),
    sessionId: text('session_id').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.channel, t.botContextId, t.userId, t.messageId] }) }),
);

export const imBindings = sqliteTable(
  'im_bindings',
  {
    channel: text('channel').notNull(),
    botContextId: text('bot_context_id').notNull(),
    userId: text('user_id').notNull(),
    scopeKey: text('scope_key').notNull().default(''),
    targetSessionId: text('target_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    attachedAt: integer('attached_at').notNull(),
    attachedViaCardMessageId: text('attached_via_card_message_id'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.channel, t.botContextId, t.userId, t.scopeKey] }),
    idxTarget: index('idx_im_bindings_target').on(t.targetSessionId),
  }),
);

export const wechatSyncState = sqliteTable(
  'wechat_sync_state',
  {
    bindingEpoch: text('binding_epoch').primaryKey(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
    syncCursor: text('sync_cursor').notNull().default(''),
    lastPollAt: integer('last_poll_at'),
    lastErrorCode: text('last_error_code'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    oneActiveEpoch: uniqueIndex('uniq_wechat_sync_active')
      .on(t.isActive)
      .where(sql`${t.isActive} = 1`),
  }),
);

export const wechatInbox = sqliteTable(
  'wechat_inbox',
  {
    id: text('id').primaryKey(),
    bindingEpoch: text('binding_epoch')
      .notNull()
      .references(() => wechatSyncState.bindingEpoch, { onDelete: 'cascade' }),
    platformMessageId: text('platform_message_id').notNull(),
    platformSeq: integer('platform_seq').notNull(),
    peerId: text('peer_id').notNull(),
    receivedAt: integer('received_at').notNull(),
    platformCreatedAt: integer('platform_created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    status: text('status', {
      enum: [
        'pending',
        'dispatching',
        'accepted_running',
        'waiting_desktop',
        'delivery_pending',
        'completed',
        'interrupted',
        'cancelled',
        'expired',
        'failed_terminal',
        'rejected_overload',
      ],
    })
      .notNull()
      .default('pending'),
    leaseUntil: integer('lease_until'),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    conversationEpoch: integer('conversation_epoch').notNull().default(0),
    payloadJson: text('payload_json').notNull(),
    contextNonce: text('context_nonce').notNull(),
    contextCiphertext: text('context_ciphertext').notNull(),
    contextTag: text('context_tag').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastErrorCode: text('last_error_code'),
  },
  (t) => ({
    platformMessage: uniqueIndex('uniq_wechat_inbox_platform_message').on(
      t.bindingEpoch,
      t.platformMessageId,
    ),
    byQueue: index('idx_wechat_inbox_queue').on(t.bindingEpoch, t.status, t.receivedAt),
    byLease: index('idx_wechat_inbox_lease').on(t.bindingEpoch, t.leaseUntil),
    byConversation: index('idx_wechat_inbox_conversation').on(
      t.bindingEpoch,
      t.peerId,
      t.conversationEpoch,
    ),
    oneRunningPerSession: uniqueIndex('uniq_wechat_inbox_running_session')
      .on(t.bindingEpoch, t.sessionId)
      .where(
        sql`${t.sessionId} IS NOT NULL AND ${t.status} IN ('dispatching', 'accepted_running', 'waiting_desktop', 'delivery_pending')`,
      ),
  }),
);

export const wechatOutbox = sqliteTable(
  'wechat_outbox',
  {
    id: text('id').primaryKey(),
    bindingEpoch: text('binding_epoch')
      .notNull()
      .references(() => wechatSyncState.bindingEpoch, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => wechatInbox.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    kind: text('kind', { enum: ['final', 'error', 'interrupted', 'overload'] }).notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    text: text('text').notNull(),
    mediaJson: text('media_json').notNull().default('[]'),
    status: text('status', {
      enum: ['pending', 'sending', 'delivered', 'failed_terminal'],
    })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextRetryAt: integer('next_retry_at').notNull(),
    createdAt: integer('created_at').notNull(),
    deliveredAt: integer('delivered_at'),
  },
  (t) => ({
    clientId: uniqueIndex('uniq_wechat_outbox_client_id').on(t.bindingEpoch, t.clientId),
    byDelivery: index('idx_wechat_outbox_delivery').on(t.bindingEpoch, t.status, t.nextRetryAt),
    byTask: index('idx_wechat_outbox_task').on(t.bindingEpoch, t.taskId, t.chunkIndex),
  }),
);

export const wechatFileAttachments = sqliteTable(
  'wechat_file_attachments',
  {
    id: text('id').primaryKey(),
    bindingEpoch: text('binding_epoch')
      .notNull()
      .references(() => wechatSyncState.bindingEpoch, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => wechatInbox.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    absPath: text('abs_path').notNull(),
    originalName: text('original_name').notNull(),
    mimeType: text('mime_type').notNull(),
    bytes: integer('bytes').notNull(),
    status: text('status', { enum: ['staged', 'promoted', 'released'] })
      .notNull()
      .default('staged'),
    promotedAt: integer('promoted_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    byTask: index('idx_wechat_file_attachments_task').on(t.bindingEpoch, t.taskId),
  }),
);

export const schedules = sqliteTable(
  'schedules',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    prompt: text('prompt').notNull(),
    jobType: text('job_type', { enum: ['prompt', 'issue-triage'] })
      .notNull()
      .default('prompt'),
    jobConfig: text('job_config'),
    executionMode: text('execution_mode', { enum: ['agent', 'script'] })
      .notNull()
      .default('agent'),
    scriptConfig: text('script_config'),
    webhookTrigger: text('webhook_trigger'),
    source: text('source').default('user'),
    projectConfigId: text('project_config_id'),
    legacySessionFallback: integer('legacy_session_fallback', { mode: 'boolean' })
      .notNull()
      .default(false),
    kind: text('kind', { enum: ['cron'] })
      .notNull()
      .default('cron'),
    cronExpr: text('cron_expr').notNull(),
    timezone: text('timezone').notNull(),
    recurring: integer('recurring', { mode: 'boolean' }).notNull().default(true),
    manual: integer('manual', { mode: 'boolean' }).notNull().default(false),
    intervalMs: integer('interval_ms'),
    agentKind: text('agent_kind', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    modelAgentKind: text('model_agent_kind', { enum: ['claude-code', 'codex', 'pi', 'acp'] }),
    modelAgentDeviceId: text('model_agent_device_id'),
    inheritedProjectDir: text('inherited_project_dir'),
    model: text('model'),
    providerId: text('provider_id'),
    agentDeviceId: text('agent_device_id'),
    effort: text('effort', {
      enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    }),
    modelGroup: text('model_group'),
    fastMode: speedSetting('fast_mode').notNull().default(false),
    workingDir: text('working_dir'),
    workspaceKind: text('workspace_kind', { enum: ['project', 'dialogue'] })
      .notNull()
      .default('project'),
    useWorktree: integer('use_worktree', { mode: 'boolean' }).notNull().default(false),
    targetSessionId: text('target_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    persistentSession: integer('persistent_session', { mode: 'boolean' }).notNull().default(false),
    silentWhenIdle: integer('silent_when_idle', { mode: 'boolean' }).notNull().default(false),
    prTrigger: text('pr_trigger'),
    preRunHookCommand: text('pre_run_hook_command'),
    preRunHookTimeoutMs: integer('pre_run_hook_timeout_ms'),
    preRunPluginId: text('pre_run_plugin_id'),
    primaryHostKey: text('primary_host_key'),
    preRunPluginOnFailure: text('pre_run_plugin_on_failure'),
    groupDelivery: text('group_delivery'),
    skipLogSessionId: text('skip_log_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'set null',
    }),
    notifyDesktop: integer('notify_desktop', { mode: 'boolean' }).notNull().default(true),
    notifyFeishu: integer('notify_feishu', { mode: 'boolean' }).notNull().default(false),
    notifyWecomGroup: integer('notify_wecom_group', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: ['active', 'paused', 'expired'] })
      .notNull()
      .default('active'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    scheduleRevision: integer('schedule_revision').notNull().default(0),
    lastFiredAt: integer('last_fired_at'),
    lastFinishedAt: integer('last_finished_at'),
    nextFireAt: integer('next_fire_at'),
    expireAt: integer('expire_at'),
  },
  (t) => ({
    idxActiveNext: index('idx_schedules_active_next').on(t.status, t.nextFireAt),
    idxTargetSession: index('idx_schedules_target_session').on(t.targetSessionId),
  }),
);

export const sessionGoals = sqliteTable(
  'session_goals',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
    objective: text('objective').notNull(),
    status: text('status', {
      enum: ['active', 'paused', 'blocked', 'complete', 'budgetLimited', 'usageLimited'],
    })
      .notNull()
      .default('active'),
    budgetTokens: integer('budget_tokens'),
    maxTurns: integer('max_turns'),
    noProgressLimit: integer('no_progress_limit'),
    turnsUsed: integer('turns_used').notNull().default(0),
    tokensUsed: integer('tokens_used').notNull().default(0),
    noProgressStreak: integer('no_progress_streak').notNull().default(0),
    usageResetAt: integer('usage_reset_at'),
    networkFirstFailedAt: integer('network_first_failed_at'),
    networkOnlineAttempts: integer('network_online_attempts').notNull().default(0),
    lastReason: text('last_reason'),
    agentKind: text('agent_kind', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    startedAt: integer('started_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxStatus: index('idx_session_goals_status').on(t.status),
  }),
);

export const recentWorkdirs = sqliteTable(
  'recent_workdirs',
  {
    path: text('path').primaryKey(),
    lastUsedAt: integer('last_used_at').notNull(),
  },
  (t) => ({
    idxLastUsedAt: index('idx_recent_workdirs_last_used_at').on(t.lastUsedAt),
  }),
);

export const projectAliases = sqliteTable(
  'project_aliases',
  {
    projectKey: text('project_key').primaryKey(),
    alias: text('alias').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxUpdatedAt: index('idx_project_aliases_updated_at').on(t.updatedAt),
  }),
);

export const projectAutomationConsents = sqliteTable('project_automation_consents', {
  workingDir: text('working_dir').primaryKey(),
  consentedAt: integer('consented_at').notNull(),
  configHash: text('config_hash').notNull(),
});

export const scheduleRuns = sqliteTable(
  'schedule_runs',
  {
    id: text('id').primaryKey(),
    scheduleId: text('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    firedAt: integer('fired_at').notNull(),
    finishedAt: integer('finished_at'),
    status: text('status', {
      enum: ['running', 'success', 'failed', 'aborted', 'interrupted', 'skipped'],
    }).notNull(),
    errorMsg: text('error_msg'),
    costUsd: real('cost_usd').notNull().default(0),
    estimatedValueUsd: real('estimated_value_usd').notNull().default(0),
    costAmount: real('cost_amount').notNull().default(0),
    estimatedValueAmount: real('estimated_value_amount').notNull().default(0),
    otherEstimatedValueAmount: real('other_estimated_value_amount').notNull().default(0),
    costCurrency: text('cost_currency', { enum: ['CNY', 'USD'] }),
    costIsApproximate: integer('cost_is_approximate', { mode: 'boolean' }).notNull().default(false),
    costAttribution: text('cost_attribution', {
      enum: ['exact', 'direct', 'mixed', 'zero', 'unavailable', 'legacy'],
    })
      .notNull()
      .default('legacy'),
    resultText: text('result_text'),
    preRunHookResult: text('pre_run_hook_result'),
    triggerSource: text('trigger_source'),
    mrObservation: text('mr_observation', { mode: 'json' }).$type<MrRunObservation>(),
    readAt: integer('read_at'),
    heartbeatAt: integer('heartbeat_at'),
  },
  (t) => ({
    idxBySchedule: index('idx_schedule_runs_schedule').on(t.scheduleId, t.firedAt),
    idxMrObservation: index('idx_schedule_runs_mr_observation')
      .on(t.scheduleId, t.status, t.firedAt, t.id)
      .where(sql`${t.mrObservation} IS NOT NULL`),
    idxRunningSchedule: index('idx_schedule_runs_running_schedule')
      .on(t.scheduleId)
      .where(sql`${t.status} = 'running'`),
    idxRunningHeartbeat: index('idx_schedule_runs_running_heartbeat')
      .on(t.heartbeatAt)
      .where(sql`${t.status} = 'running' AND ${t.heartbeatAt} IS NOT NULL`),
    idxRunningLegacy: index('idx_schedule_runs_running_legacy')
      .on(t.firedAt)
      .where(sql`${t.status} = 'running' AND ${t.heartbeatAt} IS NULL`),
    idxUnreadTerminal: index('idx_schedule_runs_unread_terminal')
      .on(t.scheduleId, t.status, t.firedAt)
      .where(
        sql`${t.readAt} IS NULL AND ${t.status} IN ('success', 'failed', 'aborted', 'interrupted')`,
      ),
    idxSessionLatest: index('idx_schedule_runs_session_latest')
      .on(t.sessionId, t.firedAt, t.id)
      .where(sql`${t.sessionId} IS NOT NULL`),
  }),
);

export const scheduleSessionLatestRuns = sqliteTable(
  'schedule_session_latest_runs',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => scheduleRuns.id, { onDelete: 'cascade' }),
    firedAt: integer('fired_at').notNull(),
  },
  (t) => ({
    idxRun: uniqueIndex('idx_schedule_session_latest_runs_run').on(t.runId),
  }),
);

export const embeddingJobs = sqliteTable(
  'embedding_jobs',
  {
    rowid: integer('rowid').primaryKey({ autoIncrement: true }),
    source: text('source').notNull(),
    sourceId: text('source_id').notNull(),
    chunkIndex: integer('chunk_index').notNull().default(0),
    modelId: text('model_id').notNull(),
    vecTable: text('vec_table').notNull(),
    status: text('status', { enum: ['pending', 'running', 'done', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    scheduledAt: integer('scheduled_at').notNull(),
    lockedAt: integer('locked_at'),
  },
  (t) => ({
    uniqJob: uniqueIndex('uniq_embedding_jobs_natural').on(
      t.source,
      t.sourceId,
      t.chunkIndex,
      t.modelId,
    ),
    idxStatusScheduled: index('idx_embedding_jobs_status_scheduled').on(t.status, t.scheduledAt),
    idxSourceId: index('idx_embedding_jobs_source_id').on(t.source, t.sourceId),
  }),
);

export const deletedChatVectorRows = sqliteTable('deleted_chat_vector_rows', {
  rowid: integer('rowid').primaryKey(),
});

export const vecTableMeta = sqliteTable('vec_table_meta', {
  vecTable: text('vec_table').primaryKey(),
  source: text('source').notNull(),
  modelId: text('model_id').notNull(),
  dim: integer('dim').notNull(),
  registeredAt: integer('registered_at').notNull(),
  notes: text('notes'),
});

export const embeddingMeta = sqliteTable('embedding_meta', {
  key: text('key').primaryKey(),
  value: text('value'),
});

export const dailySpend = sqliteTable(
  'daily_spend',
  {
    day: text('day').notNull(),
    costUsd: real('cost_usd').notNull().default(0),
    costAmount: real('cost_amount').notNull().default(0),
    costCurrency: text('cost_currency', { enum: ['CNY', 'USD'] })
      .notNull()
      .default('USD'),
    costIsApproximate: integer('cost_is_approximate', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.costCurrency] }),
  }),
);

export const auxiliaryUsageReceipts = sqliteTable('auxiliary_usage_receipts', {
  receiptId: text('receipt_id').primaryKey(),
  providerId: text('provider_id').notNull(),
  model: text('model').notNull(),
  source: text('source').notNull(),
  harness: text('harness').notNull().default('unknown'),
  sessionId: text('session_id'),
  transport: text('transport').notNull(),
  day: text('day').notNull(),
  recordedAt: integer('recorded_at').notNull(),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheCreateTokens: integer('cache_create_tokens'),
}, t => ({ dayIndex: index('auxiliary_usage_receipts_day_idx').on(t.day) }));

export const piUsageReceipts = sqliteTable('pi_usage_receipts', {
  sessionId: text('session_id').notNull(),
  settlementId: text('settlement_id').notNull(),
  receiptId: text('receipt_id').notNull(),
  recordedAt: integer('recorded_at').notNull(),
  priced: integer('priced', { mode: 'boolean' }).notNull().default(false),
  pricingPayload: text('pricing_payload'),
}, t => ({
  pk: primaryKey({ columns: [t.sessionId, t.settlementId, t.receiptId] }),
  pending: index('pi_usage_receipts_pending_idx').on(t.priced),
}));

export const dailyModelUsage = sqliteTable(
  'daily_model_usage',
  {
    day: text('day').notNull(),
    agentKind: text('agent_kind').notNull(),
    model: text('model').notNull(),
    costUsd: real('cost_usd').notNull().default(0),
    costAmount: real('cost_amount').notNull().default(0),
    costCurrency: text('cost_currency', { enum: ['CNY', 'USD'] })
      .notNull()
      .default('USD'),
    costIsApproximate: integer('cost_is_approximate', { mode: 'boolean' }).notNull().default(false),
    acpMissingPrice: integer('acp_missing_price', { mode: 'boolean' }),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheCreateTokens: integer('cache_create_tokens').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.agentKind, t.model, t.costCurrency] }),
  }),
);

export const dailyTokenAttribution = sqliteTable('daily_token_attribution', {
  day: text('day').notNull(),
  provider: text('provider').notNull(),
  billingSource: text('billing_source').notNull(),
  model: text('model').notNull(),
  harness: text('harness').notNull().default('unknown'),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cacheReadTokens: integer('cache_read_tokens').notNull(),
  cacheCreateTokens: integer('cache_create_tokens').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.day, t.provider, t.billingSource, t.model, t.harness] }) }));

export const tokenReportingWindow = sqliteTable('token_reporting_window', {
  id: integer('id').primaryKey(),
  generation: text('generation').notNull(),
  day: text('day').notNull(),
  startsAt: integer('starts_at').notNull(),
});

export const tokenReportingFirstDay = sqliteTable('token_reporting_first_day', {
  provider: text('provider').notNull(),
  billing: text('billing').notNull(),
  model: text('model').notNull(),
  harness: text('harness').notNull().default('unknown'),
  generation: text('generation').notNull(),
  input: integer('input').notNull(),
  output: integer('output').notNull(),
  cacheRead: integer('cache_read').notNull(),
  cacheWrite: integer('cache_write').notNull(),
}, t => ({ pk: primaryKey({ columns: [t.provider, t.billing, t.model, t.harness] }) }));

export const dailySessionUsage = sqliteTable(
  'daily_session_usage',
  {
    day: text('day').notNull(),
    sessionId: text('session_id').notNull(),
    tokens: integer('tokens').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.sessionId] }),
  }),
);

export const skillUsageSources = sqliteTable(
  'skill_usage_sources',
  {
    rawFilePath: text('raw_file_path').primaryKey(),
    analyzerVersion: text('analyzer_version').notNull().default('6'),
    agentKind: text('agent_kind', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    sessionId: text('session_id').notNull(),
    sdkSessionId: text('sdk_session_id').notNull(),
    mtimeMs: integer('mtime_ms').notNull().default(0),
    sizeBytes: integer('size_bytes').notNull().default(0),
    lastScannedAt: integer('last_scanned_at').notNull(),
    status: text('status', { enum: ['ok', 'failed'] })
      .notNull()
      .default('ok'),
    error: text('error'),
  },
  (t) => ({
    bySession: index('idx_skill_usage_sources_session').on(t.sessionId),
    bySdkSession: index('idx_skill_usage_sources_sdk_session').on(t.sdkSessionId),
  }),
);

export const skillUsageExposures = sqliteTable(
  'skill_usage_exposures',
  {
    id: text('id').primaryKey(),
    analyzerVersion: text('analyzer_version').notNull().default('6'),
    rawFilePath: text('raw_file_path')
      .notNull()
      .references(() => skillUsageSources.rawFilePath, { onDelete: 'cascade' }),
    rawLineNo: integer('raw_line_no').notNull(),
    sessionId: text('session_id').notNull(),
    sdkSessionId: text('sdk_session_id').notNull(),
    agentKind: text('agent_kind', { enum: ['claude-code', 'codex', 'pi', 'acp'] }).notNull(),
    skillName: text('skill_name').notNull(),
    skillPath: text('skill_path'),
    skillDocumentHash: text('skill_document_hash'),
    exposureContentHash: text('exposure_content_hash').notNull(),
    documentHashSource: text('document_hash_source', {
      enum: ['transcript_skill_content', 'transcript_file_read', 'unavailable'],
    }).notNull(),
    source: text('source', {
      enum: [
        'claude_skill_tool',
        'claude_invoked_skill_attachment',
        'claude_skill_content_injection',
        'claude_skill_file_read',
        'codex_skill_injection',
        'codex_skill_file_read',
        'pi_skill_injection',
        'pi_skill_file_read',
        'acp_skill_invocation',
        'acp_skill_tool',
        'acp_skill_file_read',
      ],
    }).notNull(),
    toolUseId: text('tool_use_id'),
    seenAt: integer('seen_at').notNull(),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    repeatedToolCallCount: integer('repeated_tool_call_count').notNull().default(0),
    toolErrorCount: integer('tool_error_count').notNull().default(0),
    commandCallCount: integer('command_call_count').notNull().default(0),
    commandFailureCount: integer('command_failure_count').notNull().default(0),
  },
  (t) => ({
    bySkillVersion: index('idx_skill_usage_exposures_skill_document_version').on(
      t.analyzerVersion,
      t.skillName,
      t.skillDocumentHash,
    ),
    bySkillRecent: index('idx_skill_usage_exposures_skill_recent').on(
      t.skillName,
      t.analyzerVersion,
      t.seenAt,
    ),
    bySkillRecentAnyVersion: index('idx_skill_usage_exposures_skill_recent_any_version').on(
      t.skillName,
      t.seenAt,
    ),
    byAnalyzerRecentSource: index('idx_skill_usage_exposures_analyzer_recent_source').on(
      t.analyzerVersion,
      t.seenAt,
      t.rawFilePath,
    ),
    bySession: index('idx_skill_usage_exposures_session').on(t.sessionId),
    byRawFile: index('idx_skill_usage_exposures_raw_file').on(t.rawFilePath),
  }),
);

export const customProviders = sqliteTable(
  'custom_providers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    runtimes: text('runtimes').notNull().default('{}'),
    auth: text('auth'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxSortOrder: index('idx_custom_providers_sort_order').on(t.sortOrder),
  }),
);

export const customMcpServers = sqliteTable(
  'custom_mcp_servers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    transport: text('transport').notNull(),
    url: text('url').notNull(),
    headers: text('headers').notNull().default('{}'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    idxSortOrder: index('idx_custom_mcp_servers_sort_order').on(t.sortOrder),
  }),
);

export const rightSidebarTabs = sqliteTable(
  'right_sidebar_tabs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    position: integer('position').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
    state: text('state').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    bySession: index('right_sidebar_tabs_session_idx').on(t.sessionId, t.position),
    uniqSubagents: uniqueIndex('right_sidebar_tabs_subagents_singleton_idx')
      .on(t.sessionId)
      .where(sql`${t.kind} = 'subagents'`),
    uniqBotArtifacts: uniqueIndex('right_sidebar_tabs_bot_artifacts_singleton_idx')
      .on(t.sessionId)
      .where(sql`${t.kind} = 'bot-artifacts'`),
  }),
);

export const agentInputQueueSnapshots = sqliteTable('agent_input_queue_snapshots', {
  sessionId: text('session_id')
    .references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
  payload: text('payload').notNull(),
  updatedAt: integer('updated_at').notNull(),
  source: text('source'),
  messageId: text('message_id'),
  authority: text('authority'),
  phase: text('phase', { enum: ['pending', 'claimed', 'settled'] }),
  targetSessionId: text('target_session_id'),
  targetClientId: text('target_client_id'),
}, t => ({
  session: uniqueIndex('agent_input_queue_snapshots_session_idx').on(t.sessionId),
  ingress: uniqueIndex('task_inbox_ingress_key_idx').on(t.source, t.messageId),
  pending: index('task_inbox_ingress_pending_idx').on(t.source, t.phase, t.updatedAt),
  receipt: uniqueIndex('task_inbox_receipt_idx').on(t.targetSessionId, t.targetClientId),
  owner: check('task_inbox_owner_check', sql`(
    ${t.sessionId} IS NOT NULL AND ${t.source} IS NULL AND ${t.messageId} IS NULL AND ${t.authority} IS NULL AND ${t.phase} IS NULL AND ${t.targetSessionId} IS NULL AND ${t.targetClientId} IS NULL
  ) OR (
    ${t.sessionId} IS NULL AND ${t.source} IS NOT NULL AND ${t.messageId} IS NOT NULL AND ${t.authority} IS NOT NULL AND ${t.phase} IS NOT NULL
    AND ${t.phase} IN ('pending', 'claimed', 'settled')
    AND ((${t.targetSessionId} IS NULL AND ${t.targetClientId} IS NULL) OR (${t.phase} <> 'pending' AND ${t.targetSessionId} IS NOT NULL AND ${t.targetClientId} IS NOT NULL))
  )`),
}));

export const taskInboxWaits = sqliteTable('task_inbox_waits', {
  sessionId: text('session_id').notNull().references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
  waitId: text('wait_id').notNull(),
  clearedAt: integer('cleared_at'),
  executorId: text('executor_id').notNull(),
  eventType: text('event_type').notNull(),
  state: text('state', { enum: ['waiting', 'matched', 'cancelled'] }).notNull(),
  matchedEventId: text('matched_event_id'),
  createdAt: integer('created_at').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.sessionId, t.waitId] }),
  stateCheck: check('task_inbox_wait_state_check', sql`(${t.state} = 'waiting' AND ${t.matchedEventId} IS NULL) OR (${t.state} = 'matched' AND ${t.matchedEventId} IS NOT NULL) OR ${t.state} = 'cancelled'`),
}));

export const taskInboxObservations = sqliteTable('task_inbox_observations', {
  sessionId: text('session_id').notNull().references((): AnySQLiteColumn => sessions.id, { onDelete: 'cascade' }),
  waitId: text('wait_id').notNull(),
  eventId: text('event_id').notNull(),
  clearedAt: integer('cleared_at'),
  executorId: text('executor_id').notNull(),
  eventType: text('event_type').notNull(),
  result: text('result').notNull(),
  receivedAt: integer('received_at').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.sessionId, t.waitId, t.eventId] }),
}));
export const deviceLinkOwnership = sqliteTable('device_link_ownership', {
  id: integer('id').primaryKey(),
  ownerId: text('owner_id').notNull(),
  ownerPid: integer('owner_pid').notNull(),
  ownerLabel: text('owner_label'),
  heartbeatAt: integer('heartbeat_at').notNull(),
});

export const mediaBlobs = sqliteTable('media_blobs', {
  hash: text('hash').primaryKey(),
  ext: text('ext').notNull(),
  mimeType: text('mime_type').notNull(),
  bytes: integer('bytes').notNull(),
  isCache: integer('is_cache', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  lastAccessAt: integer('last_access_at').notNull(),
});

export const mediaRefs = sqliteTable(
  'media_refs',
  {
    id: text('id').primaryKey(),
    hash: text('hash')
      .notNull()
      .references((): AnySQLiteColumn => mediaBlobs.hash, { onDelete: 'cascade' }),
    refKind: text('ref_kind').notNull(),
    refId: text('ref_id').notNull(),
    originSessionId: text('origin_session_id'),
    originKind: text('origin_kind'),
    originId: text('origin_id'),
    label: text('label'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    byHash: index('media_refs_hash_idx').on(t.hash),
    byRef: index('media_refs_ref_idx').on(t.refKind, t.refId),
  }),
);

export const mediaInvocations = sqliteTable(
  'media_invocations',
  {
    id: text('id').primaryKey(),
    owner: text('owner').notNull(),
    modelId: text('model_id').notNull(),
    capability: text('capability').notNull(),
    guideRevision: text('guide_revision').notNull(),
    guideJson: text('guide_json').notNull(),
    state: text('state', {
      enum: ['prepared', 'submitting', 'pending', 'complete', 'failed', 'unknown'],
    }).notNull(),
    taskId: text('task_id'),
    responseJson: text('response_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    byOwnerCreatedAt: index('media_invocations_owner_created_at_idx').on(t.owner, t.createdAt),
    byOwnerState: index('media_invocations_owner_state_idx').on(t.owner, t.state),
  }),
);

export const videoSettlements = sqliteTable('video_settlements', {
  ref: text('ref').primaryKey(),
  owner: text('owner').notNull(),
  taskId: text('task_id').notNull(),
  gatewayOrigin: text('gateway_origin').notNull(),
  pollPath: text('poll_path').notNull(),
  model: text('model').notNull(),
  providerName: text('provider_name'),
  sessionId: text('session_id'),
  userClientId: text('user_client_id'),
  scheduleId: text('schedule_id'),
  createdAt: integer('created_at').notNull(),
  observedAt: integer('observed_at').notNull(),
  attempt: integer('attempt').notNull(),
  nextCheckAt: integer('next_check_at'),
  currency: text('currency', { enum: ['CNY', 'USD'] }).notNull(),
  state: text('state', { enum: ['pending', 'complete'] }).notNull(),
  chargedAmount: text('charged_amount'),
  settlementId: text('settlement_id'),
  outcome: text('outcome'),
}, t => ({
  byTask: uniqueIndex('video_settlements_owner_task_idx').on(t.owner, t.gatewayOrigin, t.pollPath),
  byDue: index('video_settlements_owner_due_idx').on(t.owner, t.state, t.nextCheckAt),
  byTurn: index('video_settlements_owner_turn_idx').on(t.owner, t.sessionId, t.userClientId),
}));

export const ghostCards = sqliteTable(
  'ghost_cards',
  {
    callId: text('call_id').primaryKey(),
    ghostId: text('ghost_id').notNull(),
    sessionId: text('session_id'),
    html: text('html').notNull(),
    height: integer('height').notNull(),
    v: integer('v').notNull().default(1),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    byUpdatedAt: index('ghost_cards_updated_at_idx').on(t.updatedAt),
    bySessionId: index('ghost_cards_session_id_idx').on(t.sessionId),
  }),
);

export const hookGroupMessages = sqliteTable(
  'hook_group_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    provider: text('provider').notNull(),
    chatId: text('chat_id').notNull(),
    threadId: text('thread_id').notNull().default(''),
    messageId: text('message_id').notNull(),
    chatName: text('chat_name'),
    author: text('author').notNull(),
    isBot: integer('is_bot').notNull().default(0),
    text: text('text').notNull(),
    fileNames: text('file_names'),
    imageRefs: text('image_refs'),
    sentAt: integer('sent_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => ({
    byMessage: uniqueIndex('hook_group_messages_msg_idx').on(
      t.provider,
      t.chatId,
      t.threadId,
      t.messageId,
    ),
    byWindow: index('hook_group_messages_window_idx').on(t.provider, t.chatId, t.threadId, t.id),
  }),
);

export const hookGroupMessageStats = sqliteTable('hook_group_message_stats', {
  provider: text('provider').primaryKey(),
  rowCount: integer('row_count').notNull(),
  textBytes: integer('text_bytes').notNull(),
});

export const hookGroupContextCursors = sqliteTable(
  'hook_group_context_cursors',
  {
    provider: text('provider').notNull(),
    cursorKey: text('cursor_key').notNull(),
    cursorId: integer('cursor_id').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.provider, t.cursorKey] }),
    byUpdatedAt: index('hook_group_context_cursors_updated_at_idx').on(t.updatedAt),
  }),
);

export const taskTags = sqliteTable(
  'task_tags',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    nameCustomized: integer('name_customized', { mode: 'boolean' }).notNull().default(false),
    color: text('color').notNull(),
    favoriteOrder: integer('favorite_order'),
    sortOrder: integer('sort_order'),
    revision: integer('revision').notNull().default(1),
  },
  (t) => ({ nameUnique: uniqueIndex('task_tags_name_idx').on(t.name) }),
);

export const sessionTaskTags = sqliteTable(
  'session_task_tags',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => taskTags.id, { onDelete: 'cascade' }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.sessionId, t.tagId] }),
    byTag: index('session_task_tags_tag_idx').on(t.tagId),
  }),
);

export const pluginTaskRequests = sqliteTable('plugin_task_requests', {
  id: text('id').primaryKey(),
  pluginId: text('plugin_id').notNull(),
  operation: text('operation', { enum: ['create', 'createPage', 'send', 'target', 'imPermission', 'followUp'] }).notNull(),
  targetId: text('target_id').notNull(),
  requestKey: text('request_key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  payload: text('payload').notNull(),
  revision: integer('revision').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  uniqueIndex('plugin_task_request_key').on(table.pluginId, table.operation, table.targetId, table.requestKey),
  index('plugin_task_target').on(table.targetId, table.pluginId),
]);

export const githubObservations = sqliteTable('github_observations', {
  key: text('key').primaryKey(),
  state: text('state').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
