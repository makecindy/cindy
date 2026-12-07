import { PROJECT_ARCHIVE_GUARD_SQL, type ProjectArchiveGuard } from '../../projectArchiveGuard.js';
import { deleteDeletedSessionViewStates, saveMcpAppViewState } from './mcpAppViewState.js';
import { fastModeFromStorage, fastModeToStorage } from '@cindy/maker-shared';
import { groupLaneGuestPolicy } from '@cindy/maker-shared/botGroupChat';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { runPluginUsageTransaction } from './pluginUsageTx.js';
import { runSessionImportTransaction } from './sessionImportTx.js';
import { registerPluginPage, updatePluginPage } from './pluginPageRegistration.js';
import { runTaskTagsTransaction } from './taskTagsTx.js';
import { botsPruneEmptyLegacyRoutineHistory } from './botLegacyRoutineHistoryTx.js';
import { recordMediaSpend } from './mediaSpendTx.js';
import { writeModelUsage, type ModelUsageWrite } from './modelUsageTx.js';
import { recordPiUsage } from './piUsageTx.js';
import { batchAutoReviewProjection, readAutoReviewProjectionTransaction } from '../../autoReviewProjection.js';
import { CLOSE_SHARED_TASKS_FOR_SESSION_SQL } from '../../sharedTaskClosureSql.js';
import { IDLE_ARCHIVE_GUARD_SQL } from '../../../task-management/eligibility.js';
import { assertSessionDeleteTarget, COMMITTED_SIDE_CHAT_WORKER_SQL, ORCA_WORKER_LINK_TEAM_SQL, SIDE_CHAT_CLOSE_TARGET_SQL } from '../../sessionDeleteTarget.js';
import { botProfileModelSelectionChanged } from '../../../../shared/botModelChain.js';
import { dbToMakerEngineKind } from '../../../../shared/agentKindConversion.js';
import { parseScheduledModelBaseline } from '../../../../shared/scheduledModelBaseline.js';
import { normalizeBotName } from '../../../../shared/botCreation.js';
import { inferBotTemplatePresetId } from '../../../../shared/botTemplatePreset.js';
import { isEditableVisibleUserRow, isSyntheticUserMessageContent } from '../../../../shared/interruptedTurn.js';
// inproc 回滚口：仅在 XDT_DB_INPROC=true 时使用。
// 默认热路径走 file worker（dbWorker.ts + dispatcher），这里要和同名 tx handler 保持一致。

import type Database from 'better-sqlite3';

import type { DbTxName, SessionsSetTerminalStatusResult } from '../../client/tx/types.js';
import { runChatCacheTransaction, type ChatCacheTransaction } from './chatCacheTx.js';
import { computeForkSourceMessagesDigest, type ForkSourceMessage } from '../../forkRecoverySnapshot.js';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir.js';
import {
  wechatActivateBindingEpoch,
  wechatCancelForCommand,
  wechatCloseBindingEpoch,
  wechatCommitInterrupted,
  wechatCommitPreDispatchFailure,
  wechatCommitPollBatch,
  wechatCommitTerminal,
  wechatExpirePendingTasks,
  wechatLeaseNextTask,
  wechatMarkAccepted,
  wechatMarkOutboxDelivered,
  wechatPromoteTaskAttachments,
  wechatRefreshOutboxContexts,
  wechatRecordOutboxFailure,
  wechatReleaseDispatch,
  wechatSetWaitingDesktop,
  wechatStopAll,
  wechatUnbindCleanup,
} from './wechatTx.js';
import {
  botGroupsAppendMessage,
  botGroupsArchiveLanes,
  botGroupsCreate,
  botGroupsCreatePlan,
  botGroupsDelete,
  botGroupsRemovePlanStep,
  botGroupsSetMembers,
  botGroupsSettleStep,
} from './botGroupsTx.js';
import type {
  BotGroupsCreateLaneArgs,
  BotGroupsCreateLaneResult,
  BotsArchiveChannelLanesArgs,
  BotsCreateChannelLaneArgs,
  BotsCreateThreadLaneArgs,
} from '../../client/tx/types.js';

const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = [1_000, 5_000, 30_000, 5 * 60_000, 30 * 60_000];

export function tx(db: Database.Database, args: unknown): unknown {
  const name = expectString(asRecord(args, 'tx args').name, 'name');
  return batchAutoReviewProjection(db, name, () => dispatchTransaction(db, args));
}

function dispatchTransaction(db: Database.Database, args: unknown): unknown {
  const payload = asRecord(args, 'tx args');
  const name = expectString(payload.name, 'name') as DbTxName;
  const txArgs = payload.args;

  switch (name) {
    case 'usage.recordModelUsage':
      return db.transaction(() => writeModelUsage(db, txArgs as ModelUsageWrite))();
    case 'usage.recordPiUsage':
      return recordPiUsage(db, txArgs as import('./piUsageTx.js').PiUsageWrite[]);
    case 'chatCache.execute':
      return runChatCacheTransaction(db, txArgs as ChatCacheTransaction);
    case 'usage.recordMediaSpend':
      return recordMediaSpend(db, txArgs as import('../../client/tx/types.js').MediaSpendArgs);
    case 'authorization.readProjection':
      return readAutoReviewProjectionTransaction(db, txArgs);
    case 'rewind.commit':
      return rewindCommit(db, txArgs);
    case 'session.treeRehydrate':
      return sessionTreeRehydrate(db, txArgs);
    case 'fork.session':
      return forkSession(db, txArgs);
    case 'embedding.markDone':
      return embeddingMarkDone(db, txArgs);
    case 'embedding.commit':
      return embeddingCommit(db, txArgs);
    case 'embedding.recordFailures':
      return embeddingRecordFailures(db, txArgs);
    case 'embedding.enqueue':
      return embeddingEnqueue(db, txArgs);
    case 'orca.reserveWorkerCreation':
      return orcaReserveWorkerCreation(db, txArgs);
    case 'orca.renewWorkerCreationReservation':
      return orcaRenewWorkerCreationReservation(db, txArgs);
    case 'orca.releaseWorkerCreationReservation':
      return orcaReleaseWorkerCreationReservation(db, txArgs);
    case 'orca.upsertWorker':
      return orcaUpsertWorker(db, txArgs);
    case 'orca.setWorkerFocus':
      return orcaSetWorkerFocus(db, txArgs);
    case 'orca.removeWorker':
      return orcaRemoveWorker(db, txArgs);
    case 'orca.cancelStaleTeams':
      return orcaCancelStaleTeams(db, txArgs);
    case 'orca.archiveWorkersByTeam':
      return orcaArchiveWorkersByTeam(db, txArgs);
    case 'orca.reconcileInactiveTeamWorkersForLead':
      return orcaReconcileInactiveTeamWorkersForLead(db, txArgs);
    case 'sessions.renameTitles':
      return sessionsRenameTitles(db, txArgs);
    case 'sessions.setStatus':
      return sessionsSetStatus(db, txArgs);
    case 'sessions.setTerminalStatus':
      return sessionsSetTerminalStatus(db, txArgs);
    case 'recentWorkdirs.mergeWindowsIdentity':
      return recentWorkdirsMergeWindowsIdentity(db, txArgs);
    case 'recentWorkdirs.removeWindowsIdentity':
      return recentWorkdirsRemoveWindowsIdentity(db, txArgs);
    case 'pluginUsage.execute': return runPluginUsageTransaction(db, txArgs);
    case 'sessionImport.execute': return runSessionImportTransaction(db, txArgs);
    case 'taskTags.execute':
      return runTaskTagsTransaction(db, txArgs);
    case 'projectAliases.replaceIdentity':
      return projectAliasesReplaceIdentity(db, txArgs);
    case 'toolResults.compactSession':
      return compactSessionToolResults(db, txArgs);
    case 'session.agentSwitchFallback':
      return sessionAgentSwitchFallback(db, txArgs);
    case 'context.rebuild':
      return contextRebuild(db, txArgs);
    case 'pluginTasks.createPage':
      return registerPluginPage(db, txArgs as unknown as Parameters<typeof registerPluginPage>[1]);
    case 'pluginTasks.updatePage':
      return updatePluginPage(db, txArgs as unknown as Parameters<typeof updatePluginPage>[1]);
    case 'mcpApps.viewState.save':
      return saveMcpAppViewState(db, txArgs);
    case 'message.insert':
      return messageInsert(db, txArgs);
    case 'message.updateContent':
      return messageUpdateContent(db, txArgs);
    case 'message.leaseMutate':
      return messageLeaseMutate(db, txArgs);
    case 'message.rewindUserAfterClear':
      return messageRewindUserAfterClear(db, txArgs);
    case 'message.purgeRewoundSchedulerPrompts':
      return messagePurgeRewoundSchedulerPrompts(db, txArgs);
    case 'message.delete':
      return messageDelete(db, txArgs);
    case 'im.deleteBindings':
      return imDeleteBindings(db, txArgs);
    case 'im.replaceBinding':
      return imReplaceBinding(db, txArgs);
    case 'bots.createProfile':
      return botsCreateProfile(db, txArgs);
    case 'bots.updateProfile':
      return botsUpdateProfile(db, txArgs);
    case 'bots.updateAttention':
      return botsUpdateAttention(db, txArgs);
    case 'bots.reconcileCanonicalLink':
      return botsReconcileCanonicalLink(db, txArgs);
    case 'bots.replaceCanonicalSession':
      return botsReplaceCanonicalSession(db, txArgs);
    case 'bots.prepareRuntime':
      return botsPrepareRuntime(db, txArgs);
    case 'bots.finishRuntime':
      return botsFinishRuntime(db, txArgs);
    case 'bots.pauseLifecycle':
      return botsPauseLifecycle(db, txArgs);
    case 'bots.resumeLifecycle':
      return botsResumeLifecycle(db, txArgs);
    case 'bots.archiveLifecycle':
      return botsArchiveLifecycle(db, txArgs);
    case 'bots.retireCloudCopy': {
      const p = asRecord(txArgs, 'bots.retireCloudCopy args');
      // Keep every version, session link and message. Only a confirmed cloud retirement
      // releases this hidden copy's name; moving to another computer never calls this.
      const result = db.prepare(`UPDATE bot_profiles SET status = 'archived', updated_at = ?
        WHERE id = ? AND status NOT IN ('archived', 'deleting')`)
        .run(expectNumber(p.at, 'at'), expectString(p.botId, 'botId'));
      return { changed: result.changes > 0 };
    }
    case 'bots.deleteProfile':
      return botsDeleteProfile(db, txArgs);
    case 'bots.prepareProfileDeletion':
      expectString(asRecord(txArgs, 'args').botId, 'botId');
      return undefined;
    case 'bots.reconcileLanePermission':
      return botsReconcileLanePermission(db, txArgs);
    case 'bots.persistSessionPermission':
      return botsPersistSessionPermission(db, txArgs);
    case 'bots.createGroupLane':
      return botsCreateGroupLane(db, txArgs as BotGroupsCreateLaneArgs);
    case 'bots.createChannelLane':
      return botsCreateChannelLane(db, txArgs as BotsCreateChannelLaneArgs);
    case 'bots.createThreadLane':
      return botsCreateThreadLane(db, txArgs as BotsCreateThreadLaneArgs);
    case 'bots.archiveChannelLanes':
      return botsArchiveChannelLanes(db, txArgs as BotsArchiveChannelLanesArgs);
    case 'bots.pruneEmptyLegacyRoutineHistory':
      return botsPruneEmptyLegacyRoutineHistory(db, txArgs);
    case 'botGroups.create':
      return botGroupsCreate(db, txArgs as Parameters<typeof botGroupsCreate>[1]);
    case 'botGroups.setMembers':
      return botGroupsSetMembers(db, txArgs as Parameters<typeof botGroupsSetMembers>[1]);
    case 'botGroups.delete':
      return botGroupsDelete(db, txArgs as Parameters<typeof botGroupsDelete>[1]);
    case 'botGroups.archiveLanes':
      return botGroupsArchiveLanes(db, txArgs as Parameters<typeof botGroupsArchiveLanes>[1]);
    case 'botGroups.appendMessage':
      return botGroupsAppendMessage(db, txArgs as Parameters<typeof botGroupsAppendMessage>[1]);
    case 'botGroups.createPlan':
      return botGroupsCreatePlan(db, txArgs as Parameters<typeof botGroupsCreatePlan>[1]);
    case 'botGroups.settleStep':
      return botGroupsSettleStep(db, txArgs as Parameters<typeof botGroupsSettleStep>[1]);
    case 'botGroups.removePlanStep':
      return botGroupsRemovePlanStep(db, txArgs as Parameters<typeof botGroupsRemovePlanStep>[1]);
    case 'im.rotateSession':
      return imRotateSession(db, txArgs);
    case 'wechatActivateBindingEpoch':
      return wechatActivateBindingEpoch(db, txArgs);
    case 'wechatCommitPollBatch':
      return wechatCommitPollBatch(db, txArgs);
    case 'wechatExpirePendingTasks':
      return wechatExpirePendingTasks(db, txArgs);
    case 'wechatLeaseNextTask':
      return wechatLeaseNextTask(db, txArgs);
    case 'wechatReleaseDispatch':
      return wechatReleaseDispatch(db, txArgs);
    case 'wechatMarkAccepted':
      return wechatMarkAccepted(db, txArgs);
    case 'wechatSetWaitingDesktop':
      return wechatSetWaitingDesktop(db, txArgs);
    case 'wechatCommitPreDispatchFailure':
      return wechatCommitPreDispatchFailure(db, txArgs);
    case 'wechatCancelForCommand':
      return wechatCancelForCommand(db, txArgs);
    case 'wechatCommitInterrupted':
      return wechatCommitInterrupted(db, txArgs);
    case 'wechatCommitTerminal':
      return wechatCommitTerminal(db, txArgs);
    case 'wechatMarkOutboxDelivered':
      return wechatMarkOutboxDelivered(db, txArgs);
    case 'wechatRecordOutboxFailure':
      return wechatRecordOutboxFailure(db, txArgs);
    case 'wechatStopAll':
      return wechatStopAll(db, txArgs);
    case 'wechatCloseBindingEpoch':
      return wechatCloseBindingEpoch(db, txArgs);
    case 'wechatPromoteTaskAttachments':
      return wechatPromoteTaskAttachments(db, txArgs);
    case 'wechatRefreshOutboxContexts':
      return wechatRefreshOutboxContexts(db, txArgs);
    case 'wechatUnbindCleanup':
      return wechatUnbindCleanup(db, txArgs);
    case 'skillUsage.applyMutation':
      return skillUsageApplyMutation(db, txArgs);
    case 'session.importShare':
      return sessionImportShare(db, txArgs);
    default:
      throw Object.assign(new Error(`unknown tx: ${name}`), { code: 'UNKNOWN_TX' });
  }
}

function recentWorkdirsMergeWindowsIdentity(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'recentWorkdirs.mergeWindowsIdentity args');
  const path = expectString(payload.path, 'path');
  const lastUsedAt = expectNumber(payload.lastUsedAt, 'lastUsedAt');
  db.transaction(() => {
    const matches = recentWorkdirWindowsIdentityRows(db, path);
    const representative = matches
      .slice()
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.rowid - b.rowid)[0];
    const representativePath = representative?.path ?? path;
    const newestTimestamp = Math.max(lastUsedAt, ...matches.map((row) => row.lastUsedAt));
    db.prepare(
      `INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)
       ON CONFLICT(path) DO UPDATE SET
         last_used_at = MAX(recent_workdirs.last_used_at, excluded.last_used_at)`,
    ).run(representativePath, newestTimestamp);
    const removeVariant = db.prepare('DELETE FROM recent_workdirs WHERE path = ?');
    for (const row of matches) {
      if (row.path !== representativePath) removeVariant.run(row.path);
    }
  })();
}

function recentWorkdirsRemoveWindowsIdentity(db: Database.Database, args: unknown): { changes: number } {
  const payload = asRecord(args, 'recentWorkdirs.removeWindowsIdentity args');
  const path = expectString(payload.path, 'path');
  return db.transaction(() => {
    const matches = recentWorkdirWindowsIdentityRows(db, path);
    const removeVariant = db.prepare('DELETE FROM recent_workdirs WHERE path = ?');
    let changes = 0;
    for (const row of matches) changes += removeVariant.run(row.path).changes;
    return { changes };
  })();
}

function recentWorkdirWindowsIdentityRows(
  db: Database.Database,
  path: string,
): Array<{ rowid: number; path: string; lastUsedAt: number }> {
  const identity = path.toLowerCase();
  const rows = db
    .prepare('SELECT rowid, path, last_used_at AS lastUsedAt FROM recent_workdirs')
    .all() as Array<{ rowid: number; path: string; lastUsedAt: number }>;
  return rows.filter((row) => row.path.toLowerCase() === identity);
}

function projectAliasesReplaceIdentity(
  db: Database.Database,
  args: unknown,
): { projectKey: string; alias: string; updatedAt: number } | null {
  const payload = asRecord(args, 'projectAliases.replaceIdentity args');
  const projectKey = expectString(payload.projectKey, 'projectKey');
  const comparisonKey = expectString(payload.comparisonKey, 'comparisonKey');
  if (typeof payload.foldCase !== 'boolean') throw invalidArgs('foldCase must be a boolean');
  const alias = nullableString(payload.alias);
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  return db.transaction(() => {
    const rows = db.prepare('SELECT project_key AS projectKey FROM project_aliases').all() as Array<{ projectKey: string }>;
    const removeAlias = db.prepare('DELETE FROM project_aliases WHERE project_key = ?');
    for (const row of rows) {
      const identity = payload.foldCase ? row.projectKey.toLowerCase() : row.projectKey;
      if (identity === comparisonKey) removeAlias.run(row.projectKey);
    }
    if (alias == null) return null;
    db.prepare('INSERT INTO project_aliases (project_key, alias, updated_at) VALUES (?, ?, ?)').run(projectKey, alias, updatedAt);
    return { projectKey, alias, updatedAt };
  })();
}

/** Main → worker internal flag: absent keeps the original behavior. */
function expectOptionalFlag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw invalidArgs(`${name} must be a boolean`);
  return value;
}

/** Internal main → worker projection; omitted by older callers, preserving their singleton guard. */
function inactiveCindyIds(value: unknown): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) throw invalidArgs('inactiveCindyIds must be a string array');
  return new Set(value.map(id => expectString(id, 'inactiveCindyIds item')));
}

