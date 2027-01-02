import { botDmThreadAnchorVisibleSql, botDmThreadAuthoritySql, type BotDmThreadAuthority } from '../../botDmThreadAuthorityCore.js';
import { createBotLanePermissionTransactions } from './botLanePermissionTx.js';
import { createBotProfileTransactions } from './botCreateProfileTx.js';
import { applyManualAcpRebuild } from '../../manualAcpRebuild.js';
import { applyRestoredModelRoute } from '../../restoreModelRouteCore.js';
import { updateOrcaIdentity, markOrcaMemberRole, promoteOrcaSideChatLead } from './orcaMemberTx.js';
import { runOrcaPeerCollabTransaction } from './orcaPeerCollabTx.js';
import { runReviewStartTransaction } from './reviewStartReceiptTx.js';
import { REVIEW_SOURCE_LEASE_CLIENT_ID, reviewSourceLeaseToken } from '../../../reviewer/reviewSourceLease.js';
import { readReviewRunOwner } from '../../../../shared/reviewRun.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UI_ACTION_TRIGGER_PREFIX } from '../../../../shared/interruptedTurn.js';
import { planMessageDelete } from './messageDeletePlan.js';
import { DELETED_USER_HEAD_TOMBSTONE_SQL, remapDeletedUserHeadTombstone } from '../../messageTombstoneEvidence.js';
import { PROJECT_ARCHIVE_GUARD_SQL, type ProjectArchiveGuard } from '../../projectArchiveGuard.js';
import { ACTIVE_REMOTE_WORKER_PROXY_SQL, ATTACHED_OWNED_REMOTE_WORKER_SQL, activeRemoteWorkerArchiveError } from '../../orcaRemoteWorkerArchiveGuard.js';
import { deleteDeletedSessionViewStates, saveMcpAppViewState } from './mcpAppViewState.js';
import { fastModeFromStorage, fastModeToStorage } from '@cindy/maker-shared';
import { effectiveBotLanePermissionMode, groupLaneGuestPolicy } from '@cindy/maker-shared/botGroupChat';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';
import { compactToolCardResult } from '../../../../shared/toolResultPersistCap.js';
import { runPluginUsageTransaction } from './pluginUsageTx.js';
import { runSessionImportTransaction } from './sessionImportTx.js';
import { registerPluginPage, updatePluginPage } from './pluginPageRegistration.js';
import { commitGoalEdit } from '../../../goal-host/goalEditCore.js';
import { runGoalEditTransaction, type GoalEditArgs } from './goalEditTx.js';
import { runTaskTagsTransaction } from './taskTagsTx.js';
import { copyForkedImageRefs, insertTaskImageRefs } from './taskImageRefsCore.js';
import { botsPruneEmptyLegacyRoutineHistory } from './botLegacyRoutineHistoryTx.js';
import { recordMediaSpend } from './mediaSpendTx.js';
import { planGatewayVideoSettlementWrite } from '../../../usage/gatewayVideoSettlementRecord.js';
import { writeVideoSettlement, updateVideoSettlementTurn, videoSettlementFromRow, type VideoSettlementWriteArgs } from './videoSettlementTx.js';
import { writeModelUsage, type ModelUsageWrite } from './modelUsageTx.js';
import { recordPiUsage } from './piUsageTx.js';
import { timeMessageInsert } from '../slowWriteTiming.js';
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

import type Database from 'better-sqlite3';

import type {
  BotsRestoreRotatedCanonicalSessionPatch,
  CanonicalScheduleOrigin,
  DbTxName,
  SessionsSetTerminalStatusResult,
} from '../../client/tx/types.js';
import { runChatCacheTransaction, type ChatCacheTransaction } from './chatCacheTx.js';
import { runPruneCompanionHotWindow } from './companionHotWindowPruneTx.js';
import {
  compactStoredToolResult,
  isBotGroupIdleArchiveEligible,
  runCompactSessionToolResultsExtended,
} from './toolResultCompactionTx.js';
import { computeForkSourceMessagesDigest, type ForkSourceMessage } from '../../forkRecoverySnapshot.js';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../../../shared/workingDir.js';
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
import { carryForwardSkillUsageSources } from '../../skillUsageCarryForward.js';

const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = [1_000, 5_000, 30_000, 5 * 60_000, 30 * 60_000];

const { botsPersistSessionPermission, botsReconcileLanePermission } = createBotLanePermissionTransactions({
  asRecord, expectString, groupLaneGuestPolicy, effectiveBotLanePermissionMode, parseScheduledModelBaseline,
});
const { botsCreateProfile, expectOptionalFlag, inactiveCindyIds } = createBotProfileTransactions({
  asRecord, expectString, expectNumber, invalidArgs, normalizeBotName, inferBotTemplatePresetId,
});

export function tx(db: Database.Database, args: unknown, assertCommit?: () => void): unknown {
  const name = expectString(asRecord(args, 'tx args').name, 'name');
  return batchAutoReviewProjection(db, name, () => dispatchTransaction(db, args, assertCommit));
}

function dispatchTransaction(db: Database.Database, args: unknown, assertCommit?: () => void): unknown {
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
    case 'usage.writeVideoSettlement':
      return writeVideoSettlement(db, txArgs as VideoSettlementWriteArgs, { plan: planGatewayVideoSettlementWrite, fromRow: videoSettlementFromRow, updateTurn: updateVideoSettlementTurn, recordSpend: recordMediaSpend });
    case 'usage.recordMediaSpend':
      return recordMediaSpend(db, txArgs as import('../../client/tx/types.js').MediaSpendArgs);
    case 'authorization.readProjection':
      return readAutoReviewProjectionTransaction(db, txArgs);
    case 'rewind.commit':
      return db.transaction(() => {
        const guarded = asRecord(txArgs, 'rewind.commit args').requireHistoryWriter === true;
        if (guarded && !assertCommit) throw new Error('History writer is unavailable');
        assertCommit?.();
        const result = rewindCommit(db, txArgs);
        assertCommit?.();
        return result;
      }).immediate();
    case 'session.treeRehydrate':
      return sessionTreeRehydrate(db, txArgs);
    case 'fork.session':
      return forkSession(db, txArgs, assertCommit);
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
    case 'orca.updateWorkerIdentity': return updateOrcaIdentity(db, txArgs as Parameters<typeof updateOrcaIdentity>[1]);
    case 'orca.markMemberRole': return markOrcaMemberRole(db, txArgs as Parameters<typeof markOrcaMemberRole>[1]);
    case 'orca.promoteSideChatLead': return promoteOrcaSideChatLead(db, txArgs as Parameters<typeof promoteOrcaSideChatLead>[1], assertCommit);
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
    case 'orcaPeerCollab.tx':
      return runOrcaPeerCollabTransaction(db, txArgs);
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
    case 'session.agentSwitchWithBoundary':
      return sessionAgentSwitchWithBoundary(db, txArgs, assertCommit);
    case 'context.rebuild':
      return contextRebuild(db, txArgs, assertCommit);
    case 'pluginTasks.createPage':
      return registerPluginPage(db, txArgs as unknown as Parameters<typeof registerPluginPage>[1]);
    case 'pluginTasks.updatePage':
      return updatePluginPage(db, txArgs as unknown as Parameters<typeof updatePluginPage>[1]);
    case 'mcpApps.viewState.save':
      return saveMcpAppViewState(db, txArgs);
    case 'goal.edit':
      return runGoalEditTransaction(db, txArgs as GoalEditArgs, commitGoalEdit, messageInsert, assertCommit);
    case 'message.insert':
      return messageInsert(db, txArgs);
    case 'message.updateContent':
      return messageUpdateContent(db, txArgs);
    case 'reviewStart.receipt':
      return runReviewStartTransaction(db, txArgs, messageLeaseMutate, REVIEW_SOURCE_LEASE_CLIENT_ID, reviewSourceLeaseToken, readReviewRunOwner);
    case 'message.leaseMutate':
      return messageLeaseMutate(db, txArgs);
    case 'message.rewindUserAfterClear':
      return messageRewindUserAfterClear(db, txArgs);
    case 'message.purgeRewoundSchedulerPrompts':
      return messagePurgeRewoundSchedulerPrompts(db, txArgs);
    case 'message.deleteTarget': {
      const req = asRecord(txArgs, 'message.deleteTarget');
      return planMessageDelete(db, expectString(req.sessionId, 'sessionId'), expectString(req.clientId, 'clientId'),
        tool => createHash('sha256').update(tool).digest('hex'), UI_ACTION_TRIGGER_PREFIX)?.target ?? null;
    }
    case 'message.delete':
      return messageDelete(db, txArgs);
    case 'messages.pruneCompanionHotWindow':
      return runPruneCompanionHotWindow(db, txArgs);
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
    case 'bots.restoreRotatedCanonicalSession':
      return botsRestoreRotatedCanonicalSession(db, txArgs);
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
      const result = db.prepare(`UPDATE bot_profiles SET status = 'archived', updated_at = ?
        WHERE id = ? AND status NOT IN ('archived', 'deleting')`)
        .run(expectNumber(p.at, 'at'), expectString(p.botId, 'botId'));
      return { changed: result.changes > 0 };
    }
    case 'bots.deleteProfile':
      return botsDeleteProfile(db, txArgs, assertCommit);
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
      return botsCreateThreadLane(db, txArgs as BotsCreateThreadLaneArgs, assertCommit);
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
      if (permission !== undefined) nextConfig.permissions = permission;
      else if (Object.prototype.hasOwnProperty.call(latestConfig, 'permissions')) nextConfig.permissions = latestConfig.permissions;
      else delete nextConfig.permissions;
    }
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
        const targets = db.prepare(`SELECT id, scheduled_model_baseline AS baseline,
          agent_kind AS agentKind, model, provider_id AS providerId, effort, fast_mode AS fastMode
          FROM sessions WHERE id IN
          (SELECT session_id FROM bot_session_links WHERE bot_id = ?
            AND role IN ('canonical', 'group', 'channel', 'thread', 'routine') AND archived_at IS NULL)`)
          .all(id) as Array<{ id: string; baseline: string | null; agentKind: string; model: string;
            providerId: string | null; effort: string; fastMode: number | string }>;

        const update = db.prepare('UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ?');
        for (const target of targets) {
          const baseline = parseScheduledModelBaseline(target.baseline) ?? parseScheduledModelBaseline(JSON.stringify({
            scopeId: `${target.id}:profile:${nextVersion}`, agentKind: dbToMakerEngineKind(target.agentKind),
            model: target.model, providerId: target.providerId, effort: target.effort,
            fastMode: fastModeFromStorage(target.fastMode),
          }));
          if (baseline) update.run(JSON.stringify({ ...baseline, pendingBotProfileVersion: nextVersion }), target.id);
        }
      }
      db.prepare(`UPDATE bot_session_links SET profile_version = ?
        WHERE bot_id = ? AND role IN ('canonical', 'group', 'channel', 'thread', 'routine', 'collab') AND archived_at IS NULL`)
        .run(nextVersion, id);
    }
    if (permissionMode !== undefined) {
      const mode = permissionMode;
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

function hasSqliteTable(db: Database.Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function sqliteTableColumnNames(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map(row => row.name));
}

const ROTATED_SESSION_INHERITED_COLUMNS = [
  'title_source',
  'project_dir',
  'workspace_kind',
  'model',
  'scheduled_model_baseline',
  'pending_model_choice',
  'effort',
  'permission_mode',
  'context_window',
  'context_window_runtime',
  'fast_mode',
  'plan_mode_enabled',
  'extra_dirs',
  'writable_dirs',
  'notifications_muted',
  'pinned_at',
  'summary',
  'snoozed_until',
  'snoozed_at',
  'inbox_handled_at',
  'hidden_at',
  'provider_id',
  'agent_kind',
  'remote_host_id',
  'agent_device_id',
  'used_project_context',
] as const;

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function resolveArchivedBoundary(sessionArchivedAt: unknown, linkArchivedAt: unknown): number | null {
  const sessionTs =
    typeof sessionArchivedAt === 'number' && Number.isFinite(sessionArchivedAt)
      ? sessionArchivedAt
      : null;
  const linkTs =
    typeof linkArchivedAt === 'number' && Number.isFinite(linkArchivedAt) ? linkArchivedAt : null;
  if (sessionTs !== null && linkTs !== null) return Math.min(sessionTs, linkTs);
  return sessionTs ?? linkTs;
}

function resolveEffectiveClearedAt(
  status: unknown,
  clearedAt: unknown,
  archivedAt: number | null,
  hasStoredMessages: boolean,
): number | null {
  if (typeof clearedAt !== 'number' || !Number.isFinite(clearedAt)) return null;
  if (status === 'archived' && archivedAt !== null && clearedAt > archivedAt && !hasStoredMessages) {
    return null;
  }
  return clearedAt;
}

function buildRestoredSessionPatch(
  db: Database.Database,
  sessionId: string,
  sessionCols: Set<string>,
  options: { clearedAt: number | null; clearPreview: boolean },
): BotsRestoreRotatedCanonicalSessionPatch {
  const candidateCols = [
    'title',
    'working_dir',
    'project_dir',
    'workspace_kind',
    'model',
    'provider_id',
    'effort',
    'fast_mode',
    'permission_mode',
    'plan_mode_enabled',
    'agent_kind',
    'agent_device_id',
    'remote_host_id',
    'extra_dirs',
    'writable_dirs',
    'notifications_muted',
    'pinned_at',
    'summary',
    'snoozed_until',
    'snoozed_at',
    'used_project_context',
    'inbox_handled_at',
    'hidden_at',
    'archived_at',
    'cleared_at',
    'user_send_at',
    'last_activity_at',
    'last_turn_ended_at',
    'active_turn_started_at',
    'context_window',
  ].filter(col => sessionCols.has(col));
  if (candidateCols.length === 0) return {};
  const row = db
    .prepare(`SELECT ${candidateCols.join(', ')} FROM sessions WHERE id = ?`)
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!row) return {};
  const isoOrNull = (val: unknown): string | null =>
    typeof val === 'number' && Number.isFinite(val) ? new Date(val).toISOString() : null;
  const patch: BotsRestoreRotatedCanonicalSessionPatch = {};
  if ('title' in row && typeof row.title === 'string') patch.title = row.title;
  if ('working_dir' in row) patch.workingDir = typeof row.working_dir === 'string' ? row.working_dir : null;
  if ('project_dir' in row) patch.projectDir = typeof row.project_dir === 'string' ? row.project_dir : null;
  if ('workspace_kind' in row && (row.workspace_kind === 'project' || row.workspace_kind === 'dialogue')) {
    patch.workspaceKind = row.workspace_kind;
  }
  if ('model' in row && typeof row.model === 'string') patch.model = row.model;
  if ('provider_id' in row) patch.providerId = typeof row.provider_id === 'string' ? row.provider_id : null;
  if ('effort' in row && typeof row.effort === 'string') patch.effort = row.effort;
  if ('fast_mode' in row) {
    patch.fastMode = fastModeFromStorage(typeof row.fast_mode === 'number' ? row.fast_mode : 0);
  }
  if ('permission_mode' in row && typeof row.permission_mode === 'string') {
    patch.permissionMode = row.permission_mode;
  }
  if ('plan_mode_enabled' in row) patch.planModeEnabled = Boolean(row.plan_mode_enabled);
  if ('agent_kind' in row && typeof row.agent_kind === 'string') patch.agentKind = row.agent_kind;
  if ('agent_device_id' in row) {
    patch.agentDeviceId = typeof row.agent_device_id === 'string' ? row.agent_device_id : null;
  }
  if ('remote_host_id' in row) {
    patch.remoteHostId = typeof row.remote_host_id === 'string' ? row.remote_host_id : null;
  }
  if ('extra_dirs' in row) patch.extraDirs = parseJsonStringArray(row.extra_dirs);
  if ('writable_dirs' in row) patch.writableDirs = parseJsonStringArray(row.writable_dirs);
  if ('notifications_muted' in row) patch.notificationsMuted = Boolean(row.notifications_muted);
  if ('pinned_at' in row) patch.pinnedAt = isoOrNull(row.pinned_at);
  if ('summary' in row) patch.summary = typeof row.summary === 'string' ? row.summary : null;
  if ('snoozed_until' in row) patch.snoozedUntil = isoOrNull(row.snoozed_until);
  if ('snoozed_at' in row) patch.snoozedAt = isoOrNull(row.snoozed_at);
  if ('used_project_context' in row) patch.usedProjectContext = Boolean(row.used_project_context);
  if ('inbox_handled_at' in row) patch.inboxHandledAt = isoOrNull(row.inbox_handled_at);
  if ('hidden_at' in row) patch.hiddenAt = isoOrNull(row.hidden_at);
  if ('archived_at' in row) patch.archivedAt = null;
  if ('cleared_at' in row) patch.clearedAt = isoOrNull(options.clearedAt);
  if ('user_send_at' in row) patch.userSendAt = isoOrNull(row.user_send_at);
  if ('last_activity_at' in row) patch.lastActivityAt = isoOrNull(row.last_activity_at);
  if ('last_turn_ended_at' in row) {
    patch.lastTurnEndedAt = typeof row.last_turn_ended_at === 'number' ? row.last_turn_ended_at : null;
  }
  if ('active_turn_started_at' in row) patch.activeTurnStartedAt = null;
  if ('context_window' in row && typeof row.context_window === 'number') {
    patch.contextWindow = row.context_window;
  }
  if (options.clearPreview) patch.preview = null;
  return patch;
}

function copyRotatedSessionPreferences(
  db: Database.Database,
  previousSessionId: string,
  nextSessionId: string,
): void {
  const cols = sqliteTableColumnNames(db, 'sessions');
  const selectCols = [
    ...ROTATED_SESSION_INHERITED_COLUMNS.filter(col => cols.has(col)),
    ...(cols.has('title') ? ['title'] : []),
    ...(cols.has('working_dir') ? ['working_dir'] : []),
  ];
  if (selectCols.length === 0) return;
  const previous = db
    .prepare(`SELECT ${selectCols.join(', ')} FROM sessions WHERE id = ?`)
    .get(previousSessionId) as Record<string, unknown> | undefined;
  if (!previous) return;
  const writeCols = ROTATED_SESSION_INHERITED_COLUMNS.filter(col => cols.has(col)) as string[];
  const values: unknown[] = writeCols.map(col => previous[col] ?? null);
  if (cols.has('title') && typeof previous.title === 'string' && previous.title.trim().length > 0) {
    writeCols.push('title');
    values.push(previous.title);
  }
  if (cols.has('working_dir') && previous.working_dir !== null && previous.working_dir !== undefined) {
    writeCols.push('working_dir');
    values.push(previous.working_dir);
  }
  if (writeCols.length === 0) return;
  const assignments = writeCols.map(col => `${col} = ?`).join(', ');
  db.prepare(`UPDATE sessions SET ${assignments} WHERE id = ?`).run(...values, nextSessionId);
  if (cols.has('pinned_at') && previous.pinned_at !== null && previous.pinned_at !== undefined) {
    if (cols.has('summary')) {
      db.prepare('UPDATE sessions SET pinned_at = NULL, summary = NULL WHERE id = ?').run(previousSessionId);
    } else {
      db.prepare('UPDATE sessions SET pinned_at = NULL WHERE id = ?').run(previousSessionId);
    }
  }
}

function retargetRotatedCreatedBySessions(
  db: Database.Database,
  botId: string,
  previousSessionId: string,
  nextSessionId: string,
  now: number,
): number {
  const cols = sqliteTableColumnNames(db, 'sessions');
  if (!cols.has('created_by_session')) return 0;
  const rows = db
    .prepare(
      `SELECT id, created_by_session AS createdBy FROM sessions
       WHERE status = 'active' AND id != ? AND created_by_session IS NOT NULL AND instr(created_by_session, ?) > 0`,
    )
    .all(nextSessionId, previousSessionId) as Array<{ id: string; createdBy: string }>;
  if (rows.length === 0) return 0;
  const update = db.prepare('UPDATE sessions SET created_by_session = ?, updated_at = ? WHERE id = ?');
  let updated = 0;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.createdBy);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (
      record.kind !== 'session'
      || record.sessionId !== previousSessionId
      || record.botId !== botId
      || typeof record.deviceId === 'string'
    ) {
      continue;
    }
    update.run(JSON.stringify({ ...record, sessionId: nextSessionId }), now, row.id);
    updated += 1;
  }
  return updated;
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
        `SELECT status, current_version AS currentVersion, canonical_session_id AS canonicalSessionId
      FROM bot_profiles WHERE id = ?`,
      )
      .get(botId) as { status: string; currentVersion: number; canonicalSessionId: string | null } | undefined;
    if (!bot) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });
    if (bot.status !== 'active')
      throw Object.assign(new Error('Bot 已暂停，不能创建新的任务'), {
        code: 'PRECONDITION_FAILED',
      });
    const canonicalLinks = db
      .prepare(
        `SELECT session_id AS sessionId, profile_version AS profileVersion, archived_at AS archivedAt
      FROM bot_session_links WHERE bot_id = ? AND role = 'canonical' LIMIT 2`,
      )
      .all(botId) as Array<{ sessionId: string; profileVersion: number; archivedAt: number | null }>;
    if (canonicalLinks.length > 1) {
      throw Object.assign(new Error('Bot 存在多个 canonical link，拒绝自动选择'), { code: 'PRECONDITION_FAILED' });
    }
    const [canonicalLink] = canonicalLinks;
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
    const previousSession = canonicalSessionId
      ? (db
          .prepare('SELECT source, status FROM sessions WHERE id = ?')
          .get(canonicalSessionId) as { source: string; status: string } | undefined)
      : undefined;
    if (previousSession && previousSession.status !== 'deleted') {
      if (previousSession.status === 'archived') {
        if (bot.canonicalSessionId !== canonicalSessionId || canonicalLink?.archivedAt !== null
          || canonicalLink.profileVersion !== expectedVersion) {
          throw Object.assign(new Error('Bot 主任务关联已变化，请刷新后重试'), { code: 'PRECONDITION_FAILED' });
        }
        const restored = db.prepare(`UPDATE sessions SET status = 'active', archived_at = NULL,
          snoozed_until = NULL, snoozed_at = NULL, updated_at = ?
          WHERE id = ? AND status = 'archived' AND source = 'bot'
            AND orca_role IS NOT 'worker' AND orca_remote_lead IS NULL AND side_chat_close_pending = 0`)
          .run(now, canonicalSessionId);
        if (!restored.changes) {
          throw Object.assign(new Error('Bot 主任务无法恢复'), { code: 'PRECONDITION_FAILED' });
        }
      }
      return { created: false, canonicalSessionId, archivedCanonicalSessionId: null };
    }
    insertBotSession(db, { ...s, id: sessionId, parentSessionId: null });
    let archived: string | null = null;
    let missingCanonicalSessionId: string | null = compatibilityMissingCanonicalSessionId;
    if (canonicalSessionId) {
      if (!previousSession) missingCanonicalSessionId = canonicalSessionId;
      db.prepare(
        `UPDATE bot_session_links SET role = 'history', archived_at = ?
        WHERE bot_id = ? AND session_id = ? AND role = 'canonical'`,
      ).run(now, botId, canonicalSessionId);
      if (previousSession?.source === 'bot') {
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
    const canonicalEventType =
      canonicalSessionId || missingCanonicalSessionId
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
    return {
      created: true,
      canonicalSessionId: sessionId,
      archivedCanonicalSessionId: archived,
    };
  })();
}