function botsCreateProfile(db: Database.Database, args: unknown): void {
  const p = asRecord(args, 'bots.createProfile args');
  const id = expectString(p.id, 'id');
  const now = expectNumber(p.now, 'now');
  const allowDuplicateName = expectOptionalFlag(p.allowDuplicateName, 'allowDuplicateName');
  const inactive = inactiveCindyIds(p.inactiveCindyIds);
  db.transaction(() => {
    const config = JSON.parse(expectString(p.capabilitiesJson, 'capabilitiesJson'));
    const rows = db.prepare(`SELECT p.id, p.status, p.display_name AS name, v.capabilities_json AS config, v.identity_source AS identity
      FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
      WHERE p.status != 'archived'`).all() as Array<{ id: string; status: string; name: string; config: string; identity: string }>;
    if ((!allowDuplicateName && rows.some(row => normalizeBotName(row.name) === normalizeBotName(expectString(p.displayName, 'displayName')))) ||
        (config.templateId === 'cindy' && rows.some(row => (row.status === 'deleting' || !inactive.has(row.id))
          && (JSON.parse(row.config).templateId === 'cindy' || inferBotTemplatePresetId(row.identity) === 'cindy')))) {
      throw Object.assign(new Error('A matching companion already exists'), { code: 'ALREADY_EXISTS' });
    }
    db.prepare(`INSERT INTO bot_profiles
      (id, display_name, description, avatar, avatar_color, status, current_version,
       canonical_session_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', 1, NULL, ?, ?)`)
      .run(id, expectString(p.displayName, 'displayName'), expectString(p.description, 'description'),
        expectString(p.avatar, 'avatar'), expectString(p.avatarColor, 'avatarColor'), now, now);
    db.prepare(`INSERT INTO bot_profile_versions
      (id, bot_id, version, identity_source, capabilities_json, created_at)
      VALUES (?, ?, 1, ?, ?, ?)`)
      .run(`${id}:v1`, id, expectString(p.identitySource, 'identitySource'),
        expectString(p.capabilitiesJson, 'capabilitiesJson'), now);
    if (p.botAvatarRef !== undefined) {
      const ref = asRecord(p.botAvatarRef, 'botAvatarRef');
      const hash = expectString(ref.hash, 'botAvatarRef.hash');
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('botAvatarRef.hash is invalid');
      db.prepare(`INSERT INTO media_refs
        (id, hash, ref_kind, ref_id, origin_kind, created_at)
        VALUES (?, ?, 'bot-avatar', ?, 'user', ?)`)
        .run(expectString(ref.id, 'botAvatarRef.id'), hash, id, expectNumber(ref.createdAt, 'botAvatarRef.createdAt'));
    }
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, NULL, 'created', '{}', ?)`)
      .run(`${id}:created:${now}`, id, now);
  })();
}

function botsUpdateProfile(db: Database.Database, args: unknown): { currentVersion: number } {
  const p = asRecord(args, 'bots.updateProfile args');
  const id = expectString(p.id, 'id');
  const expectedVersion = expectNumber(p.expectedCurrentVersion, 'expectedCurrentVersion');
  const now = expectNumber(p.now, 'now');
  const allowDuplicateName = expectOptionalFlag(p.allowDuplicateName, 'allowDuplicateName');
  const inactive = inactiveCindyIds(p.inactiveCindyIds);
  const avatarRef = p.botAvatarRef === undefined
    ? null
    : asRecord(p.botAvatarRef, 'botAvatarRef');
  const clearAvatarRefs = p.clearBotAvatarRefs === undefined
    ? false
    : p.clearBotAvatarRefs === true;
  if (p.clearBotAvatarRefs !== undefined && typeof p.clearBotAvatarRefs !== 'boolean') {
    throw new Error('clearBotAvatarRefs must be a boolean');
  }
  if (avatarRef && p.avatar === undefined) {
    throw new Error('botAvatarRef requires an avatar address');
  }
  if (p.clearScheduledModelBaseline !== undefined && typeof p.clearScheduledModelBaseline !== 'boolean') {
    throw new Error('clearScheduledModelBaseline must be a boolean');
  }
  return db.transaction(() => {
    const current = db.prepare('SELECT current_version AS currentVersion, display_name AS displayName, avatar FROM bot_profiles WHERE id = ?')
      .get(id) as { currentVersion: number; displayName: string; avatar: string } | undefined;
    if (!current) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });
    if (current.currentVersion !== expectedVersion) {
      throw Object.assign(new Error('Bot Profile 已被另一处更新，请刷新后重试'), { code: 'PRECONDITION_FAILED' });
    }
    if (p.expectedAvatar !== undefined && current.avatar !== expectString(p.expectedAvatar, 'expectedAvatar')) {
      throw Object.assign(new Error('Buddy avatar changed during update'), { code: 'PRECONDITION_FAILED' });
    }
    if (!allowDuplicateName && p.displayName !== undefined && normalizeBotName(expectString(p.displayName, 'displayName')) !== normalizeBotName(current.displayName)) {
      const name = normalizeBotName(expectString(p.displayName, 'displayName'));
      const others = db.prepare("SELECT display_name AS name FROM bot_profiles WHERE id != ? AND status != 'archived'").all(id) as Array<{ name: string }>;
      if (others.some(row => normalizeBotName(row.name) === name)) throw Object.assign(new Error('A companion with this name already exists'), { code: 'ALREADY_EXISTS' });
    }
    if (p.preserveUpdatedAt !== undefined && typeof p.preserveUpdatedAt !== 'boolean') {
      throw new Error('preserveUpdatedAt must be a boolean');
    }
    const fields = p.preserveUpdatedAt === true ? ['updated_at = updated_at'] : ['updated_at = ?'];
    const values: unknown[] = p.preserveUpdatedAt === true ? [] : [now];
    for (const [key, column] of [
      ['displayName', 'display_name'], ['description', 'description'], ['avatar', 'avatar'],
      ['avatarColor', 'avatar_color'], ['status', 'status'],
    ] as const) {
      if (p[key] !== undefined) {
        fields.push(`${column} = ?`);
        values.push(expectString(p[key], key));
      }
    }
    for (const [key, column] of [
      ['hiddenAt', 'hidden_at'], ['pinnedAt', 'pinned_at'],
    ] as const) {
      if (p[key] !== undefined) {
        fields.push(`${column} = ?`);
        values.push(p[key] === null ? null : expectNumber(p[key], key));
      }
    }
    const editsContent = p.profileContentChanged === true;
    const permissionMode = p.canonicalPermissionMode === undefined ? undefined
      : expectString(p.canonicalPermissionMode, 'canonicalPermissionMode');
    if (permissionMode !== undefined && !['ask', 'auto', 'bypassPermissions'].includes(permissionMode)) {
      throw new Error('Invalid canonical permission mode');
    }
    const latest = editsContent || permissionMode !== undefined || p.clearScheduledModelBaseline === true || p.inactiveCindyIds !== undefined
      ? db.prepare('SELECT capabilities_json AS json, identity_source AS identity FROM bot_profile_versions WHERE bot_id = ? AND version = ?')
        .get(id, expectedVersion) as { json: string; identity: string } | undefined
      : undefined;
    if ((editsContent || permissionMode !== undefined || p.clearScheduledModelBaseline === true || p.inactiveCindyIds !== undefined) && !latest) {
      throw Object.assign(new Error('Bot profile version missing'), { code: 'PRECONDITION_FAILED' });
    }
    const latestConfig = latest ? asRecord(JSON.parse(latest.json), 'capabilities') : undefined;
    const nextConfig = editsContent
      ? asRecord(JSON.parse(expectString(p.capabilitiesJson, 'capabilitiesJson')), 'capabilities')
      : latestConfig ? { ...latestConfig } : undefined;
    // A cloud restoration can reactivate an existing copy as well as create one. Do not
    // race a new local Cindy into existence after the host's asynchronous preflight.
    if (p.inactiveCindyIds !== undefined && nextConfig?.templateId === 'cindy') {
      const others = db.prepare(`SELECT p.id, p.status, v.capabilities_json AS config, v.identity_source AS identity
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
        WHERE p.id != ? AND p.status != 'archived'`).all(id) as Array<{ id: string; status: string; config: string; identity: string }>;
      if (others.some(row => (row.status === 'deleting' || !inactive.has(row.id))
        && (JSON.parse(row.config).templateId === 'cindy' || inferBotTemplatePresetId(row.identity) === 'cindy'))) {
        throw Object.assign(new Error('A matching companion already exists'), { code: 'ALREADY_EXISTS' });
      }
    }
    const permission = permissionMode === 'bypassPermissions' ? 'trusted' : permissionMode;
    if (nextConfig && latestConfig) {
      // Composer saves can change permissions in place without losing the version
      // CAS. Preserve that latest value unless this is an explicit permission edit.
      if (permission !== undefined) nextConfig.permissions = permission;
      else if (Object.prototype.hasOwnProperty.call(latestConfig, 'permissions')) nextConfig.permissions = latestConfig.permissions;
      else delete nextConfig.permissions;
    }
    // A same-value settings edit can become a real change while waiting to commit.
    // Reaccepting the same saved model is a durable selection event too. Give
    // it a version so cold sends can distinguish it from a legacy restore.
    const changed = editsContent || p.clearScheduledModelBaseline === true
      || (permission !== undefined && latestConfig?.permissions !== permission);
    const nextVersion = changed ? expectedVersion + 1 : expectedVersion;
    if (changed) {
      fields.push('current_version = ?');
      values.push(nextVersion);
    }
    values.push(id);
    db.prepare(`UPDATE bot_profiles SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    if (avatarRef) {
      const refId = expectString(avatarRef.id, 'botAvatarRef.id');
      const hash = expectString(avatarRef.hash, 'botAvatarRef.hash');
      if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('botAvatarRef.hash is invalid');
      db.prepare(`INSERT INTO media_refs
        (id, hash, ref_kind, ref_id, origin_kind, created_at)
        VALUES (?, ?, 'bot-avatar', ?, 'user', ?)`)
        .run(refId, hash, id, expectNumber(avatarRef.createdAt, 'botAvatarRef.createdAt'));
      db.prepare("DELETE FROM media_refs WHERE ref_kind = 'bot-avatar' AND ref_id = ? AND id <> ?")
        .run(id, refId);
    } else if (clearAvatarRefs) {
      db.prepare("DELETE FROM media_refs WHERE ref_kind = 'bot-avatar' AND ref_id = ?").run(id);
    }
    // The canonical chat is the buddy. A later rename must replace the name
    // captured when the template was installed, or hand-off chips keep the old one.
    if (p.displayName !== undefined && expectString(p.displayName, 'displayName') !== current.displayName) {
      db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id IN
        (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role = 'canonical' AND archived_at IS NULL)`)
        .run(expectString(p.displayName, 'displayName'), now, id);
    }
    if (changed) {
      db.prepare(`INSERT INTO bot_profile_versions
        (id, bot_id, version, identity_source, capabilities_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(`${id}:v${nextVersion}`, id, nextVersion, p.identitySource === undefined ? latest!.identity : expectString(p.identitySource, 'identitySource'),
          JSON.stringify(nextConfig), now);
      if (p.clearScheduledModelBaseline === true || botProfileModelSelectionChanged(latestConfig ?? {}, nextConfig ?? {})) {
        // Save the pending choice in the same transaction as the profile. A
        // paused runtime may not receive its refresh before restart/account exit.
        const targets = db.prepare(`SELECT id, scheduled_model_baseline AS baseline,
          agent_kind AS agentKind, model, provider_id AS providerId, effort, fast_mode AS fastMode
          FROM sessions WHERE id IN
          (SELECT session_id FROM bot_session_links WHERE bot_id = ?
            AND role IN ('canonical', 'group', 'channel', 'thread', 'routine') AND archived_at IS NULL)`)
          .all(id) as Array<{ id: string; baseline: string | null; agentKind: string; model: string;
            providerId: string | null; effort: string; fastMode: number | string }>;

        const update = db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?');
        for (const target of targets) {
          // A save must also fence a begin that read a null baseline, or begins
          // before the async profile refresh. This record is never restored:
          // only acceptance of this permanent choice may consume it.
          const baseline = parseScheduledModelBaseline(target.baseline) ?? parseScheduledModelBaseline(JSON.stringify({
            scopeId: `${target.id}:profile:${nextVersion}`, agentKind: dbToMakerEngineKind(target.agentKind),
            model: target.model, providerId: target.providerId, effort: target.effort,
            fastMode: fastModeFromStorage(target.fastMode),
          }));
          if (baseline) update.run(JSON.stringify({ ...baseline, pendingBotProfileVersion: nextVersion }), target.id);
        }
      }
      // Hermes capability epoch: the permanent canonical Chat, the Bot's
      // group-chat lanes and its IM channel lanes follow the latest Profile on
      // their next runtime bootstrap. Route/worker links remain pinned to their
      // creation version.
      db.prepare(`UPDATE bot_session_links SET profile_version = ?
        WHERE bot_id = ? AND role IN ('canonical', 'group', 'channel', 'thread', 'routine', 'collab') AND archived_at IS NULL`)
        .run(nextVersion, id);
    }
    if (permissionMode !== undefined) {
      const mode = permissionMode;
      // Group and IM channel lanes run under the same permission profile as the
      // Bot's canonical Chat (per-turn group policies still apply on top).
      db.prepare(`UPDATE sessions SET permission_mode = ? WHERE id IN
        (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('canonical', 'group', 'channel', 'thread', 'routine') AND archived_at IS NULL)`)
        .run(mode, id);
    }
    return { currentVersion: nextVersion };
  })();
}

const BOT_DURABLE_ATTENTION_REASONS = new Set([
  'agent_blocked',
  'missing_config',
  'provider_auth_or_access',
  'provider_quota_limit',
]);

/**
 * Profile-level attention follows a single monotonic clock. A delayed success
 * or failure from an older Session must never overwrite a newer observation.
 */
function botsUpdateAttention(
  db: Database.Database,
  args: unknown,
): { changed: boolean } {
  const p = asRecord(args, 'bots.updateAttention args');
  const botId = expectString(p.botId, 'botId');
  const observedAt = expectNumber(p.observedAt, 'observedAt');
  const reason = p.reason === null ? null : expectString(p.reason, 'reason');
  if (reason !== null && !BOT_DURABLE_ATTENTION_REASONS.has(reason)) {
    throw Object.assign(new Error('unsupported Bot attention reason'), { code: 'INVALID_PARAMS' });
  }
  const result = reason === null
    ? db.prepare(`UPDATE bot_profiles
        SET attention_reason = NULL, attention_at = NULL
        WHERE id = ? AND attention_at IS NOT NULL AND attention_at <= ?`)
        .run(botId, observedAt)
    : db.prepare(`UPDATE bot_profiles
        SET attention_reason = ?, attention_at = ?
        WHERE id = ? AND (attention_at IS NULL OR attention_at <= ?)`)
        .run(reason, observedAt, botId, observedAt);
  return { changed: result.changes > 0 };
}

function botsReplaceCanonicalSession(
  db: Database.Database,
  args: unknown,
): {
  created: boolean;
  canonicalSessionId: string | null;
  archivedCanonicalSessionId: string | null;
} {
  const p = asRecord(args, 'bots.replaceCanonicalSession args');
  const botId = expectString(p.botId, 'botId');
  const expectedCanonical =
    p.expectedCanonicalSessionId === null
      ? null
      : expectString(p.expectedCanonicalSessionId, 'expectedCanonicalSessionId');
  const compatibilityMissingCanonicalSessionId =
    p.compatibilityMissingCanonicalSessionId == null
      ? null
      : expectString(
          p.compatibilityMissingCanonicalSessionId,
          'compatibilityMissingCanonicalSessionId',
        );
  const expectedVersion = expectNumber(p.expectedProfileVersion, 'expectedProfileVersion');
  const s = asRecord(p.session, 'session');
  const now = expectNumber(p.now, 'now');
  return db.transaction(() => {
    const bot = db
      .prepare(
        `SELECT status, current_version AS currentVersion
      FROM bot_profiles WHERE id = ?`,
      )
      .get(botId) as { status: string; currentVersion: number } | undefined;
    if (!bot) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });
    if (bot.status !== 'active')
      throw Object.assign(new Error('Bot 已暂停，不能创建新的任务'), {
        code: 'PRECONDITION_FAILED',
      });
    const canonicalLink = db
      .prepare(
        `SELECT session_id AS sessionId FROM bot_session_links
      WHERE bot_id = ? AND role = 'canonical'`,
      )
      .get(botId) as { sessionId: string } | undefined;
    // The compatibility mirror is never runtime authority. Legacy rows are
    // promoted into bot_session_links by bots.reconcileCanonicalLink before
    // this transaction is called; without a link we fail the caller's CAS.
    const canonicalSessionId = canonicalLink?.sessionId ?? null;
    if (canonicalSessionId !== expectedCanonical) {
      return { created: false, canonicalSessionId, archivedCanonicalSessionId: null };
    }
    if (bot.currentVersion !== expectedVersion) {
      throw Object.assign(new Error('Bot Profile 已更新，请刷新后重试'), {
        code: 'PRECONDITION_FAILED',
      });
    }
    const version = db
      .prepare('SELECT version FROM bot_profile_versions WHERE bot_id = ? AND version = ?')
      .get(botId, bot.currentVersion) as { version: number } | undefined;
    if (!version)
      throw Object.assign(new Error('Bot 当前 Profile 版本不存在'), {
        code: 'PRECONDITION_FAILED',
      });
    const sessionId = expectString(s.id, 'session.id');
    // A healthy canonical task is permanent. Long conversations compact in
    // place; replacement is reserved for a missing/deleted task.
    if (canonicalSessionId) {
      const previous = db
        .prepare('SELECT status FROM sessions WHERE id = ?')
        .get(canonicalSessionId) as { status: string } | undefined;
      if (previous && previous.status !== 'deleted') {
        return { created: false, canonicalSessionId, archivedCanonicalSessionId: null };
      }
    }
    insertBotSession(db, { ...s, id: sessionId, parentSessionId: null });
    let archived: string | null = null;
    let missingCanonicalSessionId: string | null = compatibilityMissingCanonicalSessionId;
    if (canonicalSessionId) {
      const previous = db
        .prepare('SELECT source, status FROM sessions WHERE id = ?')
        .get(canonicalSessionId) as { source: string; status: string } | undefined;
      if (!previous) missingCanonicalSessionId = canonicalSessionId;
      db.prepare(
        `UPDATE bot_session_links SET role = 'history', archived_at = ?
        WHERE bot_id = ? AND session_id = ? AND role = 'canonical'`,
      ).run(now, botId, canonicalSessionId);
      if (previous?.source === 'bot') {
        if (previous.status !== 'deleted') {
          db.prepare("UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ?").run(
            now,
            canonicalSessionId,
          );
        }
        // Even a soft-deleted canonical Session can own queued descendants;
        // hand them the same terminal cleanup path during recovery.
        archived = canonicalSessionId;
      }
    }
    db.prepare(
      `INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, 'canonical', NULL, ?, NULL)`,
    ).run(`${botId}:${sessionId}`, botId, sessionId, version.version, now);
    db.prepare('UPDATE bot_profiles SET canonical_session_id = ?, updated_at = ? WHERE id = ?').run(
      sessionId,
      now,
      botId,
    );
    const canonicalEventType = canonicalSessionId || missingCanonicalSessionId
      ? 'canonical-recovered'
      : 'canonical-created';
    db.prepare(
      `INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      `${botId}:${canonicalEventType}:${sessionId}`,
      botId,
      sessionId,
      canonicalEventType,
      JSON.stringify({
        previousCanonicalSessionId: canonicalSessionId,
        missingCanonicalSessionId,
        profileVersion: version.version,
      }),
      now,
    );
    return { created: true, canonicalSessionId: sessionId, archivedCanonicalSessionId: archived };
  })();
}

function botsReconcileCanonicalLink(
  db: Database.Database,
  args: unknown,
): {
  status:
    | 'unchanged' | 'repaired-mirror' | 'migrated' | 'missing-pointer' | 'missing-session' | 'conflict';
  canonicalSessionId: string | null;
} {
  const p = asRecord(args, 'bots.reconcileCanonicalLink args');
  const botId = expectString(p.botId, 'botId');
  const now = expectNumber(p.now, 'now');
  return db.transaction(() => {
    const bot = db.prepare(`SELECT canonical_session_id AS canonicalSessionId,
      current_version AS currentVersion FROM bot_profiles WHERE id = ?`).get(botId) as { canonicalSessionId: string | null; currentVersion: number } | undefined;
    if (!bot) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });

    const links = db.prepare(`SELECT id, session_id AS sessionId, profile_version AS profileVersion
      FROM bot_session_links WHERE bot_id = ? AND role = 'canonical'`).all(botId) as Array<{
      id: string;
      sessionId: string;
      profileVersion: number;
    }>;
    if (links.length > 1) {
      throw Object.assign(new Error('Bot 存在多个 canonical link，拒绝自动选择'), {
        code: 'PRECONDITION_FAILED',
      });
    }

    const authoritative = links[0]?.sessionId ?? null;
    if (authoritative) {
      const session = db.prepare('SELECT status FROM sessions WHERE id = ?').get(authoritative) as
        { status: string } | undefined;
      if (!session || session.status === 'deleted') {
        return { status: 'missing-session' as const, canonicalSessionId: null };
      }
      if (bot.canonicalSessionId === authoritative) {
        return { status: 'unchanged' as const, canonicalSessionId: authoritative };
      }
      db.prepare('UPDATE bot_profiles SET canonical_session_id = ?, updated_at = ? WHERE id = ?')
        .run(authoritative, now, botId);
      db.prepare(`INSERT INTO bot_lifecycle_events
        (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, 'canonical-mirror-repaired', ?, ?)`).run(
          `${botId}:canonical-mirror-repaired:${authoritative}:${now}`,
          botId,
          authoritative,
          JSON.stringify({ previousCanonicalSessionId: bot.canonicalSessionId }),
          now,
        );
      return { status: 'repaired-mirror' as const, canonicalSessionId: authoritative };
    }

    if (!bot.canonicalSessionId) {
      return { status: 'missing-pointer' as const, canonicalSessionId: null };
    }

    const legacySession = db.prepare(`SELECT source, status FROM sessions WHERE id = ?`)
      .get(bot.canonicalSessionId) as { source: string; status: string } | undefined;
    if (!legacySession || legacySession.status === 'deleted') {
      return { status: 'missing-session' as const, canonicalSessionId: null };
    }
    if (legacySession.source !== 'bot') {
      return { status: 'conflict' as const, canonicalSessionId: null };
    }
    const existingLink = db.prepare(`SELECT bot_id AS botId, role FROM bot_session_links
      WHERE session_id = ?`).get(bot.canonicalSessionId) as { botId: string; role: string } | undefined;
    if (existingLink) {
      return { status: 'conflict' as const, canonicalSessionId: null };
    }

    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, 'canonical', NULL, ?, NULL)`).run(
        `${botId}:${bot.canonicalSessionId}`,
        botId,
        bot.canonicalSessionId,
        bot.currentVersion,
        now,
      );
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, 'canonical-migrated', ?, ?)`).run(
        `${botId}:canonical-migrated:${bot.canonicalSessionId}:${now}`,
        botId,
        bot.canonicalSessionId,
        JSON.stringify({ profileVersion: bot.currentVersion }),
        now,
      );
    return { status: 'migrated' as const, canonicalSessionId: bot.canonicalSessionId };
  })();
}

function botsPrepareRuntime(db: Database.Database, args: unknown): void {
  const p = asRecord(args, 'bots.prepareRuntime args');
  const s = asRecord(p.snapshot, 'snapshot');
  const preparedAt = expectNumber(s.preparedAt, 'snapshot.preparedAt');
  db.transaction(() => {
    db.prepare(`INSERT INTO bot_runtime_snapshots
      (id, bot_id, session_id, profile_version, agent_kind, working_dir, memory_scope_key,
       configured_json, resolved_json, status, prepared_at, applied_at, failed_at, failure_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, NULL, NULL, NULL)`)
      .run(expectString(s.id, 'snapshot.id'), expectString(s.botId, 'snapshot.botId'),
        expectString(s.sessionId, 'snapshot.sessionId'), expectNumber(s.profileVersion, 'snapshot.profileVersion'),
        expectString(s.agentKind, 'snapshot.agentKind'), expectString(s.workingDir, 'snapshot.workingDir'),
        nullableString(s.memoryScopeKey), expectString(s.configuredJson, 'snapshot.configuredJson'),
        expectString(s.resolvedJson, 'snapshot.resolvedJson'), preparedAt);
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, 'runtime-prepared', ?, ?)`)
      .run(expectString(p.eventId, 'eventId'), expectString(s.botId, 'snapshot.botId'),
        expectString(s.sessionId, 'snapshot.sessionId'), expectString(p.eventPayloadJson, 'eventPayloadJson'), preparedAt);
  })();
}

function botsFinishRuntime(db: Database.Database, args: unknown): boolean {
  const p = asRecord(args, 'bots.finishRuntime args');
  const status = expectString(p.status, 'status');
  const finishedAt = expectNumber(p.finishedAt, 'finishedAt');
  return db.transaction(() => {
    const write = status === 'failed'
      ? db.prepare(`UPDATE bot_runtime_snapshots SET status = 'failed', applied_at = NULL,
          failed_at = ?, failure_json = ? WHERE id = ? AND status = 'prepared'`)
          .run(finishedAt, nullableString(p.failureJson), expectString(p.snapshotId, 'snapshotId'))
      : db.prepare(`UPDATE bot_runtime_snapshots SET status = ?, applied_at = ?,
          failed_at = NULL, failure_json = NULL WHERE id = ? AND status = 'prepared'`)
          .run(status, finishedAt, expectString(p.snapshotId, 'snapshotId'));
    if (write.changes !== 1) return false;
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(expectString(p.eventId, 'eventId'), expectString(p.botId, 'botId'),
        expectString(p.sessionId, 'sessionId'), expectString(p.eventType, 'eventType'),
        expectString(p.eventPayloadJson, 'eventPayloadJson'), finishedAt);
    return true;
  })();
}