function botsRestoreRotatedCanonicalSession(
  db: Database.Database,
  args: unknown,
): {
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
} {
  const p = asRecord(args, 'bots.restoreRotatedCanonicalSession args');
  const botId = expectString(p.botId, 'botId');
  const currentCanonicalSessionId = expectString(
    p.currentCanonicalSessionId,
    'currentCanonicalSessionId',
  );
  const targetCanonicalSessionId = expectString(
    p.targetCanonicalSessionId,
    'targetCanonicalSessionId',
  );
  if (!Array.isArray(p.transientSessionIds) || p.transientSessionIds.length === 0) {
    throw Object.assign(new Error('transientSessionIds must be a non-empty array'), {
      code: 'INVALID_PARAMS',
    });
  }
  const scheduleOrigins = new Map<string, CanonicalScheduleOrigin>();
  if (Array.isArray(p.scheduleOrigins)) {
    for (const entry of p.scheduleOrigins) {
      const row = asRecord(entry, 'scheduleOrigin');
      const scheduleId = expectString(row.scheduleId, 'scheduleId');
      scheduleOrigins.set(scheduleId, {
        scheduleId,
        previousSessionId: expectString(row.previousSessionId, 'previousSessionId'),
        digest: expectString(row.digest, 'digest'),
        clientId: row.clientId === null ? null : expectString(row.clientId, 'clientId'),
      });
    }
  }
  const transientSessionIds = [
    ...new Set(
      p.transientSessionIds.map((item, index) =>
        expectString(item, `transientSessionIds[${index}]`),
      ),
    ),
  ];
  if (
    !transientSessionIds.includes(currentCanonicalSessionId)
    || transientSessionIds.includes(targetCanonicalSessionId)
  ) {
    throw Object.assign(new Error('Invalid transientSessionIds for restore'), {
      code: 'INVALID_PARAMS',
    });
  }
  const handoffMarker =
    p.handoffMarker === undefined || p.handoffMarker === null
      ? null
      : (() => {
          const marker = asRecord(p.handoffMarker, 'handoffMarker');
          const expectedClearedAt =
            marker.expectedClearedAt === undefined
              ? undefined
              : marker.expectedClearedAt === null
                ? null
                : expectNumber(marker.expectedClearedAt, 'handoffMarker.expectedClearedAt');
          return {
            id: expectString(marker.id, 'handoffMarker.id'),
            clientId: expectString(marker.clientId, 'handoffMarker.clientId'),
            content: expectString(marker.content, 'handoffMarker.content'),
            expectedClearedAt,
          };
        })();
  const now = expectNumber(p.now, 'now');

  return db.transaction(() => {
    const hasCurrentVersion = sqliteTableColumnNames(db, 'bot_profiles').has('current_version');
    const hasProfileVersions = hasSqliteTable(db, 'bot_profile_versions');
    const canonicalLink = db
      .prepare(
        `SELECT l.session_id AS sessionId, l.profile_version AS profileVersion, s.permission_mode AS permissionMode
         FROM bot_session_links l
         JOIN bot_profiles p ON p.id = l.bot_id AND p.canonical_session_id = l.session_id
         JOIN sessions s ON s.id = l.session_id
         ${hasProfileVersions ? 'JOIN bot_profile_versions v ON v.bot_id = l.bot_id AND v.version = l.profile_version' : ''}
         WHERE l.bot_id = ? AND l.role = 'canonical' AND l.archived_at IS NULL
           AND p.status = 'active' AND s.source = 'bot' AND s.status = 'active'
           ${hasCurrentVersion ? 'AND p.current_version = l.profile_version' : ''}`,
      )
      .get(botId) as { sessionId: string; profileVersion: number; permissionMode: string } | undefined;
    if (
      !canonicalLink
      || canonicalLink.sessionId !== currentCanonicalSessionId
      || !isSharedPermissionMode(canonicalLink.permissionMode)
    ) {
      return {
        restored: false,
        canonicalSessionId: canonicalLink?.sessionId ?? null,
        restoredMessageCount: 0,
      };
    }
    const archivedHistory = db.prepare(
      `SELECT l.archived_at AS archivedAt FROM bot_session_links l JOIN sessions s ON s.id = l.session_id
       WHERE l.bot_id = ? AND l.session_id = ? AND l.role = 'history'
         AND s.source = 'bot' AND s.status = 'archived'`,
    );
    const targetLink = archivedHistory.get(botId, targetCanonicalSessionId) as { archivedAt: number | null } | undefined;
    if (
      !targetLink
      || transientSessionIds.some(id => id !== currentCanonicalSessionId && !archivedHistory.get(botId, id))
    ) {
      return {
        restored: false,
        canonicalSessionId: currentCanonicalSessionId,
        restoredMessageCount: 0,
      };
    }
    const rotatedEvent = db
      .prepare(
        `SELECT id FROM bot_lifecycle_events
         WHERE bot_id = ? AND session_id = ? AND event_type = 'canonical-rotated'
         LIMIT 1`,
      )
      .get(botId, currentCanonicalSessionId) as { id: string } | undefined;
    if (!rotatedEvent) {
      return {
        restored: false,
        canonicalSessionId: currentCanonicalSessionId,
        restoredMessageCount: 0,
      };
    }

    const effectiveProfileVersion = canonicalLink.profileVersion;
    const sessionCols = sqliteTableColumnNames(db, 'sessions');
    const hasLastActivity = sessionCols.has('last_activity_at');
    const hasClearedAt = sessionCols.has('cleared_at');
    const hasArchivedAt = sessionCols.has('archived_at');
    const hasUserSendAt = sessionCols.has('user_send_at');
    const hasLastTurnEndedAt = sessionCols.has('last_turn_ended_at');
    const hasPinnedAt = sessionCols.has('pinned_at');
    const hasSummary = sessionCols.has('summary');
    const maxNumber = (a: number | null, b: unknown): number | null => {
      if (typeof b !== 'number' || !Number.isFinite(b)) return a;
      return a === null || b > a ? b : a;
    };
    const timestampCols = [
      'status',
      ...(hasArchivedAt ? ['archived_at AS archivedAt'] : []),
      ...(hasLastActivity ? ['last_activity_at AS lastActivityAt'] : []),
      ...(hasClearedAt ? ['cleared_at AS clearedAt'] : []),
      ...(hasUserSendAt ? ['user_send_at AS userSendAt'] : []),
      ...(hasLastTurnEndedAt ? ['last_turn_ended_at AS lastTurnEndedAt'] : []),
    ];
    const hasMessages = hasSqliteTable(db, 'messages');
    const hasStoredMessagesForSession = (sessionId: string): boolean =>
      hasMessages
      && Boolean(
        db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1').get(sessionId),
      );
    let maxLastActivityAt: number | null = null;
    let maxClearedAt: number | null = null;
    let maxUserSendAt: number | null = null;
    let maxLastTurnEndedAt: number | null = null;
    const targetTimestamps = db
      .prepare(`SELECT ${timestampCols.join(', ')} FROM sessions WHERE id = ?`)
      .get(targetCanonicalSessionId) as Record<string, unknown> | undefined;
    if (targetTimestamps) {
      const targetArchivedBoundary = resolveArchivedBoundary(
        targetTimestamps.archivedAt,
        targetLink.archivedAt,
      );
      maxLastActivityAt = maxNumber(maxLastActivityAt, targetTimestamps.lastActivityAt);
      maxClearedAt = maxNumber(
        maxClearedAt,
        resolveEffectiveClearedAt(
          targetTimestamps.status,
          targetTimestamps.clearedAt,
          targetArchivedBoundary,
          hasStoredMessagesForSession(targetCanonicalSessionId),
        ),
      );
      maxUserSendAt = maxNumber(maxUserSendAt, targetTimestamps.userSendAt);
      maxLastTurnEndedAt = maxNumber(maxLastTurnEndedAt, targetTimestamps.lastTurnEndedAt);
    }

    copyRotatedSessionPreferences(db, currentCanonicalSessionId, targetCanonicalSessionId);

    const hasMcpAppViewStates = hasSqliteTable(db, 'mcp_app_view_states');
    const hasSubagentRuns = hasSqliteTable(db, 'subagent_runs');
    const hasMessageEmbeddings = hasSqliteTable(db, 'message_embeddings');
    const hasSchedules = hasSqliteTable(db, 'schedules');
    const hasScheduleSkipLog =
      hasSchedules && sqliteTableColumnNames(db, 'schedules').has('skip_log_session_id');
    const hasImBindings = hasSqliteTable(db, 'im_bindings');
    const hasBotDelegations = hasSqliteTable(db, 'bot_delegations');

    let restoredMessageCount = 0;
    const retargetedScheduleIdSet = new Set<string>();
    const replyOriginMoves: Array<{
      scheduleId: string; previousSessionId: string; digest: string; messageId: string | null; inputDigest: string | null;
    }> = [];
    let retargetedImBindings = 0;
    let retargetedDelegations = 0;

    for (const transientId of transientSessionIds) {
      const transientTimestamps = db
        .prepare(`SELECT ${timestampCols.join(', ')} FROM sessions WHERE id = ?`)
        .get(transientId) as Record<string, unknown> | undefined;
      if (transientTimestamps) {
        const transientLink = db
          .prepare('SELECT archived_at AS archivedAt FROM bot_session_links WHERE bot_id = ? AND session_id = ?')
          .get(botId, transientId) as { archivedAt: number | null } | undefined;
        const transientArchivedBoundary = resolveArchivedBoundary(
          transientTimestamps.archivedAt,
          transientLink?.archivedAt ?? null,
        );
        maxLastActivityAt = maxNumber(maxLastActivityAt, transientTimestamps.lastActivityAt);
        maxClearedAt = maxNumber(
          maxClearedAt,
          resolveEffectiveClearedAt(
            transientTimestamps.status,
            transientTimestamps.clearedAt,
            transientArchivedBoundary,
            hasStoredMessagesForSession(transientId),
          ),
        );
        maxUserSendAt = maxNumber(maxUserSendAt, transientTimestamps.userSendAt);
        maxLastTurnEndedAt = maxNumber(maxLastTurnEndedAt, transientTimestamps.lastTurnEndedAt);
      }
      const scheduleRows = hasSchedules ? db.prepare(
        "SELECT id FROM schedules WHERE target_session_id = ? AND status IN ('active', 'paused')",
      ).all(transientId) as Array<{ id: string }> : [];
      if (scheduleRows.length && scheduleOrigins.size && db.prepare(
        `SELECT 1 FROM bot_session_links WHERE bot_id = ? AND session_id = ? AND role IN ('canonical', 'history')`,
      ).get(botId, transientId)) {
        for (const { id } of scheduleRows) {
          const origin = scheduleOrigins.get(id);
          if (!origin || origin.previousSessionId !== transientId) continue;
          const input = origin.clientId !== null && hasMessages
            ? db.prepare(`SELECT id, agent_meta AS meta FROM messages WHERE session_id = ? AND client_id = ?
                           AND role = 'user' AND rewind_at IS NULL`).get(transientId, origin.clientId) as
                { id: string; meta: string | null } | undefined
            : undefined;
          if (origin.clientId !== null && !input?.meta) continue;
          replyOriginMoves.push({
            scheduleId: id, previousSessionId: transientId, digest: origin.digest, messageId: input?.id ?? null,
            inputDigest: input?.meta ? createHash('sha256').update(input.meta).digest('hex') : null,
          });
        }
      }
      if (hasMessages) {
        const collisions = db
          .prepare(
            `SELECT m.id, m.client_id AS clientId FROM messages m
             WHERE m.session_id = ? AND m.role != 'context_rebuild'
               AND EXISTS (
                 SELECT 1 FROM messages existing
                 WHERE existing.session_id = ? AND existing.client_id = m.client_id
               )`,
          )
          .all(transientId, targetCanonicalSessionId) as Array<{ id: string; clientId: string }>;
        for (const row of collisions) {
          db.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run(
            `restored:${transientId}:${row.id}:${row.clientId}`,
            row.id,
          );
        }
        restoredMessageCount += db
          .prepare(
            "UPDATE messages SET session_id = ? WHERE session_id = ? AND role != 'context_rebuild'",
          )
          .run(targetCanonicalSessionId, transientId).changes;
        db.prepare("DELETE FROM messages WHERE session_id = ? AND role = 'context_rebuild'").run(
          transientId,
        );
        if (hasMcpAppViewStates) {
          db.prepare('UPDATE mcp_app_view_states SET session_id = ? WHERE session_id = ?').run(
            targetCanonicalSessionId,
            transientId,
          );
        }
        if (hasSubagentRuns) {
          db.prepare('UPDATE subagent_runs SET session_id = ? WHERE session_id = ?').run(
            targetCanonicalSessionId,
            transientId,
          );
        }
        if (hasMessageEmbeddings) {
          db.prepare('UPDATE message_embeddings SET session_id = ? WHERE session_id = ?').run(
            targetCanonicalSessionId,
            transientId,
          );
        }
      }
      if (hasSchedules) {
        for (const row of scheduleRows) retargetedScheduleIdSet.add(row.id);
        if (scheduleRows.length > 0) {
          db.prepare(
            "UPDATE schedules SET target_session_id = ?, updated_at = ? WHERE target_session_id = ? AND status IN ('active', 'paused')",
          ).run(targetCanonicalSessionId, now, transientId);
        }
        if (hasScheduleSkipLog) {
          db.prepare(
            "UPDATE schedules SET skip_log_session_id = ?, updated_at = ? WHERE skip_log_session_id = ? AND status IN ('active', 'paused')",
          ).run(targetCanonicalSessionId, now, transientId);
        }
      }
      if (hasImBindings) {
        retargetedImBindings += db
          .prepare('UPDATE im_bindings SET target_session_id = ? WHERE target_session_id = ?')
          .run(targetCanonicalSessionId, transientId).changes;
      }
      if (hasBotDelegations) {
        retargetedDelegations += db
          .prepare(
            "UPDATE bot_delegations SET parent_session_id = ? WHERE parent_session_id = ? AND status IN ('queued', 'running', 'waiting')",
          )
          .run(targetCanonicalSessionId, transientId).changes;
      }
      retargetedDelegations += retargetRotatedCreatedBySessions(
        db,
        botId,
        transientId,
        targetCanonicalSessionId,
        now,
      );
      db.prepare('DELETE FROM bot_session_links WHERE bot_id = ? AND session_id = ?').run(
        botId,
        transientId,
      );
      const transientDeleteCols = [
        "status = 'deleted'",
        ...(hasPinnedAt ? ['pinned_at = NULL'] : []),
        ...(hasSummary ? ['summary = NULL'] : []),
        'updated_at = ?',
      ];
      db.prepare(`UPDATE sessions SET ${transientDeleteCols.join(', ')} WHERE id = ?`).run(
        now,
        transientId,
      );
    }

    if (hasMessages && maxClearedAt !== null) {
      db.prepare(
        "DELETE FROM messages WHERE session_id = ? AND role = 'context_rebuild' AND created_at <= ?",
      ).run(targetCanonicalSessionId, maxClearedAt);
    }

    const hasVisiblePostClearMessage =
      hasMessages
      && Boolean(
        maxClearedAt === null
          ? db
              .prepare(
                "SELECT 1 FROM messages WHERE session_id = ? AND rewind_at IS NULL AND role != 'context_rebuild' LIMIT 1",
              )
              .get(targetCanonicalSessionId)
          : db
              .prepare(
                "SELECT 1 FROM messages WHERE session_id = ? AND rewind_at IS NULL AND role != 'context_rebuild' AND created_at > ? LIMIT 1",
              )
              .get(targetCanonicalSessionId, maxClearedAt),
      );
    const clearBoundaryChanged = Boolean(
      handoffMarker
      && handoffMarker.expectedClearedAt !== undefined
      && (maxClearedAt ?? null) !== handoffMarker.expectedClearedAt,
    );
    const canInsertHandoffMarker = Boolean(
      handoffMarker
      && hasMessages
      && !clearBoundaryChanged
      && (maxClearedAt === null || hasVisiblePostClearMessage),
    );
    let markerCreatedAt = now;
    if (canInsertHandoffMarker) {
      const lastTargetMessage = db
        .prepare(
          "SELECT MAX(created_at) AS lastCreatedAt FROM messages WHERE session_id = ? AND rewind_at IS NULL AND role != 'context_rebuild'",
        )
        .get(targetCanonicalSessionId) as { lastCreatedAt: number | null } | undefined;
      markerCreatedAt = Math.max(
        now,
        maxClearedAt !== null ? maxClearedAt + 1 : now,
        typeof lastTargetMessage?.lastCreatedAt === 'number' ? lastTargetMessage.lastCreatedAt + 1 : now,
      );
    }
    const effectiveUpdatedAt = Math.max(
      now,
      maxClearedAt ?? -1,
      canInsertHandoffMarker ? markerCreatedAt : -1,
    );

    db.prepare(
      `UPDATE bot_session_links SET role = 'canonical', archived_at = NULL, profile_version = ?
       WHERE bot_id = ? AND session_id = ?`,
    ).run(effectiveProfileVersion, botId, targetCanonicalSessionId);
    db.prepare('UPDATE bot_profiles SET canonical_session_id = ?, updated_at = ? WHERE id = ?').run(
      targetCanonicalSessionId,
      effectiveUpdatedAt,
      botId,
    );
    const restoreSessionColumns = [
      "status = 'active'",
      'sdk_session_id = NULL',
      'context_tokens = 0',
      ...(sessionCols.has('archived_at') ? ['archived_at = NULL'] : []),
      ...(sessionCols.has('list_preview') ? ['list_preview = NULL'] : []),
      ...(sessionCols.has('list_preview_role') ? ['list_preview_role = NULL'] : []),
      ...(sessionCols.has('list_message_count') ? ['list_message_count = NULL'] : []),
      ...(sessionCols.has('codex_history_has_product_prompt') ? ['codex_history_has_product_prompt = NULL'] : []),
      ...(sessionCols.has('codex_plan_json') ? ['codex_plan_json = NULL'] : []),
      ...(sessionCols.has('active_turn_started_at') ? ['active_turn_started_at = NULL'] : []),
      ...(sessionCols.has('active_turn_pid') ? ['active_turn_pid = NULL'] : []),
      ...(hasSummary && maxClearedAt !== null ? ['summary = NULL'] : []),
      ...(hasClearedAt ? ['cleared_at = ?'] : []),
      ...(hasLastActivity && maxLastActivityAt !== null ? ['last_activity_at = ?'] : []),
      ...(hasUserSendAt && maxUserSendAt !== null ? ['user_send_at = ?'] : []),
      ...(hasLastTurnEndedAt && maxLastTurnEndedAt !== null ? ['last_turn_ended_at = ?'] : []),
      'updated_at = ?',
    ];
    const restoreSessionParams = [
      ...(hasClearedAt ? [maxClearedAt] : []),
      ...(hasLastActivity && maxLastActivityAt !== null ? [maxLastActivityAt] : []),
      ...(hasUserSendAt && maxUserSendAt !== null ? [maxUserSendAt] : []),
      ...(hasLastTurnEndedAt && maxLastTurnEndedAt !== null ? [maxLastTurnEndedAt] : []),
      effectiveUpdatedAt,
      targetCanonicalSessionId,
    ];
    db.prepare(`UPDATE sessions SET ${restoreSessionColumns.join(', ')} WHERE id = ?`).run(
      ...restoreSessionParams,
    );

    if (canInsertHandoffMarker && handoffMarker) {
      db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
      ).run(
        handoffMarker.id,
        handoffMarker.clientId,
        targetCanonicalSessionId,
        handoffMarker.content,
        markerCreatedAt,
        markerCreatedAt,
      );
    }

    const restoredPatch = buildRestoredSessionPatch(db, targetCanonicalSessionId, sessionCols, {
      clearedAt: maxClearedAt,
      clearPreview: maxClearedAt !== null,
    });
    const runtimeInputCols = [
      ...(sessionCols.has('scheduled_model_baseline') ? ['scheduled_model_baseline AS scheduledModelBaseline'] : []),
      ...(sessionCols.has('pending_model_choice') ? ['pending_model_choice AS pendingModelChoice'] : []),
    ];
    const restoredRuntimeInputs = runtimeInputCols.length > 0
      ? (db
          .prepare(`SELECT ${runtimeInputCols.join(', ')} FROM sessions WHERE id = ?`)
          .get(targetCanonicalSessionId) as {
            scheduledModelBaseline?: string | null;
            pendingModelChoice?: string | null;
          } | undefined)
      : undefined;

    const retargetedScheduleIds = [...retargetedScheduleIdSet];
    db.prepare(
      `INSERT INTO bot_lifecycle_events
      (id, bot_id, session_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      `${botId}:canonical-rotation-reverted:${targetCanonicalSessionId}:${effectiveUpdatedAt}`,
      botId,
      targetCanonicalSessionId,
      'canonical-rotation-reverted',
      JSON.stringify({
        restoredFromSessionIds: transientSessionIds,
        ...(replyOriginMoves.length ? { replyOriginMoves } : {}),
        restoredMessageCount,
        retargetedScheduleCount: retargetedScheduleIds.length,
        retargetedImBindings,
        retargetedDelegations,
        profileVersion: effectiveProfileVersion,
        clearedAt: maxClearedAt,
        hasHandoffMarker: canInsertHandoffMarker,
      }),
      effectiveUpdatedAt,
    );

    return {
      restored: true,
      canonicalSessionId: targetCanonicalSessionId,
      restoredMessageCount,
      updatedAt: effectiveUpdatedAt,
      clearedAt: maxClearedAt,
      restoredPatch,
      ...(restoredRuntimeInputs ? { restoredRuntimeInputs } : {}),
      ...(retargetedScheduleIds.length > 0 ? { retargetedScheduleIds } : {}),
      ...(retargetedImBindings > 0 ? { retargetedImBindings } : {}),
      ...(retargetedDelegations > 0 ? { retargetedDelegations } : {}),
    };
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
  const restoreArchived = p.restoreArchived !== false;
  return db.transaction(() => {
    const bot = db.prepare(`SELECT canonical_session_id AS canonicalSessionId,
      current_version AS currentVersion, status FROM bot_profiles WHERE id = ?`).get(botId) as {
      canonicalSessionId: string | null; currentVersion: number; status: string;
    } | undefined;
    if (!bot) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });

    const links = db.prepare(`SELECT id, session_id AS sessionId, profile_version AS profileVersion,
      archived_at AS archivedAt FROM bot_session_links WHERE bot_id = ? AND role = 'canonical'`).all(botId) as Array<{
      id: string;
      sessionId: string;
      profileVersion: number;
      archivedAt: number | null;
    }>;
    if (links.length > 1) {
      throw Object.assign(new Error('Bot 存在多个 canonical link，拒绝自动选择'), {
        code: 'PRECONDITION_FAILED',
      });
    }

    let sessionColumns: Set<string> | undefined;
    type CanonicalSessionState = {
      status: string;
      source: string;
      orcaRole: string | null;
      orcaRemoteLead: string | null;
      sideChatClosePending: number;
    };
    const readSessionState = (sessionId: string): CanonicalSessionState | undefined => {
      sessionColumns ??= sqliteTableColumnNames(db, 'sessions');
      return db.prepare(`SELECT status, source,
        ${sessionColumns.has('orca_role') ? 'orca_role' : 'NULL'} AS orcaRole,
        ${sessionColumns.has('orca_remote_lead') ? 'orca_remote_lead' : 'NULL'} AS orcaRemoteLead,
        ${sessionColumns.has('side_chat_close_pending') ? 'side_chat_close_pending' : '0'} AS sideChatClosePending
        FROM sessions WHERE id = ?`).get(sessionId) as CanonicalSessionState | undefined;
    };
    const restoreArchivedCanonical = (
      sessionId: string,
      linkArchivedAt: number | null,
      session: CanonicalSessionState | undefined,
    ) => {
      if (!restoreArchived || !session || bot.status !== 'active' || linkArchivedAt !== null
        || session.status !== 'archived' || session.source !== 'bot'
        || session.orcaRole === 'worker' || session.orcaRemoteLead || session.sideChatClosePending) return;
      sessionColumns ??= sqliteTableColumnNames(db, 'sessions');
      const guards = [
        "status = 'archived'",
        "source = 'bot'",
        ...(sessionColumns.has('orca_role') ? ["orca_role IS NOT 'worker'"] : []),
        ...(sessionColumns.has('orca_remote_lead') ? ['orca_remote_lead IS NULL'] : []),
        ...(sessionColumns.has('side_chat_close_pending') ? ['side_chat_close_pending = 0'] : []),
      ];
      const assignments = [
        "status = 'active'",
        ...(sessionColumns.has('archived_at') ? ['archived_at = NULL'] : []),
        ...(sessionColumns.has('snoozed_until') ? ['snoozed_until = NULL'] : []),
        ...(sessionColumns.has('snoozed_at') ? ['snoozed_at = NULL'] : []),
        'updated_at = ?',
      ];
      const restored = db.prepare(
        `UPDATE sessions SET ${assignments.join(', ')} WHERE id = ? AND ${guards.join(' AND ')}`,
      ).run(now, sessionId);
      if (!restored.changes) return;
      db.prepare(`INSERT INTO bot_lifecycle_events
        (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, 'canonical-restored-from-archive', ?, ?)`).run(
          `${botId}:canonical-restored-from-archive:${sessionId}:${now}`,
          botId,
          sessionId,
          JSON.stringify({ linkArchivedAt }),
          now,
        );
    };

    const authoritative = links[0]?.sessionId ?? null;
    if (authoritative) {
      const session = readSessionState(authoritative);
      if (!session || session.status === 'deleted') {
        return { status: 'missing-session' as const, canonicalSessionId: null };
      }
      if (bot.canonicalSessionId === authoritative) {
        restoreArchivedCanonical(authoritative, links[0]!.archivedAt, session);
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
      restoreArchivedCanonical(authoritative, links[0]!.archivedAt, session);
      return { status: 'repaired-mirror' as const, canonicalSessionId: authoritative };
    }

    if (!bot.canonicalSessionId) {
      return { status: 'missing-pointer' as const, canonicalSessionId: null };
    }

    const legacySession = readSessionState(bot.canonicalSessionId);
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
    restoreArchivedCanonical(bot.canonicalSessionId, null, legacySession);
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
    db.prepare(`UPDATE bot_session_links
      SET archived_at = ?
      WHERE bot_id = ? AND role = ? AND route_key = ? AND archived_at IS NULL
        AND session_id IN (SELECT id FROM sessions WHERE status != 'active')`)
      .run(createdAt, botId, role, routeKey);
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

function botsCreateThreadLane(db: Database.Database, args: BotsCreateThreadLaneArgs, assertCommit?: () => void): BotGroupsCreateLaneResult & { anchorCreated?: boolean } {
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
    if (args.caller && !assertCommit) {
      throw Object.assign(new Error('Private conversation writer is unavailable'), { code: 'PERMISSION_DENIED' });
    }
    if (args.caller) assertCommit?.();
    const authority = args.caller
      ? db.prepare(botDmThreadAuthoritySql).get(args.caller.sessionId) as BotDmThreadAuthority | undefined
      : undefined;
    if (args.caller && (!authority || authority.botId !== botId || authority.rootSessionId !== rootSessionId ||
        authority.clearedAt !== args.caller.clearedAt)) {
      throw Object.assign(new Error('Private conversation authority changed'), { code: 'PERMISSION_DENIED' });
    }
    const profile = db.prepare('SELECT status, current_version AS version FROM bot_profiles WHERE id = ?')
      .get(botId) as { status: string; version: number } | undefined;
    if (!profile || profile.status !== 'active') {
      throw Object.assign(new Error('伙伴当前不可用'), { code: 'BOT_UNAVAILABLE' });
    }
    let anchorCreated = false;
    if (args.anchor) {
      if (!authority) throw new Error('Private topic anchor requires caller authority');
      const content = JSON.stringify(args.anchor.summary);
      const saved = db.prepare('SELECT role, content FROM messages WHERE session_id = ? AND client_id = ?')
        .get(rootSessionId, rootClientId) as { role: string; content: string } | undefined;
      if (saved && (saved.role !== 'assistant' || saved.content !== content)) {
        throw Object.assign(new Error('Idempotency key already used for a different summary'), { code: 'IDEMPOTENCY_CONFLICT' });
      }
      if (!saved) {
        const knownTopic = db.prepare(`SELECT 1 FROM bot_session_links WHERE bot_id = ? AND route_key = ?
          AND role = 'thread' LIMIT 1`).get(botId, routeKey);
        if (knownTopic) throw Object.assign(new Error('原消息已不在私聊里'), { code: 'ROOT_UNAVAILABLE' });
        const anchor = messageInsert(db, { sessionId: rootSessionId, id: args.anchor.id, clientId: rootClientId,
          role: 'assistant', content, createdAt, agentMeta: JSON.stringify({ turnCompleted: true }) });
        anchorCreated = anchor.changes === 1;
      }
    }
    const root = db.prepare(`SELECT 1 FROM messages m
      INNER JOIN bot_session_links l ON l.session_id = m.session_id
      INNER JOIN sessions s ON s.id = m.session_id
      WHERE m.session_id = ? AND m.client_id = ? AND ${botDmThreadAnchorVisibleSql('m')}
        AND l.bot_id = ? AND l.role = 'canonical' AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active'
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
        AND (? = 0 OR s.remote_host_id IS NULL)
      LIMIT 1`).get(rootSessionId, rootClientId, botId, Number(!!authority));
    if (!root) throw Object.assign(new Error('原消息已不在私聊里'), { code: 'ROOT_UNAVAILABLE' });
    const existing = db.prepare(`SELECT l.session_id AS sessionId FROM bot_session_links l
      INNER JOIN sessions s ON s.id = l.session_id
      WHERE l.bot_id = ? AND l.role = 'thread' AND l.route_key = ? AND l.archived_at IS NULL
        AND s.source = 'bot' AND s.status = 'active' AND (? = 0 OR s.remote_host_id IS NULL)
      LIMIT 1`).get(botId, routeKey, Number(!!authority)) as { sessionId: string } | undefined;
    if (existing) return { sessionId: existing.sessionId, created: false };
    insertBotSession(db, s);
    db.prepare(`INSERT INTO bot_session_links
      (id, bot_id, session_id, profile_version, role, route_key, created_at, archived_at)
      VALUES (?, ?, ?, ?, 'thread', ?, ?, NULL)`)
      .run(`${botId}:${sessionId}`, botId, sessionId, profile.version, routeKey, createdAt);
    const permission = botsReconcileLanePermission(db, { sessionId });
    if (args.caller) assertCommit?.();
    return { sessionId, created: true, ...(anchorCreated ? { anchorCreated } : {}),
      ...(permission.canonicalSessionId ? { permissionRepairCanonicalSessionId: permission.canonicalSessionId } : {}) };
  }).immediate();
}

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
  assertCommit?: () => void,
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
  const preserveProjectSessions = p.preserveProjectSessions === true;
  const oldProjectDir = typeof p.oldProjectDir === 'string' && p.oldProjectDir.trim() ? p.oldProjectDir : undefined;
  const retainedProjectDir = typeof p.retainedProjectDir === 'string' && p.retainedProjectDir.trim() ? p.retainedProjectDir : undefined;
  const status: 'archived' | 'deleted' = keepTaskHistory ? 'archived' : 'deleted';
  const transaction = db.transaction(() => {
    assertCommit?.();
    const profile = db.prepare('SELECT status FROM bot_profiles WHERE id = ?').get(botId) as
      { status: string }
      | undefined;
    if (!profile) throw Object.assign(new Error('Bot 不存在'), { code: 'NOT_FOUND' });
    if (profile.status !== 'archived') throw Object.assign(
      new Error('永久删除前 Bot 必须已归档'),
      { code: 'PRECONDITION_FAILED' },
    );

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
      const hasLinkRoles = tableColumns(db, 'bot_session_links').has('role');
      if (hasLinkRoles) {
        db.prepare(`UPDATE sessions SET status = 'deleted', updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders}) AND id IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))`)
          .run(at, ...sessionIds, botId);
      }
      if (keepTaskHistory) {
        const messageColumns = tableColumns(db, 'messages');
        const canVerifyOpening = hasLinkRoles
          && ['role', 'client_id', 'agent_kind', 'agent_meta', 'content'].every(column => messageColumns.has(column));
        const lifecycleColumns = tableColumns(db, 'bot_lifecycle_events');
        const archivedCanonical = ['bot_id', 'session_id', 'event_type'].every(column => lifecycleColumns.has(column))
          ? ` OR (opening_link.role = 'history' AND EXISTS
              (SELECT 1 FROM bot_lifecycle_events opening_archive
                WHERE opening_archive.bot_id = opening_link.bot_id
                  AND opening_archive.session_id = sessions.id AND opening_archive.event_type = 'archived'))`
          : '';
        const meta = "CASE WHEN json_valid(messages.agent_meta) THEN messages.agent_meta ELSE '{}' END";
        const openingOnly = canVerifyOpening ? ` AND NOT COALESCE(
          messages.role = 'assistant' AND messages.agent_kind IS NULL
          AND json_type(${meta}, '$.botOpening.invitationId') = 'text'
          AND length(json_extract(${meta}, '$.botOpening.invitationId')) > 0
          AND messages.client_id = 'bot-opening:' || json_extract(${meta}, '$.botOpening.invitationId')
          AND messages.content = json_extract(${meta}, '$.botOpening.text')
          AND EXISTS (SELECT 1 FROM bot_session_links opening_link
            WHERE opening_link.session_id = sessions.id AND opening_link.bot_id = ?
              AND (opening_link.role = 'canonical'${archivedCanonical})
              AND opening_link.bot_id = json_extract(${meta}, '$.botOpening.botId')), 0)` : '';
        const hasInteraction = `(sessions.user_send_at IS NOT NULL OR EXISTS
          (SELECT 1 FROM messages WHERE messages.session_id = sessions.id${openingOnly}))`;
        db.prepare(`UPDATE sessions
          SET source = CASE WHEN ${hasInteraction} THEN 'desktop' ELSE sessions.source END,
              status = CASE WHEN ${hasInteraction} THEN 'archived' ELSE 'deleted' END,
              updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders})${hasLinkRoles ? ` AND id NOT IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))` : ''}`)
          .run(...(canVerifyOpening ? [botId, botId] : []), at, ...sessionIds, ...(hasLinkRoles ? [botId] : []));
      } else {
        db.prepare(`UPDATE sessions SET source = 'desktop', status = ?, updated_at = ?
          WHERE source = 'bot' AND id IN (${placeholders})${hasLinkRoles ? ` AND id NOT IN
            (SELECT session_id FROM bot_session_links WHERE bot_id = ? AND role IN ('group', 'channel'))` : ''}`)
          .run(status, at, ...sessionIds, ...(hasLinkRoles ? [botId] : []));
      }
    }
    let projectChanged: string[] = [];
    if (projectSessionIds.length > 0 && !preserveProjectSessions) {
      const placeholders = projectSessionIds.map(() => '?').join(',');
      projectChanged = (db.prepare(`SELECT id FROM sessions WHERE status != 'deleted' AND id IN (${placeholders})`)
        .all(...projectSessionIds) as Array<{ id: string }>).map((row) => row.id);
      if (projectChanged.length > 0) {
        db.prepare(`UPDATE sessions SET status = ?, updated_at = ? WHERE id IN (${projectChanged.map(() => '?').join(',')})`)
          .run(status, at, ...projectChanged);
      }
    }
    const oldNormalized = normalizeWorkingDirForStorage(oldProjectDir);
    const retainedNormalized = normalizeWorkingDirForStorage(retainedProjectDir);
    const canonicalOldNormalized = (() => {
      if (!oldProjectDir) return null;
      try {
        const home = path.dirname(oldProjectDir);
        const botsDir = path.dirname(home);
        const ownerRoot = path.dirname(botsDir);
        const homeStat = fs.lstatSync(home, { bigint: true, throwIfNoEntry: false });
        const botsStat = fs.lstatSync(botsDir, { bigint: true, throwIfNoEntry: false });
        if (homeStat?.isSymbolicLink() || botsStat?.isSymbolicLink()) return null;
        const realOwnerRoot = fs.realpathSync(ownerRoot);
        return normalizeWorkingDirForStorage(
          path.join(realOwnerRoot, path.basename(botsDir), path.basename(home), path.basename(oldProjectDir)),
        );
      } catch {
        return null;
      }
    })();
    const oldPrefixes = [oldNormalized, canonicalOldNormalized].filter(
      (dir, index, arr): dir is string =>
        Boolean(dir) &&
        (!retainedNormalized || !workingDirEquals(dir, retainedNormalized)) &&
        arr.findIndex((other) => other && workingDirEquals(other, dir)) === index,
    ).sort((a, b) => b.length - a.length);
    if (oldPrefixes.length > 0 && retainedNormalized) {
      const sessionCols = tableColumns(db, 'sessions');
      const hasProjectDir = sessionCols.has('project_dir');
      const hasWorktreePath = sessionCols.has('worktree_path');
      const hasRemoteHostId = sessionCols.has('remote_host_id');
      const rewriteDir = (value: string | null | undefined): string | null => {
        const normalized = normalizeWorkingDirForStorage(value);
        if (normalized === null) return null;
        for (const prefix of oldPrefixes) {
          if (workingDirEquals(normalized, prefix)) return retainedNormalized;
          if (normalized[prefix.length] === '/'
            && workingDirEquals(normalized.slice(0, prefix.length), prefix)) {
            return `${retainedNormalized}${normalized.slice(prefix.length)}`;
          }
        }
        return null;
      };
      const rewriteWorktreePath = (value: string | null | undefined): string | null => {
        const next = rewriteDir(value);
        if (next === null || !value) return next;
        const usesWindowsBackslash =
          (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) && value.includes('\\');
        return usesWindowsBackslash ? next.replace(/\//g, '\\') : next;
      };
      const remoteFilter = hasRemoteHostId ? " AND (remote_host_id IS NULL OR remote_host_id = '')" : '';
      const relocatedIds = [...allSessionIds, ...projectSessionIds];
      const relocatedIdSet = new Set(relocatedIds);
      if (relocatedIds.length > 0) {
        const placeholders = relocatedIds.map(() => '?').join(',');
        const selectedCols = [
          'id',
          'working_dir',
          ...(hasProjectDir ? ['project_dir'] : []),
          ...(hasWorktreePath ? ['worktree_path'] : []),
        ].join(', ');
        const rows = db.prepare(
          `SELECT ${selectedCols} FROM sessions WHERE id IN (${placeholders})${remoteFilter}`,
        ).all(...relocatedIds) as Array<{
          id: string;
          working_dir: string | null;
          project_dir?: string | null;
          worktree_path?: string | null;
        }>;
        for (const row of rows) {
          const nextWorkingDir = rewriteDir(row.working_dir);
          const nextProjectDir = hasProjectDir ? rewriteDir(row.project_dir) : null;
          const nextWorktreePath = hasWorktreePath ? rewriteWorktreePath(row.worktree_path) : null;
          const setClauses: string[] = [];
          const params: unknown[] = [];
          if (nextWorkingDir !== null) {
            setClauses.push('working_dir = ?');
            params.push(nextWorkingDir);
          }
          if (nextProjectDir !== null) {
            setClauses.push('project_dir = ?');
            params.push(nextProjectDir);
          }
          if (nextWorktreePath !== null) {
            setClauses.push('worktree_path = ?');
            params.push(nextWorktreePath);
          }
          if (setClauses.length > 0) {
            setClauses.push('updated_at = ?');
            params.push(at, row.id);
            db.prepare(`UPDATE sessions SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
          }
        }
      }
      if (hasWorktreePath) {
        const worktreeRows = db.prepare(
          `SELECT id, worktree_path FROM sessions WHERE status != 'deleted' AND worktree_path IS NOT NULL${remoteFilter}`,
        ).all() as Array<{ id: string; worktree_path: string }>;
        for (const row of worktreeRows) {
          if (relocatedIdSet.has(row.id)) continue;
          const nextWorktreePath = rewriteWorktreePath(row.worktree_path);
          if (nextWorktreePath !== null) {
            db.prepare('UPDATE sessions SET worktree_path = ?, updated_at = ? WHERE id = ?')
              .run(nextWorktreePath, at, row.id);
          }
        }
      }
    }

    deleteDeletedSessionViewStates(db, [...allSessionIds, ...projectChanged]);

    const hasMediaRefs = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_refs'",
    ).get());
    if (hasMediaRefs) {
      db.prepare("DELETE FROM media_refs WHERE ref_kind = 'bot-avatar' AND ref_id = ?")
        .run(botId);
    }
    const removeProfile = db.prepare("DELETE FROM bot_profiles WHERE id = ? AND status = 'archived'");
    assertCommit?.();
    const deleted = removeProfile.run(botId);
    if (deleted.changes !== 1) throw Object.assign(
      new Error('Bot 生命周期已被另一处操作更新'),
      { code: 'PRECONDITION_FAILED' },
    );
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
  });
  return assertCommit ? transaction.immediate() : transaction();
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

  if (kind === 'carryForward') {
    const fromVersion = expectString(payload.fromVersion, 'fromVersion');
    const toVersion = expectString(payload.toVersion, 'toVersion');
    const rawFilePaths = expectArray(payload.rawFilePaths, 'rawFilePaths')
      .map((value, index) => expectString(value, `rawFilePaths.${index}`));
    carryForwardSkillUsageSources(db, fromVersion, toVersion, rawFilePaths);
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

function sessionAgentSwitchFallback(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'session.agentSwitchFallback args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const boundaryClientId = expectString(payload.boundaryClientId, 'boundaryClientId');
  const boundaryContent = expectString(payload.boundaryContent, 'boundaryContent');
  const updatedAt = expectNumber(payload.updatedAt, 'updatedAt');
  const transaction = db.transaction(() => {
    const sessionResult = db.prepare(
      'UPDATE sessions SET sdk_session_id = NULL, context_tokens = 0, updated_at = ? WHERE id = ?',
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

function sessionAgentSwitchWithBoundary(db: Database.Database, args: unknown, assertCommit?: () => void): void {
  const payload = asRecord(args, 'session.agentSwitchWithBoundary args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const row = asRecord(payload.row, 'row');
  const rowSql = expectString(row.sql, 'row.sql');
  if (!Array.isArray(row.params)) throw Object.assign(new Error('row.params must be an array'), { code: 'INVALID_PARAMS' });
  const rowParams = row.params as unknown[];
  if (!/^update "sessions" set /.test(rowSql) || !rowSql.endsWith(' where "sessions"."id" = ?') || rowParams[rowParams.length - 1] !== sessionId) {
    throw Object.assign(new Error('Agent switch row must update only its own session'), { code: 'INVALID_PARAMS' });
  }
  const boundary = asRecord(payload.boundary, 'boundary');
  const boundaryId = expectString(boundary.id, 'boundary.id');
  const boundaryClientId = expectString(boundary.clientId, 'boundary.clientId');
  const boundaryContent = expectString(boundary.content, 'boundary.content');
  const boundaryCreatedAt = expectNumber(boundary.createdAt, 'boundary.createdAt');
  const transaction = db.transaction(() => {
    assertCommit?.();
    if (db.prepare(rowSql).run(...rowParams).changes !== 1) {
      throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
    }
    db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, 'agent_switch', ?, NULL, NULL, NULL, ?)",
    ).run(boundaryId, boundaryClientId, sessionId, boundaryContent, boundaryCreatedAt);
    db.prepare('UPDATE sessions SET list_message_count = list_message_count + 1 WHERE id = ?').run(sessionId);
    assertCommit?.();
  });
  return assertCommit ? transaction.immediate() : transaction();
}

function contextRebuild(db: Database.Database, args: unknown, assertCommit?: () => void): { updatedAt: number; reused?: true } | undefined {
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
    assertCommit?.();
    let timestamp = markerCreatedAt;
    if (payload.manualAcp !== undefined) {
      const condition = asRecord(payload.manualAcp, 'manualAcp');
      const outcome = applyManualAcpRebuild(db, sessionId, condition.sdkSessionId, expectedClearedAt, Math.max(markerCreatedAt, updatedAt));
      if (outcome.reused) return outcome;
      timestamp = outcome.updatedAt;
    } else if (payload.restoredModelRoute !== undefined) {
      timestamp = applyRestoredModelRoute(db, sessionId, asRecord(payload.restoredModelRoute, 'restoredModelRoute'),
        expectString(payload.expectedSdkSessionId, 'expectedSdkSessionId'), expectedClearedAt, Math.max(markerCreatedAt, updatedAt));
    } else {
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
    }
    db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?)",
    ).run(markerId, markerClientId, sessionId, markerContent, timestamp, timestamp);
    if (payload.manualAcp !== undefined || payload.restoredModelRoute !== undefined) {
      assertCommit?.();
      return { updatedAt: timestamp };
    }
  });
  return payload.manualAcp !== undefined || payload.restoredModelRoute !== undefined ? transaction.immediate() : transaction();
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
  const writeRow = () => {
    let changes = 0;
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
    if (payload.publication) {
      db.exec('CREATE TEMP TABLE IF NOT EXISTS cindy_pending_message_publications (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL)');
    }
    if (payload.publication === 'publish') {
      if (payload.publicationGuard !== undefined) {
        const guard = asRecord(payload.publicationGuard, 'publicationGuard');
        const nativeId = guard.sdkSessionId === null ? null : expectString(guard.sdkSessionId, 'publicationGuard.sdkSessionId');
        const matches = db.prepare(
          "SELECT 1 FROM sessions WHERE id = ? AND status NOT IN ('deleted', 'archived') AND sdk_session_id IS ? AND cleared_at IS ?",
        ).get(sessionId, nativeId, nullableNumber(guard.clearedAt));
        if (!matches) return { changes: 0 };
      }
      changes = db.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) SELECT id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ? AND client_id = ?',
      ).run(id, sessionId, clientId).changes;
      if (changes > 0) db.prepare('DELETE FROM temp.cindy_pending_message_publications WHERE id = ? AND session_id = ?').run(id, sessionId);
    } else if (payload.publication === 'rollback') {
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
      const rollback = payload.publication === 'rollback';
      if (role === 'user' || role === 'assistant') {
        db.prepare(rollback
          ? 'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = NULL WHERE id = ?'
          : 'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL, list_message_count = list_message_count + 1 WHERE id = ?',
        ).run(sessionId);
      } else {
        db.prepare(rollback
          ? 'UPDATE sessions SET list_message_count = NULL WHERE id = ?'
          : 'UPDATE sessions SET list_message_count = list_message_count + 1 WHERE id = ?',
        ).run(sessionId);
      }
    }
    return { changes };
  };
  const startsWithWrite = !payload.publication && payload.requireNoUserMessage !== true;
  return timeMessageInsert(db, content.length, startsWithWrite, writeRow);
}

function messageUpdateContent(db: Database.Database, args: unknown): { changes: number } {
  const payload = asRecord(args, 'message.updateContent args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const clientId = expectString(payload.clientId, 'clientId');
  const content = expectString(payload.content, 'content');
  const visible = payload.unlessRewound === true ? ' AND rewind_at IS NULL' : '';
  const transaction = db.transaction(() => {
    const changes = db
      .prepare('UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?' + visible)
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
      if (op === 'insert') {
        db.prepare('UPDATE sessions SET list_message_count = list_message_count + ? WHERE id = ?').run(changes, sessionId);
      } else {
        db.prepare(
          'UPDATE sessions SET list_message_count = CASE WHEN list_message_count >= ? THEN list_message_count - ? END WHERE id = ?',
        ).run(changes, changes, sessionId);
      }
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
  const onlySteerUuid = payload.onlySteerUuid === undefined
    ? undefined
    : expectString(payload.onlySteerUuid, 'onlySteerUuid');
  const transaction = db.transaction(() => {
    const changes = onlySteerUuid !== undefined
      ? db
          .prepare(
            "UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL AND json_valid(agent_meta) AND json_extract(agent_meta, '$.delivery') = 'steer' AND json_extract(agent_meta, '$.uuid') = ?",
          )
          .run(rewoundAt, sessionId, clientId, onlySteerUuid).changes
      : db
          .prepare(
            "UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL",
          )
          .run(rewoundAt, sessionId, clientId).changes;
    if (changes > 0 && discard) {
      if (onlySteerUuid !== undefined) {
        db.prepare(
          "DELETE FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at = ? AND json_valid(agent_meta) AND json_extract(agent_meta, '$.delivery') = 'steer' AND json_extract(agent_meta, '$.uuid') = ?",
        ).run(sessionId, clientId, rewoundAt, onlySteerUuid);
      } else {
        db.prepare(
          "DELETE FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at = ?",
        ).run(sessionId, clientId, rewoundAt);
      }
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

const PURGE_REWOUND_SCAN_WINDOW = 500;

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
    const scoped = payload.requestedClientId !== undefined;
    const hashTool = (tool: string) => createHash('sha256').update(tool).digest('hex');
    const proof = scoped ? planMessageDelete(db, sessionId, expectString(payload.requestedClientId, 'requestedClientId'),
      hashTool, UI_ACTION_TRIGGER_PREFIX) : null;
    if (scoped && (!proof || subagentTurnWindow || proof.target.deletedClientIds.length !== clientIds.length
      || proof.target.deletedClientIds.some((id, index) => id !== clientIds[index]))) {
      throw Object.assign(new Error('Deletion targets changed'), { code: 'PRECONDITION_FAILED' });
    }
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
    const effectiveWindow = scoped ? proof?.roundWindow ?? null : subagentTurnWindow;
    const evidence = proof?.evidence ?? planMessageDelete(db, sessionId, clientIds, hashTool, UI_ACTION_TRIGGER_PREFIX);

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
        if (proof && !proof.allowedTools.has(toolUseId)) continue;
        const linkedRows = selectLinkedSubagents.all(sessionId, toolUseId) as Array<{ id: string }>;
        for (const row of linkedRows) subagentRunIds.add(row.id);
      }
      if (effectiveWindow) {
        const parentlessRows = (
          effectiveWindow.startedAtExclusive === undefined
            ? db.prepare(
                `SELECT id
                   FROM subagent_runs
                  WHERE session_id = ?
                    AND parent_tool_use_id IS NULL
                    AND rewind_at IS NULL
                    AND deleted_at IS NULL
                    AND started_at >= ?`,
              ).all(sessionId, effectiveWindow.startedAtInclusive)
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
                effectiveWindow.startedAtInclusive,
                effectiveWindow.startedAtExclusive,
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

    db.prepare("DELETE FROM messages WHERE role = 'context_rebuild' AND session_id = ?").run(
      sessionId,
    );
    const deleteState = db.prepare('DELETE FROM mcp_app_view_states WHERE message_id = ?');
    const scrubTarget = db.prepare(
      "UPDATE messages SET role = 'message_tombstone', content = 'null', tool_use_id = NULL, agent_meta = ?, agent_kind = NULL, rewind_at = ? WHERE id = ? AND session_id = ? AND client_id = ? AND role IN ('user', 'assistant', 'tool_use', 'tool_result', 'ask_user', 'plan_review', 'thinking', 'error') AND rewind_at IS NULL",
    );
    for (const target of targets) {
      const scrubbed = scrubTarget.run(evidence?.get(target.id) ?? null, updatedAt, target.id, sessionId, target.clientId);
      deleteState.run(target.id);
      if (scrubbed.changes !== 1) {
        throw Object.assign(new Error(`Message 删除竞态: ${target.clientId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }
    }
    const sessionResult = db.prepare(
      "UPDATE sessions SET sdk_session_id = NULL, updated_at = ?, list_preview = NULL, list_preview_role = NULL, list_message_count = NULL, im_channel = CASE WHEN im_channel = '' THEN NULL ELSE im_channel END WHERE id = ?",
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
    'UPDATE sessions SET status = ?, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, last_turn_inbox_policy = CASE WHEN ? THEN NULL ELSE last_turn_inbox_policy END, updated_at = ? WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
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
      if (existing.source === 'bot' && !db.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) {
        throw Object.assign(new Error(`Bot 任务必须通过 Bot 生命周期管理: ${sessionId}`), {
          code: 'PRECONDITION_FAILED',
        });
      }
      if ((status === 'archived' && db.prepare(ACTIVE_REMOTE_WORKER_PROXY_SQL).get(sessionId))
        || db.prepare(ATTACHED_OWNED_REMOTE_WORKER_SQL).get(sessionId)) {
        throw activeRemoteWorkerArchiveError(sessionId);
      }
      if (existing.source === 'bot' && (status === 'archived' || existing.status === 'archived')) {
        db.prepare("UPDATE bot_session_links SET archived_at = COALESCE(archived_at, ?) WHERE session_id = ? AND role = 'group'").run(now, sessionId);
      }
      const nextArchivedAt = status === 'active'
        ? null
        : existing.status === 'archived'
          ? (existing.archivedAt ?? null)
          : now;
      const updated = updateSession.get(status, nextArchivedAt, status === 'active' ? 1 : 0, now, sessionId) as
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
    const now = Date.now();
    const guard = payload.projectGuard as ProjectArchiveGuard | undefined;
    if (guard && !db.prepare(PROJECT_ARCHIVE_GUARD_SQL).get(
      sessionId, guard.workingDir, guard.projectDir, guard.workspaceKind, guard.remoteHostId, 'active',
    )) throw Object.assign(new Error('Project task changed'), { code: 'PRECONDITION_FAILED' });
    if (payload.idleArchiveCutoff !== undefined && (status !== 'archived'
      || typeof payload.idleArchiveCutoff !== 'number' || !Number.isFinite(payload.idleArchiveCutoff)
      || !db.prepare(IDLE_ARCHIVE_GUARD_SQL).get(sessionId, payload.idleArchiveCutoff, now))) {
      throw Object.assign(new Error('Task is no longer idle'), { code: 'PRECONDITION_FAILED' });
    }
    if (payload.botGroupIdleCutoff !== undefined && (status !== 'archived'
      || typeof payload.botGroupIdleCutoff !== 'number' || !Number.isFinite(payload.botGroupIdleCutoff)
      || !isBotGroupIdleArchiveEligible(db, sessionId, payload.botGroupIdleCutoff))) {
      throw Object.assign(new Error('Group lane is no longer idle'), { code: 'PRECONDITION_FAILED' });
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
    if (existing.source === 'bot' && !db.prepare(TASK_LIST_BOT_LANE_SQL).get(sessionId)) throw Object.assign(new Error('Bot sessions must use Bot lifecycle: ' + sessionId), { code: 'PRECONDITION_FAILED' });
    if ((status === 'archived' && db.prepare(ACTIVE_REMOTE_WORKER_PROXY_SQL).get(sessionId))
        || db.prepare(ATTACHED_OWNED_REMOTE_WORKER_SQL).get(sessionId)) throw activeRemoteWorkerArchiveError(sessionId);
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
    const preserveUpdatedAt = payload.idleArchiveCutoff ?? payload.botGroupIdleCutoff ?? null;
    const updated = db.prepare(
      'UPDATE sessions SET status = ?, side_chat_close_pending = CASE WHEN ? THEN 1 ELSE side_chat_close_pending END, snoozed_until = NULL, snoozed_at = NULL, archived_at = ?, updated_at = CASE WHEN ? IS NOT NULL THEN updated_at ELSE ? END WHERE id = ? RETURNING id, title, working_dir AS workingDir, workspace_kind AS workspaceKind, remote_host_id AS remoteHostId, source, archived_at AS archivedAt',
    ).get(status, closeParentId === undefined ? 0 : 1, nextArchivedAt, preserveUpdatedAt, now, sessionId) as {
      id: string; title: string | null; workingDir: string | null; workspaceKind: string | null; remoteHostId: string | null; source: string | null; archivedAt: number | null;
    } | undefined;
    if (!updated) throw Object.assign(new Error('Session not found: ' + sessionId), { code: 'NOT_FOUND' });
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
  deletedSubagentTranscriptRows?: number;
  hasMore?: boolean;
  nextAfterCreatedAt?: number;
  nextAfterRowid?: number;
} {
  const payload = asRecord(args, 'toolResults.compactSession args');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  const extended =
    payload.allowActive === true
    || payload.beforeCreatedAt !== undefined
    || payload.afterCreatedAt !== undefined
    || payload.afterRowid !== undefined
    || payload.maxScanRows !== undefined
    || payload.maxCompactRows !== undefined
    || payload.minBytes !== undefined
    || payload.skipMessageScan === true
    || payload.pruneSubagentTranscripts === true
    || payload.maxDeleteTranscriptRows !== undefined;
  if (extended) {
    return runCompactSessionToolResultsExtended(
      db,
      {
        sessionId,
        now,
        allowActive: payload.allowActive === true,
        beforeCreatedAt: payload.beforeCreatedAt === undefined ? undefined : expectNumber(payload.beforeCreatedAt, 'beforeCreatedAt'),
        afterCreatedAt: payload.afterCreatedAt === undefined ? -1 : expectNumber(payload.afterCreatedAt, 'afterCreatedAt'),
        afterRowid: payload.afterRowid === undefined ? 0 : expectNumber(payload.afterRowid, 'afterRowid'),
        maxScanRows: Math.max(1, Math.min(2_000, Math.floor(payload.maxScanRows === undefined ? 500 : expectNumber(payload.maxScanRows, 'maxScanRows')))),
        maxCompactRows: Math.max(1, Math.min(500, Math.floor(payload.maxCompactRows === undefined ? 100 : expectNumber(payload.maxCompactRows, 'maxCompactRows')))),
        minBytes: payload.minBytes === undefined ? undefined : Math.max(0, Math.floor(expectNumber(payload.minBytes, 'minBytes'))),
        skipMessageScan: payload.skipMessageScan === true,
        pruneSubagentTranscripts: payload.pruneSubagentTranscripts === true,
        maxDeleteTranscriptRows: Math.max(1, Math.min(500, Math.floor(payload.maxDeleteTranscriptRows === undefined ? 200 : expectNumber(payload.maxDeleteTranscriptRows, 'maxDeleteTranscriptRows')))),
      },
      extractToolResultDiagnostics,
      compactToolCardResult,
    );
  }

  db.function('tool_result_diagnostics', { deterministic: true }, (content: unknown) => {
    const diagnostics = extractToolResultDiagnostics(content);
    return diagnostics ? JSON.stringify(diagnostics) : null;
  });

  const selectSession = db.prepare(`
    SELECT id, status
      FROM sessions
     WHERE id = ?
       AND status IN ('archived', 'deleted')
     LIMIT 1
  `);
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
    const session = selectSession.get(sessionId) as { id: string; status: string } | undefined;
    if (!session) {
      return { compactedRows: 0, originalBytes: 0 };
    }

    if (session.status === 'archived') {
      const hasCreatedAt = (
        db.prepare("PRAGMA table_info('messages')").all() as Array<{ name: string }>
      ).some((col) => col.name === 'created_at');
      const selectArchivedBatch = hasCreatedAt
        ? db.prepare(`
            SELECT rowid, created_at AS createdAt, content
              FROM messages
             WHERE session_id = ?
               AND created_at >= ?
               AND (created_at > ? OR rowid > ?)
               AND role = 'tool_result'
               AND (${uncompactedContentPredicate}) = 1
             ORDER BY created_at ASC, rowid ASC
             LIMIT 100
          `)
        : db.prepare(`
            SELECT rowid, content
              FROM messages
             WHERE session_id = ?
               AND role = 'tool_result'
               AND rowid > ?
               AND (${uncompactedContentPredicate}) = 1
             ORDER BY rowid ASC
             LIMIT 100
          `);
      const updateArchivedMessage = db.prepare('UPDATE messages SET content = ? WHERE rowid = ?');
      let compactedRows = 0;
      let originalBytes = 0;
      let afterCreatedAt = Number.MIN_SAFE_INTEGER;
      let afterRowid = 0;
      for (;;) {
        const batch = (
          hasCreatedAt
            ? selectArchivedBatch.all(session.id, afterCreatedAt, afterCreatedAt, afterRowid)
            : selectArchivedBatch.all(session.id, afterRowid)
        ) as Array<{ rowid: number; createdAt?: number; content: string }>;
        if (batch.length === 0) break;
        for (const row of batch) {
          if (hasCreatedAt && typeof row.createdAt === 'number') afterCreatedAt = row.createdAt;
          afterRowid = row.rowid;
          const rowBytes = Buffer.byteLength(row.content, 'utf8');
          const nextContent = compactStoredToolResult(
            row.content, rowBytes, now, extractToolResultDiagnostics, true, compactToolCardResult,
          );
          if (nextContent === null) continue;
          updateArchivedMessage.run(nextContent, row.rowid);
          compactedRows += 1;
          originalBytes += rowBytes;
        }
        if (batch.length < 100) break;
      }
      return { compactedRows, originalBytes };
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
  const imBotContextId = nullableString(session.imBotContextId);
  const imUserId = nullableString(session.imUserId);
  const feishuBotAppId = nullableString(session.feishuBotAppId);
  const feishuOpenId = nullableString(session.feishuOpenId);
  if (!(imBotContextId && imUserId) && !(feishuBotAppId && feishuOpenId)) {
    throw new Error('im.rotateSession requires routing markers');
  }
  const readPrevious = db.prepare('SELECT status FROM sessions WHERE id = ? LIMIT 1');
  const insertCurrent = db.prepare(
    `INSERT INTO sessions (
      id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode,
      fast_mode, status, agent_kind, provider_id, source, im_bot_context_id,
      im_user_id, feishu_bot_app_id, feishu_open_id, im_default_route, agent_device_id, created_at, updated_at, user_send_at
    ) VALUES (?, ?, 'default', ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const retirePrevious = db.prepare(
    `UPDATE sessions
     SET status = CASE WHEN status = 'deleted' THEN 'deleted' ELSE 'archived' END,
         im_bot_context_id = NULL,
         im_user_id = NULL,
         feishu_bot_app_id = NULL,
         feishu_open_id = NULL,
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
      imBotContextId,
      imUserId,
      feishuBotAppId,
      feishuOpenId,
      nullableString(session.imDefaultRoute),
      nullableString(session.agentDeviceId),
      now,
      now,
      now,
    );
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
  if (payload.requireHistoryWriter === true &&
      !hasRewindAnchor(rows, targetMessageId, targetClientId, targetCreatedAt)) {
    throw new Error('Rewind anchor changed');
  }
  if (requireLatestUser && hasNewerVisibleUser(rows, targetCreatedAt, targetMessageId)) {
    throw new Error('REWIND_TARGET_NOT_LATEST: newer visible user message exists');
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
    if (isAtOrBeforeClear(targetCreatedAt, currentClearedAt)) {
      throw Object.assign(
        new Error(`CLEAR_GENERATION_CHANGED: target is at or before /clear for ${sessionId}`),
        { code: 'PRECONDITION_FAILED' },
      );
    }
    for (const id of idsToRewind) updateMessage.run(now, id);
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
  for (const key of TREE_HOST_AGENT_META_KEYS) {
    if (!Object.hasOwn(previous, key)) continue;
    merged[key] = previous[key];
    changed = true;
  }
  return changed ? JSON.stringify(merged) : agentMeta;
}

const MESSAGE_INSERT_BATCH_SIZE = 200;

function createBatchedValuesWriter(
  db: Database.Database,
  sqlPrefix: string,
  rowPlaceholder: string,
  sqlSuffix: string,
  columnsPerRow: number,
  batchSize: number = MESSAGE_INSERT_BATCH_SIZE,
): { push: (...values: unknown[]) => void; flush: () => number } {
  const batchParams: unknown[] = [];
  let rowCount = 0;
  let totalChanges = 0;
  let fullBatchStmt: Database.Statement | null = null;
  const flush = (): number => {
    if (rowCount === 0) return totalChanges;
    if (rowCount === batchSize) {
      if (!fullBatchStmt) {
        fullBatchStmt = db.prepare(
          `${sqlPrefix}${Array.from({ length: batchSize }, () => rowPlaceholder).join(',')}${sqlSuffix}`,
        );
      }
      totalChanges += fullBatchStmt.run(...batchParams).changes;
    } else {
      const tailStmt = db.prepare(
        `${sqlPrefix}${Array.from({ length: rowCount }, () => rowPlaceholder).join(',')}${sqlSuffix}`,
      );
      totalChanges += tailStmt.run(...batchParams).changes;
    }
    batchParams.length = 0;
    rowCount = 0;
    return totalChanges;
  };
  return {
    push: (...values: unknown[]) => {
      if (values.length !== columnsPerRow) {
        throw new RangeError(`Expected ${columnsPerRow} parameters, got ${values.length}`);
      }
      for (let i = 0; i < values.length; i += 1) {
        batchParams.push(values[i]);
      }
      rowCount += 1;
      if (rowCount === batchSize) flush();
    },
    flush,
  };
}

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
  const transaction = db.transaction((): string[] => {
    const session = db.prepare('SELECT id FROM sessions WHERE id = ? LIMIT 1').get(sessionId);
    if (!session) throw Object.assign(new Error(`Session 不存在: ${sessionId}`), { code: 'NOT_FOUND' });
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

    const hiddenClientIds = (selectVisibleClientIds.all(sessionId) as { client_id: string }[])
      .map((row) => row.client_id);
    hideVisible.run(now, sessionId);
    const upsertBatch = createBatchedValuesWriter(
      db,
      `INSERT INTO messages
        (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
       VALUES `,
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ` ON CONFLICT(session_id, client_id) DO UPDATE SET
         role = excluded.role,
         content = excluded.content,
         tool_use_id = excluded.tool_use_id,
         agent_meta = excluded.agent_meta,
         agent_kind = excluded.agent_kind,
         created_at = excluded.created_at,
         rewind_at = NULL`,
      9,
    );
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
      upsertBatch.push(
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
    upsertBatch.flush();
    db.prepare(
      `UPDATE sessions
          SET cleared_at = NULL, context_tokens = ?, context_window = ?, updated_at = ?,
              list_preview = NULL, list_preview_role = NULL, list_message_count = NULL,
              im_channel = CASE WHEN im_channel = '' THEN NULL ELSE im_channel END
        WHERE id = ?`,
    ).run(contextTokens, contextWindow, now, sessionId);
    return hiddenClientIds;
  });
  const hiddenClientIds = transaction();
  return { messageCount: rows.length, hiddenClientIds };
}

export type RewindHistoryState = 'eligible' | 'session_absent' | 'clear_mismatch' | 'anchor_absent' | 'not_latest_user';

export function readRewindHistoryState(db: Database.Database, target: {
  sessionId: string;
  messageId: string;
  clientId: string;
  createdAt: number;
  clear: number | null;
  requireLatestUser: boolean;
}): RewindHistoryState {
  return db.transaction(() => readRewindHistorySnapshot(db, target))();
}

function readRewindHistorySnapshot(db: Database.Database, target: Parameters<typeof readRewindHistoryState>[1]): RewindHistoryState {
  const session = db.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get(target.sessionId) as
    { cleared_at: number | null } | undefined;
  if (!session) return 'session_absent';
  const cleared = session.cleared_at ?? null;
  if ((cleared ?? -1) !== (target.clear ?? -1) || isAtOrBeforeClear(target.createdAt, cleared)) return 'clear_mismatch';
  const rows = db.prepare(
    `SELECT id, client_id, role, content, created_at, agent_meta, tool_use_id
       FROM messages
      WHERE session_id = ?
        AND rewind_at IS NULL`,
  ).all(target.sessionId) as RewindMessageRow[];
  if (!hasRewindAnchor(rows, target.messageId, target.clientId, target.createdAt)) return 'anchor_absent';
  if (target.requireLatestUser && hasNewerVisibleUser(rows, target.createdAt, target.messageId)) return 'not_latest_user';
  return 'eligible';
}

function isAtOrBeforeClear(createdAt: number, cleared: number | null) {
  return cleared !== null && createdAt <= cleared;
}

function hasRewindAnchor(rows: RewindMessageRow[], messageId: string | null, clientId: string | null, createdAt: number) {
  return rows.some(row => row.id === messageId && row.client_id === clientId &&
    row.role === 'user' && row.created_at === createdAt);
}

function hasNewerVisibleUser(rows: RewindMessageRow[], createdAt: number, messageId: string | null) {
  return rows.some(row => isEditableVisibleUserRow({
    role: row.role,
    clientId: row.client_id,
    content: row.content,
    agentMeta: row.agent_meta,
  }) && (row.created_at > createdAt ||
    (row.created_at === createdAt && messageId !== null && row.id > messageId)));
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

function forkSession(db: Database.Database, args: unknown, assertCommit?: () => void): { messageCount: number } {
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
  const transaction = db.transaction(() => {
    assertCommit?.();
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
      `SELECT rowid, client_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at
       FROM messages
       WHERE session_id = ?
         AND (? IS NULL OR created_at > ?)
         AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))
         AND (rewind_at IS NULL OR (? = 1 AND role = 'message_tombstone' AND content = 'null'
           AND tool_use_id IS NULL AND agent_kind IS NULL AND ${DELETED_USER_HEAD_TOMBSTONE_SQL}))
       ORDER BY created_at ASC, rowid ASC`,
    ).all(sourceSessionId, sourceClearedAt, sourceClearedAt, targetCreatedAt,
      targetRowid, targetCreatedAt, targetRowid, payload.copyDeletedUserHeads === true ? 1 : 0) as Array<ForkSourceMessage & { rowid: number; rewind_at: number | null }>;
    let sourceDigest: string | undefined;
    const getSourceDigest = (): string => {
      if (sourceDigest === undefined) {
        sourceDigest = computeForkSourceMessagesDigest(sourceMessages);
      }
      return sourceDigest;
    };
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      if (getSourceDigest()
        !== expectString(marker.sourceMessagesDigest, 'recoveryMarker.sourceMessagesDigest')) {
        throw invalidArgs('Source history changed while preparing recovery fork');
      }
    }
    if (newMessageIds.length !== sourceMessages.length) {
      throw invalidArgs(
        `newMessageIds length mismatch: expected ${sourceMessages.length}, got ${newMessageIds.length}`,
      );
    }
    if (payload.sourceMessagesDigest != null && getSourceDigest()
      !== expectString(payload.sourceMessagesDigest, 'sourceMessagesDigest')) {
      throw invalidArgs('Source history changed while preparing fork');
    }
    const newSessionId = expectString(newSession.id, 'newSession.id');
    const childCreatedAt = expectNumber(newSession.createdAt, 'newSession.createdAt');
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
      newSessionId,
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
      childCreatedAt,
      expectNumber(newSession.updatedAt, 'newSession.updatedAt'),
    );
    db.prepare('UPDATE sessions SET project_dir = (SELECT project_dir FROM sessions WHERE id = ?) WHERE id = ?')
      .run(sourceSessionId, newSessionId);
    if (newSession.source === 'side-chat') {
      db.prepare("UPDATE sessions SET source = 'side-chat', extra_dirs = (SELECT extra_dirs FROM sessions WHERE id = ?), writable_dirs = (SELECT writable_dirs FROM sessions WHERE id = ?) WHERE id = ?")
        .run(sourceSessionId, sourceSessionId, newSessionId);
    }
    const visibleSourceMessages = sourceMessages.filter(message => message.rewind_at === null);
    let forkClientIds: Map<string, string> | undefined;
    const getForkClientIds = (): Map<string, string> => {
      if (!forkClientIds) {
        forkClientIds = new Map(sourceMessages.flatMap((message, i) =>
          message.rewind_at === null ? [[message.client_id, newMessageIds[i].clientId]] : []));
      }
      return forkClientIds;
    };
    const insertBatch = createBatchedValuesWriter(
      db,
      `INSERT INTO messages
        (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
       VALUES `,
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      '',
      10,
    );
    const unmappedRefusalSwitches: Array<{
      newClientId: string;
      refusedTurnClientId: string;
      parsed: Record<string, unknown>;
    }> = [];
    for (let i = 0; i < sourceMessages.length; i += 1) {
      const message = sourceMessages[i];
      const ids = newMessageIds[i];
      const createdAt = message.created_at - historyTimeOffset;
      if (message.rewind_at !== null) {
        insertBatch.push(ids.id, ids.clientId, newSessionId, 'message_tombstone', 'null', null,
          remapDeletedUserHeadTombstone(message.agent_meta!, ids.id), null, createdAt, childCreatedAt);
        continue;
      }
      insertBatch.push(
        ids.id,
        ids.clientId,
        newSessionId,
        message.role,
        sanitizeForkedMessageContent(message, {
          detachAgentSwitchSessions,
          resetHandoffBoundaryClientId,
          getForkClientIds,
          onUnmappedRefusalSwitch: (refusedTurnClientId, parsed) => {
            unmappedRefusalSwitches.push({ newClientId: ids.clientId, refusedTurnClientId, parsed });
          },
        }),
        message.tool_use_id,
        remapForkedAgentMeta(
          message.agent_meta,
          uuidMap,
          legacyTranscriptParentUuids,
          toolParentUuids,
          nativeForkAnchorSessionMap,
          message,
        ),
        message.agent_kind,
        createdAt,
        null,
      );
    }
    insertBatch.flush();
    if (unmappedRefusalSwitches.length > 0) {
      remapDeletedRefusalSwitches(
        db,
        sourceSessionId,
        newSessionId,
        sourceClearedAt,
        targetCreatedAt,
        targetRowid,
        historyTimeOffset,
        visibleSourceMessages,
        newMessageIds.filter((_, index) => sourceMessages[index].rewind_at === null),
        unmappedRefusalSwitches,
      );
    }
    copyForkedImageRefs(db, sourceSessionId, newSessionId, visibleSourceMessages);
    if (payload.recoveryMarker != null) {
      const marker = asRecord(payload.recoveryMarker, 'recoveryMarker');
      const markerCreatedAt = newSession.source === 'side-chat'
        ? childCreatedAt
        : expectNumber(marker.createdAt, 'recoveryMarker.createdAt');
      const markerId = expectString(marker.id, 'recoveryMarker.id');
      const markerClientId = expectString(marker.clientId, 'recoveryMarker.clientId');
      const markerContent = expectString(marker.content, 'recoveryMarker.content');
      const newAgentKind = expectString(newSession.agentKind, 'newSession.agentKind');
      db.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at, rewind_at) VALUES (?, ?, ?, 'context_rebuild', ?, ?, ?, ?)",
      ).run(
        markerId,
        markerClientId,
        newSessionId,
        markerContent,
        newAgentKind,
        markerCreatedAt,
        markerCreatedAt,
      );
      const content = asRecord(JSON.parse(markerContent), 'recoveryMarker content');
      db.prepare(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        markerId + ':card',
        markerClientId + ':card',
        newSessionId,
        'assistant', '', null,
        JSON.stringify({ contextRebuild: {
          reason: content.reason,
          handoff: content.handoffPreview ?? content.handoff,
          handoffCoverage: content.handoffCoverage,
        } }),
        newAgentKind,
        markerCreatedAt,
      );
    }
    assertCommit?.();
    return { messageCount: visibleSourceMessages.length };
  });
  return transaction();
}

function readRefusedTurnStartFromRecord(
  value: unknown,
): { afterClientId?: string; createdAt?: number } | undefined {
  if (!isRecord(value)) return undefined;
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    ? value.createdAt
    : undefined;
  const afterClientId = typeof value.afterClientId === 'string'
    ? value.afterClientId.trim() || undefined
    : undefined;
  if (afterClientId) return createdAt === undefined ? { afterClientId } : { createdAt, afterClientId };
  if (createdAt !== undefined && value.rowid === undefined) return { createdAt };
  return undefined;
}

function remapDeletedRefusalSwitches(
  db: Database.Database,
  sourceSessionId: string,
  newSessionId: string,
  sourceClearedAt: number | null,
  targetCreatedAt: number,
  targetRowid: number | null,
  historyTimeOffset: number,
  sourceMessages: Array<ForkSourceMessage & { rowid: number }>,
  newMessageIds: Array<{ id: string; clientId: string }>,
  switches: Array<{ newClientId: string; refusedTurnClientId: string; parsed: Record<string, unknown> }>,
): void {
  const missingIds = [...new Set(switches.map((entry) => entry.refusedTurnClientId))];
  const originByClientId = new Map<string, { createdAt: number; rowid: number }>();
  for (let i = 0; i < missingIds.length; i += 500) {
    const chunk = missingIds.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT client_id, created_at, rowid
       FROM messages
       WHERE session_id = ?
         AND role IN ('user', 'message_tombstone')
         AND client_id IN (${placeholders})
         AND (? IS NULL OR created_at > ?)
         AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))`,
    ).all(
      sourceSessionId,
      ...chunk,
      sourceClearedAt,
      sourceClearedAt,
      targetCreatedAt,
      targetRowid,
      targetCreatedAt,
      targetRowid,
    ) as Array<{ client_id: string; created_at: number; rowid: number }>;
    for (const row of rows) {
      originByClientId.set(row.client_id, { createdAt: row.created_at, rowid: row.rowid });
    }
  }
  const fallbackAfterClientIds = [...new Set(
    switches
      .filter((entry) => !originByClientId.has(entry.refusedTurnClientId))
      .map((entry) => readRefusedTurnStartFromRecord(entry.parsed.refusedTurnStart)?.afterClientId)
      .filter((id): id is string => !!id),
  )];
  const afterOriginByClientId = new Map<string, { createdAt: number; rowid: number }>();
  for (let i = 0; i < fallbackAfterClientIds.length; i += 500) {
    const chunk = fallbackAfterClientIds.slice(i, i + 500);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT client_id, created_at, rowid
       FROM messages
       WHERE session_id = ?
         AND client_id IN (${placeholders})
         AND (? IS NULL OR created_at > ?)
         AND (created_at < ? OR (? IS NOT NULL AND created_at = ? AND rowid < ?))`,
    ).all(
      sourceSessionId,
      ...chunk,
      sourceClearedAt,
      sourceClearedAt,
      targetCreatedAt,
      targetRowid,
      targetCreatedAt,
      targetRowid,
    ) as Array<{ client_id: string; created_at: number; rowid: number }>;
    for (const row of rows) {
      afterOriginByClientId.set(row.client_id, { createdAt: row.created_at, rowid: row.rowid });
    }
  }
  const updateSwitch = db.prepare('UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?');
  const localRefusedIds = new Map<string, string>();
  for (const entry of switches) {
    const dbOrigin = originByClientId.get(entry.refusedTurnClientId);
    let origin: { createdAt: number; rowid: number } | undefined;
    let inclusive = false;
    if (dbOrigin) {
      origin = dbOrigin;
    } else {
      const embedded = readRefusedTurnStartFromRecord(entry.parsed.refusedTurnStart);
      if (!embedded) continue;
      inclusive = true;
      if (embedded.afterClientId) {
        origin = afterOriginByClientId.get(embedded.afterClientId)
          ?? (embedded.createdAt !== undefined ? { createdAt: embedded.createdAt, rowid: Number.POSITIVE_INFINITY } : undefined);
      } else if (embedded.createdAt !== undefined) {
        origin = { createdAt: embedded.createdAt, rowid: 0 };
      }
    }
    if (!origin) continue;
    let lo = 0;
    let hi = sourceMessages.length - 1;
    let lastBefore = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = sourceMessages[mid];
      if (candidate.created_at < origin.createdAt
        || (candidate.created_at === origin.createdAt
          && (inclusive ? candidate.rowid <= origin.rowid : candidate.rowid < origin.rowid))) {
        lastBefore = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const localStart = lastBefore >= 0
      ? {
          createdAt: sourceMessages[lastBefore].created_at - historyTimeOffset,
          afterClientId: newMessageIds[lastBefore].clientId,
        }
      : { createdAt: sourceMessages[0].created_at - historyTimeOffset - 1 };
    let localRefusedId = localRefusedIds.get(entry.refusedTurnClientId);
    if (!localRefusedId) {
      localRefusedId = `forked-refusal:${entry.newClientId}`;
      localRefusedIds.set(entry.refusedTurnClientId, localRefusedId);
    }
    updateSwitch.run(
      JSON.stringify({
        ...entry.parsed,
        refusedTurnClientId: localRefusedId,
        refusedTurnStart: localStart,
      }),
      newSessionId,
      entry.newClientId,
    );
  }
}

function sanitizeForkedMessageContent(
  message: { client_id: string; role: string; content: string },
  opts: {
    detachAgentSwitchSessions: boolean;
    resetHandoffBoundaryClientId: string | null;
    getForkClientIds: () => Map<string, string>;
    onUnmappedRefusalSwitch?: (refusedTurnClientId: string, parsed: Record<string, unknown>) => void;
  },
): string {
  if (message.role !== 'agent_switch') {
    return message.content;
  }
  const resetConsumed = message.client_id === opts.resetHandoffBoundaryClientId;
  try {
    const parsed = JSON.parse(message.content);
    if (!isRecord(parsed)) return message.content;
    const rawRefusedId = typeof parsed.refusedTurnClientId === 'string'
      ? parsed.refusedTurnClientId.trim()
      : '';
    const refusedTurnClientId = rawRefusedId
      ? opts.getForkClientIds().get(rawRefusedId)
      : undefined;
    const nextParsed = (!opts.detachAgentSwitchSessions && !resetConsumed && !refusedTurnClientId)
      ? parsed
      : {
          ...parsed,
          ...(refusedTurnClientId ? { refusedTurnClientId } : {}),
          ...(opts.detachAgentSwitchSessions ? { fromSdkSessionId: null } : {}),
          ...(resetConsumed ? { consumed: false } : {}),
        };
    if (rawRefusedId && !refusedTurnClientId) {
      opts.onUnmappedRefusalSwitch?.(rawRefusedId, nextParsed);
    }
    if (nextParsed === parsed) return message.content;
    return JSON.stringify(nextParsed);
  } catch {
    return message.content;
  }
}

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
      id, title, working_dir, workspace_kind, worktree_path, model, effort, permission_mode, provider_id,
      agent_device_id, status,
      sdk_session_id, total_token_usage, total_cost_usd, context_tokens, context_window,
      fast_mode, plan_mode_enabled, agent_kind, orca_role, source, extra_dirs,
      codex_history_has_product_prompt, cleared_at, user_send_at, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
      nullableString(rawSession.agentDeviceId),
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
    if (rawSession.shareOriginId != null) {
      runSessionImportTransaction(db, {
        action: 'shareHandoff', sessionId, shareOriginId: rawSession.shareOriginId, now: rawSession.updatedAt,
      });
    }
    const insertBatch = createBatchedValuesWriter(
      db,
      `INSERT INTO messages
        (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at, rewind_at)
       VALUES `,
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      '',
      10,
    );
    for (const rawMessage of rawMessages) {
      const m = asRecord(rawMessage, 'message');
      insertBatch.push(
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
    insertBatch.flush();
    return rawMessages.length;
  };
  const transaction = db.transaction(() => {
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
    if (payload.taskImages !== undefined) insertTaskImageRefs(db, expectString(session.id, 'session.id'), payload.taskImages as Parameters<typeof insertTaskImageRefs>[2]);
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
  const terminal = payload.terminal === true;
  const deferOffline = !terminal && payload.offline === true ? db.prepare(
    `UPDATE embedding_jobs
        SET scheduled_at = ? + CASE WHEN instr(last_error, '[NETWORK_ERROR]') = 1 THEN 300000 ELSE 30000 END,
            last_error = ?
      WHERE rowid = ? AND status = 'pending'`,
  ) : null;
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
      if (deferOffline) {
        deferOffline.run(now, errMsg, rowid);
        continue;
      }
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

function orcaSetWorkerFocus(db: Database.Database, args: unknown): void {
  const payload = asRecord(args, 'orca.setWorkerFocus args');
  const teamId = expectString(payload.teamId, 'teamId');
  const workerId = expectString(payload.workerId, 'workerId');
  const now = expectNumber(payload.now, 'now');
  const clearOthers = db.prepare('UPDATE orca_workers SET focused = 0, updated_at = ? WHERE team_id = ? AND focused = 1');
  const setOne = db.prepare("UPDATE orca_workers SET focused = 1, updated_at = ? WHERE id = ? AND team_id = ? AND EXISTS (SELECT 1 FROM orca_teams WHERE id = ? AND status = 'active' AND (? IS NULL OR lead_session_id = ?))");
  db.transaction(() => {
    clearOthers.run(now, teamId);
    if (setOne.run(now, workerId, teamId, teamId, payload.leadSessionId ?? null, payload.leadSessionId ?? null).changes !== 1) throw new Error('WORKER_STATE_CHANGED');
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

export function orcaUpsertWorker(db: Database.Database, args: unknown, assertCommit?: () => void): void {
  const payload = asRecord(args, 'orca.upsertWorker args');
  const id = expectString(payload.id, 'id');
  const teamId = expectString(payload.teamId, 'teamId');
  const sessionId = expectString(payload.sessionId, 'sessionId');
  const now = expectNumber(payload.now, 'now');
  db.transaction(() => {
    assertCommit?.();
    if (payload.ownedLeadId !== undefined) {
      const leadId = expectString(payload.ownedLeadId, 'ownedLeadId');
      const validTeam = db.prepare("SELECT 1 FROM orca_teams WHERE id=? AND lead_session_id=? AND status='active'").get(teamId, leadId);
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      const reserved = db.prepare('SELECT 1 FROM orca_worker_creation_reservations WHERE id=? AND team_id=? AND label=? AND expires_at>?')
        .get(id, teamId, payload.label, Date.now());
      if (!validTeam || !reserved || db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId) ||
          db.prepare('SELECT 1 FROM orca_workers WHERE id=? OR session_id=? OR (execution_device_id=? AND remote_session_id=?)')
            .get(id, sessionId, expectString(remote.deviceId, 'deviceId'), expectString(remote.remoteSessionId, 'remoteSessionId'))) {
        throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
      }
    }
    const activeTeam = db.prepare(ORCA_WORKER_LINK_TEAM_SQL).get(teamId);
    if (!activeTeam) {
      throw new Error(`Orca team ${teamId} is no longer active`);
    }
    if (payload.remoteExecution !== undefined) {
      const remote = asRecord(payload.remoteExecution, 'remoteExecution');
      if (remote.proxySession !== undefined) {
        const proxy = asRecord(remote.proxySession, 'remoteExecution.proxySession');
        const hiddenAt = proxy.hiddenAt == null ? null : expectNumber(proxy.hiddenAt, 'proxySession.hiddenAt');
        const baseParams = [
          sessionId, expectString(proxy.title, 'proxySession.title'),
          expectString(proxy.model, 'proxySession.model'),
          proxy.effort == null ? 'high' : expectString(proxy.effort, 'proxySession.effort'),
          expectString(proxy.permissionMode, 'proxySession.permissionMode'), fastModeToStorage(proxy.fastMode),
          expectString(proxy.agentKind, 'proxySession.agentKind'), now, now,
          proxy.providerId == null ? null : expectString(proxy.providerId, 'proxySession.providerId'),
          proxy.agentDeviceId == null ? null : expectString(proxy.agentDeviceId, 'proxySession.agentDeviceId'),
        ];
        if (hiddenAt !== null) {
          db.prepare("INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, source, created_at, updated_at, provider_id, agent_device_id, hidden_at) VALUES (?, ?, 'default', NULL, 'project', ?, ?, ?, ?, 'active', ?, 'worker', 'desktop', ?, ?, ?, ?, ?)").run(
            ...baseParams,
            hiddenAt,
          );
        } else {
          db.prepare("INSERT INTO sessions (id, title, title_source, working_dir, workspace_kind, model, effort, permission_mode, fast_mode, status, agent_kind, orca_role, source, created_at, updated_at, provider_id, agent_device_id) VALUES (?, ?, 'default', NULL, 'project', ?, ?, ?, ?, 'active', ?, 'worker', 'desktop', ?, ?, ?, ?)").run(
            ...baseParams,
          );
        }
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
    assertCommit?.();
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
    db.prepare('DELETE FROM orca_worker_creation_reservations WHERE expires_at <= ?').run(now);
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

function forkedOrcaReportId(
  message: { client_id: string; role: string; content: string },
  parsedMeta: Record<string, unknown> | null,
): string | null {
  if (message.role !== 'user') return null;
  let body: unknown;
  try {
    body = JSON.parse(message.content);
  } catch {
    return null;
  }
  if (!isRecord(body) || body.orcaSource !== 'worker' || typeof body.content !== 'string') return null;
  const origin = parsedMeta?.origin;
  if (isRecord(origin) && origin.kind !== 'orca') return null;
  const existing = typeof parsedMeta?.orcaReportId === 'string' ? parsedMeta.orcaReportId.trim() : '';
  if (existing) return existing;
  const clientId = message.client_id.trim();
  return clientId || null;
}

function mayHaveOrcaSource(
  message?: { client_id: string; role: string; content: string },
): boolean {
  if (!message || message.role !== 'user') return false;
  const content = message.content;
  if (!content || !content.trimStart().startsWith('{')) return false;
  return content.includes('"orcaSource"') || content.includes('\\u');
}

function remapForkedAgentMeta(
  raw: string | null,
  map: Map<string, string>,
  legacyTranscriptParentUuids: Set<string> = new Set(),
  toolParentUuids: Set<string> = new Set(),
  nativeForkAnchorSessionMap: Map<string, string> = new Map(),
  message?: { client_id: string; role: string; content: string },
): string | null {
  const checkOrca = mayHaveOrcaSource(message);
  if (!raw || raw === 'null') {
    if (!checkOrca) return raw;
    const reportId = message ? forkedOrcaReportId(message, null) : null;
    return reportId ? JSON.stringify({ orcaReportId: reportId }) : raw;
  }
  if (
    !checkOrca &&
    !raw.includes('\\u') &&
    !raw.includes('"uuid"') &&
    !raw.includes('"parentUuid"') &&
    !raw.includes('"transcriptParentUuid"') &&
    (nativeForkAnchorSessionMap.size === 0 || !raw.includes('"nativeForkAnchor"'))
  ) {
    return raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(parsed)) return raw;
  const next: Record<string, unknown> = { ...parsed };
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
  const reportId = checkOrca && message ? forkedOrcaReportId(message, next) : null;
  if (reportId) next.orcaReportId = reportId;
  return JSON.stringify(next);
}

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