function insertBotSession(db: Database.Database, s: Record<string, unknown>): void {
  db.prepare(`INSERT INTO sessions
    (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, status,
     sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window,
     fast_mode, plan_mode_enabled, cleared_at, pinned_at, user_send_at, agent_kind,
     orca_role, parent_session_id, forked_at_message_id, worktree_path, extra_dirs,
     remote_host_id, provider_id, source, created_at, updated_at, agent_device_id, project_dir)
    VALUES (?, ?, 'default', ?, ?, ?, ?, ?, 'active', NULL, 0, 0, 0, 0, ?, 0, NULL, NULL, NULL,
     ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(expectString(s.id, 'session.id'), expectString(s.title, 'session.title'),
      nullableString(s.workingDir), expectString(s.workspaceKind, 'session.workspaceKind'),
      expectString(s.model, 'session.model'), expectString(s.effort, 'session.effort'),
      expectString(s.permissionMode, 'session.permissionMode'), fastModeToStorage(s.fastMode),
      expectString(s.agentKind, 'session.agentKind'),
      nullableString(s.parentSessionId),
      expectString(s.extraDirs, 'session.extraDirs'), nullableString(s.remoteHostId), nullableString(s.providerId),
      expectString(s.source, 'session.source'), expectNumber(s.createdAt, 'session.createdAt'),
      expectNumber(s.updatedAt, 'session.updatedAt'), nullableString(s.agentDeviceId), nullableString(s.projectDir));
}

/** One isolated lane per (group, Bot); reuses an active lane instead of creating a second. */
function botsCreateGroupLane(db: Database.Database, args: BotGroupsCreateLaneArgs): BotGroupsCreateLaneResult {
  const p = asRecord(args, 'bots.createGroupLane args');
  const botId = expectString(p.botId, 'botId');
  const groupId = expectString(p.groupId, 'groupId');
  const routeKey = expectString(p.routeKey, 'routeKey');
  const s = asRecord(p.session, 'session');
  const sessionId = expectString(s.id, 'session.id');
  const createdAt = expectNumber(s.createdAt, 'session.createdAt');
  if (expectString(s.source, 'session.source') !== 'bot') throw new Error('Group lane must be a Bot session');
  return db.transaction(() => {
    const member = db.prepare('SELECT 1 FROM bot_group_members WHERE group_id = ? AND bot_id = ?')
      .get(groupId, botId);
    if (!member) throw Object.assign(new Error('伙伴已不在该群聊'), { code: 'MEMBER_UNAVAILABLE' });
    const profile = db.prepare('SELECT status, current_version AS version FROM bot_profiles WHERE id = ?')
      .get(botId) as { status: string; version: number } | undefined;
    if (!profile || profile.status !== 'active') {
      throw Object.assign(new Error('伙伴当前不可用'), { code: 'MEMBER_UNAVAILABLE' });
    }
    const existing = db.prepare(`SELECT l.session_id AS sessionId, s.working_dir AS workingDir FROM bot_session_links l
      INNER JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = ? AND l.role = 'group' AND l.route_key = ? AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'
      LIMIT 1`).get(botId, routeKey) as { sessionId: string; workingDir: string | null } | undefined;
    const replace = existing && existing.sessionId === p.replaceSessionId;
    if (existing && !replace) return { sessionId: existing.sessionId, created: false };
    if (existing) {
      // The group's project folder changed on this computer: the lane moves with it.
      db.prepare('UPDATE bot_session_links SET archived_at = ? WHERE session_id = ?').run(createdAt, existing.sessionId);
      db.prepare(`UPDATE sessions SET status = 'archived' WHERE id = ? AND status = 'active'`)
        .run(existing.sessionId);
    }
    insertBotSession(db, s);
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, 'group', ?, ?, NULL)`)
      .run(`${botId}:${sessionId}`, botId, sessionId, profile.version, routeKey, createdAt);
    const permission = botsReconcileLanePermission(db, { sessionId });
    return { sessionId, created: true, ...(existing ? { replacedSessionId: existing.sessionId } : {}),
      ...(permission.canonicalSessionId ? { permissionRepairCanonicalSessionId: permission.canonicalSessionId } : {}) };
  })();
}

/**
 * One hidden IM channel lane per (Bot, route key); reuses an active lane instead
 * of creating a second. Unlike group lanes there is no member table: the
 * connection binding (owner-scoped setting) is the authority, checked by Main.
 */
function botsCreateChannelLane(db: Database.Database, args: BotsCreateChannelLaneArgs): BotGroupsCreateLaneResult {
  const role = 'channel';
  const p = asRecord(args, 'bots.createChannelLane args');
  const botId = expectString(p.botId, 'botId');
  const routeKey = expectString(p.routeKey, 'routeKey');
  if (!routeKey.startsWith('im:')) throw new Error('Invalid companion lane route key');
  const s = asRecord(p.session, 'session');
  const sessionId = expectString(s.id, 'session.id');
  const createdAt = expectNumber(s.createdAt, 'session.createdAt');
  if (expectString(s.source, 'session.source') !== 'bot') throw new Error('Channel lane must be a Bot session');
  return db.transaction(() => {
    const profile = db.prepare('SELECT status, current_version AS version FROM bot_profiles WHERE id = ?')
      .get(botId) as { status: string; version: number } | undefined;
    if (!profile || profile.status !== 'active') {
      throw Object.assign(new Error('伙伴当前不可用'), { code: 'BOT_UNAVAILABLE' });
    }
    const existing = db.prepare(`SELECT l.session_id AS sessionId FROM bot_session_links l
      INNER JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = ? AND l.role = ? AND l.route_key = ? AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'
      LIMIT 1`).get(botId, role, routeKey) as { sessionId: string } | undefined;
    if (existing) return { sessionId: existing.sessionId, created: false };
    insertBotSession(db, s);
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(`${botId}:${sessionId}`, botId, sessionId, profile.version, role, routeKey, createdAt);
    const permission = botsReconcileLanePermission(db, { sessionId });
    return { sessionId, created: true,
      ...(permission.canonicalSessionId ? { permissionRepairCanonicalSessionId: permission.canonicalSessionId } : {}) };
  })();
}

/**
 * A private-chat topic lane (`role = 'thread'`). The root must be a visible user or
 * companion message in this Bot's current canonical Chat; one lane per root.
 */
function botsCreateThreadLane(db: Database.Database, args: BotsCreateThreadLaneArgs): BotGroupsCreateLaneResult {
  const p = asRecord(args, 'bots.createThreadLane args');
  const botId = expectString(p.botId, 'botId');
  const routeKey = expectString(p.routeKey, 'routeKey');
  const rootSessionId = expectString(p.rootSessionId, 'rootSessionId');
  const rootClientId = expectString(p.rootClientId, 'rootClientId');
  if (routeKey !== `dm-thread:${rootSessionId}:${rootClientId}`) throw new Error('Thread lane route key does not match its root');
  const s = asRecord(p.session, 'session');
  const sessionId = expectString(s.id, 'session.id');
  const createdAt = expectNumber(s.createdAt, 'session.createdAt');
  if (expectString(s.source, 'session.source') !== 'bot') throw new Error('Thread lane must be a Bot session');
  return db.transaction(() => {
    const profile = db.prepare('SELECT status, current_version AS version FROM bot_profiles WHERE id = ?')
      .get(botId) as { status: string; version: number } | undefined;
    if (!profile || profile.status !== 'active') {
      throw Object.assign(new Error('伙伴当前不可用'), { code: 'BOT_UNAVAILABLE' });
    }
    const root = db.prepare(`SELECT 1 FROM messages m
      INNER JOIN bot_session_links l ON l.session_id = m.session_id
      INNER JOIN sessions s ON s.id = m.session_id
      WHERE m.session_id = ? AND m.client_id = ? AND m.role IN ('user', 'assistant') AND m.rewind_at IS NULL
        AND l.bot_id = ? AND l.role = 'canonical' AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'
      LIMIT 1`).get(rootSessionId, rootClientId, botId);
    if (!root) throw Object.assign(new Error('原消息已不在私聊里'), { code: 'ROOT_UNAVAILABLE' });
    const existing = db.prepare(`SELECT l.session_id AS sessionId FROM bot_session_links l
      INNER JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = ? AND l.role = 'thread' AND l.route_key = ? AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'
      LIMIT 1`).get(botId, routeKey) as { sessionId: string } | undefined;
    if (existing) return { sessionId: existing.sessionId, created: false };
    insertBotSession(db, s);
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, 'thread', ?, ?, NULL)`)
      .run(`${botId}:${sessionId}`, botId, sessionId, profile.version, routeKey, createdAt);
    const permission = botsReconcileLanePermission(db, { sessionId });
    return { sessionId, created: true,
      ...(permission.canonicalSessionId ? { permissionRepairCanonicalSessionId: permission.canonicalSessionId } : {}) };
  })();
}

/** Archive IM channel lanes (link + session) by exact route key or connection prefix. */
function botsArchiveChannelLanes(
  db: Database.Database,
  args: BotsArchiveChannelLanesArgs,
): { archivedSessionIds: string[] } {
  const p = asRecord(args, 'bots.archiveChannelLanes args');
  const routeKey = nullableString(p.routeKey);
  const routeKeyPrefix = nullableString(p.routeKeyPrefix);
  const exceptBotId = nullableString(p.exceptBotId);
  const botId = nullableString(p.botId);
  const now = expectNumber(p.now, 'now');
  if ((routeKey === null) === (routeKeyPrefix === null)) {
    throw new Error('Exactly one of routeKey / routeKeyPrefix is required');
  }
  const scope = routeKey ?? routeKeyPrefix!;
  if (!scope.startsWith('im:')) throw new Error('Channel lane route key must start with im:');
  return db.transaction(() => {
    const rows = db.prepare(`SELECT bot_id AS botId, session_id AS sessionId FROM bot_session_links
      WHERE role = 'channel' AND archived_at IS NULL
        AND (route_key = ? OR (? IS NOT NULL AND substr(route_key, 1, length(?)) = ?))`)
      .all(routeKey, routeKeyPrefix, routeKeyPrefix, routeKeyPrefix) as Array<{ botId: string; sessionId: string }>;
    const targets = rows.filter(row => (!botId || row.botId === botId) && row.botId !== exceptBotId);
    const archiveLink = db.prepare('UPDATE bot_session_links SET archived_at = ? WHERE session_id = ?');
    const archiveSession = db.prepare(`UPDATE sessions SET status = 'archived', updated_at = ?
      WHERE id = ? AND status = 'active'`);
    for (const row of targets) {
      archiveLink.run(now, row.sessionId);
      archiveSession.run(now, row.sessionId);
    }
    return { archivedSessionIds: targets.map((row) => row.sessionId) };
  })();
}

function botsPauseLifecycle(db: Database.Database, args: unknown): void {
  const p = asRecord(args, 'bots.pauseLifecycle args');
  const botId = expectString(p.botId, 'botId');
  const at = expectNumber(p.at, 'at');
  db.transaction(() => {
    const profile = db.prepare(`UPDATE bot_profiles SET status = 'paused', updated_at = ?
      WHERE id = ? AND status = ?`)
      .run(at, botId, expectString(p.expectedProfileStatus, 'expectedProfileStatus'));
    if (profile.changes !== 1) throw Object.assign(
      new Error('Bot 生命周期已被另一处操作更新'),
      { code: 'PRECONDITION_FAILED' },
    );
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, 'pause-requested', ?, ?)`)
      .run(expectString(p.eventId, 'eventId'), botId, nullableString(p.canonicalSessionId), '{}', at);
  })();
}

function botsResumeLifecycle(db: Database.Database, args: unknown): void {
  const p = asRecord(args, 'bots.resumeLifecycle args');
  const botId = expectString(p.botId, 'botId');
  const at = expectNumber(p.at, 'at');
  db.transaction(() => {
    const profile = db.prepare(`UPDATE bot_profiles SET status = 'active', updated_at = ?
      WHERE id = ? AND status = ?`)
      .run(at, botId, expectString(p.expectedProfileStatus, 'expectedProfileStatus'));
    if (profile.changes !== 1) throw Object.assign(
      new Error('Bot 生命周期已被另一处操作更新'),
      { code: 'PRECONDITION_FAILED' },
    );
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, 'resumed', ?, ?)`)
      .run(expectString(p.eventId, 'eventId'), botId, nullableString(p.canonicalSessionId), '{}', at);
  })();
}

function botsArchiveLifecycle(db: Database.Database, args: unknown): { sessions: number } {
  const p = asRecord(args, 'bots.archiveLifecycle args');
  const botId = expectString(p.botId, 'botId');
  const at = expectNumber(p.at, 'at');
  return db.transaction(() => {
    const sessions = db.prepare(`UPDATE sessions SET status = 'archived', updated_at = ?
          WHERE source = 'bot' AND id IN (SELECT session_id FROM bot_session_links WHERE bot_id = ?)`)
        .run(at, botId).changes;
    db.prepare("UPDATE bot_session_links SET role = 'history', archived_at = ? WHERE bot_id = ?")
      .run(at, botId);
    const profile = db.prepare(`UPDATE bot_profiles SET status = 'archived', canonical_session_id = NULL,
      updated_at = ? WHERE id = ? AND status = ?`)
      .run(at, botId, expectString(p.expectedProfileStatus, 'expectedProfileStatus'));
    if (profile.changes !== 1) throw Object.assign(new Error('Bot 生命周期已被另一处操作更新'), { code: 'PRECONDITION_FAILED' });
    db.prepare(`INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at)
      VALUES (?, ?, ?, 'archived', ?, ?)`)
      .run(expectString(p.eventId, 'eventId'), botId, nullableString(p.canonicalSessionId),
        JSON.stringify({ worktreeDisposition: expectString(p.worktreeDisposition, 'worktreeDisposition'), sessions }), at);
    return { sessions };
  })();
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/**
 * Keep the other teammate's records when this profile row goes away.
 * Delegation targets are foreign keys; null them before delete so cascade cannot
 * remove the requester's task. Direct messages are address text, not profile keys.
 */
function effectiveBotLanePermissionMode(
  canonicalMode: string,
  role: string,
  routeKey: string | null | undefined,
): string {
  if (role !== 'group') return canonicalMode;
  const policy = groupLaneGuestPolicy(routeKey);
  if (policy === 'ro') return 'ask';
  if (policy === 'auto' && canonicalMode === 'bypassPermissions') return 'auto';
  return canonicalMode;
}

function botsPersistSessionPermission(
  db: Database.Database,
  args: unknown,
): { updated: boolean } {
  const p = asRecord(args, 'bots.persistSessionPermission args');
  const sessionId = expectString(p.sessionId, 'sessionId');
  const mode = expectString(p.mode, 'mode');
  if (!['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].includes(mode)) {
    throw Object.assign(new Error('invalid permission mode'), { code: 'INVALID_PARAMS' });
  }
  const profilePermission = mode === 'bypassPermissions' ? 'trusted' : mode === 'auto' ? 'auto' : mode === 'ask' ? 'ask' : null;
  return db.transaction(() => {
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    const hasBaselineCol = columns.some((col) => col.name === 'scheduled_model_baseline');
    const hasAgentKindCol = columns.some((col) => col.name === 'agent_kind');
    const session = hasBaselineCol
      ? db.prepare(`SELECT id, ${hasAgentKindCol ? 'agent_kind AS agentKind, ' : ''}scheduled_model_baseline AS scheduledModelBaseline FROM sessions WHERE id = ?`)
        .get(sessionId) as { id: string; agentKind?: string | null; scheduledModelBaseline: string | null } | undefined
      : db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) as { id: string } | undefined;
    if (!session) return { updated: false };
    const savedBaseline = 'scheduledModelBaseline' in session
      ? parseScheduledModelBaseline(session.scheduledModelBaseline)
      : null;
    const nextBaseline = savedBaseline && !savedBaseline.pendingBotProfileVersion
      ? JSON.stringify({ ...savedBaseline, permissionMode: mode })
      : null;
    const crossPluginTemp = !!nextBaseline && !!savedBaseline
      && ((('agentKind' in session ? session.agentKind : null) === 'acp') !== (savedBaseline.agentKind === 'acp'));
    if (!profilePermission) {
      if (crossPluginTemp) {
        db.prepare('UPDATE sessions SET scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
          .run(nextBaseline, Date.now(), sessionId);
      } else if (nextBaseline) {
        db.prepare('UPDATE sessions SET permission_mode = ?, scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
          .run(mode, nextBaseline, Date.now(), sessionId);
      } else {
        db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
          .run(mode, Date.now(), sessionId);
      }
      return { updated: true };
    }
    const link = db.prepare(`SELECT bot_id AS botId, role, route_key AS routeKey FROM bot_session_links
      WHERE session_id = ? AND role IN ('canonical', 'channel', 'group', 'thread', 'routine')
        AND archived_at IS NULL`).get(sessionId) as { botId: string; role: string; routeKey: string | null } | undefined;
    // Guest policy-clamped lanes (:policy:ro / :policy:auto) keep their own ceiling and must not overwrite the companion's canonical profile.
    const clampedGuestLane = link?.role === 'group' && (groupLaneGuestPolicy(link.routeKey) === 'ro' || groupLaneGuestPolicy(link.routeKey) === 'auto');
    if (link && !clampedGuestLane) {
      const profile = db.prepare('SELECT current_version AS version FROM bot_profiles WHERE id = ?')
        .get(link.botId) as { version: number } | undefined;
      const version = profile
        ? db.prepare('SELECT capabilities_json AS json FROM bot_profile_versions WHERE bot_id = ? AND version = ?')
          .get(link.botId, profile.version) as { json: string } | undefined
        : undefined;
      if (!profile || !version) {
        throw Object.assign(new Error('Bot profile version missing'), { code: 'PRECONDITION_FAILED' });
      }
      let config: Record<string, unknown>;
      try {
        const parsed = JSON.parse(version.json) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('unreadable');
        config = parsed as Record<string, unknown>;
      } catch {
        throw Object.assign(new Error('Bot profile capabilities are unreadable'), { code: 'PRECONDITION_FAILED' });
      }
      if (config.permissions !== profilePermission) {
        const next = JSON.stringify({ ...config, permissions: profilePermission });
        const changed = db.prepare(`UPDATE bot_profile_versions SET capabilities_json = ?
          WHERE bot_id = ? AND version = ? AND capabilities_json = ?`).run(next, link.botId, profile.version, version.json);
        if (changed.changes !== 1) {
          throw Object.assign(new Error('Bot profile changed while saving permission'), { code: 'PRECONDITION_FAILED' });
        }
      }
    }
    if (link && !clampedGuestLane) {
      const now = Date.now();
      const siblings = db.prepare(`SELECT l.session_id AS sessionId, l.role, l.route_key AS routeKey
        FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
        WHERE l.bot_id = ? AND l.role IN ('canonical', 'group', 'channel', 'thread', 'routine')
          AND l.archived_at IS NULL AND s.source = 'bot' AND s.status = 'active'`)
        .all(link.botId) as Array<{ sessionId: string; role: string; routeKey: string | null }>;
      const updateStmt = db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?');
      for (const sibling of siblings) {
        updateStmt.run(effectiveBotLanePermissionMode(mode, sibling.role, sibling.routeKey), now, sibling.sessionId);
      }
      if (nextBaseline) {
        db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?')
          .run(nextBaseline, sessionId);
      }
    } else if (link && clampedGuestLane) {
      const effectiveMode = effectiveBotLanePermissionMode(mode, link.role, link.routeKey);
      db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
        .run(effectiveMode, Date.now(), sessionId);
    } else if (crossPluginTemp) {
      db.prepare('UPDATE sessions SET scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
        .run(nextBaseline, Date.now(), sessionId);
    } else if (nextBaseline) {
      db.prepare('UPDATE sessions SET permission_mode = ?, scheduled_model_baseline = ?, updated_at = ? WHERE id = ?')
        .run(mode, nextBaseline, Date.now(), sessionId);
    } else {
      db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ?')
        .run(mode, Date.now(), sessionId);
    }
    return { updated: true };
  })();
}

/** Repair conflicting Bot snapshots from the active canonical Chat, not the widest lane. */
function botsReconcileLanePermission(db: Database.Database, args: unknown): { mode: string | null; changed: boolean; canonicalSessionId?: string } {
  const sessionId = expectString(asRecord(args, 'args').sessionId, 'sessionId');
  return db.transaction(() => {
    const row = db.prepare(`SELECT v.capabilities_json AS json, l.bot_id AS botId, l.role, l.route_key AS routeKey,
        s.permission_mode AS previousMode FROM bot_session_links l
      JOIN sessions s ON s.id = l.session_id
      JOIN bot_profiles p ON p.id = l.bot_id
      LEFT JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
      WHERE l.session_id = ? AND l.role IN ('canonical', 'channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active' AND p.status = 'active'`).get(sessionId) as
      { json: string | null; botId: string; role: string; routeKey: string | null; previousMode: string } | undefined;
    if (!row) return { mode: null, changed: false };
    let parsed: unknown;
    try { parsed = typeof row.json === 'string' ? JSON.parse(row.json) : null; }
    catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('Bot profile capabilities are unreadable'), { code: 'PRECONDITION_FAILED' });
    }
    const config = parsed as Record<string, unknown>;
    const canonical = db.prepare(`SELECT s.id, s.permission_mode AS mode FROM bot_session_links l
      JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = ? AND l.role = 'canonical' AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'`).get(row.botId) as { id: string; mode: string } | undefined;
    if (canonical && ['ask', 'auto', 'bypassPermissions'].includes(canonical.mode)) {
      const permission = canonical.mode === 'bypassPermissions' ? 'trusted' : canonical.mode;
      const effectiveRowMode = effectiveBotLanePermissionMode(canonical.mode, row.role, row.routeKey);
      const siblingLanes = db.prepare(`SELECT l.role, l.route_key AS routeKey, s.permission_mode AS mode
        FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
        WHERE l.bot_id = ? AND l.role IN ('channel', 'group', 'thread', 'routine') AND l.archived_at IS NULL
          AND s.source = 'bot' AND s.status = 'active'`)
        .all(row.botId) as Array<{ role: string; routeKey: string | null; mode: string }>;
      const staleLane = siblingLanes.some(
        (lane) => lane.mode !== effectiveBotLanePermissionMode(canonical.mode, lane.role, lane.routeKey),
      );
      if (config.permissions !== permission || staleLane) {
        // The read and cascade share this transaction: a later explicit tightening
        // cannot be undone by an earlier snapshot. Preserve all other capabilities.
        botsPersistSessionPermission(db, { sessionId: canonical.id, mode: canonical.mode });
        return { mode: effectiveRowMode, changed: row.previousMode !== effectiveRowMode, canonicalSessionId: canonical.id };
      }
      return { mode: effectiveRowMode, changed: false };
    }
    // Legacy session-only modes have no Profile equivalent. Do not convert them
    // implicitly; lanes retain the configured Profile when no three-way mode exists.
    if (row.role === 'canonical') return { mode: null, changed: false };
    const profileMode = config.permissions === 'trusted' ? 'bypassPermissions' : config.permissions === 'auto' ? 'auto' : 'ask';
    const mode = effectiveBotLanePermissionMode(profileMode, row.role, row.routeKey);
    const changed = db.prepare('UPDATE sessions SET permission_mode = ?, updated_at = ? WHERE id = ? AND permission_mode != ?')
      .run(mode, Date.now(), sessionId, mode).changes > 0;
    return { mode, changed };
  })();
}

function detachSharedHistoryForProfileDeletion(db: Database.Database, botId: string): void {
  const delegationColumns = tableColumns(db, 'bot_delegations');
  if (delegationColumns.has('target_bot_id')) {
    db.prepare('UPDATE bot_delegations SET target_bot_id = NULL WHERE target_bot_id = ?').run(botId);
  }
  const messageColumns = tableColumns(db, 'bot_direct_messages');
  const profileColumns = tableColumns(db, 'bot_profiles');
  if (!messageColumns.has('sender_bot_id') || !messageColumns.has('sender_name') || !profileColumns.has('display_name')) return;
  const profile = db.prepare('SELECT display_name AS name FROM bot_profiles WHERE id = ?').get(botId) as
    { name?: string } | undefined;
  const name = profile?.name?.trim();
  if (!name) return;
  db.prepare(`UPDATE bot_direct_messages
    SET sender_name = ?
    WHERE sender_bot_id = ? AND (sender_name IS NULL OR sender_name = '')`).run(name, botId);
  if (messageColumns.has('recipient_bot_id') && messageColumns.has('recipient_name')) {
    db.prepare(`UPDATE bot_direct_messages
      SET recipient_name = ?
      WHERE recipient_bot_id = ? AND (recipient_name IS NULL OR recipient_name = '')`).run(name, botId);
  }
}

function botsDeleteProfile(
  db: Database.Database,
  args: unknown,
): {
  sessionIds: string[];
  status: 'archived' | 'deleted';
  sessionStates: Array<{ id: string; status: 'archived' | 'deleted'; source: string }>;
} {
  const p = asRecord(args, 'bots.deleteProfile args');
  const botId = expectString(p.botId, 'botId');
  const sessionIds = [...new Set(expectArray(p.sessionIds, 'sessionIds').map((value, index) =>
    expectString(value, `sessionIds.${index}`),
  ))];
  if (typeof p.keepTaskHistory !== 'boolean') {
    throw new Error('keepTaskHistory must be a boolean');
  }
  const keepTaskHistory = p.keepTaskHistory;
  const at = expectNumber(p.at, 'at');
  const projectSessionIds = [...new Set((p.projectSessionIds === undefined ? [] : expectArray(p.projectSessionIds, 'projectSessionIds'))
    .map((value, index) => expectString(value, `projectSessionIds.${index}`)))]
    .filter((id) => !sessionIds.includes(id));
  const status: 'archived' | 'deleted' = keepTaskHistory ? 'archived' : 'deleted';
  return db.transaction(() => {
    const profile = db.prepare('SELECT status FROM bot_profiles WHERE id = ?').get(botId) as
      { status: string }
      | undefined;
    if (!profile) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });
    if (profile.status !== 'archived') throw Object.assign(
      new Error('永久删除前 Bot 必须已归档'),
      { code: 'PRECONDITION_FAILED' },
    );

    // Profile foreign keys cascade into delegations that target this Bot.
    // Detach those references first; direct-message rows are not profile keys.
    detachSharedHistoryForProfileDeletion(db, botId);

    const allSessionIds = [...new Set(sessionIds)];
    if (sessionIds.length > 0) {
      const placeholders = sessionIds.map(() => '?').join(',');
      const owned = db.prepare(`SELECT DISTINCT sessions.id
        FROM sessions
        INNER JOIN bot_session_links ON bot_session_links.session_id = sessions.id
        WHERE bot_session_links.bot_id = ? AND sessions.source = 'bot'
          AND sessions.id IN (${placeholders})`)
        .all(botId, ...sessionIds) as Array<{ id: string }>;
      if (owned.length !== sessionIds.length) throw Object.assign(
        new Error('只能分离属于该 Bot 的任务'),
        { code: 'PRECONDITION_FAILED' },
      );
      // Group-chat lanes and IM channel lanes hold only hidden channel turns;
      // they are never kept as standalone task history. The group / IM chat
      // keeps what was said.
      const hasLinkRoles = tableColumns(db, 'bot_session_links').has('role');
      if (hasLinkRoles) {
        db.prepare(`UPDATE sessions SET status = 'deleted', updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders}) AND id IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))`)
          .run(at, ...sessionIds, botId);
      }
      if (keepTaskHistory) {
        // Blank teammate sessions have no conversation history to retain. Turning
        // them into source='desktop' archives exposes them as startable entries in
        // Mobile's "All tasks" list after the teammate is deleted (#16278, #10688);
        // only sessions with real interaction become archived desktop history, while
        // never-used sessions remain source='bot' and are soft-deleted.
        const hasInteraction = `(sessions.user_send_at IS NOT NULL OR EXISTS
          (SELECT 1 FROM messages WHERE messages.session_id = sessions.id))`;
        db.prepare(`UPDATE sessions
          SET source = CASE WHEN ${hasInteraction} THEN 'desktop' ELSE sessions.source END,
              status = CASE WHEN ${hasInteraction} THEN 'archived' ELSE 'deleted' END,
              updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders})${hasLinkRoles ? ` AND id NOT IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))` : ''}`)
          .run(at, ...sessionIds, ...(hasLinkRoles ? [botId] : []));
      } else {
        db.prepare(`UPDATE sessions SET source = 'desktop', status = ?, updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders})${hasLinkRoles ? ` AND id NOT IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))` : ''}`)
          .run(status, at, ...sessionIds, ...(hasLinkRoles ? [botId] : []));
      }
    }
    // The teammate's project goes with it: its other tasks follow the same keep-or-delete choice.
    let projectChanged: string[] = [];
    if (projectSessionIds.length > 0) {
      const placeholders = projectSessionIds.map(() => '?').join(',');
      projectChanged = (db.prepare(`SELECT id FROM sessions WHERE status != 'deleted' AND id IN (${placeholders})`)
        .all(...projectSessionIds) as Array<{ id: string }>).map((row) => row.id);
      if (projectChanged.length > 0) {
        db.prepare(`UPDATE sessions SET status = ?, updated_at = ? WHERE id IN (${projectChanged.map(() => '?').join(',')})`)
          .run(status, at, ...projectChanged);
      }
    }

    deleteDeletedSessionViewStates(db, [...allSessionIds, ...projectChanged]);

    const hasMediaRefs = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_refs'",
    ).get());
    if (hasMediaRefs) {
      // The profile row and its private avatar reference are one deletion unit.
      // A process crash can no longer leave user-owned media permanently pinned.
      db.prepare("DELETE FROM media_refs WHERE ref_kind = 'bot-avatar' AND ref_id = ?")
        .run(botId);
    }
    const deleted = db.prepare("DELETE FROM bot_profiles WHERE id = ? AND status = 'archived'")
      .run(botId);
    if (deleted.changes !== 1) throw Object.assign(
      new Error('Bot 生命周期已被另一处操作更新'),
      { code: 'PRECONDITION_FAILED' },
    );
    // A single deletion commits heterogeneous per-session states (blank sessions
    // and hidden lanes are soft-deleted as source='bot', interacted sessions are
    // archived as source='desktop', and project tasks keep their original source).
    // Read back the committed states inside the same transaction in deterministic order.
    const changed = [...allSessionIds, ...projectChanged];
    const stateById = new Map(
      (changed.length === 0
        ? []
        : db.prepare(
          `SELECT id, status, source FROM sessions WHERE id IN (${changed.map(() => '?').join(',')})`,
        ).all(...changed) as Array<{ id: string; status: 'archived' | 'deleted'; source: string }>
      ).map((row) => [row.id, row]),
    );
    const sessionStates = changed
      .map((id) => stateById.get(id))
      .filter((row): row is { id: string; status: 'archived' | 'deleted'; source: string } => Boolean(row));
    return { sessionIds: changed, status, sessionStates };
  })();
}

function skillUsageApplyMutation(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'skillUsage.applyMutation args');
  const kind = expectString(payload.kind, 'kind');

  if (kind === 'persist') {
    const rawSource = asRecord(payload.source, 'source');
    const source = {
      rawFilePath: expectString(rawSource.rawFilePath, 'source.rawFilePath'),
      analyzerVersion: expectString(rawSource.analyzerVersion, 'source.analyzerVersion'),
      agentKind: expectString(rawSource.agentKind, 'source.agentKind'),
      sessionId: expectString(rawSource.sessionId, 'source.sessionId'),
      sdkSessionId: expectString(rawSource.sdkSessionId, 'source.sdkSessionId'),
      mtimeMs: expectNumber(rawSource.mtimeMs, 'source.mtimeMs'),
      sizeBytes: expectNumber(rawSource.sizeBytes, 'source.sizeBytes'),
      scannedAt: expectNumber(rawSource.scannedAt, 'source.scannedAt'),
    };
    const exposures = expectArray(payload.exposures, 'exposures').map((raw, index) => {
      const row = asRecord(raw, `exposures.${index}`);
      return {
        id: expectString(row.id, `exposures.${index}.id`),
        rawFilePath: expectString(row.rawFilePath, `exposures.${index}.rawFilePath`),
        rawLineNo: expectNumber(row.rawLineNo, `exposures.${index}.rawLineNo`),
        sessionId: expectString(row.sessionId, `exposures.${index}.sessionId`),
        sdkSessionId: expectString(row.sdkSessionId, `exposures.${index}.sdkSessionId`),
        agentKind: expectString(row.agentKind, `exposures.${index}.agentKind`),
        skillName: expectString(row.skillName, `exposures.${index}.skillName`),
        skillPath: nullableString(row.skillPath),
        skillDocumentHash: nullableString(row.skillDocumentHash),
        exposureContentHash: expectString(row.exposureContentHash, `exposures.${index}.exposureContentHash`),
        documentHashSource: expectString(row.documentHashSource, `exposures.${index}.documentHashSource`),
        source: expectString(row.source, `exposures.${index}.source`),
        toolUseId: nullableString(row.toolUseId),
        seenAt: expectNumber(row.seenAt, `exposures.${index}.seenAt`),
        toolCallCount: expectNumber(row.toolCallCount, `exposures.${index}.toolCallCount`),
        repeatedToolCallCount: expectNumber(row.repeatedToolCallCount, `exposures.${index}.repeatedToolCallCount`),
        toolErrorCount: expectNumber(row.toolErrorCount, `exposures.${index}.toolErrorCount`),
        commandCallCount: expectNumber(row.commandCallCount, `exposures.${index}.commandCallCount`),
        commandFailureCount: expectNumber(row.commandFailureCount, `exposures.${index}.commandFailureCount`),
      };
    });

    const upsertSource = db.prepare(`
      INSERT INTO skill_usage_sources (
        raw_file_path, analyzer_version, agent_kind, session_id, sdk_session_id,
        mtime_ms, size_bytes, last_scanned_at, status, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', NULL)
      ON CONFLICT(raw_file_path) DO UPDATE SET
        analyzer_version = excluded.analyzer_version,
        agent_kind = excluded.agent_kind,
        session_id = excluded.session_id,
        sdk_session_id = excluded.sdk_session_id,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        last_scanned_at = excluded.last_scanned_at,
        status = 'ok',
        error = NULL
    `);
    const deleteExposure = db.prepare(
      'DELETE FROM skill_usage_exposures WHERE raw_file_path = ? AND analyzer_version = ?',
    );
    const insertExposure = db.prepare(`
      INSERT INTO skill_usage_exposures (
        id, analyzer_version, raw_file_path, raw_line_no, session_id, sdk_session_id, agent_kind,
        skill_name, skill_path, skill_document_hash, exposure_content_hash, document_hash_source,
        source, tool_use_id, seen_at, tool_call_count, repeated_tool_call_count,
        tool_error_count, command_call_count, command_failure_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.transaction(() => {
      upsertSource.run(
        source.rawFilePath,
        source.analyzerVersion,
        source.agentKind,
        source.sessionId,
        source.sdkSessionId,
        source.mtimeMs,
        source.sizeBytes,
        source.scannedAt,
      );
      deleteExposure.run(source.rawFilePath, source.analyzerVersion);
      for (const exposure of exposures) {
        insertExposure.run(
          `${source.analyzerVersion}:${exposure.id}`,
          source.analyzerVersion,
          exposure.rawFilePath,
          exposure.rawLineNo,
          exposure.sessionId,
          exposure.sdkSessionId,
          exposure.agentKind,
          exposure.skillName,
          exposure.skillPath,
          exposure.skillDocumentHash,
          exposure.exposureContentHash,
          exposure.documentHashSource,
          exposure.source,
          exposure.toolUseId,
          exposure.seenAt,
          exposure.toolCallCount,
          exposure.repeatedToolCallCount,
          exposure.toolErrorCount,
          exposure.commandCallCount,
          exposure.commandFailureCount,
        );
      }
    })();
    return;
  }

  if (kind === 'deleteBefore') {
    const analyzerVersion = expectString(payload.analyzerVersion, 'analyzerVersion');
    const recentSince = expectNumber(payload.recentSince, 'recentSince');
    db.transaction(() => {
      db.prepare(
        'DELETE FROM skill_usage_exposures WHERE analyzer_version = ? AND seen_at < ?',
      ).run(analyzerVersion, recentSince);
      db.prepare(`
        DELETE FROM skill_usage_sources
        WHERE analyzer_version = ? AND mtime_ms < ?
          AND raw_file_path NOT IN (SELECT raw_file_path FROM skill_usage_exposures)
      `).run(analyzerVersion, recentSince);
    })();
    return;
  }

  if (kind === 'promote') {
    const analyzerVersion = expectString(payload.analyzerVersion, 'analyzerVersion');
    db.transaction(() => {
      db.prepare(`
        INSERT INTO migration_meta (key, value)
        VALUES ('skill_usage_analyzer_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(analyzerVersion);
      db.prepare('DELETE FROM skill_usage_exposures WHERE analyzer_version <> ?').run(analyzerVersion);
    })();
    return;
  }

  throw invalidArgs(`unknown skill usage mutation: ${kind}`);
}

/** Remove every stale startup binding as one all-or-nothing repair. */
function imDeleteBindings(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'im.deleteBindings args');
  const identities = expectArray(payload.identities, 'identities').map((raw, index) => {
    const identity = asRecord(raw, `identities.${index}`);
    return {
      channel: expectString(identity.channel, `identities.${index}.channel`),
      botContextId: expectString(identity.botContextId, `identities.${index}.botContextId`),
      userId: expectString(identity.userId, `identities.${index}.userId`),
      scopeKey: expectString(identity.scopeKey, `identities.${index}.scopeKey`),
    };
  });
  const deleteBinding = db.prepare(
    `DELETE FROM im_bindings
     WHERE channel = ? AND bot_context_id = ? AND user_id = ? AND scope_key = ?`,
  );
  const transaction = db.transaction(() => {
    for (const identity of identities) {
      deleteBinding.run(
        identity.channel,
        identity.botContextId,
        identity.userId,
        identity.scopeKey,
      );
    }
  });
  transaction();
}

/**
 * IM takeover replacement must not expose the delete-before-insert gap: if
 * the insert fails, SQLite restores both the previous target owner and this
 * identity's previous target.
 */
function imReplaceBinding(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'im.replaceBinding args');
  const channel = expectString(payload.channel, 'channel');
  const botContextId = expectString(payload.botContextId, 'botContextId');
  const userId = expectString(payload.userId, 'userId');
  const scopeKey = expectString(payload.scopeKey, 'scopeKey');
  const targetSessionId = expectString(payload.targetSessionId, 'targetSessionId');
  const attachedAt = expectNumber(payload.attachedAt, 'attachedAt');
  const attachedViaCardMessageId = nullableString(payload.attachedViaCardMessageId);
  const transaction = db.transaction(() => {
    db.prepare(
      `DELETE FROM im_bindings
       WHERE target_session_id = ?
          OR (channel = ? AND bot_context_id = ? AND user_id = ? AND scope_key = ?)`,
    ).run(targetSessionId, channel, botContextId, userId, scopeKey);
    db.prepare(
      `INSERT INTO im_bindings (
        channel, bot_context_id, user_id, scope_key, target_session_id,
        attached_at, attached_via_card_message_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      channel,
      botContextId,
      userId,
      scopeKey,
      targetSessionId,
      attachedAt,
      attachedViaCardMessageId,
    );
  });
  transaction();
}

/** 清失效停泊 id 与改写交接边界必须同成同败,防止重启后重建出错误 pending。 */
function sessionAgentSwitchFallback(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'session.agentSwitchFallback args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const boundaryClientId = expectString(payload.boundaryClientId, 'boundaryClientId');
  const boundaryContent = expectString(payload.boundaryContent, 'boundaryContent');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const transaction = db.transaction(() => {
    const sessionResult = db.prepare(
      'UPDATE sessions SET sdk_session_id = NULL, updated_at = ? WHERE id = ?',
    ).run(updatedAt, sessionId);
    if (sessionResult.changes !== 1) {
      throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    const boundaryResult = db.prepare(
      "UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ? AND role = 'agent_switch' AND rewind_at IS NULL",
    ).run(boundaryContent, sessionId, boundaryClientId);
    if (boundaryResult.changes !== 1) {
      throw Object.assign(new Error(`Agent switch boundary 不存在: ${boundaryClientId}`), {
        code: 'NOT_FOUND',
      });
    }
  });
  transaction();
}

/** 同一任务换干净原生会话：清 SDK/旧用量 + 追加隐藏 context_rebuild，不改可见消息。 */
function contextRebuild(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'context.rebuild args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const markerId = expectString(payload.markerId, 'markerId');
  const markerClientId = expectString(payload.markerClientId, 'markerClientId');
  const markerContent = expectString(payload.markerContent, 'markerContent');
  const markerCreatedAt = expectNumber(payload.markerCreatedAt, 'markerCreatedAt');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const expectedClearedAt =
    payload.expectedClearedAt === undefined || payload.expectedClearedAt === null
      ? null
      : expectNumber(payload.expectedClearedAt, 'expectedClearedAt');
  const transaction = db.transaction(() => {
    const replacement = payload.replacementRoute === undefined
      ? null : asRecord(payload.replacementRoute, 'replacementRoute');
    const sessionResult = replacement
      ? db.prepare(
          'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL, model = ?, provider_id = ?, effort = COALESCE(?, effort), fast_mode = ? WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1) AND sdk_session_id = ? AND status != ?',
        ).run(updatedAt, expectString(replacement.model, 'replacementRoute.model'),
          nullableString(replacement.providerId), nullableString(replacement.effort),
          fastModeToStorage(replacement.fastMode), sessionId, expectedClearedAt,
          expectString(replacement.expectedSdkSessionId, 'replacementRoute.expectedSdkSessionId'), 'deleted')
      : payload.expectedSdkSessionId !== undefined
        ? db.prepare(
            'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1) AND sdk_session_id = ? AND status != ?',
          ).run(updatedAt, sessionId, expectedClearedAt, expectString(payload.expectedSdkSessionId, 'expectedSdkSessionId'), 'deleted')
      : db.prepare(
          'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ?, list_message_count = NULL WHERE id = ? AND ifnull(cleared_at, -1) = ifnull(?, -1)',
        ).run(updatedAt, sessionId, expectedClearedAt);
    if (sessionResult.changes !== 1) {
      throw Object.assign(new Error(`Session missing or clear-boundary changed: ${sessionId}`), {
        code: 'PRECONDITION_FAILED',
      });
    }
    // 只追加新边界。删掉更早的 context_rebuild 会让 fork 在「A 重建 → 切 B → B 再重建」
    // 后误把 A 重建前的消息接到 A 重建后的 SDK session。
    db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
    ).run(markerId, markerClientId, sessionId, markerContent, markerCreatedAt, markerCreatedAt);
  });
  transaction();
}

function messageInsert(db: Database.Database, args: unknown): { changes: number } {
  const payload = asRecord(args, 'message.insert args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const id = expectString(payload.id, 'id');
  const clientId = expectString(payload.clientId, 'clientId');
  const role = expectString(payload.role, 'role');
  const content = expectString(payload.content, 'content');
  const toolUseId = nullableString(payload.toolUseId);
  const agentMeta = nullableString(payload.agentMeta);
  const agentKind = nullableString(payload.agentKind);
  const createdAt = expectNumber(payload.createdAt, 'createdAt');
  const guarded = payload.guarded === true;
  const expected =
    payload.expectedClearBoundaryMs === undefined || payload.expectedClearBoundaryMs === null
      ? null
      : expectNumber(payload.expectedClearBoundaryMs, 'expectedClearBoundaryMs');
  const transaction = db.transaction(() => {
    let changes = 0;
    // The preflight read in Main can race with a user send. Keep the opening
    // admission in this transaction, ignoring hidden legacy synthetic trigger rows.
    if (payload.requireNoUserMessage === true && (!payload.publication || payload.publication === 'publish')) {
      const userRows = db
        .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user'")
        .all(sessionId) as Array<{ content: string }>;
      if (userRows.some(row => !isSyntheticUserMessageContent(row.content))) {
        throw Object.assign(new Error('User already spoke before the opening was stored'), {
          code: 'MESSAGE_USER_ALREADY_SPOKE',
        });
      }
    }
    // Connection-local stages never enter history, counts or persistent FTS.
    // SQLite discards them automatically when this worker exits.
    if (payload.publication) {
      db.exec('CREATE TEMP TABLE IF NOT EXISTS cindy_pending_message_publications (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL)');
    }
    if (payload.publication === 'publish') {
      changes = db.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) SELECT id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ? AND client_id = ?',
      ).run(id, sessionId, clientId).changes;
      if (changes > 0) db.prepare('DELETE FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ?').run(id, sessionId);
    } else if (payload.publication === 'rollback') {
      // CAS the complete published row; never remove a replacement or edited row.
      changes = db.prepare(
        'DELETE FROM messages WHERE id = ? AND session_id = ? AND client_id = ? AND role = ? AND content = ? AND tool_use_id IS ? AND agent_meta IS ? AND agent_kind IS ? AND created_at = ? AND rewind_at IS NULL',
      ).run(id, sessionId, clientId, role, content, toolUseId, agentMeta, agentKind, createdAt).changes;
    } else if (payload.publication === 'discard') {
      changes = db.prepare('DELETE FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ? AND client_id = ?').run(id, sessionId, clientId).changes;
    } else if (payload.publication === 'stage') {
      changes = db.prepare(
        'INSERT INTO temp.cindy_pending_message_publications (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, clientId, sessionId, role, content, toolUseId, agentMeta, agentKind, createdAt).changes;
    } else if (guarded) {
      changes = db
        .prepare(
          `INSERT INTO messages (
             id, client_id, session_id, role, content, tool_use_id,
             agent_meta, agent_kind, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
             FROM sessions AS s
            WHERE s.id = ?
              AND COALESCE(s.cleared_at, -1) = COALESCE(?, -1)
           ON CONFLICT(session_id, client_id) DO NOTHING`,
        )
        .run(
          id,
          clientId,
          sessionId,
          role,
          content,
          toolUseId,
          agentMeta,
          agentKind,
          createdAt,
          sessionId,
          expected,
        ).changes;
    } else {
      changes = db
        .prepare(
          `INSERT INTO messages (
             id, client_id, session_id, role, content, tool_use_id,
             agent_meta, agent_kind, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, clientId, sessionId, role, content, toolUseId, agentMeta, agentKind, createdAt)
        .changes;
    }
    if (changes > 0 && (!payload.publication || payload.publication === 'publish' || payload.publication === 'rollback')) {
      if (role === 'user' || role === 'assistant') {
        db.prepare(
          'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
        ).run(sessionId);
      } else {
        db.prepare('UPDATE sessions SET list_message_count = NULL WHERE id = ?').run(sessionId);
      }
    }
    return { changes };
  });
  return transaction();
}

function messageUpdateContent(db: Database.Database, args: unknown): { changes: number } {
  const payload = asRecord(args, 'message.updateContent args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const content = expectString(payload.content, 'content');
  const transaction = db.transaction(() => {
    const changes = db
      .prepare('UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?')
      .run(content, sessionId, clientId).changes;
    if (changes > 0) {
      const row = db
        .prepare(
          'SELECT role, rewind_at FROM messages WHERE session_id = ? AND client_id = ? LIMIT 1',
        )
        .get(sessionId, clientId) as { role: string; rewind_at: number | null } | undefined;
      if (row && row.rewind_at == null && (row.role === 'user' || row.role === 'assistant')) {
        db.prepare(
          'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?',
        ).run(sessionId);
      }
    }
    return { changes };
  });
  return transaction();
}

function messageLeaseMutate(db: Database.Database, args: unknown): { changes: number } {
  const payload = asRecord(args, 'message.leaseMutate args');
  const op = expectString(payload.op, 'op');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const transaction = db.transaction(() => {
    let changes = 0;
    if (op === 'insert') {
      changes = db
        .prepare(
          `INSERT INTO messages (
             id, client_id, session_id, role, content, agent_meta, created_at, rewind_at
           ) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?)
           ON CONFLICT(session_id, client_id) DO NOTHING`,
        )
        .run(
          expectString(payload.id, 'id'),
          clientId,
          sessionId,
          expectString(payload.content, 'content'),
          nullableString(payload.agentMeta),
          expectNumber(payload.createdAt, 'createdAt'),
          expectNumber(payload.createdAt, 'createdAt'),
        ).changes;
    } else if (op === 'deleteByContent') {
      changes = db
        .prepare('DELETE FROM messages WHERE session_id = ? AND client_id = ? AND content = ?')
        .run(sessionId, clientId, expectString(payload.content, 'content')).changes;
    } else if (op === 'deleteById') {
      changes = db
        .prepare('DELETE FROM messages WHERE id = ? AND session_id = ? AND client_id = ?')
        .run(expectString(payload.id, 'id'), sessionId, clientId).changes;
    } else {
      throw Object.assign(new Error(`unknown message.leaseMutate op: ${op}`), {
        code: 'INVALID_ARGS',
      });
    }
    if (changes > 0) {
      db.prepare('UPDATE sessions SET list_message_count = NULL WHERE id = ?').run(sessionId);
    }
    return { changes };
  });
  return transaction();
}

function messageRewindUserAfterClear(
  db: Database.Database,
  args: unknown,
): { changes: number } {
  const payload = asRecord(args, 'message.rewindUserAfterClear args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const rewoundAt = expectNumber(payload.rewoundAt, 'rewoundAt');
  const discard = payload.discard === true;
  const transaction = db.transaction(() => {
    const changes = db
      .prepare(
        "UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL",
      )
      .run(rewoundAt, sessionId, clientId).changes;
    if (changes > 0 && discard) {
      db.prepare(
        "DELETE FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at = ?",
      ).run(sessionId, clientId, rewoundAt);
      db.prepare(
        'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
      ).run(sessionId);
    } else if (changes > 0) {
      db.prepare(
        'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?',
      ).run(sessionId);
    }
    return { changes };
  });
  return transaction();
}

/** 每次最多沿 idx_messages_rewind_at 扫这么多条隐藏行，扫描量与命中数无关。 */
const PURGE_REWOUND_SCAN_WINDOW = 500;

/**
 * 只删能证明从未送达模型的调度提示：没有派发时写入的 executionModel，且同会话里
 * 没有别的行共用同一个 rewind_at。用户手动回退会给提示和其后所有消息盖同一个时间戳，
 * 所以那种墓碑不会落单。cursor 是上一窗口的末尾 rewind_at，null 表示扫完。
 */
function messagePurgeRewoundSchedulerPrompts(
  db: Database.Database,
  args: unknown,
): { deleted: number; sessionIds: string[]; cursor: number | null } {
  const payload = asRecord(args, 'message.purgeRewoundSchedulerPrompts args');
  const limit = expectNumber(payload.limit, 'limit');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw invalidArgs('limit must be an integer from 1 to 200');
  }
  const cursor = payload.cursor === undefined ? 0 : expectNumber(payload.cursor, 'cursor');
  const windowSql = 'SELECT rewind_at AS rewindAt FROM messages WHERE rewind_at > ? ORDER BY rewind_at LIMIT ?';
  const selectSql = (
    "SELECT m.id, m.session_id AS sessionId FROM messages m "
    + "WHERE m.rewind_at > ? AND m.rewind_at <= ? AND m.role = 'user' AND json_valid(m.agent_meta) "
    + "AND json_extract(m.agent_meta, '$.origin.kind') = 'scheduler' "
    + "AND json_extract(m.agent_meta, '$.executionModel') IS NULL "
    + 'AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.rewind_at = m.rewind_at AND o.session_id = m.session_id AND o.id <> m.id) '
    + 'ORDER BY m.rewind_at LIMIT ?'
  );
  const transaction = db.transaction(() => {
    const window = db.prepare(windowSql).all(cursor, PURGE_REWOUND_SCAN_WINDOW) as Array<{ rewindAt: number }>;
    if (window.length === 0) return { deleted: 0, sessionIds: [] as string[], cursor: null };
    const windowEnd = window[window.length - 1].rewindAt;
    const exhausted = window.length < PURGE_REWOUND_SCAN_WINDOW;
    const rows = db.prepare(selectSql).all(cursor, windowEnd, limit) as Array<{ id: string; sessionId: string }>;
    // A full page may hide more matches in this window; rescan it before moving on.
    const nextCursor = rows.length === limit ? cursor : exhausted ? null : windowEnd;
    if (rows.length === 0) return { deleted: 0, sessionIds: [] as string[], cursor: nextCursor };
    const remove = db.prepare(
      "DELETE FROM messages WHERE id = ? AND role = 'user' AND rewind_at IS NOT NULL",
    );
    for (const row of rows) remove.run(row.id);
    const sessionIds = [...new Set(rows.map((row) => row.sessionId))];
    const clearPreview = db.prepare(
      'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
    );
    for (const sessionId of sessionIds) clearPreview.run(sessionId);
    return { deleted: rows.length, sessionIds, cursor: nextCursor };
  });
  return transaction();
}

/** 一轮消息内容清除 + 原生上下文失效 + 隐藏重建标记，三者同成同败。 */
function messageDelete(
  db: Database.Database,
  args: unknown,
): {
  messages: Array<{ messageId: string; clientId: string }>;
  subagentRunIds: string[];
} {
  const payload = asRecord(args, 'message.delete args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientIds = [...new Set(
    expectArray(payload.clientIds, 'clientIds').map((value) =>
      expectString(value, 'clientId'),
    ),
  )];
  if (clientIds.length === 0) {
    throw Object.assign(new Error('message.delete requires at least one clientId'), {
      code: 'INVALID_ARGS',
    });
  }
  const marker = asRecord(payload.contextMarker, 'contextMarker');
  const markerId = expectString(marker.id, 'contextMarker.id');
  const markerClientId = expectString(marker.clientId, 'contextMarker.clientId');
  const markerContent = expectString(marker.content, 'contextMarker.content');
  const markerCreatedAt = expectNumber(marker.createdAt, 'contextMarker.createdAt');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const rawSubagentTurnWindow = payload.subagentTurnWindow;
  const subagentTurnWindow = rawSubagentTurnWindow === undefined
    ? null
    : (() => {
        const window = asRecord(rawSubagentTurnWindow, 'subagentTurnWindow');
        const startedAtInclusive = expectNumber(
          window.startedAtInclusive,
          'subagentTurnWindow.startedAtInclusive',
        );
        const startedAtExclusive = window.startedAtExclusive === undefined
          ? undefined
          : expectNumber(window.startedAtExclusive, 'subagentTurnWindow.startedAtExclusive');
        if (
          !Number.isSafeInteger(startedAtInclusive)
          || startedAtInclusive < 0
          || (startedAtExclusive !== undefined
            && (!Number.isSafeInteger(startedAtExclusive) || startedAtExclusive < 0))
        ) {
          throw invalidArgs('subagentTurnWindow must contain non-negative integer timestamps');
        }
        return { startedAtInclusive, startedAtExclusive };
      })();

  const transaction = db.transaction(() => {
    const selectTarget = db.prepare(
      "SELECT id, client_id AS clientId, tool_use_id AS toolUseId FROM messages WHERE session_id = ? AND client_id = ? AND role IN ('user', 'assistant', 'tool_use', 'tool_result', 'ask_user', 'plan_review', 'thinking', 'error') AND rewind_at IS NULL LIMIT 1",
    );
    const targets = clientIds.map((clientId) => {
      const target = selectTarget.get(sessionId, clientId) as
        { id: string; clientId: string; toolUseId: string | null }
        | undefined;
      if (!target) {
        throw Object.assign(new Error(`Message 不存在或不可删除: ${clientId}`), {
          code: 'NOT_FOUND',
        });
      }
      return target;
    });

    for (const target of targets) {
      const jobs = db.prepare(
        "SELECT rowid, vec_table AS vecTable FROM embedding_jobs WHERE source = 'chat' AND source_id = ?",
      ).all(target.id) as Array<{ rowid: number; vecTable: string }>;
      const deleteVecByTable = new Map<string, Database.Statement>();
      for (const job of jobs) {
        assertIdentifier(job.vecTable);
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(job.vecTable)) {
          continue;
        }
        let stmt = deleteVecByTable.get(job.vecTable);
        if (!stmt) {
          stmt = db.prepare(`DELETE FROM "${job.vecTable}" WHERE rowid = ?`);
          deleteVecByTable.set(job.vecTable, stmt);
        }
        stmt.run(job.rowid);
      }
      db.prepare("DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id = ?").run(
        target.id,
      );
    }

    const subagentRunIds = new Set<string>();
    const hasSubagentRuns = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'").get(),
    );
    if (hasSubagentRuns) {
      const selectLinkedSubagents = db.prepare(
        `SELECT id
           FROM subagent_runs
          WHERE session_id = ?
            AND parent_tool_use_id = ?
            AND rewind_at IS NULL
            AND deleted_at IS NULL`,
      );
      const parentToolUseIds = new Set(
        targets.flatMap((target) => (target.toolUseId ? [target.toolUseId] : [])),
      );
      for (const toolUseId of parentToolUseIds) {
        const linkedRows = selectLinkedSubagents.all(sessionId, toolUseId) as Array<{ id: string }>;
        for (const row of linkedRows) subagentRunIds.add(row.id);
      }
      if (subagentTurnWindow) {
        const parentlessRows = (
          subagentTurnWindow.startedAtExclusive === undefined
            ? db.prepare(
                `SELECT id
                   FROM subagent_runs
                  WHERE session_id = ?
                    AND parent_tool_use_id IS NULL
                    AND rewind_at IS NULL
                    AND deleted_at IS NULL
                    AND started_at >= ?`,
              ).all(sessionId, subagentTurnWindow.startedAtInclusive)
            : db.prepare(
                `SELECT id
                   FROM subagent_runs
                  WHERE session_id = ?
                    AND parent_tool_use_id IS NULL
                    AND rewind_at IS NULL
                    AND deleted_at IS NULL
                    AND started_at >= ?
                    AND started_at < ?`,
              ).all(
                sessionId,
                subagentTurnWindow.startedAtInclusive,
                subagentTurnWindow.startedAtExclusive,
              )
        ) as Array<{ id: string }>;
        for (const row of parentlessRows) subagentRunIds.add(row.id);
      }
      const deleteTranscript = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_transcript_entries'").get()
        ? db.prepare('DELETE FROM subagent_transcript_entries WHERE run_id = ?')
        : null;
      const scrubSubagent = db.prepare(
        `UPDATE subagent_runs
            SET title = NULL,
                description = NULL,
                summary = NULL,
                activity = '[]',
                updated_at = MAX(updated_at, ?),
                deleted_at = ?
          WHERE id = ?
            AND session_id = ?
            AND rewind_at IS NULL
            AND deleted_at IS NULL`,
      );
      for (const runId of subagentRunIds) {
        const scrubbed = scrubSubagent.run(updatedAt, updatedAt, runId, sessionId);
        if (scrubbed.changes !== 1) {
          throw Object.assign(new Error(`Subagent 删除竞态: ${runId}`), {
            code: 'PRECONDITION_FAILED',
          });
        }
        deleteTranscript?.run(runId);
      }
    }

    // 旧重建标记的 handoff 可能包含本次目标消息；先删旧标记，只保留基于
    // 当前有效历史重新生成的最新版本，避免隐藏派生记录把内容留在本地。
    db.prepare("DELETE FROM messages WHERE role = 'context_rebuild' AND session_id = ?").run(
      sessionId,
    );
    const deleteState = db.prepare('DELETE FROM mcp_app_view_states WHERE message_id = ?');
    const scrubTarget = db.prepare(
      "UPDATE messages SET role = 'message_tombstone', content = 'null', tool_use_id = NULL, agent_meta = NULL, agent_kind = NULL, rewind_at = ? WHERE id = ? AND session_id = ? AND client_id = ? AND role IN ('user', 'assistant', 'tool_use', 'tool_result', 'ask_user', 'plan_review', 'thinking', 'error') AND rewind_at IS NULL",
    );
    for (const target of targets) {
      const scrubbed = scrubTarget.run(updatedAt, target.id, sessionId, target.clientId);
      deleteState.run(target.id);
      if (scrubbed.changes !== 1) {
        throw Object.assign(new Error(`Message 删除竞态: ${target.clientId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }
    }
    const sessionResult = db.prepare(
      'UPDATE sessions SET sdk_session_id = NULL, updated_at = ?, list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?',
    ).run(updatedAt, sessionId);
    if (sessionResult.changes !== 1) {
      throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
    ).run(markerId, markerClientId, sessionId, markerContent, markerCreatedAt, markerCreatedAt);
    return {
      messages: targets.map((target) => ({
        messageId: target.id,
        clientId: target.clientId,
      })),
      subagentRunIds: [...subagentRunIds].sort(),
    };
  });
  return transaction();
}

function sessionsRenameTitles(db: Database.Database, args: unknown): Array<{
  sessionId: string;
  currentTitle: string | null;
  newTitle: string;
  workingDir: string | null;
  updatedAt: string;
}> {
  const payload = asRecord(args, 'sessions.renameTitles args');
  const changes = expectArray(payload.changes, 'changes');
  const selectSession = db.prepare(
    'SELECT id, title, working_dir AS workingDir, updated_at AS updatedAt FROM sessions WHERE id = ? LIMIT 1',
  );
  const updateSession = db.prepare(
    "UPDATE sessions SET title = ?, title_source = 'user', updated_at = ? WHERE id = ? AND (? IS NULL OR title = ?) AND (? IS NULL OR updated_at = ?) RETURNING id, title, working_dir AS workingDir, updated_at AS updatedAt",
  );
  const transaction = db.transaction(() => {
    const applied: Array<{
      sessionId: string;
      currentTitle: string | null;
      newTitle: string;
      workingDir: string | null;
      updatedAt: string;
    }> = [];
    for (const rawChange of changes) {
      const change = asRecord(rawChange, 'rename title change');
      const sessionId = expectString(change.sessionId, 'change.sessionId');
      const title = expectString(change.title, 'change.title');
      const existing = selectSession.get(sessionId) as
        | { id: string; title: string | null; workingDir: string | null; updatedAt: number }
        | undefined;
      if (!existing) throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });

      const expectedCurrentTitle = typeof change.expectedCurrentTitle === 'string'
        ? change.expectedCurrentTitle
        : null;
      const expectedUpdatedAt = typeof change.expectedUpdatedAt === 'string'
        ? change.expectedUpdatedAt
        : null;
      const expectedUpdatedAtMs = expectedUpdatedAt === null ? null : Date.parse(expectedUpdatedAt);
      if (expectedUpdatedAt !== null && !Number.isFinite(expectedUpdatedAtMs)) {
        throw Object.assign(new Error(`Session expected_updated_at 非法: ${sessionId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }

      const now = Date.now();
      const updated = updateSession.get(
        title,
        now,
        sessionId,
        expectedCurrentTitle,
        expectedCurrentTitle,
        expectedUpdatedAtMs,
        expectedUpdatedAtMs,
      ) as
        | { id: string; title: string | null; workingDir: string | null; updatedAt: number } | undefined;
      if (!updated) {
        throw Object.assign(new Error(`Session 标题或 updatedAt 已变化: ${sessionId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }

      applied.push({
        sessionId: updated.id,
        currentTitle: existing.title,
        newTitle: updated.title ?? title,
        workingDir: updated.workingDir,
        updatedAt: new Date(updated.updatedAt).toISOString(),
      });
    }
    return applied;
  });
  return transaction() as Array<{
    sessionId: string;
    currentTitle: string | null;
    newTitle: string;
    workingDir: string | null;
    updatedAt: string;
  }>;
}

const TASK_LIST_BOT_LANE_SQL = "SELECT 1 FROM bot_session_links WHERE session_id = ? AND role IN ('routine', 'channel', 'group') LIMIT 1";

// 批量归档 / 取消归档:存在性预检 + 状态更新放进同一事务,任一 id 缺失整批回滚(全有才写)。
// 本文件是 inproc 回滚口;默认热路径走 file worker 的同名 handler(client/WorkerThreadTransport.ts)。
// 两份实现必须同步,typecheck 抓不到 drift。
function sessionsSetStatus(db: Database.Database, args: unknown): Array<{
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  workspaceKind: string | null;
  remoteHostId: string | null;
  source: string | null;
  archivedAt: number | null;
  status: 'active' | 'archived';
}> {
  const payload = asRecord(args, 'sessions.setStatus args');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((id) =>
    expectString(id, 'sessionId'),
  );
  const status = expectString(payload.status, 'status');
  const closeSharedTasks = payload.closeSharedTasks === true;
  if (status !== 'active' && status !== 'archived') {
    throw invalidArgs(`invalid status: ${status}`);
  }
  const selectSession = db.prepare(
    'SELECT status, source, archived_at AS archivedAt, side_chat_close_pending AS sideChatClosePending FROM sessions WHERE id = ? LIMIT 1',
  );
  const updateSession = db.prepare(
    'UPDATE sessions SET status = ?, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, updated_at = ? WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
  );
  const transaction = db.transaction(() => {
    const applied: Array<{
      sessionId: string;
      title: string | null;
      workingDir: string | null;
      workspaceKind: string | null;
      remoteHostId: string | null;
      source: string | null;
      archivedAt: number | null;
      status: 'active' | 'archived';
    }> = [];
    const now = Date.now();
    for (const sessionId of sessionIds) {
      const guard = payload.projectGuard as ProjectArchiveGuard | undefined;
      if (guard && !db.prepare(PROJECT_ARCHIVE_GUARD_SQL).get(
        sessionId, guard.workingDir, guard.projectDir, guard.workspaceKind, guard.remoteHostId, status === 'active' ? 'archived' : 'active',
      )) throw Object.assign(new Error('Project task changed'), { code: 'PRECONDITION_FAILED' });
      const existing = selectSession.get(sessionId) as { status: string; source: string; archivedAt: number | null; sideChatClosePending: number } | undefined;
      if (!existing) {
        throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
      }
      if (existing.status === 'deleted') {
        throw Object.assign(new Error(`已删除的任务不能恢复或归档: ${sessionId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }
      if (existing.sideChatClosePending) {
        throw Object.assign(new Error('Finish closing the follow-up before changing its status'), { code: 'PRECONDITION_FAILED' });
      }
      // 例行/渠道专线与普通任务一起出现在任务列表，生命周期与普通任务一致（同 setTerminalStatus）；
      // 伙伴主对话等其余 bot 会话仍必须走 Bot 生命周期。
      if (existing.source === 'bot' && !db.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) {
        throw Object.assign(new Error(`Bot 任务必须通过 Bot 生命周期管理: ${sessionId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }
      // Restoring history never makes it the live receiver again. Detach in
      // the same transaction, before a later trigger can create its successor.
      if (existing.source === 'bot' && (status === 'archived' || existing.status === 'archived')) {
        db.prepare("UPDATE bot_session_links SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ? AND role = 'group'").run(now, sessionId);
      }
      const nextArchivedAt = status === 'active'
        ? null
        : existing.status === 'archived'
          ? (existing.archivedAt ?? null)
          : now;
      const updated = updateSession.get(status, nextArchivedAt, now, sessionId) as
        | { id: string; title: string | null; workingDir: string | null; workspaceKind: string | null; remoteHostId: string | null; source: string | null; archivedAt: number | null }
        | undefined;
      if (!updated) {
        throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
      }
      if (closeSharedTasks && status === 'archived') {
        db.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, sessionId);
      }
      applied.push({
        sessionId: updated.id,
        title: updated.title,
        workingDir: updated.workingDir,
        workspaceKind: updated.workspaceKind,
        remoteHostId: updated.remoteHostId,
        source: updated.source,
        archivedAt: updated.archivedAt ?? null,
        status,
      });
    }
    return applied;
  });
  return transaction() as Array<{
    sessionId: string;
    title: string | null;
    workingDir: string | null;
    workspaceKind: string | null;
    remoteHostId: string | null;
    source: string | null;
    archivedAt: number | null;
    status: 'active' | 'archived';
  }>;
}

/** Atomically persist a terminal task status and its local-close fence. */
function sessionsSetTerminalStatus(db: Database.Database, args: unknown): SessionsSetTerminalStatusResult {
  const payload = asRecord(args, 'sessions.setTerminalStatus args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const status = expectString(payload.status, 'status');
  if (status !== 'archived' && status !== 'deleted') throw invalidArgs('invalid terminal status: ' + status);
  const hasExplicitArchivedAt = Object.prototype.hasOwnProperty.call(payload, 'archivedAt');
  if (hasExplicitArchivedAt && (status !== 'archived'
    || (payload.archivedAt !== null && (typeof payload.archivedAt !== 'number' || !Number.isFinite(payload.archivedAt))))) {
    throw invalidArgs('invalid archivedAt');
  }
  const transaction = db.transaction((): SessionsSetTerminalStatusResult => {
    const guard = payload.projectGuard as ProjectArchiveGuard | undefined;
    if (guard && !db.prepare(PROJECT_ARCHIVE_GUARD_SQL).get(
      sessionId, guard.workingDir, guard.projectDir, guard.workspaceKind, guard.remoteHostId, 'active',
    )) throw Object.assign(new Error('Project task changed'), { code: 'PRECONDITION_FAILED' });
    if (payload.idleArchiveCutoff !== undefined && (status !== 'archived'
      || typeof payload.idleArchiveCutoff !== 'number' || !Number.isFinite(payload.idleArchiveCutoff)
      || !db.prepare(IDLE_ARCHIVE_GUARD_SQL).get(sessionId, payload.idleArchiveCutoff))) {
      throw Object.assign(new Error('Task is no longer idle'), { code: 'PRECONDITION_FAILED' });
    }
    if (payload.unusedOnly !== undefined && (payload.unusedOnly !== true || status !== 'deleted'
      || !db.prepare("SELECT id FROM sessions WHERE id = ? AND status = 'active' AND user_send_at IS NULL AND active_turn_started_at IS NULL AND pinned_at IS NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = sessions.id)").get(sessionId))) {
      throw Object.assign(new Error('Task is no longer unused'), { code: 'PRECONDITION_FAILED' });
    }
    const existing = db.prepare('SELECT id, status, source, archived_at AS archivedAt, side_chat_promoted AS sideChatPromoted, side_chat_close_pending AS sideChatClosePending FROM sessions WHERE id = ? LIMIT 1').get(sessionId) as
      | { id: string; status: string; source: string; archivedAt: number | null; sideChatPromoted: number; sideChatClosePending: number } | undefined;
    if (!existing) throw Object.assign(new Error('Session not found: ' + sessionId), { code: 'NOT_FOUND' });
    if (existing.status === 'deleted') throw Object.assign(new Error('Deleted session cannot change status: ' + sessionId), { code: 'PRECONDITION_FAILED' });
    const closeParentId = payload.sideChatCloseParentId;
    if (status === 'archived' && existing.sideChatClosePending && closeParentId === undefined) {
      throw Object.assign(new Error('Finish closing the follow-up before changing its status'), { code: 'PRECONDITION_FAILED' });
    }
    if (closeParentId !== undefined && (status !== 'archived' || !db.prepare(SIDE_CHAT_CLOSE_TARGET_SQL).get(sessionId, closeParentId))) {
      throw Object.assign(new Error('The linked follow-up no longer matches this tab'), { code: 'PRECONDITION_FAILED' });
    }
    if (status === 'deleted') {
      const hasCommittedWorker = existing.source === 'side-chat' && !existing.sideChatPromoted
        && Boolean(db.prepare(`SELECT id FROM sessions WHERE id = ? AND ${COMMITTED_SIDE_CHAT_WORKER_SQL}`).get(sessionId));
      assertSessionDeleteTarget({ ...existing, hasCommittedWorker }, payload.deleteTarget);
    }
    // Routine/channel lanes are listed with ordinary tasks and follow their lifecycle.
    if (existing.source === 'bot' && !db.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) throw Object.assign(new Error('Bot sessions must use Bot lifecycle: ' + sessionId), { code: 'PRECONDITION_FAILED' });
    const now = Date.now();
    if (existing.source === 'bot') {
      db.prepare("UPDATE bot_session_links SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ? AND role = 'group'").run(now, sessionId);
    }
    if (status === 'archived' || status === 'deleted') db.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, sessionId);
    const nextArchivedAt = status === 'deleted'
      ? null
      : payload.idleArchiveCutoff !== undefined
        ? (existing.archivedAt ?? null)
        : hasExplicitArchivedAt
          ? (payload.archivedAt as number | null)
          : existing.status === 'archived'
            ? (existing.archivedAt ?? null)
            : now;
    const updated = db.prepare(
      'UPDATE sessions SET status = ?, side_chat_close_pending = CASE WHEN ? THEN 1 ELSE side_chat_close_pending END, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, updated_at = CASE WHEN ? IS NOT NULL THEN updated_at ELSE ? END WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
    ).get(status, closeParentId === undefined ? 0 : 1, nextArchivedAt, payload.idleArchiveCutoff ?? null, now, sessionId) as {
      id: string; title: string | null; workingDir: string | null; workspaceKind: string | null; remoteHostId: string | null; source: string | null; archivedAt: number | null;
    } | undefined;
    if (!updated) throw Object.assign(new Error('Session not found: ' + sessionId), { code: 'NOT_FOUND' });
    // Hidden children must become unreachable in the same commit as the parent.
    // A failure in either the status write or its closure fence rolls back all rows.
    const deletedSideChats = status === 'deleted' && (existing.source !== 'side-chat' || existing.sideChatPromoted)
      ? db.prepare(`UPDATE sessions SET status = 'deleted', archived_at = NULL, updated_at = ?
          WHERE parent_session_id = ? AND source = 'side-chat' AND side_chat_promoted = 0 AND status <> 'deleted'
            AND NOT ${COMMITTED_SIDE_CHAT_WORKER_SQL}
          RETURNING id AS sessionId, title, working_dir AS workingDir, workspace_kind AS workspaceKind,
            remote_host_id AS remoteHostId, source, archived_at AS archivedAt`).all(now, sessionId) as SessionsSetTerminalStatusResult['deletedSideChats']
      : [];
    if (status === 'deleted') {
      deleteDeletedSessionViewStates(db, [sessionId, ...deletedSideChats.map(child => child.sessionId)]);
    }
    for (const child of deletedSideChats) {
      db.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, child.sessionId);
    }
    return { ...updated, sessionId: updated.id, archivedAt: updated.archivedAt ?? null, status, deletedSideChats };
  });
  return transaction();
}

function compactSessionToolResults(
  db: Database.Database,
  args: unknown,
): {
  compactedRows: number;
  originalBytes: number;
} {
  const payload = asRecord(args, 'toolResults.compactSession args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');

  // Runtime-only function; no persisted schema/trigger depends on it.
  db.function('tool_result_diagnostics', { deterministic: true }, (content: unknown) => {
    const diagnostics = extractToolResultDiagnostics(content);
    return diagnostics ? JSON.stringify(diagnostics) : null;
  });

  const selectSession = db.prepare(`
    SELECT id
      FROM sessions
     WHERE id = ?
       AND status IN ('archived', 'deleted')
     LIMIT 1
  `);
  // Archived/deleted tool results are intentionally treated uniformly. Ordinary
  // rows only pay for the fixed-prefix check when selecting candidates. JSON validation runs solely for
  // the tiny set of rows that look like our marker, preventing an unrelated
  // tool result with the same prefix from being skipped forever.
  const uncompactedContentPredicate = `
    CASE
      WHEN content NOT GLOB '{"type":"tool_result_compacted","version":1,*' THEN 1
      WHEN json_valid(content) = 0 THEN 1
      WHEN json_type(content) = 'object'
       AND json_extract(content, '$.type') = 'tool_result_compacted'
       AND json_extract(content, '$.version') = 1
       AND json_type(content, '$.originalBytes') IN ('integer', 'real')
       AND json_extract(content, '$.originalBytes') >= 0
       AND json_type(content, '$.compactedAt') IN ('integer', 'real')
       AND json_extract(content, '$.compactedAt') >= 0 THEN 0
      ELSE 1
    END
  `;
  const summarizeCandidates = db.prepare(`
    SELECT COALESCE(SUM(octet_length(content)), 0) AS originalBytes
      FROM messages
     WHERE session_id = ?
       AND role = 'tool_result'
       AND (${uncompactedContentPredicate}) = 1
  `);
  const compactMessages = db.prepare(`
    UPDATE messages
       SET content = json_patch(json_object(
         'type', 'tool_result_compacted',
         'version', 1,
         'originalBytes', octet_length(content),
         'compactedAt', ?
       ), json_object('diagnostics', json(tool_result_diagnostics(content))))
     WHERE session_id = ?
       AND role = 'tool_result'
       AND (${uncompactedContentPredicate}) = 1
  `);

  return db.transaction(() => {
    const session = selectSession.get(sessionId) as { id: string } | undefined;
    if (!session) {
      return { compactedRows: 0, originalBytes: 0 };
    }

    const summary = summarizeCandidates.get(session.id) as { originalBytes: number };
    const compactedRows = compactMessages.run(now, session.id).changes;
    return {
      compactedRows,
      originalBytes: compactedRows > 0 ? summary.originalBytes : 0,
    };
  })();
}

function imRotateSession(
  db: Database.Database,
  args: unknown,
): { previousStatus: 'active' | 'archived' | 'deleted' | null } {
  const payload = asRecord(args, 'im.rotateSession args');
  const session = asRecord(payload.session, 'im.rotateSession session');
  const previousSessionId = nullableString(payload.previousSessionId);
  const detachBinding = payload.detachBinding === null
    ? null
    : asRecord(payload.detachBinding, 'im.rotateSession detachBinding');
  const now = expectNumber(payload.now, 'now');
  const readPrevious = db.prepare('SELECT status FROM sessions WHERE id = ? LIMIT 1');
  const insertCurrent = db.prepare(
    `INSERT INTO sessions (
      id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode,
      fast_mode, status, agent_kind, provider_id, source, im_bot_context_id,
      im_user_id, im_default_route, agent_device_id, created_at, updated_at, user_send_at
    ) VALUES (?, ?, 'default', ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const retirePrevious = db.prepare(
    `UPDATE sessions
     SET status = CASE WHEN status = 'deleted' THEN 'deleted' ELSE 'archived' END,
         im_bot_context_id = NULL,
         im_user_id = NULL,
         updated_at = ?
     WHERE id = ?`,
  );
  const deleteBinding = db.prepare(
    `DELETE FROM im_bindings
     WHERE channel = ? AND bot_context_id = ? AND user_id = ? AND scope_key = ?
       AND target_session_id = ?`,
  );
  return db.transaction(() => {
    const previous = previousSessionId === null
      ? undefined
      : readPrevious.get(previousSessionId) as { status: string } | undefined;
    insertCurrent.run(
      expectString(session.id, 'session.id'),
      expectString(session.title, 'session.title'),
      expectString(session.workingDir, 'session.workingDir'),
      expectString(session.workspaceKind, 'session.workspaceKind'),
      expectString(session.model, 'session.model'),
      expectString(session.effort, 'session.effort'),
      expectString(session.permissionMode, 'session.permissionMode'),
      fastModeToStorage(session.fastMode),
      expectString(session.agentKind, 'session.agentKind'),
      nullableString(session.providerId),
      expectString(session.source, 'session.source'),
      expectString(session.imBotContextId, 'session.imBotContextId'),
      expectString(session.imUserId, 'session.imUserId'),
      nullableString(session.imDefaultRoute),
      nullableString(session.agentDeviceId),
      now,
      now,
      now,
    );
    // IM rotation archives the previous task inside this transaction, so hand
    // its shared-task authority to the journal before the old route disappears.
    // The runtime will revoke local access and retry the server close from this
    // durable terminal record, even when the relay is offline.
    if (previousSessionId !== null) {
      db.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(now, previousSessionId);
    }
    if (previousSessionId !== null) retirePrevious.run(now, previousSessionId);
    if (detachBinding !== null) {
      deleteBinding.run(
        expectString(detachBinding.channel, 'detachBinding.channel'),
        expectString(detachBinding.botContextId, 'detachBinding.botContextId'),
        expectString(detachBinding.userId, 'detachBinding.userId'),
        expectString(detachBinding.scopeKey, 'detachBinding.scopeKey'),
        expectString(detachBinding.targetSessionId, 'detachBinding.targetSessionId'),
      );
    }
    const status = previous?.status;
    const previousStatus: 'active' | 'archived' | 'deleted' | null =
      status === 'active' || status === 'archived' || status === 'deleted' ? status : null;
    return { previousStatus };
  })();
}

function rewindCommit(db: Database.Database, args: unknown): string[] {
  const payload = asRecord(args, 'rewind.commit args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const targetCreatedAt = expectNumber(payload.targetCreatedAt, 'targetCreatedAt');
  const targetMessageId =
    typeof payload.targetMessageId === 'string' ? payload.targetMessageId : null;
  const targetClientId = typeof payload.targetClientId === 'string' ? payload.targetClientId : null;
  const targetMessageUuid =
    typeof payload.targetMessageUuid === 'string' ? payload.targetMessageUuid : null;
  const preserveMessageUuid =
    typeof payload.preserveMessageUuid === 'string' ? payload.preserveMessageUuid : null;
  const sdkSessionId =
    typeof payload.sdkSessionId === 'string' && payload.sdkSessionId ? payload.sdkSessionId : null;
  const requireLatestUser = payload.requireLatestUser === true;
  const nativeForkAnchorSessionMap = normalizeNativeForkAnchorSessionMap(
    payload.nativeForkAnchorSessionMap,
  );
  const now = expectNumber(payload.now, 'now');
  const expectedClearedAt =
    payload.expectedClearedAt === undefined || payload.expectedClearedAt === null
      ? null
      : expectNumber(payload.expectedClearedAt, 'expectedClearedAt');
  const nativeContextReset = payload.nativeContextReset === undefined
    ? null
    : (() => {
        const reset = asRecord(payload.nativeContextReset, 'nativeContextReset');
        return {
          markerId: expectString(reset.markerId, 'nativeContextReset.markerId'),
          markerClientId: expectString(reset.markerClientId, 'nativeContextReset.markerClientId'),
          markerContent: expectString(reset.markerContent, 'nativeContextReset.markerContent'),
        };
      })();
  const rows = db
    .prepare(
      `SELECT id, client_id, role, content, created_at, agent_meta, tool_use_id
       FROM messages
      WHERE session_id = ?
        AND rewind_at IS NULL`,
    )
    .all(sessionId) as RewindMessageRow[];
  // edit-last-message 原子守卫(requireLatestUser):与软删同一同步临界区内
  // 断言 target 之后没有更新的可见 user 消息(worker 单线程 + better-sqlite3
  // 同步执行,本函数内不可能被其它写操作打断)。命中 → 抛错,软删不发生,
  // 并发落库的新轮次被保住;错误前缀被 main 侧识别为 REWIND_TARGET_NOT_LATEST。
  if (requireLatestUser) {
    for (const row of rows) {
      if (
        !isEditableVisibleUserRow({
          role: row.role,
          clientId: row.client_id,
          content: row.content,
          agentMeta: row.agent_meta,
        })
      ) {
        continue;
      }
      const isNewer =
        row.created_at > targetCreatedAt ||
        (row.created_at === targetCreatedAt && targetMessageId !== null && row.id > targetMessageId);
      if (isNewer) {
        throw new Error('REWIND_TARGET_NOT_LATEST: newer visible user message exists');
      }
    }
  }
  const idsToRewind = selectRewindMessageIds(rows, {
    targetCreatedAt,
    targetMessageId,
    targetClientId,
    targetMessageUuid,
    preserveMessageUuid,
  });
  const rewoundIds = new Set(idsToRewind);
  const updateMessage = db.prepare('UPDATE messages SET rewind_at = ? WHERE id = ?');
  const hasSubagentRuns = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subagent_runs'").get(),
  );
  const rewindSubagentByParent = hasSubagentRuns
    ? db.prepare(
        `UPDATE subagent_runs
            SET rewind_at = ?
          WHERE session_id = ?
            AND rewind_at IS NULL
            AND parent_tool_use_id = ?`,
      )
    : null;
  const rewindParentlessSubagentTail = hasSubagentRuns
    ? db.prepare(
        `UPDATE subagent_runs
            SET rewind_at = ?
          WHERE session_id = ?
            AND rewind_at IS NULL
            AND parent_tool_use_id IS NULL
            AND started_at >= ?`,
      )
    : null;
  const updateAgentMeta = db.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?');
  const transaction = db.transaction(() => {
    const session = db
      .prepare('SELECT cleared_at FROM sessions WHERE id = ?')
      .get(sessionId) as { cleared_at: number | null } | undefined;
    if (!session) {
      throw Object.assign(new Error(`Session missing: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    const currentClearedAt = session.cleared_at ?? null;
    if ((currentClearedAt ?? -1) !== (expectedClearedAt ?? -1)) {
      throw Object.assign(
        new Error(`CLEAR_GENERATION_CHANGED: clear-boundary changed for ${sessionId}`),
        { code: 'PRECONDITION_FAILED' },
      );
    }
    if (currentClearedAt !== null && targetCreatedAt <= currentClearedAt) {
      throw Object.assign(
        new Error(`CLEAR_GENERATION_CHANGED: target is at or before /clear for ${sessionId}`),
        { code: 'PRECONDITION_FAILED' },
      );
    }
    for (const id of idsToRewind) updateMessage.run(now, id);
    // 保留下来的消息若持有旧 thread 的原生 turn 锚点,随 thread 替换一起重映射
    // (与 fork.session 复制消息时的处理一致),软删与重映射同一事务。
    if (nativeForkAnchorSessionMap.size > 0) {
      for (const row of rows) {
        if (rewoundIds.has(row.id) || !row.agent_meta) continue;
        const remapped = remapNativeForkAnchorSession(row.agent_meta, nativeForkAnchorSessionMap);
        if (remapped !== row.agent_meta) updateAgentMeta.run(remapped, row.id);
      }
    }
    if (rewindSubagentByParent && rewindParentlessSubagentTail) {
      const parentToolUseIds = new Set(
        rows.flatMap((row) => (rewoundIds.has(row.id) && row.tool_use_id ? [row.tool_use_id] : [])),
      );
      for (const toolUseId of parentToolUseIds) {
        rewindSubagentByParent.run(now, sessionId, toolUseId);
      }
      // Older Claude task_updated events may not carry parentToolUseId. There
      // is no stable ordering key for a same-millisecond orphan, so fail closed
      // at the boundary: hiding a possibly older orphan is safer than exposing
      // work from the branch the user explicitly withdrew.
      rewindParentlessSubagentTail.run(now, sessionId, targetCreatedAt);
    }
    if (nativeContextReset) {
      db.prepare(
        `UPDATE sessions
           SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0,
               codex_plan_json = NULL, sdk_session_id = NULL,
               list_preview = NULL, list_preview_role = NULL, list_message_count = NULL
         WHERE id = ?`,
      ).run(now, now, sessionId);
      db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
      ).run(
        nativeContextReset.markerId,
        nativeContextReset.markerClientId,
        sessionId,
        nativeContextReset.markerContent,
        now,
        now,
      );
    } else if (sdkSessionId) {
      db.prepare(
        `UPDATE sessions
           SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0,
               codex_plan_json = NULL, sdk_session_id = ?,
               list_preview = NULL, list_preview_role = NULL
         WHERE id = ?`,
      ).run(now, now, sdkSessionId, sessionId);
    } else {
      db.prepare(
        `UPDATE sessions
           SET user_send_at = ?, updated_at = ?, context_tokens = 0, context_window = 0,
               codex_plan_json = NULL,
               list_preview = NULL, list_preview_role = NULL
         WHERE id = ?`,
      ).run(now, now, sessionId);
    }
  });
  transaction();
  return rows.filter((row) => rewoundIds.has(row.id)).map((row) => row.client_id);
}

interface TreeAttachmentSourceRow {
  client_id: string;
  content: string;
  agent_meta: string | null;
  created_at: number;
  rewind_at: number | null;
}

function parsedObjectJson(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function treeEntryUuid(agentMeta: string | null): string | null {
  const uuid = parsedObjectJson(agentMeta)?.uuid;
  return typeof uuid === 'string' && uuid.length > 0 ? uuid : null;
}

function linkedPiEntryId(agentMeta: string | null): string | null {
  const piEntryId = parsedObjectJson(agentMeta)?.piEntryId;
  return typeof piEntryId === 'string' && piEntryId.length > 0 ? piEntryId : null;
}

function normalizedTreeUserText(content: string): string | null {
  const parsed = parsedObjectJson(content);
  if (!parsed || typeof parsed.text !== 'string') return null;
  // Pi 树会把原图 block 投影成 [image]；该占位不是 Cindy 文本的一部分。
  return parsed.text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '[image]')
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function mergeTreeUserAttachments(content: string, source: TreeAttachmentSourceRow | null): string {
  if (!source) return content;
  const next = parsedObjectJson(content);
  const previous = parsedObjectJson(source.content);
  if (!next || !previous) return content;
  const merged: Record<string, unknown> = { ...next };
  // 只恢复 Cindy 自己持久化的托管引用；不从 Pi base64 猜路径，也不复制其它
  // 分支的任意 content 字段。传入消息若将来原生带附件，则以它自己的值为准。
  if (!Object.hasOwn(next, 'images') && Array.isArray(previous.images)) {
    merged.images = previous.images;
  }
  if (!Object.hasOwn(next, 'files') && Array.isArray(previous.files)) {
    merged.files = previous.files;
  }
  return JSON.stringify(merged);
}

const TREE_HOST_AGENT_META_KEYS = ['origin', 'autoResume', 'autoResumeInfo'] as const;

function mergeTreeUserAgentMeta(
  agentMeta: string | null,
  source: TreeAttachmentSourceRow | null,
): string | null {
  if (!source) return agentMeta;
  const previous = parsedObjectJson(source.agent_meta);
  if (!previous) return agentMeta;
  const projected = parsedObjectJson(agentMeta) ?? {};
  const merged: Record<string, unknown> = { ...projected };
  let changed = false;
  // Pi owns the projected entry uuid; Cindy remains authoritative for delivery metadata that
  // controls scheduler/auto-resume rendering and must survive A→B→A branch reprojection.
  for (const key of TREE_HOST_AGENT_META_KEYS) {
    if (!Object.hasOwn(previous, key)) continue;
    merged[key] = previous[key];
    changed = true;
  }
  return changed ? JSON.stringify(merged) : agentMeta;
}

/** Pi 原生分支切换后，把当前活动路径原子投影成 Cindy 可见消息时间线。 */
function sessionTreeRehydrate(
  db: Database.Database,
  args: unknown,
): { messageCount: number; hiddenClientIds: string[] } {
  const payload = asRecord(args, 'session.treeRehydrate args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  const contextTokens = expectNumber(payload.contextTokens, 'contextTokens');
  if (contextTokens < 0) throw new TypeError('contextTokens must be non-negative');
  const contextWindow = expectNumber(payload.contextWindow, 'contextWindow');
  if (contextWindow < 0) throw new TypeError('contextWindow must be non-negative');
  const rows = expectArray(payload.messages, 'messages').map((raw, index) => {
    const row = asRecord(raw, `messages.${index}`);
    return {
      id: expectString(row.id, `messages.${index}.id`),
      clientId: expectString(row.clientId, `messages.${index}.clientId`),
      role: expectString(row.role, `messages.${index}.role`),
      content: expectString(row.content, `messages.${index}.content`),
      toolUseId: nullableString(row.toolUseId),
      agentMeta: nullableString(row.agentMeta),
      agentKind: expectString(row.agentKind, `messages.${index}.agentKind`),
      createdAt: expectNumber(row.createdAt, `messages.${index}.createdAt`),
    };
  });
  const selectVisibleClientIds = db.prepare(
    'SELECT client_id FROM messages WHERE session_id = ? AND rewind_at IS NULL',
  );
  const selectUserAttachmentSources = db.prepare(
    `SELECT client_id, content, agent_meta, created_at, rewind_at
       FROM messages
      WHERE session_id = ? AND role = 'user'
      ORDER BY created_at ASC, id ASC`,
  );
  const hideVisible = db.prepare(
    'UPDATE messages SET rewind_at = ? WHERE session_id = ? AND rewind_at IS NULL',
  );
  const upsert = db.prepare(
    `INSERT INTO messages
      (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(session_id, client_id) DO UPDATE SET
       role = excluded.role,
       content = excluded.content,
       tool_use_id = excluded.tool_use_id,
       agent_meta = excluded.agent_meta,
       agent_kind = excluded.agent_kind,
       created_at = excluded.created_at,
       rewind_at = NULL`,
  );
  const transaction = db.transaction((): string[] => {
    const session = db.prepare('SELECT id FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (!session) throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
    // 在隐藏前冻结附件来源。历史投影行(含已 rewind 的其它分支)按稳定 clientId / Pi
    // entry uuid 精确复用；首次导航按发送时持久化的 piEntryId 关联。旧 live 行没有关联时，
    // 只允许“可见公共前缀中
    // 文本和原始时间戳都一致”的保守回退，避免相同文字的另一分支附件串线。
    const attachmentSources = selectUserAttachmentSources.all(sessionId) as TreeAttachmentSourceRow[];
    const byClientId = new Map(attachmentSources.map((row) => [row.client_id, row]));
    const byUuid = new Map<string, TreeAttachmentSourceRow>();
    const byLinkedPiEntryId = new Map<string, TreeAttachmentSourceRow>();
    for (const source of attachmentSources) {
      const uuid = treeEntryUuid(source.agent_meta);
      if (uuid) byUuid.set(uuid, source);
      const piEntryId = linkedPiEntryId(source.agent_meta);
      if (piEntryId) byLinkedPiEntryId.set(piEntryId, source);
    }
    const visibleUserSources = attachmentSources.filter((row) => row.rewind_at === null);
    let visiblePrefixIndex = 0;
    let visiblePrefixIntact = true;

    // 原子快照当前可见集,再隐藏:导航期间(带摘要可等数分钟)并发落库的消息也在其中,
    // 交给调用方作删除广播的权威集 —— 避免用导航前的陈旧快照漏掉这条(codex review)。
    const hiddenClientIds = (selectVisibleClientIds.all(sessionId) as { client_id: string }[])
      .map((row) => row.client_id);
    hideVisible.run(now, sessionId);
    for (const row of rows) {
      let content = row.content;
      let agentMeta = row.agentMeta;
      if (row.role === 'user') {
        const uuid = treeEntryUuid(row.agentMeta);
        let source = byClientId.get(row.clientId)
          ?? (uuid ? byUuid.get(uuid) : undefined)
          ?? (uuid ? byLinkedPiEntryId.get(uuid) : undefined)
          ?? null;
        const candidate = visibleUserSources[visiblePrefixIndex] ?? null;
        if (source && visiblePrefixIntact && source !== candidate) {
          // 已经精确命中另一个历史分支，说明公共可见前缀在这里结束；后续消息不能
          // 再退回按文本/时间猜附件，否则会把旧活动分支的附件串到新分支。
          visiblePrefixIntact = false;
        } else if (!source && visiblePrefixIntact) {
          const samePrefix = !!candidate
            && candidate.created_at === row.createdAt
            && normalizedTreeUserText(candidate.content) === normalizedTreeUserText(row.content);
          if (samePrefix) source = candidate;
          else visiblePrefixIntact = false;
        }
        visiblePrefixIndex += 1;
        content = mergeTreeUserAttachments(row.content, source);
        agentMeta = mergeTreeUserAgentMeta(row.agentMeta, source);
      }
      upsert.run(
        row.id,
        row.clientId,
        sessionId,
        row.role,
        content,
        row.toolUseId,
        agentMeta,
        row.agentKind,
        row.createdAt,
      );
    }
    db.prepare(
      `UPDATE sessions
          SET cleared_at = NULL, context_tokens = ?, context_window = ?, updated_at = ?,
              list_preview = NULL, list_preview_role = NULL, list_message_count = NULL
        WHERE id = ?`,
    ).run(contextTokens, contextWindow, now, sessionId);
    return hiddenClientIds;
  });
  const hiddenClientIds = transaction();
  return { messageCount: rows.length, hiddenClientIds };
}

interface RewindMessageRow {
  id: string;
  client_id: string;
  role: string;
  content?: string | null;
  created_at: number;
  agent_meta: string | null;
  tool_use_id: string | null;
}

interface RewindSelectOpts {
  targetCreatedAt: number;
  targetMessageId: string | null;
  targetClientId: string | null;
  targetMessageUuid: string | null;
  preserveMessageUuid: string | null;
}

function selectRewindMessageIds(rows: RewindMessageRow[], opts: RewindSelectOpts): string[] {
  // Keep this mirror in sync with localDb/client/WorkerThreadTransport.ts.
  const hasTranscriptBranch = Boolean(opts.targetMessageUuid);
  const branchUuids = new Set<string>();
  if (opts.targetMessageUuid) branchUuids.add(opts.targetMessageUuid);
  const selected = new Set<string>();

  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (selected.has(row.id)) continue;
      const meta = parseRewindAgentMeta(row.agent_meta);
      if (opts.preserveMessageUuid && meta.uuid === opts.preserveMessageUuid) continue;
      const isTarget = (opts.targetClientId !== null && row.client_id === opts.targetClientId) ||
        (opts.targetMessageUuid !== null && meta.uuid === opts.targetMessageUuid);
      const isBranchDescendant = Boolean(meta.transcriptParentUuid && branchUuids.has(meta.transcriptParentUuid));
      const isSameTimestampTail = row.created_at === opts.targetCreatedAt &&
        (opts.targetMessageId === null || row.id >= opts.targetMessageId);
      const isLegacyTail = (row.created_at > opts.targetCreatedAt || isSameTimestampTail) &&
        (!hasTranscriptBranch || !meta.transcriptParentUuid);
      if (!isTarget && !isBranchDescendant && !isLegacyTail) continue;
      selected.add(row.id);
      if (meta.uuid && !branchUuids.has(meta.uuid)) {
        branchUuids.add(meta.uuid);
        changed = true;
      }
    }
  }

  return [...selected];
}

function parseRewindAgentMeta(raw: string | null): { uuid?: string; transcriptParentUuid?: string } {
  if (!raw || raw === 'null') return {};
  try {
    const parsed = JSON.parse(raw) as { uuid?: unknown; transcriptParentUuid?: unknown };
    const uuid = typeof parsed.uuid === 'string' && parsed.uuid ? parsed.uuid : undefined;
    const transcriptParentUuid =
      typeof parsed.transcriptParentUuid === 'string' && parsed.transcriptParentUuid
        ? parsed.transcriptParentUuid
        : undefined;
    return { uuid, transcriptParentUuid };
  } catch {
    return {};
  }
}

function forkSession(db: Database.Database, args: unknown): { messageCount: number } {
  const payload = asRecord(args, 'fork.session args');
  const sourceSessionId = expectString(payload.sourceSessionId, 'sourceSessionId');
  const sourceClearedAt = nullableNumber(payload.sourceClearedAt);
  const targetCreatedAt = expectNumber(payload.targetCreatedAt, 'targetCreatedAt');
  const targetRowid = nullableNumber(payload.targetRowid);
  const newSession = asRecord(payload.newSession, 'newSession');
  const uuidMap = normalizeUuidMap(payload.uuidMap);
  const nativeForkAnchorSessionMap = normalizeNativeForkAnchorSessionMap(
    payload.nativeForkAnchorSessionMap,
  );
  const legacyTranscriptParentUuids = normalizeStringSet(
    payload.legacyTranscriptParentUuids,
    'legacyTranscriptParentUuids',
  );
  const toolParentUuids = normalizeStringSet(payload.toolParentUuids, 'toolParentUuids');
  const detachAgentSwitchSessions = payload.detachAgentSwitchSessions === true;
  const resetHandoffBoundaryClientId = nullableString(payload.resetHandoffBoundaryClientId);
  const newMessageIds = normalizeNewMessageIds(payload.newMessageIds);
  const insertMessage = db.prepare(
    `INSERT INTO messages
      (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  );
  const transaction = db.transaction(() => {
    if (payload.sourceAnchorClientId != null && !db.prepare(
      `SELECT 1 FROM sessions s JOIN messages m ON m.session_id = s.id
       WHERE s.id = ? AND s.status != 'deleted' AND s.cleared_at IS ?
         AND m.client_id = ? AND m.rewind_at IS NULL AND m.role IN ('user', 'assistant')
         AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)`,
    ).get(sourceSessionId, sourceClearedAt, expectString(payload.sourceAnchorClientId, 'sourceAnchorClientId'))) {
      throw invalidArgs('Source fork point changed while preparing fork');
    }
    if (newSession.source === 'side-chat' && !db.prepare(
      "SELECT 1 FROM sessions WHERE id = ? AND status = 'active' AND cleared_at IS ?",
    ).get(sourceSessionId, sourceClearedAt)) {
      throw invalidArgs('Source task changed while opening side chat');
    }
    if (payload.recoveryMarker != null && !db.prepare(
      'SELECT 1 FROM sessions WHERE id = ? AND cleared_at IS ?',
    ).get(sourceSessionId, sourceClearedAt)) {
      throw invalidArgs('Source history changed while preparing recovery fork');
    }
    const sourceMessages = db.prepare(
      `SELECT client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at
       FROM messages
       WHERE session_id = ?
         AND (? IS NULL OR created_at > ?)
         AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))
         AND rewind_at IS NULL
       ORDER BY created_at ASC, rowid ASC`,
    ).all(sourceSessionId, sourceClearedAt, sourceClearedAt, targetCreatedAt,
      targetRowid, targetCreatedAt, targetRowid) as ForkSourceMessage[];
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      if (computeForkSourceMessagesDigest(sourceMessages)
        !== expectString(marker.sourceMessagesDigest, 'recoveryMarker.sourceMessagesDigest')) {
        throw invalidArgs('Source history changed while preparing recovery fork');
      }
    }
    if (newMessageIds.length !== sourceMessages.length) {
      throw invalidArgs(
        `newMessageIds length mismatch: expected ${sourceMessages.length}, got ${newMessageIds.length}`,
      );
    }
    if (payload.sourceMessagesDigest != null && computeForkSourceMessagesDigest(sourceMessages)
      !== expectString(payload.sourceMessagesDigest, 'sourceMessagesDigest')) {
      throw invalidArgs('Source history changed while preparing fork');
    }
    const childCreatedAt = expectNumber(newSession.createdAt, 'newSession.createdAt');
    // Keep inherited history before the fresh context boundary without changing
    // the source. Imported synthetic future times must not survive a later clear.
    // Ordinary native forks have no new boundary and retain their timestamps.
    const historyBoundary = newSession.source === 'side-chat' ? childCreatedAt
      : payload.recoveryMarker != null
        ? expectNumber(asRecord(payload.recoveryMarker, 'recoveryMarker').createdAt, 'recoveryMarker.createdAt')
        : null;
    const historyTimeOffset = historyBoundary !== null
      ? sourceMessages.reduce((offset, message) => Math.max(offset, message.created_at - historyBoundary + 1), 0)
      : 0;
    db.prepare(
      `INSERT INTO sessions (
        id, title, working_dir, model, provider_id, effort, permission_mode, status,
        sdk_session_id, total_token_usage, total_cost_usd, context_tokens,
        context_window, context_window_runtime, fast_mode, cleared_at, pinned_at, user_send_at,
        agent_kind, workspace_kind, codex_history_has_product_prompt,
        parent_session_id, forked_at_message_id, agent_device_id,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      expectString(newSession.id, 'newSession.id'),
      expectString(newSession.title, 'newSession.title'),
      normalizeWorkingDirForStorage(nullableString(newSession.workingDir)),
      expectString(newSession.model, 'newSession.model'),
      nullableString(newSession.providerId),
      expectString(newSession.effort, 'newSession.effort'),
      expectString(newSession.permissionMode, 'newSession.permissionMode'),
      expectString(newSession.status, 'newSession.status'),
      nullableString(newSession.sdkSessionId),
      expectNumber(newSession.totalTokenUsage, 'newSession.totalTokenUsage'),
      expectNumber(newSession.totalCostUsd, 'newSession.totalCostUsd'),
      expectNumber(newSession.contextTokens, 'newSession.contextTokens'),
      expectNumber(newSession.contextWindow, 'newSession.contextWindow'),
      nullableNumber(newSession.contextWindowRuntime),
      fastModeToStorage(newSession.fastMode),
      nullableNumber(newSession.clearedAt),
      nullableNumber(newSession.pinnedAt),
      nullableNumber(newSession.userSendAt),
      expectString(newSession.agentKind, 'newSession.agentKind'),
      expectString(newSession.workspaceKind, 'newSession.workspaceKind'),
      newSession.codexHistoryHasProductPrompt == null
        ? null
        : newSession.codexHistoryHasProductPrompt
          ? 1
          : 0,
      nullableString(newSession.parentSessionId),
      nullableString(newSession.forkedAtMessageId),
      nullableString(newSession.agentDeviceId),
      expectNumber(newSession.createdAt, 'newSession.createdAt'),
      expectNumber(newSession.updatedAt, 'newSession.updatedAt'),
    );
    // A fork keeps its source project's identity even when cwd is a checkout.
    db.prepare('UPDATE sessions SET project_dir = (SELECT project_dir FROM sessions WHERE id = ?) WHERE id = ?')
      .run(sourceSessionId, expectString(newSession.id, 'newSession.id'));
    if (newSession.source === 'side-chat') {
      db.prepare("UPDATE sessions SET source = 'side-chat', extra_dirs = (SELECT extra_dirs FROM sessions WHERE id = ?), writable_dirs = (SELECT writable_dirs FROM sessions WHERE id = ?) WHERE id = ?")
        .run(sourceSessionId, sourceSessionId, expectString(newSession.id, 'newSession.id'));
    }
    for (let i = 0; i < sourceMessages.length; i += 1) {
      const message = sourceMessages[i];
      const ids = newMessageIds[i];
      insertMessage.run(
        ids.id,
        ids.clientId,
        expectString(newSession.id, 'newSession.id'),
        message.role,
        sanitizeForkedMessageContent(message, {
          detachAgentSwitchSessions,
          resetHandoffBoundaryClientId,
        }),
        message.tool_use_id,
        remapForkedAgentMeta(
          message.agent_meta,
          uuidMap,
          legacyTranscriptParentUuids,
          toolParentUuids,
          nativeForkAnchorSessionMap,
        ),
        message.agent_kind,
        message.created_at - historyTimeOffset,
      );
    }
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      const markerCreatedAt = newSession.source === 'side-chat'
        ? childCreatedAt
        : expectNumber(marker.createdAt, 'recoveryMarker.createdAt');
      db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?, ?)",
      ).run(
        expectString(marker.id, 'recoveryMarker.id'),
        expectString(marker.clientId, 'recoveryMarker.clientId'),
        expectString(newSession.id, 'newSession.id'),
        expectString(marker.content, 'recoveryMarker.content'),
        expectString(newSession.agentKind, 'newSession.agentKind'),
        markerCreatedAt,
        markerCreatedAt,
      );
      const content = asRecord(JSON.parse(expectString(marker.content, 'recoveryMarker.content')), 'recoveryMarker content');
      insertMessage.run(
        expectString(marker.id, 'recoveryMarker.id') + ':card',
        expectString(marker.clientId, 'recoveryMarker.clientId') + ':card',
        expectString(newSession.id, 'newSession.id'),
        'assistant', '', null,
        JSON.stringify({ contextRebuild: {
          reason: content.reason,
          handoff: content.handoffPreview ?? content.handoff,
          handoffCoverage: content.handoffCoverage,
        } }),
        expectString(newSession.agentKind, 'newSession.agentKind'),
        markerCreatedAt,
      );
    }
    return { messageCount: sourceMessages.length };
  });
  return transaction();
}

/** 复制边界只保留可见语义；vendor session 绑定必须属于父分支。 */
function sanitizeForkedMessageContent(
  message: { client_id: string; role: string; content: string },
  opts: { detachAgentSwitchSessions: boolean; resetHandoffBoundaryClientId: string | null },
): string {
  const resetConsumed = message.client_id === opts.resetHandoffBoundaryClientId;
  if (message.role !== 'agent_switch' || (!opts.detachAgentSwitchSessions && !resetConsumed)) {
    return message.content;
  }
  try {
    const parsed = JSON.parse(message.content);
    if (!isRecord(parsed)) return message.content;
    return JSON.stringify({
      ...parsed,
      ...(opts.detachAgentSwitchSessions ? { fromSdkSessionId: null } : {}),
      ...(resetConsumed ? { consumed: false } : {}),
    });
  } catch {
    return message.content;
  }
}

// 会话分享(.xdtshare)导入落库:单事务插 session 行 + 全量 messages(含 rewind 链)。
// 行级校验放在事务体内,任一行非法 → 整体回滚零写入(导入编排的"DB 是最后一步"
// 依赖这个原子性做免回滚)。session 已存在按 ALREADY_EXISTS 抛,编排层在
// 冲突预检后理论上不会命中,这里是并发双导入的兜底。
// 协同包经可选 orca 段在同一事务追加 Worker 会话 + orca_teams/orca_workers
// 关系图,任一子会话失败整包回滚。
// 本文件是 inproc 回滚口;默认热路径走 file worker 的同名 handler
// (client/WorkerThreadTransport.ts)。两份实现必须同步,typecheck 抓不到 drift。
function sessionImportShare(db: Database.Database, args: unknown): { messageCount: number } {
  const payload = asRecord(args, 'session.importShare args');
  const session = asRecord(payload.session, 'session');
  const messages = expectArray(payload.messages, 'messages');
  const replaceSessions = payload.replaceSessions == null
    ? []
    : expectArray(payload.replaceSessions, 'replaceSessions').map((raw, i) => {
        const replacement = asRecord(raw, `replaceSessions[${i}]`);
        const status = expectString(replacement.status, `replaceSessions[${i}].status`);
        if (status !== 'active' && status !== 'archived') {
          throw new Error(`replaceSessions[${i}].status must be active or archived`);
        }
        return {
          id: expectString(replacement.id, `replaceSessions[${i}].id`),
          status,
        };
      });
  const orca = payload.orca == null ? null : asRecord(payload.orca, 'orca');
  const insertSession = db.prepare(
    `INSERT INTO sessions (
      id, title, working_dir, workspace_kind, worktree_path, model, effort, permission_mode, provider_id, status,
      sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window,
      fast_mode, plan_mode_enabled, agent_kind, orca_role, source, extra_dirs,
      codex_history_has_product_prompt, cleared_at, user_send_at, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insertMessage = db.prepare(
    `INSERT INTO messages
      (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSessionWithMessages = (
    rawSession: Record<string, unknown>,
    rawMessages: unknown[],
  ): number => {
    const sessionId = expectString(rawSession.id, 'session.id');
    const existing = db.prepare('SELECT id FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (existing) {
      throw Object.assign(new Error(`session already exists: ${sessionId}`), {
        code: 'ALREADY_EXISTS',
      });
    }
    insertSession.run(
      sessionId,
      expectString(rawSession.title, 'session.title'),
      nullableString(rawSession.workingDir),
      expectString(rawSession.workspaceKind, 'session.workspaceKind'),
      nullableString(rawSession.worktreePath),
      expectString(rawSession.model, 'session.model'),
      expectString(rawSession.effort, 'session.effort'),
      expectString(rawSession.permissionMode, 'session.permissionMode'),
      nullableString(rawSession.providerId),
      expectString(rawSession.status, 'session.status'),
      nullableString(rawSession.sdkSessionId),
      expectNumber(rawSession.totalTokenUsage, 'session.totalTokenUsage'),
      expectNumber(rawSession.totalCostUsd, 'session.totalCostUsd'),
      expectNumber(rawSession.contextTokens, 'session.contextTokens'),
      expectNumber(rawSession.contextWindow, 'session.contextWindow'),
      fastModeToStorage(rawSession.fastMode),
      rawSession.planModeEnabled ? 1 : 0,
      expectString(rawSession.agentKind, 'session.agentKind'),
      nullableString(rawSession.orcaRole),
      expectString(rawSession.source, 'session.source'),
      expectString(rawSession.extraDirs, 'session.extraDirs'),
      rawSession.codexHistoryHasProductPrompt == null
        ? null
        : rawSession.codexHistoryHasProductPrompt
          ? 1
          : 0,
      nullableNumber(rawSession.clearedAt),
      nullableNumber(rawSession.userSendAt),
      expectNumber(rawSession.createdAt, 'session.createdAt'),
      expectNumber(rawSession.updatedAt, 'session.updatedAt'),
    );
    for (const rawMessage of rawMessages) {
      const m = asRecord(rawMessage, 'message');
      insertMessage.run(
        expectString(m.id, 'message.id'),
        expectString(m.clientId, 'message.clientId'),
        sessionId,
        expectString(m.role, 'message.role'),
        expectString(m.content, 'message.content'),
        nullableString(m.toolUseId),
        nullableString(m.agentMeta),
        nullableString(m.agentKind),
        expectNumber(m.createdAt, 'message.createdAt'),
        nullableNumber(m.rewindAt),
      );
    }
    return rawMessages.length;
  };
  const transaction = db.transaction(() => {
    // 覆盖导入的替换必须与新图落库同事务:失败时旧 session 状态原子回滚。
    // 这里仅改 DB 状态,不能走 patchSessionMetaInDb——它会 fire-and-forget 清理
    // 图片/媒体引用/附件/worktree,那些副作用无法随 SQLite 事务回滚。
    const deleteReplacedSession = db.prepare(
      "UPDATE sessions SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted'",
    );
    const replacementUpdatedAt = expectNumber(session.updatedAt, 'session.updatedAt');
    for (const replacedSession of replaceSessions) {
      deleteReplacedSession.run(replacementUpdatedAt, replacedSession.id);
      db.prepare(CLOSE_SHARED_TASKS_FOR_SESSION_SQL).run(replacementUpdatedAt, replacedSession.id);
    }
    deleteDeletedSessionViewStates(db, replaceSessions.map(session => session.id));
    let messageCount = insertSessionWithMessages(session, messages);
    if (orca) {
      const team = asRecord(orca.team, 'orca.team');
      db.prepare(
        `INSERT INTO orca_teams (id, lead_session_id, status, completed_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(
        expectString(team.id, 'orca.team.id'),
        expectString(team.leadSessionId, 'orca.team.leadSessionId'),
        expectString(team.status, 'orca.team.status'),
        nullableNumber(team.completedAt),
        expectNumber(team.createdAt, 'orca.team.createdAt'),
        expectNumber(team.updatedAt, 'orca.team.updatedAt'),
      );
      const insertWorker = db.prepare(
        `INSERT INTO orca_workers
          (id, team_id, session_id, status, label, worktree_branch, role, focused, idle_since, created_at, updated_at)
         VALUES (?,?,?,?,?,NULL,?,?,NULL,?,?)`,
      );
      for (const rawWorker of expectArray(orca.workers, 'orca.workers')) {
        const worker = asRecord(rawWorker, 'orca.workers[]');
        const record = asRecord(worker.record, 'orca.workers[].record');
        messageCount += insertSessionWithMessages(
          asRecord(worker.session, 'orca.workers[].session'),
          expectArray(worker.messages, 'orca.workers[].messages'),
        );
        insertWorker.run(
          expectString(record.id, 'orca.workers[].record.id'),
          expectString(record.teamId, 'orca.workers[].record.teamId'),
          expectString(record.sessionId, 'orca.workers[].record.sessionId'),
          expectString(record.status, 'orca.workers[].record.status'),
          nullableString(record.label),
          expectString(record.role, 'orca.workers[].record.role'),
          record.focused ? 1 : 0,
          expectNumber(record.createdAt, 'orca.workers[].record.createdAt'),
          expectNumber(record.updatedAt, 'orca.workers[].record.updatedAt'),
        );
      }
    }
    return messageCount;
  });
  return { messageCount: transaction() as number };
}

function embeddingMarkDone(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'embedding.markDone args');
  const rowids = expectArray(payload.rowids, 'rowids');
  const stmt = db.prepare(`UPDATE embedding_jobs SET status = 'done', last_error = NULL WHERE rowid = ?`);
  const transaction = db.transaction(() => {
    for (const rowid of rowids) stmt.run(expectNumber(rowid, 'rowid'));
  });
  transaction();
}

function embeddingCommit(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'embedding.commit args');
  const items = expectArray(payload.items, 'items');
  // 写入侧需要 idempotent 重试:同一 embedding_jobs.rowid 可能因 worker 重启 / 上一轮
  // tx 部分提交而残留 vec 行,retry 时再 INSERT 撞 UNIQUE。
  // 历史 fix(0b10635c)用 INSERT OR REPLACE 想实现幂等,但 sqlite-vec vec0 虚表的
  // xUpdate 不支持 SQLite 的 OR REPLACE conflict resolution(虚表不会把 REPLACE 翻成
  // 先 DELETE 再 INSERT),仍按主键冲突抛错 → fix 形同虚设,日志里 UNIQUE 仍在出。
  // 改为显式 DELETE + plain INSERT:sqlite-vec 支持 DELETE,同一事务内做完 → 等价于
  // upsert,且事务原子性保留(回滚时两条都退)。
  // 本文件是 inproc 回滚口；默认热路径走 file worker 的同名 tx handler。
  // 两份实现必须同步，typecheck 抓不到 drift。
  const deleteCache = new Map<string, Database.Statement>();
  const insertCache = new Map<string, Database.Statement>();
  const getDeleteStmt = (vecTable: string): Database.Statement => {
    let stmt = deleteCache.get(vecTable);
    if (!stmt) {
      assertIdentifier(vecTable);
      stmt = db.prepare(`DELETE FROM "${vecTable}" WHERE rowid = ?`);
      deleteCache.set(vecTable, stmt);
    }
    return stmt;
  };
  const getInsertStmt = (vecTable: string): Database.Statement => {
    let stmt = insertCache.get(vecTable);
    if (!stmt) {
      assertIdentifier(vecTable);
      stmt = db.prepare(`INSERT INTO "${vecTable}" (rowid, embedding) VALUES (?, ?)`);
      insertCache.set(vecTable, stmt);
    }
    return stmt;
  };
  const updateStmt = db.prepare(
    `UPDATE embedding_jobs SET status = 'done', last_error = NULL WHERE rowid = ?`,
  );
  const transaction = db.transaction(() => {
    for (const rawItem of items) {
      const item = asRecord(rawItem, 'embedding item');
      const rowid = expectNumber(item.rowid, 'item.rowid');
      const embedding = item.embedding;
      if (!(embedding instanceof Float32Array)) {
        throw invalidArgs('item.embedding must be Float32Array');
      }
      const vecTable = expectString(item.vecTable, 'item.vecTable');
      const rowidBig = BigInt(rowid);
      // 消息删除可能在 embedding API 请求飞行期间删掉 job 与旧 vec。提交时
      // 先确认 job 仍存在；不存在就只清理可能的孤立 vec，绝不能把已删除消息
      // 的派生向量重新写回本地。
      const updated = updateStmt.run(rowid);
      getDeleteStmt(vecTable).run(rowidBig);
      if (updated.changes !== 1) continue;
      getInsertStmt(vecTable).run(rowidBig, embedding);
    }
  });
  transaction();
}

function embeddingRecordFailures(db: Database.Database, args: unknown): { failCount: number } {
  const payload = asRecord(args, 'embedding.recordFailures args');
  const jobs = expectArray(payload.jobs, 'jobs');
  const errMsg = truncate(expectString(payload.errMsg, 'errMsg'), 2000);
  const now = expectNumber(payload.now, 'now');
  // #3416:确定性失败(如 INVALID_MODEL)重试永远不可能成功,terminal=true 时
  // 整批直接进 'failed' 终态,不再烧 5 次退避尝试。缺省 false 保持旧语义。
  const terminal = payload.terminal === true;
  const updReschedule = db.prepare(
    `UPDATE embedding_jobs
        SET attempts = ?, last_error = ?, scheduled_at = ?
      WHERE rowid = ?`,
  );
  const updFail = db.prepare(
    `UPDATE embedding_jobs
        SET attempts = ?, last_error = ?, status = 'failed'
      WHERE rowid = ?`,
  );
  const transaction = db.transaction(() => {
    let failCount = 0;
    for (const rawJob of jobs) {
      const job = asRecord(rawJob, 'failure job');
      const rowid = expectNumber(job.rowid, 'job.rowid');
      const nextAttempts = expectNumber(job.attempts, 'job.attempts') + 1;
      if (terminal || nextAttempts >= MAX_ATTEMPTS) {
        updFail.run(nextAttempts, errMsg, rowid);
        failCount++;
      } else {
        const backoff = RETRY_BACKOFF_MS[Math.min(nextAttempts - 1, RETRY_BACKOFF_MS.length - 1)];
        updReschedule.run(nextAttempts, errMsg, now + backoff, rowid);
      }
    }
    return failCount;
  });
  return { failCount: transaction() as number };
}

function embeddingEnqueue(db: Database.Database, args: unknown): { inserted: number; skipped: number } {
  const payload = asRecord(args, 'embedding.enqueue args');
  const source = expectString(payload.source, 'source');
  const now = expectNumber(payload.now, 'now');
  const items = expectArray(payload.items, 'items');
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO embedding_jobs
       (source, source_id, chunk_index, model_id, vec_table, status, attempts, scheduled_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
  );
  const transaction = db.transaction(() => {
    let inserted = 0;
    for (const rawItem of items) {
      const item = asRecord(rawItem, 'enqueue item');
      const result = stmt.run(
        source,
        expectString(item.sourceId, 'item.sourceId'),
        typeof item.chunkIndex === 'number' ? item.chunkIndex : 0,
        expectString(item.modelId, 'item.modelId'),
        expectString(item.vecTable, 'item.vecTable'),
        now,
      );
      if (result.changes > 0) inserted++;
    }
    return inserted;
  });
  const inserted = transaction() as number;
  return { inserted, skipped: items.length - inserted };
}

// F-COLLAB orca 事务：与 file worker tx handler 的同名逻辑保持一致。
// focused 列是 integer(0/1); better-sqlite3 不接受 boolean 绑定, 一律转 0/1。
// 可选字段 === undefined 表示 "保留 existing 当前值", 与原 drizzle 写法语义一致。
function orcaSetWorkerFocus(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'orca.setWorkerFocus args');
  const teamId = expectString(payload.teamId, 'teamId');
  const workerId = expectString(payload.workerId, 'workerId');
  const now = expectNumber(payload.now, 'now');
  const clearOthers = db.prepare('UPDATE orca_workers SET focused = 0, updated_at = ? WHERE team_id = ? AND focused = 1');
  const setOne = db.prepare('UPDATE orca_workers SET focused = 1, updated_at = ? WHERE id = ?');
  db.transaction(() => {
    clearOthers.run(now, teamId);
    setOne.run(now, workerId);
  })();
}

function orcaRemoveWorker(db: Database.Database, args: unknown): string | null {
  const payload = asRecord(args, 'orca.removeWorker args');
  const workerId = expectString(payload.workerId, 'workerId');
  const now = expectNumber(payload.now, 'now');
  const selectWorker = db.prepare('SELECT session_id AS sessionId, execution_device_id AS deviceId, remote_released_at AS releasedAt FROM orca_workers WHERE id = ? LIMIT 1');
  const deleteWorker = db.prepare('DELETE FROM orca_workers WHERE id = ?');
  const archiveSession = db.prepare("UPDATE sessions SET status = 'archived', orca_role = NULL, updated_at = ? WHERE id = ? AND status != 'deleted'");
  const transaction = db.transaction(() => {
    const row = selectWorker.get(workerId) as { sessionId: string; deviceId: string | null; releasedAt: number | null } | undefined;
    if (!row) return null;
    // 回滚先隐藏代理并释放 label；远端 stop/release 未确认前必须保留持久重试路由。
    if (row.deviceId && row.releasedAt == null) {
      db.prepare('UPDATE orca_workers SET label = NULL, updated_at = ? WHERE id = ?').run(now, workerId);
    } else {
      deleteWorker.run(workerId);
    }
    const archived = archiveSession.run(now, row.sessionId);
    return archived.changes > 0 ? row.sessionId : null;
  });
  return transaction() as string | null;
}

function orcaCancelStaleTeams(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'orca.cancelStaleTeams args');
  const leadSessionId = expectString(payload.leadSessionId, 'leadSessionId');
  const keepTeamId = expectString(payload.keepTeamId, 'keepTeamId');
  const now = expectNumber(payload.now, 'now');
  const cancel = db.prepare("UPDATE orca_teams SET status = 'cancelled', completed_at = ?, updated_at = ? WHERE lead_session_id = ? AND status = 'active' AND id != ?");
  db.transaction(() => {
    cancel.run(now, now, leadSessionId, keepTeamId);
  })();
}

function orcaArchiveWorkersByTeam(db: Database.Database, args: unknown): string[] {
  const payload = asRecord(args, 'orca.archiveWorkersByTeam args');
  const teamId = expectString(payload.teamId, 'teamId');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((value, index) =>
    expectString(value, `sessionIds[${index}]`),
  );
  const now = expectNumber(payload.now, 'now');
  const archiveSession = db.prepare(
    `UPDATE sessions
        SET status = 'archived', updated_at = ?
      WHERE id = ? AND status = 'active'
        AND EXISTS (
          SELECT 1 FROM orca_workers
           WHERE orca_workers.session_id = sessions.id
             AND orca_workers.team_id = ?
        )`,
  );
  const transaction = db.transaction(() => {
    const updatedIds: string[] = [];
    for (const id of sessionIds) {
      if (archiveSession.run(now, id, teamId).changes > 0) updatedIds.push(id);
    }
    return updatedIds;
  });
  return transaction() as string[];
}

function orcaReconcileInactiveTeamWorkersForLead(
  db: Database.Database,
  args: unknown,
): string[] {
  const payload = asRecord(args, 'orca.reconcileInactiveTeamWorkersForLead args');
  const leadSessionId = expectString(payload.leadSessionId, 'leadSessionId');
  const sessionIds = expectArray(payload.sessionIds, 'sessionIds').map((value, index) =>
    expectString(value, `sessionIds[${index}]`),
  );
  const now = expectNumber(payload.now, 'now');
  const finishWorkers = db.prepare(
    `UPDATE orca_workers
        SET status = 'done', updated_at = ?
      WHERE team_id IN (
        SELECT id FROM orca_teams
         WHERE lead_session_id = ? AND status != 'active'
      )`,
  );
  const archiveSession = db.prepare(
    `UPDATE sessions
        SET status = 'archived', updated_at = ?
      WHERE id = ? AND status = 'active'
        AND EXISTS (
          SELECT 1
            FROM orca_workers
            INNER JOIN orca_teams ON orca_workers.team_id = orca_teams.id
           WHERE orca_workers.session_id = sessions.id
             AND orca_teams.lead_session_id = ?
             AND orca_teams.status != 'active'
        )`,
  );
  const transaction = db.transaction(() => {
    finishWorkers.run(now, leadSessionId);
    const updatedIds: string[] = [];
    for (const id of sessionIds) {
      if (archiveSession.run(now, id, leadSessionId).changes > 0) updatedIds.push(id);
    }
    return updatedIds;
  });
  return transaction() as string[];
}

function orcaUpsertWorker(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'orca.upsertWorker args');
  const id = expectString(payload.id, 'id');
  const teamId = expectString(payload.teamId, 'teamId');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  db.transaction(() => {
    const activeTeam = db.prepare(ORCA_WORKER_LINK_TEAM_SQL).get(teamId);
    if (!activeTeam) {
      throw new Error(`Orca team ${teamId} is no longer active`);
    }
    if (payload.remoteExecution !== undefined) {
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      if (remote.proxySession !== undefined) {
        const proxy = asRecord(remote.proxySession, 'remoteExecution.proxySession');
        db.prepare("INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, source, created_at, updated_at, provider_id, agent_device_id) VALUES (?, ?, 'default', NULL, 'project', ?, ?, ?, ?, 'active', ?, 'worker', 'desktop', ?, ?, ?, ?)").run(
          sessionId, expectString(proxy.title, 'proxySession.title'),
          expectString(proxy.model, 'proxySession.model'),
          proxy.effort == null ? 'high' : expectString(proxy.effort, 'proxySession.effort'),
          expectString(proxy.permissionMode, 'proxySession.permissionMode'), fastModeToStorage(proxy.fastMode),
          expectString(proxy.agentKind, 'proxySession.agentKind'), now, now,
          proxy.providerId == null ? null : expectString(proxy.providerId, 'proxySession.providerId'),
          proxy.agentDeviceId == null ? null : expectString(proxy.agentDeviceId, 'proxySession.agentDeviceId'),
        );
      }
    }
    if (payload.focused === true) {
      db.prepare('UPDATE orca_workers SET focused = 0, updated_at = ? WHERE team_id = ? AND focused = 1').run(now, teamId);
    }
    const persistRemoteExecution = () => {
      if (payload.remoteExecution === undefined) return;
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      const deviceId = expectString(remote.deviceId, 'remoteExecution.deviceId');
      const remoteSessionId = expectString(remote.remoteSessionId, 'remoteExecution.remoteSessionId');
      db.prepare('UPDATE orca_workers SET execution_device_id = ?, remote_session_id = ? WHERE session_id = ?').run(deviceId, remoteSessionId, sessionId);
      db.prepare("UPDATE sessions SET orca_role = 'worker' WHERE id = ?").run(sessionId);
      db.prepare('DELETE FROM orca_remote_opens WHERE device_id = ? AND remote_session_id = ?').run(deviceId, remoteSessionId);
    };
    const existing = db.prepare('SELECT * FROM orca_workers WHERE id = ? LIMIT 1').get(id) as Record<string, unknown> | undefined;
    if (existing) {
      db.prepare('UPDATE orca_workers SET team_id = ?, session_id = ?, status = ?, label = ?, worktree_branch = ?, role = ?, focused = ?, idle_since = ?, updated_at = ? WHERE id = ?').run(
        teamId,
        sessionId,
        payload.status != null ? payload.status : existing.status,
        payload.label === undefined ? existing.label : nullableString(payload.label),
        payload.worktreeBranch === undefined ? existing.worktree_branch : nullableString(payload.worktreeBranch),
        payload.role === undefined ? existing.role : expectString(payload.role, 'role'),
        payload.focused === undefined ? existing.focused : (payload.focused ? 1 : 0),
        payload.idleSince === undefined ? existing.idle_since : (payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince')),
        now,
        id,
      );
      persistRemoteExecution();
      return;
    }
    const bySession = db.prepare('SELECT * FROM orca_workers WHERE session_id = ? LIMIT 1').get(sessionId) as Record<string, unknown> | undefined;
    if (bySession) {
      db.prepare('UPDATE orca_workers SET team_id = ?, status = ?, label = ?, worktree_branch = ?, role = ?, focused = ?, idle_since = ?, updated_at = ? WHERE session_id = ?').run(
        teamId,
        payload.status != null ? payload.status : bySession.status,
        payload.label === undefined ? bySession.label : nullableString(payload.label),
        payload.worktreeBranch === undefined ? bySession.worktree_branch : nullableString(payload.worktreeBranch),
        payload.role === undefined ? bySession.role : expectString(payload.role, 'role'),
        payload.focused === undefined ? bySession.focused : (payload.focused ? 1 : 0),
        payload.idleSince === undefined ? bySession.idle_since : (payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince')),
        now,
        sessionId,
      );
      persistRemoteExecution();
      return;
    }
    db.prepare('INSERT INTO orca_workers (id, team_id, session_id, status, label, worktree_branch, role, focused, idle_since, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      id,
      teamId,
      sessionId,
      payload.status != null ? payload.status : 'idle',
      payload.label == null ? null : nullableString(payload.label),
      payload.worktreeBranch == null ? null : nullableString(payload.worktreeBranch),
      payload.role != null ? expectString(payload.role, 'role') : 'developer',
      payload.focused ? 1 : 0,
      payload.idleSince == null ? null : expectNumber(payload.idleSince, 'idleSince'),
      now,
      now,
    );
    persistRemoteExecution();
  })();
}

function orcaReserveWorkerCreation(db: Database.Database, args: unknown): unknown {
  const payload = asRecord(args, 'orca.reserveWorkerCreation args');
  const reservationId = expectString(payload.reservationId, 'reservationId');
  const teamId = expectString(payload.teamId, 'teamId');
  const label = expectString(payload.label, 'label').toLowerCase();
  const hardLimit = expectNumber(payload.hardLimit, 'hardLimit');
  const now = expectNumber(payload.now, 'now');
  const expiresAt = expectNumber(payload.expiresAt, 'expiresAt');
  return db.transaction(() => {
    // DELETE 即使没有命中也会先取得 writer lock，后续检查与 INSERT 因而跨连接串行。
    db.prepare('DELETE FROM orca_worker_creation_reservations WHERE expires_at <= ?').run(now);
    // 已归档／已删除任务的 Worker 不再占用名字：把它的 label 改成带自身 id 的唯一值后放行
    // （`~` 不在可填写的 label 字符集内，不会与任何新名字相撞）。记录、历史与关联都保留。
    db.prepare(`UPDATE orca_workers SET label = label || '~' || id, updated_at = ?
      WHERE team_id = ? AND label = ? COLLATE NOCASE
        AND session_id IN (SELECT id FROM sessions WHERE status != 'active')`).run(now, teamId, label);
    const duplicateWorker = db.prepare(
      'SELECT 1 FROM orca_workers WHERE team_id = ? AND label = ? COLLATE NOCASE LIMIT 1',
    ).get(teamId, label);
    const duplicateReservation = db.prepare(
      'SELECT 1 FROM orca_worker_creation_reservations WHERE team_id = ? AND label = ? COLLATE NOCASE LIMIT 1',
    ).get(teamId, label);
    if (duplicateWorker) return { ok: false, errorCode: 'DUPLICATE_LABEL' };
    if (duplicateReservation) return { ok: false, errorCode: 'WORKER_CREATION_IN_PROGRESS' };
    // Worker 进入终态仍占槽，只有关联 session 归档后才释放。
    const occupiedWorkerCount = Number(db.prepare(`SELECT COUNT(*)
      FROM orca_workers w INNER JOIN sessions s ON s.id = w.session_id
      WHERE w.team_id = ? AND s.status = 'active'`).pluck().get(teamId) || 0);
    const reservationCount = Number(db.prepare(
      'SELECT COUNT(*) FROM orca_worker_creation_reservations WHERE team_id = ?',
    ).pluck().get(teamId) || 0);
    const occupiedSlotsBefore = occupiedWorkerCount + reservationCount;
    if (occupiedSlotsBefore >= hardLimit) {
      return { ok: false, errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' };
    }
    db.prepare(`INSERT INTO orca_worker_creation_reservations
      (id, team_id, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run(reservationId, teamId, label, now, expiresAt);
    return { ok: true, occupiedSlotsBefore };
  })();
}

function orcaRenewWorkerCreationReservation(db: Database.Database, args: unknown): boolean {
  const payload = asRecord(args, 'orca.renewWorkerCreationReservation args');
  const result = db.prepare(
    'UPDATE orca_worker_creation_reservations SET expires_at = ? WHERE id = ? AND expires_at > ?',
  ).run(
    expectNumber(payload.expiresAt, 'expiresAt'),
    expectString(payload.reservationId, 'reservationId'),
    expectNumber(payload.now, 'now'),
  );
  return result.changes === 1;
}

function orcaReleaseWorkerCreationReservation(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'orca.releaseWorkerCreationReservation args');
  db.prepare('DELETE FROM orca_worker_creation_reservations WHERE id = ?').run(
    expectString(payload.reservationId, 'reservationId'),
  );
}

function remapForkedAgentMeta(
  raw: string | null,
  map: Map<string, string>,
  legacyTranscriptParentUuids: Set<string> = new Set(),
  toolParentUuids: Set<string> = new Set(),
  nativeForkAnchorSessionMap: Map<string, string> = new Map(),
): string | null {
  if (!raw || raw === 'null') return raw;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw;
  }
  const next = { ...parsed };
  if (
    typeof next.uuid === 'string' &&
    legacyTranscriptParentUuids.has(next.uuid) &&
    typeof next.parentUuid === 'string' &&
    !next.transcriptParentUuid
  ) {
    next.transcriptParentUuid = next.parentUuid;
    delete next.parentUuid;
  }
  if (typeof next.uuid === 'string') {
    const mapped = map.get(next.uuid);
    if (mapped) next.uuid = mapped;
    else delete next.uuid;
  }
  if (typeof next.parentUuid === 'string') {
    const mapped = map.get(next.parentUuid);
    if (mapped) next.parentUuid = mapped;
    else if (!toolParentUuids.has(next.parentUuid)) delete next.parentUuid;
  }
  if (typeof next.transcriptParentUuid === 'string') {
    const mapped = map.get(next.transcriptParentUuid);
    if (mapped) next.transcriptParentUuid = mapped;
    else delete next.transcriptParentUuid;
  }
  const nativeForkAnchor = next.nativeForkAnchor;
  if (
    next.turnCompleted === true &&
    isRecord(nativeForkAnchor) &&
    nativeForkAnchor.agentKind === 'codex' &&
    nativeForkAnchor.kind === 'turn' &&
    typeof nativeForkAnchor.id === 'string' &&
    nativeForkAnchor.id &&
    typeof nativeForkAnchor.sdkSessionId === 'string'
  ) {
    const mapped = nativeForkAnchorSessionMap.get(nativeForkAnchor.sdkSessionId);
    if (mapped) next.nativeForkAnchor = { ...nativeForkAnchor, sdkSessionId: mapped };
  }
  return JSON.stringify(next);
}

/** 只重映射 nativeForkAnchor.sdkSessionId,不动 uuid / parent 链(rewind 不复制消息)。 */
function remapNativeForkAnchorSession(raw: string, map: Map<string, string>): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  const nativeForkAnchor = parsed.nativeForkAnchor;
  if (
    !isRecord(nativeForkAnchor) ||
    nativeForkAnchor.agentKind !== 'codex' ||
    nativeForkAnchor.kind !== 'turn' ||
    typeof nativeForkAnchor.sdkSessionId !== 'string'
  ) {
    return raw;
  }
  const mapped = map.get(nativeForkAnchor.sdkSessionId);
  if (!mapped || mapped === nativeForkAnchor.sdkSessionId) return raw;
  return JSON.stringify({ ...parsed, nativeForkAnchor: { ...nativeForkAnchor, sdkSessionId: mapped } });
}

function normalizeStringSet(value: unknown, label: string): Set<string> {
  if (value === undefined) return new Set();
  return new Set(expectArray(value, label).map((item, index) => expectString(item, `${label}.${index}`)));
}

function normalizeUuidMap(value: unknown): Map<string, string> {
  return normalizeStringMap(value, 'uuidMap');
}

function normalizeNativeForkAnchorSessionMap(value: unknown): Map<string, string> {
  return value === undefined
    ? new Map()
    : normalizeStringMap(value, 'nativeForkAnchorSessionMap');
}

function normalizeStringMap(value: unknown, label: string): Map<string, string> {
  if (Array.isArray(value)) {
    return new Map(
      value.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw invalidArgs(`${label} entries must be pairs`);
        }
        return [
          expectString(entry[0], `${label}.key`),
          expectString(entry[1], `${label}.value`),
        ];
      }),
    );
  }
  const record = asRecord(value, label);
  return new Map(
    Object.entries(record).map(([key, mapped]) => [key, expectString(mapped, `${label}.${key}`)]),
  );
}

function normalizeNewMessageIds(value: unknown): Array<{ id: string; clientId: string }> {
  return expectArray(value, 'newMessageIds').map((raw, index) => {
    const item = asRecord(raw, `newMessageIds.${index}`);
    return {
      id: expectString(item.id, `newMessageIds.${index}.id`),
      clientId: expectString(item.clientId, `newMessageIds.${index}.clientId`),
    };
  });
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    throw Object.assign(new Error(`invalid vec_table identifier: ${value}`), { code: 'INVALID_ARGS' });
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidArgs(`${label} must be an object`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalidArgs(`${label} must be a string`);
  return value;
}

function nullableString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw invalidArgs('value must be string or null');
  return value;
}

function expectNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgs(`${label} must be a finite number`);
  }
  return value;
}

function nullableNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgs('value must be finite number or null');
  }
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw invalidArgs(`${label} must be an array`);
  return value;
}

function invalidArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_ARGS' });
}
