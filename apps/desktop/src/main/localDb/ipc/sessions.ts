import type { SessionModelChoiceCommit } from '../sessionModelChoice.js';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import { assertTaskNotBusyForArchive } from '../archiveBusyGuard.js';
import { getRemoteWorkerByProxySession } from '../orcaTeamStore.js';
import type { ProjectArchiveGuard } from '../projectArchiveGuard.js';
import { PROJECT_ARCHIVE_CHANNEL } from '../../../shared/projectArchive.js';
import { runProjectArchive } from '../projectArchive.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict, type SessionRowSnapshot } from '../sessionDispatchSnapshot.js';
import { commitProvisionalSession as commitSessionDraft, discardProvisionalSessionRow as discardSessionDraft } from '../sessionDraftLifecycle.js';
import { createUserSession, withWorktreeMutation, type UserSessionCreatePorts } from './createUserSession.js';
import {
  assertReviewSessionPatchAllowed,
  assertSessionWorkspaceKindPatch,
  normalizeSessionWorkingDirPatch,
  prepareSessionWorkingDirMove,
  readSessionWorktreeResources,
  recordRecentWorkdirForMove,
  relocateClaudeTranscriptsForMove,
  withSessionWorkingDirMoveLocks,
} from './sessionWorkingDirMove.js';
import { recordRecentWorkdirForSend } from './touchUserSendRecentWorkdir.js';
import { captureSessionCreationCancellation } from '../sessionRuntimeCleanup.js';
import { pagePermissionSessionChanged } from '../../mcp-apps/pagePermissions.js';
import { scheduleNativeHistoryBackupCleanup } from '../../remote-agent/controller/nativeHistoryBackup.js';
import { removeSessionModelInterface } from '../../maker-host/session-model-interface.js';
import { getSilentContinuationTiming, isEndedWriteSuppressed } from '../sessionActiveTurn.js';
import { isHostAutoContinuePending, noteHostAutoContinueSessionPatch } from '../sessionInterruptionBoot.js';
import { writeSessionListActivity } from '../sessionActivityWrite.js';
import { ensureOpenedProjectGit, openSession } from '../sessionOpening.js';
import {
  claimOwnedProvisionalSession,
  configureProvisionalSessions,
  deleteUnsentSessionRow,
  forgetProvisionalSession,
  isProvisionalSession,
  markProvisionalSession,
  provisionalManagedDir,
  removeEmptyDialogueDir,
  sweepLeftoverProvisionalSessions,
} from '../provisionalSessions.js';
import { emitSessionCreated, emitSessionListChangedLocally } from './sessionCreatedBroadcast.js';
/**
 * chat-data-localization F5：Sessions IPC handlers（C6）。
 *
 * 函数签名与原 `/api/sessions` 端点完全一致——上层 sessionService 切层后零改动。
 * 失败时 throw `Error("[CODE] message")`，service 层包装回 `ApiError`。
 */

import { physicalWorktreeKey } from '../../worktree/resourceLock';
import { queueSessionWorktreeRecycle } from '../../worktree/recycleQueue';
import { notifyWorktreeRecycleOpportunity } from '../../worktree/recycleEvents';
import fs from 'node:fs/promises';
import path from 'node:path';

import { ipcMain, app, BrowserWindow } from 'electron';
import { eq, ne, and, desc, inArray, isNull, sql, type SQL } from 'drizzle-orm';

import {
  clearPiSubagentDeletedTombstone,
  piSubagentRunRoot,
  stopAndRemovePiSubagentRuns,
  writePiSubagentDeletedTombstone,
} from '@cindy/maker-core/pi-subagent-runs';
import { DEFAULT_DRAFT_SESSION_TITLE, normalizeAutoTitle } from '@cindy/maker-shared/session-title';

import { getDbClient } from '../client/current';
import * as currentDb from '../client/current';
import type { DbClient } from '../client/DbClient';
import type { SessionsSetTerminalStatusResult } from '../client/tx/types';
import { sessions, messages, orcaTeams } from '../schema';
import {
  autoRenameSessionTitleInDrizzle,
  type AutoRenameSessionTitleResult,
  type AutoRenameSessionTitleSkipReason,
} from '../autoRenameSessionTitle';
import { clearSessionAttention } from '../../appBadgeService';
import {
  selectOrdinarySessionListRows,
  touchUserSendRow,
  selectSessionWithCount,
  isSessionImAttachedInDb,
  selectImAttachedSessionIds,
  selectSessionsByIds,
  flattenSessionReadRow,
  projectSessionDetail,
  projectSessionReadResult,
  type SessionListRow,
} from '../sessionQueries';
import { commitBotProfileDeletion } from '../botProfileDeletionStore.js';
import {
  persistSessionListProjectionBatch,
  type SessionListProjectionBackfillItem,
} from '../sessionListProjection';
import { buildSessionListFlightKey, runSessionListSingleFlight } from './sessionListSingleFlight';
import {
  buildSessionGetFlightKey,
  invalidateSessionGetFlight,
  runSessionGetSingleFlight,
} from './sessionGetSingleFlight';
import { throwIpcError, requireString, requireObject } from '../../utils/ipcValidate';
import { bindDeletedPiSubagentCleanupCancel } from './piSubagentDeletion';
import { resolveBusinessSessionId } from '../../sessionIds';
import { normalizeDbAgentKind } from '../../../shared/agentKindConversion';
import {
  projectSessionContextWindow,
  type ContextWindowSession,
} from '../../../shared/sessionContextWindow';
import {
  sessionToCamel,
  sessionUsageToCamel,
  sessionCreateToRow,
  sessionPatchToRow,
  normalizeRemoteHostId,
  finalizePlainPreview,
} from '../mapper';
import { ensureDialogueWorkspaceDir } from '../dialogueWorkspace';
import { recomputePrRefsForSession } from '../../git-context/prRefsStore';
import * as imageCacheStore from '../../imageCacheStore.desktop';
import { removeSessionRefsIfDeleted as removeDeletedSessionMediaRefs } from '../../cindy-media/ledger';
import { imAttachmentsRoot, removeImSessionAttachmentDirs } from '../../im/shared/inboundFileStaging';
import { touchRecentWorkdir } from './recentWorkdirs';
import { drizzleForWrite } from '../client/drizzleProxy.js';
import { createLogger } from '../../logger';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../shared/sessionSource.js';
import { assertSessionContextWindowBudgetPatch } from '../sessionContextWindowBudgetPatch.js';
import { isSessionSettingsOnlyPatch } from '../sessionSettingsOnlyPatch.js';
import { inboxHandledWhere, validateInboxHandledPatch } from '../inboxHandled.js';
import {
  pruneSessionContextWindowBudget,
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../../maker-host/session-context-budget-store.js';
import { assertRendererSessionSourceAllowed } from './sessionSourceGuard.js';
import type { SessionReference } from '../../../shared/sessionReference.js';
import * as broadcastTap from '../../device-link/broadcast-tap.js';
import {
  persistSessionFieldsWith,
  REMOTE_PERSIST_FIELDS,
  type PersistSessionFieldsOptions,
} from '../sessionFieldPersistence.js';
import { hasTaskChangeListener, publishTaskChange } from '../taskEvents.js';
import { notifyAgentIslandInboxFactsChanged, notifyAgentIslandSessionPatch } from '../agentIslandSessionPatch';
import { ensureSessionFlagRegistryLoaded, noteSessionNotificationsMuted } from '../sessionFlagRegistry.js';
import { recoverGeneratedImagesForHistory } from '../../cindy-media/generatedImageRecovery';
import { backgroundTurnPredatesSessionClear, noteSessionClearBoundary } from '../../messagePersistBroadcaster.desktop';
import {
  ackSessionTurnEndedDurable,
  ackSessionTurnEndedIfUnchanged,
  listErrorTailPendingRows,
  listErrorTailPendingSessionIds,
  listInterruptedPendingRows,
  setOnSessionTurnEndedPersisted,
} from '../sessionActiveTurn';
import { listInterruptedResumeCandidateRows } from '../interruptedResumeCandidates';
import { formatIslandToolDetail } from '../../agent-island/toolDetail';
import { createLocalizedToolRowWording } from '../../agent-island/toolWording';
import { dismissErrorMessage, rebroadcastAgentSwitchBoundary } from './messages';
import { SESSION_READ_BATCH_LIMIT } from '../../../shared/sessionRead';
import { parseSessionStatusIds, SESSION_STATUS_PROJECTION, type PluginSessionStatus } from '../../../shared/pluginObserve.js';
import { isScopedPeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../../security/trustedAppRenderer.js';
import { removeTurnChangeSetsForSession } from '../../turn-change-set/store.js';
import { quiesceSessionBeforeWorktreeRecycle } from './sessionRemovalOperations.js';
import { withSessionRouteLock, withSessionRouteLocks } from '../sessionRouteLock.js';
import type { SessionDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { assertSessionDeleteTarget, COMMITTED_SIDE_CHAT_WORKER_SQL } from '../sessionDeleteTarget.js';
import { noteSessionsRestoring } from '../sessionRestoreRetention.js';
import { assertGenericSessionLifecycleAllowed, restoreArchivedTaskForSend } from '../archivedTaskRestore.js';
import { applyAgentSwitchResumeFallbackAtomicallyWithPorts, applyAgentSwitchToSessionRowWithPorts, readLatestAgentSwitchAttribution, type AgentSwitchRowPatch } from '../agentSwitchRows.js';
import { clearSessionRuntimeRouteChange } from '../../maker-ipc/sessionRuntimeControl.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../sessionRuntimeCleanup.js';
import { readRemoteSessionDeletionStatus } from '../remoteSessionDeletionStatus.js';
import { SESSION_DELETE_STATUS_CHANNEL } from '@cindy/device-link';
import { requestSessionArchiveSync } from '../sessionArchiveSync.js';
import { cindyMakeManager } from '../../cindy-make/manager.js';
import { recycleCindyMakeTask } from '../../cindy-make/taskManagement.js';
import { broadcastSubagentRunsInvalidated } from './subagentRuns.js';
import { compactSessionToolResultsBestEffort } from '../toolResultCompaction.js';
import { consumeWritableDirectoryPickerGrants, WritableDirectoryPickerGrantError } from '../../maker-ipc/writableDirectoryPickerGrant.js';
import { botSessionInputBlockReason, isShadowedCompanionSession } from '../../maker-ipc/botSessionInputGuard.js';
import { isCompanionShadowed } from '../../companion-cloud/homes.js';

export { setSessionRuntimeCleanup } from '../sessionRuntimeCleanup.js';

const log = createLogger('sessions');
const REMOTE_EDITABLE_META = new Set(['status', 'title', 'pinnedAt', 'snoozedUntil', 'inboxHandled', 'discardWorktreeChanges', 'deleteTarget', 'archiveSideChatParentId']);
let finishSideChatArchive: ((sessionId: string, assertCurrent: () => Promise<void>) => Promise<void>) | undefined;

export function setSideChatArchiveCleanup(cleanup: typeof finishSideChatArchive): void {
  finishSideChatArchive = cleanup;
}
const initialSessionListLogged = new Set<string>();
const SLOW_SESSION_LIST_MS = 250;

/** Only a committed worker for this lead can make the side chat independently visible. */
export async function promoteSideChatLeadInDb(sessionId: string, teamId: string, workerId: string): Promise<void> {
  const dbClient = getDbClient();
  const ownerScope = captureOwnerScope();
  return withSessionRouteLock(sessionId, async () => {
    if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
    const changed = await dbClient.drizzle.update(sessions)
      .set({ sideChatPromoted: true })
      .where(and(eq(sessions.id, sessionId), eq(sessions.source, 'side-chat'),
        eq(sessions.sideChatPromoted, false), ne(sessions.status, 'deleted'), sql`EXISTS (
          SELECT 1 FROM orca_teams team JOIN orca_workers worker ON worker.team_id = team.id
          WHERE team.id = ${teamId} AND team.lead_session_id = ${sessionId} AND worker.id = ${workerId}
        )`))
      .returning({ parentSessionId: sessions.parentSessionId });
    if (!changed.length || !isOwnerScopeCurrent(ownerScope)) return;
    broadcastSessionPatched(sessionId, { source: 'desktop', sideChatPromoted: true, parentSessionId: changed[0].parentSessionId }, ownerScope);
  });
}

function readCurrentDbClientSnapshot(): {
  client: DbClient;
  userId: string;
  clientEpoch: number;
} | null {
  try {
    return currentDb.getCurrentDbClientSnapshot?.() ?? null;
  } catch {
    return null;
  }
}

function readCurrentDbClientUserId(): string | null {
  try {
    return currentDb.getCurrentDbClientUserId?.() ?? null;
  } catch {
    return null;
  }
}

function compactTerminalSessionToolResults(
  client: DbClient,
  sessionId: string,
  status: unknown,
): void {
  if (status !== 'archived' && status !== 'deleted') return;
  void compactSessionToolResultsBestEffort({
    client,
    sessionId,
  });
}
type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;
export type SessionWorktreeRecycle = (sessionId: string, resources?: readonly string[], disposition?: true | 'keep') => Promise<void>;
export interface SessionRecycleScope {
  ownerScope: OwnerScope;
  mediaDb: DbClient['drizzle'];
}

export interface RegisterSessionIpcOpts {
  isBusyForArchive?: (sessionId: string) => boolean;
  isBusyForProjectArchive?: (sessionId: string) => boolean;
  readSessionStatuses?: (ids: string[]) => Promise<PluginSessionStatus[]>;
  localPluginWorktrees?: UserSessionCreatePorts['localPluginWorktrees'];
  /** Use the same live catalog as runtime usage, without writing during reads. */
  resolveContextWindow?: (session: ContextWindowSession) => number | null;
  /** Refuse a local move during a turn; the transcript mover handles closing an idle Claude runtime. */
  closeIdleSessionForMove?: (sessionId: string, storedAgentKind: string) => Promise<boolean>;
  /**
   * 任务级上下文窗口预算（tokens）变化后，把新值应用到**活着的**运行实例上
   * （空闲关 handle 冷重建；回合中登记 pending，回合结束后生效）。
   *
   * 调用时机：本函数已把新值写进 DB（本函数是唯一写入链路）。回调失败只记录、
   * 不阻断设置保存 —— 新值仍会在下一次启动/恢复时通过 start options 生效。
   * 入参 previous/next 是用户显式值（null = 跟随模型默认），由 host 换算有效窗口。
   */
  applyContextWindowBudget?: (
    sessionId: string,
    change: { previous: number | null; next: number | null },
  ) => Promise<void>;
}
let sessionWorktreeRecycle: SessionWorktreeRecycle | null = null;

/**
 * 会话当前 worktree 绑定的查询口。source of truth 是 worktreeStore（electron-store）：
 * `sessions.worktree_path` 只是反范式快照，且回收后刻意保留历史值（徽标看 store
 * 是否存在），所以不能用它当「是否仍持有 worktree」的判据。
 */
type SessionWorktreeBindingLookup = (sessionId: string) => string | null;
let sessionWorktreeBindingLookup: SessionWorktreeBindingLookup | null = null;

/** Composition-root injection keeps the localDb IPC layer independent of worktree implementation modules. */
export function setSessionWorktreeBindingLookup(
  lookup: SessionWorktreeBindingLookup | null,
): void {
  sessionWorktreeBindingLookup = lookup;
}
/** Composition-root injection keeps the localDb IPC layer independent of worktree implementation modules. */
export function setSessionWorktreeRecycle(recycle: SessionWorktreeRecycle | null): void {
  sessionWorktreeRecycle = recycle;
}

function captureOwnerScope(): OwnerScope {
  try {
    const capture = broadcastTap.captureDataOwnerBroadcastScope;
    return capture ? capture() : null;
  } catch {
    // Narrow unit-test mocks may intentionally expose only the legacy tap API.
    return null;
  }
}

function isOwnerScopeCurrent(scope: OwnerScope): boolean {
  if (scope === null) return true;
  try {
    const isCurrent = broadcastTap.isDataOwnerBroadcastScopeCurrent;
    return isCurrent ? isCurrent(scope) : true;
  } catch {
    return true;
  }
}

function assertSessionReadOwnerCurrent(scope: OwnerScope): void {
  if (!isOwnerScopeCurrent(scope)) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
}

function captureSessionReadOwner(): OwnerScope {
  const scope = captureOwnerScope();
  assertSessionReadOwnerCurrent(scope);
  return scope;
}

async function settleSessionRead<T>(scope: OwnerScope, result: PromiseLike<T>): Promise<T> {
  try {
    return await result;
  } finally {
    assertSessionReadOwnerCurrent(scope);
  }
}

function scopedSessionFlightKey(scope: OwnerScope, key: string): string {
  return JSON.stringify([scope?.ownerScopeKey, scope?.ownerStamp?.dataOwnerId, scope?.ownerStamp?.ownerGeneration, key]);
}

async function withStatusWriteLock<T>(
  db: DbClient['drizzle'],
  sessionId: string,
  status: unknown,
  task: () => Promise<T>,
  alreadyLocked = false,
  beforeWrite?: () => void,
  requireNoWorktree = false,
  recycleAfterWrite = false,
  discardWorktreeChanges?: true,
  preserveFiles = false,
  deleteTarget?: SessionDeleteTarget,
  resumingLinkedClose = false,
): Promise<T> {
  const write = async () => {
    const resources = status === undefined ? [] : await readSessionWorktreeResources(db, sessionId);
    if (requireNoWorktree && resources.length > 0) throwIpcError('PRECONDITION_FAILED', 'Task has a worktree');
    const physicalResources = await Promise.all(resources.map(physicalWorktreeKey));
    const mutate = async () => {
      beforeWrite?.();
      if (status === 'deleted') await assertDeleteTargetInDb(db, sessionId, deleteTarget);
      if (status === 'active' || (status === 'archived' && !resumingLinkedClose)) {
        const [pending] = await db.select({ id: sessions.id }).from(sessions).where(and(
          eq(sessions.id, sessionId), eq(sessions.sideChatClosePending, true),
        )).limit(1);
        if (pending) throwIpcError('PRECONDITION_FAILED', 'Finish closing the follow-up before changing its status');
      }
      let discardOnTransition = false;
      if (discardWorktreeChanges) {
        const [current] = await db.select({ status: sessions.status })
          .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        // A retried archive must not extend an earlier discard to newly written files.
        discardOnTransition = current?.status === 'active';
        beforeWrite?.();
      }
      if (!recycleAfterWrite && (status === 'archived' || status === 'deleted')
        && (!discardWorktreeChanges || discardOnTransition))
        await requestWorktreeRecycle(sessionId, resources, preserveFiles ? 'keep' : undefined);
      beforeWrite?.();
      const result = await task();
      if (recycleAfterWrite) await requestWorktreeRecycle(sessionId, resources);
      if (discardOnTransition) {
        // The ordinary request is already durable. A failed or interrupted opt-in
        // leaves the successful archive on the recoverable path.
        try {
          beforeWrite?.();
          await requestWorktreeRecycle(sessionId, resources, true);
        } catch (error) {
          log.warn('could not mark archived worktree changes for discard', { sessionId, error });
        }
      }
      for (const resource of physicalResources) notifyWorktreeRecycleOpportunity(resource);
      return result;
    };
    return withWorktreeMutation(resources, mutate);
  };
  if (status === undefined || alreadyLocked) return write();
  return withSessionRouteLock(sessionId, write);
}

type SharedTaskClosurePreparation = {
  sessionId: string;
  marker: number;
  rowIds: number[];
};

async function prepareSharedTaskClosure(
  sessionId: string,
  dbClient: DbClient,
): Promise<SharedTaskClosurePreparation | null> {
  const { prepareSharedTaskClosureForTask } = await import('../../device-link/sharedTaskRuntime.js');
  return prepareSharedTaskClosureForTask(sessionId, dbClient);
}

async function rollbackSharedTaskClosure(
  dbClient: DbClient,
  prepared: SharedTaskClosurePreparation | null,
): Promise<void> {
  if (!prepared) return;
  const { rollbackPreparedSharedTaskClosure } = await import('../../device-link/sharedTaskRuntime.js');
  await rollbackPreparedSharedTaskClosure(dbClient, prepared);
}

async function finalizeSharedTaskClosure(
  dbClient: DbClient,
  prepared: SharedTaskClosurePreparation | null,
): Promise<void> {
  if (!prepared) return;
  const { finalizePreparedSharedTaskClosure } = await import('../../device-link/sharedTaskRuntime.js');
  await finalizePreparedSharedTaskClosure(dbClient, prepared);
}

async function requestWorktreeRecycle(
  sessionId: string,
  resources: readonly string[] = [],
  disposition?: true | 'keep',
): Promise<void> {
  const recycle = sessionWorktreeRecycle;
  if (!recycle) throw new Error('worktree recycle implementation is not wired');
  if (disposition) await recycle(sessionId, resources, disposition);
  else await recycle(sessionId, resources);
}

/** Persist a terminal cleanup intent using references from the same DB snapshot. */
export async function requestSessionWorktreeRecycle(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<void> {
  await requestWorktreeRecycle(sessionId, await readSessionWorktreeResources(db, sessionId));
}


async function writeSessionPatch(
  db: DbClient['drizzle'],
  sessionId: string,
  setObj: ReturnType<typeof sessionPatchToRow>,
  status: unknown,
  beforeWrite?: () => void,
  inboxHandled?: string | null,
): Promise<void> {
  if (Object.keys(setObj).length === 0) return;
  if (status === 'active') await noteSessionsRestoring([sessionId], db);
  beforeWrite?.();
  const deletedIsTerminal = status === 'active' || status === 'archived';
  const effectiveSetObj =
    status === 'archived' && typeof setObj.archivedAt === 'number'
      ? {
          ...setObj,
          archivedAt: sql<number | null>`CASE WHEN ${sessions.status} = 'archived' THEN ${sessions.archivedAt} ELSE ${setObj.archivedAt} END`,
        }
      : setObj;
  const result = await db
    .update(sessions)
    .set(effectiveSetObj)
    .where(
      inboxHandled !== undefined ? inboxHandledWhere(sessionId, inboxHandled) : deletedIsTerminal
        ? and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted'))
        : eq(sessions.id, sessionId),
    )
    .run();
  if (inboxHandled !== undefined && result.changes === 0) {
    throwIpcError('PRECONDITION_FAILED', 'Inbox activity changed before completion');
  }
  if (!deletedIsTerminal || result.changes > 0) return;

  const [existing] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!existing) throwIpcError('NOT_FOUND', 'Session 不存在');
  throwIpcError('PRECONDITION_FAILED', '已删除的任务不能恢复或归档');
}

async function setTerminalSessionStatus(
  dbClient: DbClient,
  sessionId: string,
  status: 'archived' | 'deleted',
  { idleArchiveCutoff, archivedAt, unusedOnly, projectGuard, deleteTarget, sideChatCloseParentId }: {
    idleArchiveCutoff?: number;
    archivedAt?: number | null;
    unusedOnly?: boolean;
    projectGuard?: ProjectArchiveGuard;
    deleteTarget?: SessionDeleteTarget;
    sideChatCloseParentId?: string;
  } = {},
): Promise<SessionsSetTerminalStatusResult['deletedSideChats']> {
  try {
    const result = await dbClient.tx('sessions.setTerminalStatus', { sessionId, status,
      ...(idleArchiveCutoff !== undefined ? { idleArchiveCutoff } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(projectGuard && { projectGuard }),
      ...(deleteTarget !== undefined && { deleteTarget }),
      ...(sideChatCloseParentId !== undefined && { sideChatCloseParentId }),
      ...(unusedOnly ? { unusedOnly: true } : {}) });
    return result.deletedSideChats;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
      throwIpcError(code, message);
    }
    throw error;
  }
}

/** Side chats belong to the parent view; deleting it must not strand invisible running tasks. */
async function deleteDependentSideChats(
  parentId: string,
  dbClient: DbClient,
  ownerScope: OwnerScope,
  committed?: SessionsSetTerminalStatusResult['deletedSideChats'],
): Promise<void> {
  if (committed) {
    for (const child of committed) {
      if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
      // The transaction already committed every status. Cleanup can be fenced
      // by owner/route without stranding active children when it is interrupted.
      await withStatusWriteLock(dbClient.drizzle, child.sessionId, 'deleted', async () => {
        if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
        cleanupSessionRuntimeForTerminalStatus(child.sessionId, 'deleted');
        const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
        await closeSharedTaskForTask(child.sessionId, dbClient);
      });
      if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
      clearSessionAttention(child.sessionId, 'explicit');
      broadcastSessionPatched(child.sessionId, { status: 'deleted' }, ownerScope);
      notifyAgentIslandSessionPatch(child.sessionId, { ...child, status: 'deleted' });
      void imageCacheStore.removeSession(child.sessionId).catch((err) => {
        log.warn('side chat image cleanup failed', { sessionId: child.sessionId, err: String(err) });
      });
      scheduleWorktreeRecycleForStatusChange(child.sessionId, 'deleted', { ownerScope, mediaDb: dbClient.drizzle });
      notifyGhostSessionStatusChange(child.sessionId, 'deleted', child.workingDir);
      cleanupSessionTerminalArtifacts(child.sessionId, 'deleted');
      compactTerminalSessionToolResults(dbClient, child.sessionId, 'deleted');
    }
    return;
  }
  // Compatibility for callers without the transaction API (legacy adapters).
  const children = await dbClient.drizzle.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.parentSessionId, parentId), eq(sessions.source, 'side-chat'),
      eq(sessions.sideChatPromoted, false), ne(sessions.status, 'deleted'), sql.raw(`NOT ${COMMITTED_SIDE_CHAT_WORKER_SQL}`)));
  for (const child of children) {
    if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
    await patchSessionMetaInDb(child.id, { status: 'deleted', deleteTarget: 'side-chat' });
  }
}

export function captureSessionRecycleScope(
  dbClient: DbClient = getDbClient(),
): SessionRecycleScope {
  return {
    ownerScope: captureOwnerScope(),
    mediaDb: dbClient.drizzle,
  };
}

function getSafeOwnerPushStamp(): ReturnType<typeof broadcastTap.getSafeDataOwnerPushStamp> {
  try {
    return broadcastTap.getSafeDataOwnerPushStamp?.();
  } catch {
    return undefined;
  }
}

/**
 * 广播 sessions:patched 到本机所有窗口 + device-link tap。tap 让该 patch 经 topic 路由
 * 转发给订阅了 `sessions` 的控制端(push 驱动:控制端 applyPatch 即时镜像,无需重拉)。
 */
let sessionStatusPatchedListener: ((sessionId: string) => void) | null = null;

/** Archive / restore observer, set at registration so this module does not load teammate dependencies. */
export function setSessionStatusPatchedListener(next: ((sessionId: string) => void) | null): void {
  sessionStatusPatchedListener = next;
}

let sessionSnoozePatchedListener: ((sessionId: string) => void) | null = null;

/** Inbox observer: snooze edits and durable turn endings change the teammate's snooze projection. */
export function setSessionSnoozePatchedListener(next: ((sessionId: string) => void) | null): void {
  sessionSnoozePatchedListener = next;
}

export function broadcastSessionPatched(
  sessionId: string,
  rawPatch: Record<string, unknown>,
  ownerScope?: OwnerScope,
): void {
  invalidateSessionGetFlight(sessionId);
  if (ownerScope !== undefined && !isOwnerScopeCurrent(ownerScope)) return;
  // Session.updatedAt 对外契约始终是 ISO-8601 字符串；若有内部调用误传 Unix ms 数字，
  // 在广播入口统一转成 ISO，避免 renderer / device-link 侧把数字合进 Session.updatedAt。
  const normalizedPatch =
    typeof rawPatch.updatedAt === 'number' && Number.isFinite(rawPatch.updatedAt)
      ? { ...rawPatch, updatedAt: new Date(rawPatch.updatedAt).toISOString() }
      : rawPatch;
  const patch = noteHostAutoContinueSessionPatch(sessionId, normalizedPatch)
    ? { ...normalizedPatch, autoContinuePending: false }
    : normalizedPatch;
  if (patch.status === 'deleted' || 'sdkSessionId' in patch || 'clearedAt' in patch || 'agentDeviceId' in patch) {
    scheduleNativeHistoryBackupCleanup(sessionId, patch.status === 'deleted');
  }
  pagePermissionSessionChanged(sessionId, patch);
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope ? ownerScope.ownerStamp : getSafeOwnerPushStamp();
  if (hasTaskChangeListener('state') && !isProvisionalSession(sessionId) && patch.status !== undefined) {
    publishTaskChange({ kind: 'state', sessionId, state: { status: patch.status } }, ownerStamp);
  }
  try {
    // 未发送任务只在本机可见，转正前不推给控制端。
    if (isProvisionalSession(sessionId)) {
      // local windows only
    } else if (hasCapturedScope) {
      broadcastTap.tapWindowBroadcast(
        'local-db:sessions:patched',
        { sessionId, patch },
        ownerStamp,
      );
    } else if (ownerStamp === undefined) {
      broadcastTap.tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch });
    } else {
      broadcastTap.tapWindowBroadcast(
        'local-db:sessions:patched',
        { sessionId, patch },
        ownerStamp,
      );
    }
  } catch (error) {
    log.warn('session patch device-link broadcast failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Archive / restore changes which open tasks a teammate's roster row links as followed.
  if (patch.status !== undefined && !isProvisionalSession(sessionId)) {
    try {
      sessionStatusPatchedListener?.(sessionId);
    } catch {
      // Teammate roster refresh never blocks the task patch itself.
    }
  }
  if (('snoozedUntil' in patch || 'lastTurnEndedAt' in patch) && !isProvisionalSession(sessionId)) {
    try {
      sessionSnoozePatchedListener?.(sessionId);
    } catch {
      // Teammate roster refresh never blocks the task patch itself.
    }
  }
  if (('snoozedUntil' in patch || 'snoozedAt' in patch || 'userSendAt' in patch || 'lastTurnEndedAt' in patch || 'inboxHandledAt' in patch) && !isProvisionalSession(sessionId)) {
    notifyAgentIslandInboxFactsChanged(sessionId);
  }
  let windows: ReturnType<typeof BrowserWindow.getAllWindows> = [];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch (error) {
    log.warn('session patch window enumeration failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  for (const w of windows) {
    try {
      if (!isTrustedAppRendererWindow(w)) continue;
      if (hasCapturedScope) {
        w.webContents.send('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
      } else if (ownerStamp === undefined) {
        w.webContents.send('local-db:sessions:patched', { sessionId, patch });
      } else {
        w.webContents.send('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
      }
    } catch (error) {
      log.warn('session patch window broadcast failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function broadcastRecentWorkdirsChanged(path: string, ownerScope: OwnerScope): void {
  if (!isOwnerScopeCurrent(ownerScope)) return;
  const hasCapturedScope = ownerScope !== null;
  const ownerStamp = hasCapturedScope ? ownerScope.ownerStamp : getSafeOwnerPushStamp();
  for (const window of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(window)) continue;
    if (hasCapturedScope || ownerStamp !== undefined) {
      window.webContents.send('local-db:recent-workdirs:changed', { path }, ownerStamp);
    } else {
      window.webContents.send('local-db:recent-workdirs:changed', { path });
    }
  }
}

/**
 * worktree 回收真正跑完后通知本机所有窗口更新对应 session 的 worktree 缓存。
 *
 * 回收是下面 fire-and-forget 的异步链(动态 import → 关子进程 → git worktree remove →
 * 文件系统清理),store 条目被移除的时刻远晚于状态 IPC 返回。这条推送提供回收完成的
 * 权威时机；payload 保持为单个 sessionId，renderer 不需要重拉全表。
 *
 * 只广播给本机窗口、不进 device-link tap:控制端(手机/另一台桌面)的远程会话
 * worktree 元数据走 device-link 自己的镜像链路,不经本机 WorktreeContext。
 */
export function broadcastWorktreeChanged(sessionId: string): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(w)) continue;
    w.webContents.send('worktree:changed', { sessionId });
  }
}

/**
 * 会话 status 显式变为 deleted / archived 后的 worktree 回收调度(P0 重构:回收
 * 唯一驱动点,从 Maker onClose 迁到这里——close 是进程生命周期事件,/clear、鉴权
 * 重连、CLI 崩溃都会触发,不能当"用户不要工作区了"的信号)。
 *
 * fire-and-forget:回收失败不影响状态写库(启动期 reconcile 兜底 deleted 场景)。
 * 先关子进程再回收——Windows 下 CLI 子进程 cwd 在 worktree 内会锁目录。
 * 既有动态 import 避免 localDb → maker-host / worktree 的静态模块环(worktreeStore
 * 反向 import 本文件的 setWorktreePathInDb)。
 *
 * 只为真正进入低层 worktree 回收的 session 广播。普通通知任务没有 worktree，仍会
 * 完成 runtime / media / owner 扫描，但不会让 renderer 扫描全部 worktree。共享路径
 * 扫描若找到另一个终态 owner，则通知 owner 的 sessionId，而不是原任务的 sessionId。
 * 回收失败时仍广播：renderer 单条查询后会保留仍在 store 中的真实状态。
 */
export async function recycleSessionWorktreeForStatusChange(
  sessionId: string,
  status: unknown,
  capturedScope?: SessionRecycleScope,
): Promise<void> {
  if (status !== 'deleted' && status !== 'archived') return;
  // Capture before queueing: an account switch while waiting cannot redirect cleanup.
  try {
    const scope = capturedScope ?? captureSessionRecycleScope();
    await queueSessionWorktreeRecycle(() => recycleSessionWorktreeInQueue(sessionId, scope));
  } catch (error) {
    log.warn('worktree recycle scheduling postponed', {
      sessionId,
      code: (error as NodeJS.ErrnoException).code ?? 'unavailable',
    });
  }
}

async function recycleSessionWorktreeInQueue(
  sessionId: string,
  capturedScope: SessionRecycleScope,
): Promise<void> {
  const affectedWorktreeSessionIds = new Set<string>();
  try {
    const { ownerScope, mediaDb } = capturedScope;
    const ownerIsCurrent = (): boolean =>
      isOwnerScopeCurrent(ownerScope) && getDbClient().drizzle === mediaDb;
    if (!ownerIsCurrent()) return;
    const [mh, recycle] = await Promise.all([
      import('../../maker-host/index.js'),
      import('../../worktree/sessionRemovalRecycle.js'),
    ]);
    const isStillRemovable = async (id: string): Promise<boolean> =>
      ownerIsCurrent() && recycle.isSessionStillRemovable(id, mediaDb);
    const closeAndRecycle = async (targetSessionId: string, scanOwners: boolean): Promise<void> => {
      if (!(await isStillRemovable(targetSessionId))) return;
      // Settle preparation before taking the send route lock it may be waiting for.
      await cindyMakeManager.settleTasksForSession(targetSessionId);
      await withSessionRouteLock(targetSessionId, async () => {
        const shouldRecycle = await quiesceSessionBeforeWorktreeRecycle(targetSessionId, {
          isOwnerCurrent: ownerIsCurrent,
          isSessionStillRemovable: isStillRemovable,
          closeSession: async (id) => {
            await mh
              .getMakerIfReady()
              ?.closeSession(id)
              .catch(() => undefined);
          },
        });
        if (!shouldRecycle || !ownerIsCurrent()) return;
        await recycleCindyMakeTask(targetSessionId, mediaDb, ownerIsCurrent);

        // Keep irreversible cleanup under the same task route lock as the final
        // status check. A concurrent restore/start/send must not slip between
        // quiescence and ref/worktree deletion.
        await removeDeletedSessionMediaRefs(targetSessionId, mediaDb)
          .then((count) => {
            if (count > 0)
              log.info('session media refs removed', { sessionId: targetSessionId, count });
          })
          .catch((err) => {
            log.warn('session media ref cleanup failed', {
              sessionId: targetSessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          });
        if (!ownerIsCurrent()) return;
        if (recycle.hasRegisteredWorktreeForSession(targetSessionId)) {
          affectedWorktreeSessionIds.add(targetSessionId);
        }
        await recycle.recycleWorktreeForRemovedSession(targetSessionId, {
          scanOwners,
          db: mediaDb,
          isOwnerCurrent: ownerIsCurrent,
          isSessionRuntimeAlive: (candidateSessionId) =>
            mh.getMakerIfReady()?.isSessionAlive(candidateSessionId),
          recycleOwner: (ownerSessionId) => closeAndRecycle(ownerSessionId, false),
        });
      });
    };
    await closeAndRecycle(sessionId, true);
  } catch (err) {
    log.warn('worktree recycle after session status change failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  } finally {
    for (const affectedSessionId of affectedWorktreeSessionIds) {
      broadcastWorktreeChanged(affectedSessionId);
    }
  }
}

export function scheduleWorktreeRecycleForStatusChange(
  sessionId: string,
  status: unknown,
  capturedScope?: SessionRecycleScope,
): void {
  void recycleSessionWorktreeForStatusChange(sessionId, status, capturedScope);
}

// shadow savepoint 链(refs/cindy/savepoints/<sid>)刻意**不**挂 status 变化
// 即时清理:覆盖导入等流程会把旧会话瞬态置为 deleted、失败后经 journal 恢复,
// status 触发的 ref 删除与这类回滚天然竞态(删了就不可逆)。孤儿 ref 隐藏且
// 极小,统一由启动期 reconcileSavepointRefsForDeletedSessions() 清理——启动期
// 不存在进行中的瞬态软删流程。

/**
 * 会话 status 变化的订阅槽①旁路通知(archived → did-session-archived)。
 * 与 worktree 回收共用同三个调用点(update / patch-meta / 批量 setStatus),
 * 保证主 UI 归档、device-link 远程归档、MCP 批量归档都发得出事件。
 * fire-and-forget + 动态 import 防环;资格过滤(用户主会话)与订阅者快路径
 * 都在 cindy-brain 内部,这里零判断。
 */
function notifyGhostSessionStatusChange(
  sessionId: string,
  status: unknown,
  workingDir?: string | null,
): void {
  if (status === 'active' || status === 'archived') requestSessionArchiveSync();
  if (status !== 'archived') return;
  void import('../../cindy-brain/index.js')
    .then((m) =>
      m.notifyGhostSessionEvent('archived', {
        sessionId,
        ...(workingDir ? { workdir: workingDir } : {}),
      }),
    )
    .catch(() => {});
}

// REMOTE_PERSIST_FIELDS moved with persistSessionFields to ../sessionFieldPersistence.ts.

/**
 * 远程 set-*(model/providerId/effort/permission/fastMode/extraDirs)持久化回流。
 * 仅由 device-link dispatch 在「远程控制端调用 set-* 成功后」注入调用:被控端的 set-* 是
 * runtime-only(只改 maker-core 运行时 Session,不落库),这里补一次 DB 写,使被控端 DB 成为
 * 真相,控制端重读/收 patched 即拿到真值(取代控制端 settingsOverrides 乐观覆盖)。
 *
 * 不双写:本机会话的 settings 由 renderer 另调 sessions:update 持久化;远程会话才走这条
 * (两路按「本机 vs 远程会话」互斥)。故意**不暴露 IPC handler** —— 这不是远程可调 channel,
 * 只是 dispatch 的内部回流,不开放新的远程裸写面。
 */
/**
 * session-agent-switch:切换 agent 引擎的 DB 提交(单点,只被
 * sessionAgentSwitchHandler 调用,不暴露 IPC handler——agent_kind 不进任何
 * 通用 update 白名单,防裸写)。语义:
 *  - agent_kind / model 落新引擎值;providerId undefined = 不动,null = 显式清除;
 *  - sdk_session_id:缺省 / null = 清空,新引擎从全新原生会话开始(全量交接注入
 *    承接上下文);Phase 2 切回停泊引擎时传停泊的原生 session id,随后的
 *    bootstrap / lazy-create 走标准 resume 路径续接(增量交接补齐离开期间进展)。
 *    旧引擎的原生会话 id 绝不能原样残留——resume 会以错误引擎解释它(离场值
 *    快照存在边界行 fromSdkSessionId,即停泊绑定)。
 *  - 广播 sessions:patched:本机各窗口 sessionsStore/会话视图收敛 + device-link
 *    tap 让控制端镜像同步(agentKind 翻转驱动 capabilities 缓存按新 key 重取)。
 */
export async function applyAgentSwitchToSessionRow(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  modelChoiceCommit?: SessionModelChoiceCommit,
): Promise<void> {
  await applyAgentSwitchToSessionRowWithPorts(sessionId, patch, { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched }, modelChoiceCommit);
}

/** resume 停泊失败的原子 DB 回落,提交成功后再把 session 与边界新状态广播。 */
export async function applyAgentSwitchResumeFallbackAtomically(
  sessionId: string,
  boundaryClientId: string,
  content: unknown,
): Promise<void> {
  await applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, boundaryClientId, content, {
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, rebroadcastAgentSwitchBoundary, log,
  });
}

/**
 * Auto 权限分类器降级专用的条件持久化:仅当持久态仍为 'auto' 时把 permissionMode
 * 写成 'ask'(SQL 级 compare-and-swap)。用户在降级过程中并发手动切档时 UPDATE 不
 * 命中,回读到的用户选择原样保留,调用方据返回值决定是否广播降级/回滚 runtime。
 * 返回 true = 写库后(或并发用户恰好也切到 ask 时)持久态已是 'ask'。
 */
export async function persistSessionPermissionModeIfAuto(sessionId: string): Promise<boolean> {
  const ownerScope = captureOwnerScope();
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ permissionMode: 'ask' })
    .where(and(eq(sessions.id, sessionId), eq(sessions.permissionMode, 'auto')));
  const row = await db
    .select({ permissionMode: sessions.permissionMode })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get();
  const applied = row?.permissionMode === 'ask';
  if (applied && isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(sessionId, { permissionMode: 'ask' }, ownerScope);
  }
  return applied;
}

export async function persistSessionFields(
  sessionId: string,
  patch: Record<string, unknown>,
  options?: PersistSessionFieldsOptions,
): Promise<void> {
  return persistSessionFieldsWith({
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched,
    applyContextWindowBudget: () => registeredSessionIpcOpts.applyContextWindowBudget,
  }, sessionId, patch, options);
}

const MAX_LIMIT = 1000;

/**
 * 按 session id 查 desktop 端 sessions 表的产品快照。
 * 与 maker-core SessionMeta 不重叠 —— SessionMeta 故意不带 status (那是 desktop 产品语义)。
 * Resume 路径(scheduler runner / send_to_session)用它做归档/删除兜底和展示元数据返回。
 * 失败 swallow 返 null 而非抛 —— 调用方应当把 null 视作 NOT_FOUND, 由业务自己决定 fallback。
 */
/**
 * sessionId → remoteHostId 的进程内缓存 reader:session 的 remoteHostId 创建后
 * 不变,lazy resume 路径每次 send 都经过 ensureRemoteReadyForSessionStart,避免
 * 重复查库。查询成功(含行不存在)才缓存;DB 异常返回 null 但**不缓存** ——
 * 一次瞬时 DB 失败不该永久关闭该 session 的 remote ensure 兜底(否则远端
 * session 会被按本地会话处理远端 workingDir)。
 */
export function createSessionRemoteHostIdReader(): (sessionId: string) => Promise<string | null> {
  const cache = new Map<string, string | null>();
  return async (sessionId) => {
    if (cache.has(sessionId)) {
      return cache.get(sessionId) ?? null;
    }
    let value: string | null;
    try {
      const db = getDbClient().drizzle;
      const [row] = await db
        .select({ remoteHostId: sessions.remoteHostId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      value = normalizeRemoteHostId(row?.remoteHostId ?? null);
    } catch {
      return null;
    }
    cache.set(sessionId, value);
    return value;
  };
}

export { getSessionRowSnapshot, getSessionRowSnapshotStrict, type SessionRowSnapshot } from '../sessionDispatchSnapshot.js';

/**
 * 按 session id 查 fs 槽(意识写文件)守门要看的会话快照:workdir 位置、
 * permission 模式(claude / codex / pi 共用这一列,codex 的 approval/sandbox
 * 由它映射派生)、plan 开关、远程工作区标记。失败 swallow 返 null(调用方按
 * 「会话不存在」拒绝写入,不抛)。
 */
export { getSessionFsSnapshot } from '../sessionFsSnapshot.js';

export async function touchSessionActivityInDb(
  id: string,
  atMs = Date.now(),
  skipActiveGoal = false,
): Promise<void> {
  if (isEndedWriteSuppressed()) return;
  const ownerScope = captureOwnerScope();
  try {
    const updated = await writeSessionListActivity(getDbClient(), id, atMs, skipActiveGoal);
    if (updated[0]?.lastActivityAt != null && isOwnerScopeCurrent(ownerScope)) {
      broadcastSessionPatched(id, {
        lastActivityAt: new Date(updated[0].lastActivityAt).toISOString(),
        updatedAt: new Date(updated[0].updatedAt).toISOString(),
      }, ownerScope);
    }
  } catch (error) {
    log.warn('Failed to persist session list activity', { sessionId: id, error: String(error) });
  }
}

/**
 * 内部 API：标记用户显式发送时间，同时推进列表最近活动时间。
 *
 * 过去这一步由 renderer 在 sendMessage 里直接调 IPC。队列 / 插话迁到 main 事务
 * 协调器后，renderer 只发 intent，真正“这条输入已进入事务”的时间必须跟 main
 * 状态机同源，否则 retry / rollback 时会出现 DB 已 bump 但输入没有被接受的分裂。
 */
export async function touchUserSendInDb(id: string, atMs?: number): Promise<void> {
  invalidateSessionGetFlight(id);
  const ownerScope = captureOwnerScope();
  const ts =
    typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  // 原子 guard：单条 UPDATE + WHERE 代替 SELECT→条件判断→UPDATE 三步走。
  // 旧实现存在 TOCTOU 竞态：两个并发调用（如 scheduler fire + 手动发送）都可能
  // 通过旧值检查后都执行 UPDATE，后写入的更早时间戳会覆盖已写入的更新值。
  // WHERE 条件由 SQLite 行锁原子执行，消除竞态窗口。
  // updatedAt 用 MAX 防止 run 完成路径写入 finishedAt 后被更早的 firedAt 回退。
  // 保留 updatedAt 的既有写入；列表活动时间与真人发送时间在同一条 UPDATE 中推进。
  let updated: Awaited<ReturnType<typeof touchUserSendRow>>;
  try {
    updated = await touchUserSendRow(db, id, ts);
  } finally {
    invalidateSessionGetFlight(id);
  }
  if (updated.length === 0) return;
  // 广播 sessions:patched,让 renderer 把刚发过消息的会话从「草稿(未分类)」即时重归到
  // 项目分组下(projectGrouping 的草稿兜底:userSendAt==null && messages==0 → unclassified)。
  //   - 本机会话:renderer 在 sendMessage 里已乐观 patchLocal(userSendAt),这条是权威确认(幂等)。
  //   - device-link 远程会话:控制端是在**被控端** enqueue 时才 bump userSendAt,被控端自己的
  //     renderer 不会乐观更新 —— 没有这条广播,被控端 sidebar 会把控制端新建的远程会话一直
  //     当草稿挂在项目外。经 device-link tap 同时把权威 userSendAt 推给控制端,两端收敛。
  // userSendAt 按 renderer 约定用 ISO 字符串(与 sessionToCamel 的 msToIso 对齐)。
  if (isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(
      id,
      {
        userSendAt: new Date(updated[0].userSendAt!).toISOString(),
        lastActivityAt: new Date(updated[0].lastActivityAt!).toISOString(),
        updatedAt: new Date(updated[0].updatedAt).toISOString(),
      },
      ownerScope,
    );
  }
  await recordRecentWorkdirForSend({
    updated,
    ts,
    dbClient,
    ownerScope,
    touchRecentWorkdir: (...args) => touchRecentWorkdir(...args),
    broadcastRecentWorkdirsChanged,
  });
}

/**
 * 未发送任务转为普通任务（第一次发送）：补做建任务时延后的副作用，并让控制端看到它。
 * 不是未发送任务时什么都不做。最近项目由随后的 touchUserSend 照常记录。
 */
const sessionDraftPorts = {
  emitSessionCreated: (...args: Parameters<typeof emitSessionCreated>) => emitSessionCreated(...args),
  emitSessionListChangedLocally: (...args: Parameters<typeof emitSessionListChangedLocally>) => emitSessionListChangedLocally(...args),
  notifyPluginSessionCreated: (input: { sessionId: string; workdir?: string }) => {
    void import('../../cindy-brain/index.js').then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
  },
};
export const commitProvisionalSession = (sessionId: string) => commitSessionDraft(sessionId, sessionDraftPorts);
export const discardProvisionalSessionRow = (sessionId: string) => discardSessionDraft(sessionId, sessionDraftPorts);

/** fork 出来的会话的占位标题前缀("[Fork] …" / "[Fork·已剥离] …")。 */
const FORK_PLACEHOLDER_TITLE_PREFIX = '[Fork';

type UserTitleListener = (sessionId: string, owner: ReturnType<typeof readCurrentDbClientSnapshot>) => void;
let _onUserTitleWritten: UserTitleListener | null = null;

/**
 * 注入「用户手动写过标题」的通知(传 null 清除;由 maker-ipc 的自动起名模块注册)。
 *
 * 为什么条件写不够:`persistSessionTitleIfStillDraft` 靠 `WHERE title = 期望值` 实现
 * user rename wins,但用户把标题改成**与占位逐字相同**的串时这条件仍然成立,随后的
 * 智能标题会把他刚保存的名字覆盖掉(PR #510 review P1)。`sessions` 表没有「谁写的」
 * 这一列,所以由改名出口显式说一声,自动起名据此收手。
 */
type StartupAutoResumeSummaryReader = () => Promise<{
  mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
  count: number;
}>;
let startupAutoResumeSummaryReader: StartupAutoResumeSummaryReader | null = null;

/** Inject the main-process startup interrupted-task auto-resume summary reader without circular imports. */
export function setStartupAutoResumeSummaryReader(reader: StartupAutoResumeSummaryReader | null): void {
  startupAutoResumeSummaryReader = reader;
}

type StartupAutoResumeCoveredReader = (sessionIds: readonly string[]) => Promise<ReadonlySet<string>>;
let startupAutoResumeCoveredReader: StartupAutoResumeCoveredReader | null = null;

/**
 * Inject the main-process lookup of interrupted tasks that startup auto-resume already continues.
 * The batch resume dialog offers every other interrupted task (Orca Workers, remote Leads, tasks
 * auto-resume skipped or failed), so the regression from #15316 does not leave them unattended.
 */
export function setStartupAutoResumeCoveredReader(reader: StartupAutoResumeCoveredReader | null): void {
  startupAutoResumeCoveredReader = reader;
}

export function setOnUserSessionTitleWritten(fn: UserTitleListener | null): void {
  _onUserTitleWritten = fn;
}

/** 用户改名出口统一调这个(自动起名自己的写入**不**调)。 */
function noteUserTitleWritten(sessionId: string, owner: ReturnType<typeof readCurrentDbClientSnapshot>): void {
  try {
    _onUserTitleWritten?.(sessionId, owner);
  } catch {
    // 自动起名是附属功能,通知失败不该影响改名主流程。
  }
}

/**
 * 自动标题的资格检查:title 仍是系统占位。系统占位有三种 ——
 *
 *   1. `DEFAULT_DRAFT_SESSION_TITLE`:建会话时的默认标题;
 *   2. fork 占位("[Fork…" 前缀 **且** 有 parentSessionId):fork 会话天然带历史
 *      消息,要在用户发出第一句话时才被替换。额外要求 parentSessionId,避免用户
 *      手动改名成 "[Fork] ..." 的普通会话被误判成占位;
 *   3. `synthesizedPlaceholder`:调用方上次为纯附件消息写入的合成占位(文件名 /
 *      「图片」等),让「先只贴图、后打字」的会话在用户打字时把标题换成他写的内容。
 *
 * 只看标题、不要求「零消息且无 userSendAt」:首条输入是纯附件(无文本)时会话已经
 * 有消息和 userSendAt,旧口径会让它永久停在 "New Maker"。标题仍是系统占位本身就
 * 等价于「既没被自动起名、也没被用户改名」,足以作为门槛。
 */
export interface OverwritableAutoTitleTarget {
  /** 当前可覆写的标题 —— 直接用作条件写的期望值。 */
  title: string;
  /**
   * DB 里的权威 agentKind。**不要信调用方快照**:另一个窗口或设备切过 agent 时,
   * 入队时构建的 createOpts 可能已经过期(lazy-create 的
   * `reconcileCreateOptsAgainstDb` 处理的正是同一类漂移),用错 agent 会让标题
   * 走错供应商 —— 纯 Codex / 纯 Claude 用户会因此只拿到 fallback 标题。
   * null = 插件引擎任务：只用辅助模型，不回落到任何内置引擎。
   */
  agentKind: 'claude-code' | 'codex' | 'pi' | null;
  /**
   * 是否仍停在建会话时的裸默认标题。合成占位(纯附件消息)只允许覆写这一种 ——
   * fork 占位与上一条附件写下的合成占位都要保留到用户真正打字为止。
   */
  isDefaultDraftTitle: boolean;
}

export async function getOverwritableAutoTitle(
  id: string,
  synthesizedPlaceholder?: string | null,
): Promise<OverwritableAutoTitleTarget | null> {
  const db = getDbClient().drizzle;
  const row = await selectSessionWithCount(db, id);
  if (!row) return null;
  // 插件引擎任务只用辅助模型起名(null)，不把对话交给另一个引擎。
  const agentKind =
    row.agentKind === 'acp' ? null
      : row.agentKind === 'codex' || row.agentKind === 'pi' ? row.agentKind : 'claude-code';
  const overwritable =
    row.title === DEFAULT_DRAFT_SESSION_TITLE ||
    (!!row.parentSessionId && row.title.startsWith(FORK_PLACEHOLDER_TITLE_PREFIX)) ||
    (!!synthesizedPlaceholder && row.title === synthesizedPlaceholder);
  if (!overwritable) return null;
  return {
    title: row.title,
    agentKind,
    isDefaultDraftTitle: row.title === DEFAULT_DRAFT_SESSION_TITLE,
  };
}

/**
 * 布尔版资格检查(给 enqueue 前的廉价预检用)。真正执行起名的路径用
 * {@link getOverwritableAutoTitle},因为它还要拿当前标题当条件写的期望值 ——
 * fork 占位与合成占位都不等于草稿默认值,猜期望值会让写入直接落空。
 */
export async function isUntitledSessionAwaitingAutoTitle(
  id: string,
  synthesizedPlaceholder?: string | null,
): Promise<boolean> {
  return (await getOverwritableAutoTitle(id, synthesizedPlaceholder)) !== null;
}

/**
 * 自动标题落库出口。只在 title 仍等于 `expectedTitle` 时写入,避免后台标题覆盖
 * 用户手动改名。
 *
 * `expectedTitle` 默认是草稿占位;远控立即占位链路在写完占位后,用占位串作为
 * 期望值再写智能标题——用户在等待窗口内手动改名时期望值不匹配,写入被拒绝。
 */
export async function persistSessionTitleIfStillDraft(
  sessionId: string,
  title: string,
  expectedTitle: string = DEFAULT_DRAFT_SESSION_TITLE,
): Promise<boolean> {
  const ownerScope = captureOwnerScope();
  const cleanTitle = normalizeAutoTitle(title);
  if (!cleanTitle || cleanTitle === DEFAULT_DRAFT_SESSION_TITLE) return false;

  const db = getDbClient().drizzle;
  // 目标值与期望值相同 → UPDATE 无事可做,但**不能凭期望值直接报成功**:期望值
  // 可能已经过期(用户在资格检查之后手动改了名),那时库里根本不是这个标题。
  // 读一次真实标题再回答,避免调用方把"没写成"当成"已写入"(PR #510 review)。
  if (cleanTitle === expectedTitle) {
    const current = await selectSessionWithCount(db, sessionId);
    return !!current && current.title === cleanTitle;
  }

  const setObj = sessionPatchToRow({ title: cleanTitle, titleSource: 'auto' }, { bumpUpdatedAt: false });
  await db
    .update(sessions)
    .set(setObj)
    .where(and(eq(sessions.id, sessionId), eq(sessions.title, expectedTitle)));

  const row = await selectSessionWithCount(db, sessionId);
  if (!row || row.title !== cleanTitle) return false;

  const updated = sessionToCamel(row);
  notifyAgentIslandSessionPatch(updated.id, {
    status: updated.status,
    title: updated.title,
    workingDir: updated.workingDir,
    workspaceKind: updated.workspaceKind,
  });
  if (isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(sessionId, { title: cleanTitle }, ownerScope);
  }
  return true;
}

/**
 * `/clear` 权威落库出口。
 *
 * 本机会话历史上由 renderer 在 clearSession 后调 sessions:update 写库；device-link
 * 远程会话的 renderer 在控制端，不能写被控端 DB，所以远程 invoke 必须在被控端 main
 * 补这一步。广播让被控端窗口和控制端镜像都收敛到同一个 clearedAt 边界。
 */
export async function clearSessionContextInDb(sessionId: string, atMs?: number): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  clearSessionRuntimeRouteChange(sessionId);
  const ownerScope = captureOwnerScope();
  const ts =
    typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
  // Device-link /clear has no local renderer sessions:update call to populate
  // the main-process background-event boundary. Advance it before the DB await
  // so persistence failure still keeps old late events behind the clear.
  noteSessionClearBoundary(sessionId, ts);
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({
      sdkSessionId: null,
      codexPlanJson: null,
      // Concurrent /clear calls may finish their DB awaits out of order. Keep
      // both persisted boundaries monotonic so the older completion cannot
      // make pre-clear history visible again or invalidate a newer input token.
      clearedAt: sql<number>`MAX(COALESCE(${sessions.clearedAt}, 0), ${ts})`,
      updatedAt: sql<number>`MAX(COALESCE(${sessions.updatedAt}, 0), ${ts})`,
      listPreview: null,
      listPreviewRole: null,
    })
    .where(eq(sessions.id, sessionId));
  const [updated] = await db
    .select({ clearedAt: sessions.clearedAt, updatedAt: sessions.updatedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const effectiveClearedAt = updated?.clearedAt ?? ts;
  if (isOwnerScopeCurrent(ownerScope)) void recoverGeneratedImagesForHistory(sessionId).catch(() => undefined);
  const effectiveUpdatedAt = updated?.updatedAt ?? effectiveClearedAt;
  // Concurrent clears can make SQLite return a newer monotonic boundary than
  // this request supplied. Mirror the effective value into the in-memory gate.
  noteSessionClearBoundary(sessionId, effectiveClearedAt);
  try {
    await removeTurnChangeSetsForSession(sessionId);
  } catch (error) {
    log.warn('turn change-set cleanup after clear failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  void recomputePrRefsForSession(sessionId).catch(() => undefined);
  if (isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(
      sessionId,
      {
        sdkSessionId: null,
        clearedAt: new Date(effectiveClearedAt).toISOString(),
        updatedAt: new Date(effectiveUpdatedAt).toISOString(),
        preview: null,
        runtimeLastRouteChange: null,
      },
      ownerScope,
    );
    broadcastSubagentRunsInvalidated(sessionId, ownerScope);
  }
}

/**
 * registerSessionIpc 收到的运行时依赖(closeIdleSessionForMove 等)。MCP 会话操作工具
 * 不经 IPC 直接调 updateSessionInDb 时沿用同一份,保证与 renderer 路径行为一致。
 */
let registeredSessionIpcOpts: RegisterSessionIpcOpts = {};

export function registerSessionIpc(
  readSessionListLogScope: () => string | null = () => null,
  opts: RegisterSessionIpcOpts = {},
): void {
  registeredSessionIpcOpts = opts;
  configureProvisionalSessions(() => app.getPath('userData'), {
    // Windows that listed before the sweep finished drop the deleted leftover.
    onSwept: (sessionId) => emitSessionListChangedLocally(sessionId),
  });
  // 收尾落库后一次同步开始和结束时间。侧栏快照可能取于静默续跑开始前，
  // 或取于「done → ended 落库」之间。注入回调避免与 sessionActiveTurn 循环依赖。
  setOnSessionTurnEndedPersisted(
    (sid, patch, capturedOwnerScope) =>
      broadcastSessionPatched(
        sid,
        patch,
        capturedOwnerScope as OwnerScope | undefined,
      ),
    captureOwnerScope,
  );
  ipcMain.handle(
    'local-db:sessions:list',
    async (event, limit: unknown, status: unknown, options: unknown) => {
      const startedAt = performance.now();
      const usageHistory = shouldUseUsageHistoryQuery(options);
      // The usage-history branch is an unbounded privileged read. Keep the
      // legacy capped list available to device-link's synthetic event, but do
      // not let an untrusted renderer turn the new branch into a full-table
      // session disclosure.
      if (usageHistory) assertTrustedAppRendererEvent(event);
      const ownerScope = captureSessionReadOwner();
      const snapshot = readCurrentDbClientSnapshot();
      const db = snapshot?.client.drizzle ?? getDbClient().drizzle;
      const userId = snapshot?.userId ?? readCurrentDbClientUserId();
      const clientEpoch = snapshot?.clientEpoch ?? 0;
      // sidebar-card-mode: 首次 list(db 必然 ready)触发一次置顶摘要回填——
      // 老置顶会话没有 turn-done 触发点。模块内部 once 守卫 + 串行 + swallow。
      void import('../../sessionTaskSummary.js').then((m) => m.backfillPinnedSessionSummaries());
      // 首次 list 即账号库就绪:预热 session 标记索引(插件后台隐藏 + 消息免打扰),
      // 灵动岛/通知的同步判定从此可用。
      void ensureSessionFlagRegistryLoaded();
      // 同一时机清掉上次运行没来得及删的未发送任务；先等它清完再读列表，残留不会被列出来。
      // 每个账号库只真正清理一次，之后直接返回同一个结果。
      await sweepLeftoverProvisionalSessions().catch(() => undefined);
      assertSessionReadOwnerCurrent(ownerScope);
      // 同步对账异步 worktree 创建态：上次运行中断的 provisioning 转为 failed 并继续锁队列。
      void import('../../maker-ipc/register.js')
        .then((m) => m.getHandoffProvisioningService()?.reconcileForCurrentOwner())
        .catch(() => undefined);
      const cap = clampLimit(limit, 20);
      const includePinned = shouldIncludePinnedSessions(options);
      const fresh = shouldBypassSessionListSingleFlight(options);
      const rawBefore = options && typeof options === 'object' ? (options as { before?: unknown }).before : undefined;
      let before: { updatedAt: number; id: string } | undefined;
      if (rawBefore !== undefined) {
        // Pagination is local renderer-only until remote capability negotiation exists.
        assertTrustedAppRendererEvent(event);
        const value = requireObject(rawBefore, 'before');
        if (typeof value.updatedAt !== 'number' || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0
          || typeof value.id !== 'string' || !value.id || value.id.length > 200 || usageHistory || includePinned) {
          throwIpcError('INVALID_PARAMS', 'Invalid session list cursor');
        }
        before = { updatedAt: value.updatedAt, id: value.id };
      }

      const rawIds = options && typeof options === 'object' ? (options as { ids?: unknown }).ids : undefined;
      let ids: string[] | undefined;
      if (rawIds !== undefined) {
        // Exact-subset pagination remains local-only, like the continuation cursor.
        assertTrustedAppRendererEvent(event);
        if (!Array.isArray(rawIds) || rawIds.length > 10_000 || usageHistory || includePinned) {
          throwIpcError('INVALID_PARAMS', 'Invalid session list IDs');
        }
        ids = [...new Set(rawIds.map((id, index) => {
          const value = requireString(id, `ids[${index}]`);
          if (value.length > 256) throwIpcError('INVALID_PARAMS', 'Session list ID too long');
          return value;
        }))];
      }

      // 支持 Sidebar Filter 的 Active/Archived/All status 过滤。
      //   - 'active' / 'archived' → WHERE status = ?
      //   - 'all' / undefined / 其它非法值 → WHERE status != 'deleted'
      //     （deleted 是软删除墓碑，对所有筛选都应不可见——与 server 端
      //      listSessions 行为一致：'all' 白名单 ['active','archived']）
      const statusFilter: 'active' | 'archived' | null =
        status === 'active' || status === 'archived' ? status : null;
      const loadRows = async () => {
        if (ids?.length === 0) return [];
        const rows = await settleSessionRead(ownerScope, selectOrdinarySessionListRows(db, { cap, statusFilter, includePinned, before, ids, includePluginSession: true }));
        scheduleSessionListProjectionBackfill(rows);
        return rows.map((row) =>
          projectSessionReadResult(flattenSessionReadRow(row), opts.resolveContextWindow),
        );
      };
      const loadUsageHistoryRows = async () => {
        // 用量历史的“最耗任务”必须覆盖整个会话表，再由 renderer 按所选日历范围
        // 精确筛选；不能复用侧栏按 updatedAt 截断的 1000 行列表。这里刻意不算
        // messageCount / preview，避免为统计页引入整库 messages 扫描。
        const sourceFilter = inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES);
        const statusWhere = () =>
          statusFilter ? eq(sessions.status, statusFilter) : ne(sessions.status, 'deleted');
        const rows = await settleSessionRead(ownerScope, selectSessionUsageRows(db, and(sourceFilter, statusWhere())));
        return rows.map((row) =>
          sessionUsageToCamel(projectSessionContextWindow(row, opts.resolveContextWindow)),
        );
      };
      // key 用同一快照上的 userId + clientEpoch + 归一化参数。
      // forceRefresh / status 重拉带 fresh，不并入写前那次查询。
      const loaded = await settleSessionRead(ownerScope, usageHistory
        ? loadUsageHistoryRows()
        : userId && !fresh && !before && !ids
          ? runSessionListSingleFlight(
              scopedSessionFlightKey(ownerScope, buildSessionListFlightKey({
                userId,
                clientEpoch,
                cap,
                statusFilter,
                includePinned,
              })),
              loadRows,
            )
          : loadRows());
      // 未发送任务只出现在本机任务列表里，手机 / 其它电脑在它第一次发送后才看到。
      // 在 single-flight 之外过滤：同一次查询可能同时供本机与控制端使用。
      const result = isDeviceLinkInvoke()
        ? ((loaded as Array<{ id: string }>).filter((row) => !isProvisionalSession(row.id)) as typeof loaded)
        : loaded;
      const finishedAt = performance.now();
      const filter = statusFilter ?? 'all';
      const elapsedMs = Math.round(finishedAt - startedAt);
      const fields = JSON.stringify({
        event: 'localDb.sessions.list.done',
        filter,
        cap: usageHistory ? 'all' : cap,
        usageHistory,
        includePinned,
        rows: result.length,
        queryElapsedMs: elapsedMs,
        mapElapsedMs: 0,
        elapsedMs,
      });
      const logScope = readSessionListLogScope() ?? 'unscoped';
      const logKey = `${logScope}:${filter}:${includePinned ? 'pinned' : 'plain'}`;
      if (!initialSessionListLogged.has(logKey) || elapsedMs >= SLOW_SESSION_LIST_MS) {
        initialSessionListLogged.add(logKey);
        log.info(fields);
      } else {
        log.debug(fields);
      }
      return result;
    },
  );

  ipcMain.handle('local-db:sessions:create', async (event, body) => {
    assertTrustedAppRendererEvent(event);
    return createUserSession(body, {
      senderId: event.sender.id,
      userDataDir: app.getPath('userData'),
      localPluginWorktrees: opts.localPluginWorktrees,
      notifyPluginSessionCreated: (input) => {
        void import('../../cindy-brain/index.js').then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
      },
    });
  });

  // interrupted-turn-resume:「疑似中断」(startedAt > endedAt)的 active 会话 id。
  // ⚠️ 只在**启动首拉**时消费:该判定对正在跑的 turn 天然成立,只有启动时刻才能
  // 断定飞行中的 turn 来自上一个进程。周期性重跑会把运行中的会话误判为中断。
  ipcMain.handle('local-db:sessions:interrupted-pending', async () => {
    // Interruptions being continued automatically after restart are shown as waiting, not red;
    // the registry pushes `interruptedTurnStartedAt` back if that continuation fails.
    const ownerScope = captureSessionReadOwner();
    const rows = await settleSessionRead(ownerScope, listInterruptedPendingRows());
    return rows.filter(({ sessionId, startedAt }) => !isHostAutoContinuePending(sessionId, startedAt)).map(({ sessionId }) => sessionId);
  });

  // 启动「继续上次中断的任务」弹窗:同一批中断会话,附中断时间与中断那一轮最后一次
  // 工具调用的文案(与灵动岛同源)。查询带 bootAt 守卫,任何时刻调用都不会把本进程
  // 正在跑的 turn 算进来。只服务本机顶层 renderer,不进 device-link allowlist。
  ipcMain.handle('local-db:sessions:interrupted-resume-candidates', async (event) => {
    assertTrustedAppRendererEvent(event);
    const listCandidates = () => listInterruptedResumeCandidateRows(
      ({ botId, role, profileStatus }) =>
        botSessionInputBlockReason({ source: 'bot', role, profileStatus }) === null
        && !isShadowedCompanionSession({ role, botId }, isCompanionShadowed),
    );
    let rows = await listCandidates();
    let covered: ReadonlySet<string> | null = null;
    if (rows.length > 0 && startupAutoResumeCoveredReader) {
      covered = await startupAutoResumeCoveredReader(rows.map((row) => row.sessionId));
      // The coverage wait can last up to the stagger window; tasks resumed meanwhile (e.g. a Worker
      // re-dispatched by its auto-resumed Lead) are no longer interrupted, so re-read before offering.
      rows = await listCandidates();
    }
    const wording = createLocalizedToolRowWording();
    return rows.filter((row) => !covered?.has(row.sessionId)).map(({ sessionId, interruptedAt, lastToolUse }) => ({
      sessionId,
      interruptedAt,
      activity: lastToolUse
        ? (formatIslandToolDetail(lastToolUse.toolName, lastToolUse.input, { wording })
          ?? lastToolUse.toolName)
        : null,
    }));
  });

  // 启动期无人值守中断任务自动恢复结果（在线已自动错峰继续 / 离线已挂网络恢复等待 / 总开关关闭）。
  ipcMain.handle('local-db:sessions:startup-auto-resume-summary', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (!startupAutoResumeSummaryReader) {
      return { mode: 'none' as const, count: 0 };
    }
    return startupAutoResumeSummaryReader();
  });

  // 「尾部停在未 dismissed 错误行」的 active 会话 id —— 红点派生的周期性重算源。
  // 与中断腿不同,这条判定与 turn 是否在跑无关(turn 一跑起来就会插入新的 user 行,
  // error 行不再是尾行,自然不命中),因此可以在每个收敛触发点安全重跑。
  // 故意**不**进 device-link allowlist:renderer 只查本机(远程会话的告警由被控端
  // 自己的派生收敛负责,控制端的处置动作经既有 ack-interrupted / dismiss-error 窄写
  // 落被控端 DB 后触发)。没有跨端调用方就不扩协议面。
  // sender guard:新增 handler 一律验证来源(electron-security-and-process-boundaries.md
  // §5 —— 存量未迁完不构成新 handler 省略校验的理由)。这两个 channel 都**不在**
  // device-link allowlist 里,只由本机顶层 renderer 调用,所以 guard 不会挡掉隧道
  // dispatch;将来若要放行跨端,必须连这道 guard 一起重新设计。
  ipcMain.handle('local-db:sessions:error-tail-pending', async (event) => {
    assertTrustedAppRendererEvent(event);
    return listErrorTailPendingSessionIds();
  });

  // 批量处置未处理告警(自动化分组右键「全部标为已读」)。红点是告警的派生投影,
  // 光清角标会被下一次重算打回来 —— 所以这个入口必须做真正的处置,与用户在横幅上
  // 点「忽略」等价:错误尾行 merge dismissed:true(复用 dismissErrorMessage,带 peer
  // 广播),中断态写 last_turn_ended_at 消化掉。
  // 只处置**当前真的命中告警**的会话:一次全量查询后按传入集合取交集,避免对
  // 无告警会话空写 lastTurnEndedAt 造成无意义的 patch 广播。
  // 输入有界(review 反馈):不接受无上限数组,也不静默吞掉畸形元素 —— 越界或元素
  // 不合法直接 INVALID_PARAMS 拒绝,避免异常调用方让 main 侧分配任意大的集合并跑
  // 一轮数据库写。上限取 sidebar 可能的自动化会话量级的宽松倍数。
  const MAX_DISMISS_SESSION_IDS = 500;
  // 单个 id 也要有界:session id 是 UUID / cuid(≤ 36 字符),128 是宽松上限。
  // 只限数组长度不够 —— 500 个超长字符串同样能让 main 侧白留一大块内存并做无谓比较。
  const MAX_SESSION_ID_LENGTH = 128;
  ipcMain.handle('local-db:sessions:dismiss-pending-alerts', async (event, ids: unknown) => {
    // 认证来源再做任何写:payload 有界 ≠ 来源可信(见上方 guard 说明)。
    assertTrustedAppRendererEvent(event);
    if (!Array.isArray(ids)) throwIpcError('INVALID_PARAMS', 'sessionIds 必须是数组');
    if (ids.length > MAX_DISMISS_SESSION_IDS) {
      throwIpcError('INVALID_PARAMS', `sessionIds 超过上限 ${MAX_DISMISS_SESSION_IDS}`);
    }
    for (const id of ids) {
      const sid = requireString(id, 'sessionId');
      if (sid.length > MAX_SESSION_ID_LENGTH) {
        throwIpcError('INVALID_PARAMS', `sessionId 超过长度上限 ${MAX_SESSION_ID_LENGTH}`);
      }
    }
    const wanted = new Set(ids as string[]);
    if (wanted.size === 0) return { dismissed: 0, processed: [], failed: [] };
    for (const id of wanted) invalidateSessionGetFlight(id);
    const [tailRows, interruptedRows] = await Promise.all([
      listErrorTailPendingRows(),
      listInterruptedPendingRows(),
    ]);
    // 回报**确切处置成功的 id**(processed),不让调用方用「不在 failed 里」推断成功:
    // 请求集合里可能有本 handler 根本不处理的告警来源(典型是 WorktreeRestoreBanner
    // 打的红点 —— 它不进错误尾行/中断查询),那些会话既不成功也不失败。按「非 failed
    // 即成功」清点会抹掉它们的红点,而 worktree 告警又不在重算范围内、恢复不了
    // (PR #879 review P1)。
    const processed = new Set<string>();
    const failed = new Set<string>();
    for (const row of tailRows) {
      if (!wanted.has(row.sessionId)) continue;
      try {
        const updated = await dismissErrorMessage(row.sessionId, row.clientId);
        if (updated) processed.add(row.sessionId);
        else failed.add(row.sessionId);
      } catch {
        failed.add(row.sessionId);
      }
    }
    for (const row of interruptedRows) {
      if (!wanted.has(row.sessionId)) continue;
      // CAS 写:带上快照里的 startedAt。快照之后若该会话已启动新 turn,条件不匹配、
      // 不写入 —— 否则会把刚启动的活跃 turn 记成已收尾,它真被中断时下次启动检测不到
      // (PR #879 review P1)。返回值已含读回校验。
      const landed = await ackSessionTurnEndedIfUnchanged(row.sessionId, row.startedAt);
      if (landed) processed.add(row.sessionId);
      else failed.add(row.sessionId);
    }
    // 同一会话两条腿都命中时,任一失败即整体算失败(它仍有未处置的告警)。
    for (const id of failed) processed.delete(id);
    return { dismissed: processed.size, processed: [...processed], failed: [...failed] };
  });

  // interrupted-turn-resume:用户对「疑似中断」提示点「忽略」/「继续」——写一次
  // 正常收尾时刻,startedAt > endedAt 不再成立,banner 与红点跨重启不复现。
  // 幂等窄写,device-link 远程会话经隧道调用(allowlist 收录)。
  ipcMain.handle('local-db:sessions:ack-interrupted', async (_e, id: unknown) => {
    const sid = requireString(id, 'id');
    invalidateSessionGetFlight(sid);
    // renderer 的「忽略」立即走本 IPC；「继续任务」由执行端 maker send 事务 /
    // coordinator 在 dispatch 成功后用进入 vendor 前冻结的本机时间戳直调 durable 写。
    // awaited 版:等落库完成才广播 / 返回 —— 用户点忽略后立刻退出/重载时,写不能
    // 还停在内存链上,否则重启后同一提示复现(review P2)。
    // 广播不在此显式调用:ended 落库即经 setOnSessionTurnEndedPersisted 注入的回调
    // 广播(见 registerSessionIpc 头部注入点),ack 路径 await 写链完成,返回前广播
    // 必已发出 —— 其它窗口 / device-link 控制端的 session 快照 merge 后 banner 判定
    // 自动熄灭,启动红点也靠这条 patch 收敛(useInterruptedSessionsAttention)。
    try {
      await ackSessionTurnEndedDurable(sid);
    } finally {
      invalidateSessionGetFlight(sid);
    }
    return { ok: true };
  });

  // Bounded reconciliation read: same metadata/count/preview as GET, one DB RPC.
  // Omitted rows mean missing or remotely hidden; the tunnel filters visibility.
  ipcMain.handle('local-db:sessions:get-many', async (event, value: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    // A tagged first argument makes older hosts reject this read before loading any message preview.
    if (value && typeof value === 'object' && 'projection' in value && value.projection === SESSION_STATUS_PROJECTION) {
      const peer = getDeviceLinkInvokeContext();
      if (peer?.sharedTask || isScopedPeer(peer?.controllerDeviceId)) throwIpcError('PERMISSION_DENIED', 'An account-owned link is required');
      const ids = parseSessionStatusIds('ids' in value ? value.ids : undefined);
      if (!ids) throwIpcError('INVALID_PARAMS', 'Invalid session status ids');
      if (!opts.readSessionStatuses) throwIpcError('UNSUPPORTED_CAPABILITY', 'Sidebar status is unavailable');
      const ownerScope = captureSessionReadOwner();
      return { sessions: await settleSessionRead(ownerScope, opts.readSessionStatuses(ids)) };
    }
    if (!Array.isArray(value) || value.length > SESSION_READ_BATCH_LIMIT) {
      throwIpcError(
        'INVALID_PARAMS',
        `sessionIds must be an array of at most ${SESSION_READ_BATCH_LIMIT} ids`,
      );
    }
    const ids = [...new Set(value.map((id) => requireString(id, 'sessionId')))];
    if (!ids.length) return [];
    const ownerScope = captureSessionReadOwner();
    const db = getDbClient().drizzle;
    const [rows, attachedIds] = await settleSessionRead(ownerScope, Promise.all([
      selectSessionsByIds(db, ids, true),
      selectImAttachedSessionIds(db, ids),
    ]));
    return rows.map((row) => {
      const projected = projectSessionReadResult(row, opts.resolveContextWindow);
      return {
        ...projected,
        // A missed clear push must still revoke an older route change on the
        // controller. The batch path does not scan history for every row.
        ...(row.clearedAt != null && !projected.runtimeLastRouteChange
          ? { runtimeLastRouteChange: null }
          : {}),
        imAttached: attachedIds.has(row.id),
      };
    });
  });

  ipcMain.handle('local-db:sessions:get', async (_e, id: unknown) => {
    const sid = requireString(id, 'id');
    const ownerScope = captureSessionReadOwner();
    const snapshot = readCurrentDbClientSnapshot();
    const dbClient = snapshot?.client ?? getDbClient();
    const userId = snapshot?.userId ?? readCurrentDbClientUserId();
    const clientEpoch = snapshot?.clientEpoch ?? 0;
    const callerScope = isDeviceLinkInvoke() ? 'remote' : 'local';
    const loadSession = async () => {
      const [row, imAttached] = await settleSessionRead(ownerScope, Promise.all([
        selectSessionWithCount(dbClient.drizzle, sid, true),
        isSessionImAttachedInDb(dbClient.drizzle, sid),
      ]));
      if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
      const timing = getSilentContinuationTiming(sid, row.activeTurnStartedAt, dbClient);
      const projected = projectSessionDetail(row, opts.resolveContextWindow, timing?.startedAt ?? undefined, timing?.settledEndAt);
      // A restarted host has no runtime memory. Reuse this single-session read's
      // existing RPC to recover a visible boundary, with no additional remote call.
      // Empty tasks cannot hold an agent_switch row; pass the already-loaded clearedAt
      // so the lookup avoids a redundant sessions SELECT and hits its revision cache.
      const candidateRouteChange = projected.runtimeLastRouteChange ??
        (row.messageCount > 0
          ? await readLatestAgentSwitchAttribution(sid, { clearedAt: row.clearedAt }).catch(() => null)
          : null);
      const runtimeLastRouteChange = candidateRouteChange &&
        !backgroundTurnPredatesSessionClear(sid, Date.parse(candidateRouteChange.at))
        ? candidateRouteChange : null;
      return {
        ...projected,
        ...(runtimeLastRouteChange || candidateRouteChange || row.clearedAt != null
          ? { runtimeLastRouteChange }
          : {}),
        imAttached,
      };
    };
    const result = await settleSessionRead(ownerScope, userId
      ? runSessionGetSingleFlight(
          sid,
          scopedSessionFlightKey(ownerScope, buildSessionGetFlightKey({ userId, clientEpoch, callerScope, sessionId: sid })),
          loadSession,
        )
      : loadSession());
    return { ...result };
  });

  /**
   * 批量解析 scheduler 持有的会话引用。普通列表会隐藏软删除墓碑，renderer 不能
   * 再靠“列表中是否存在”推断可打开状态；单次有界查询也避免每张 run 卡各发 IPC。
   */
  ipcMain.handle('local-db:sessions:resolve-references', async (_e, value: unknown) => {
    if (!Array.isArray(value)) throwIpcError('INVALID_PARAMS', 'sessionIds must be an array');
    if (value.length > 200) throwIpcError('INVALID_PARAMS', 'sessionIds exceeds limit 200');

    const sessionIds = Array.from(
      new Set(value.map((id, index) => requireString(id, `sessionIds[${index}]`))),
    );
    if (sessionIds.length === 0) return [] satisfies SessionReference[];

    const db = getDbClient().drizzle;
    const rows = await db
      .select({
        id: sessions.id,
        status: sessions.status,
        title: sessions.title,
        agentKind: sessions.agentKind,
        agentDeviceId: sessions.agentDeviceId,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(inArray(sessions.id, sessionIds));
    const rowsById = new Map(rows.map((row) => [row.id, row]));

    return sessionIds.map((sessionId): SessionReference => {
      const row = rowsById.get(sessionId);
      if (!row) return { sessionId, state: 'missing' };
      return {
        sessionId,
        state: row.status === 'deleted' ? 'deleted' : 'available',
        status: row.status,
        title: row.title,
        agentKind: normalizeDbAgentKind(row.agentKind),
        agentDeviceId: row.agentDeviceId && !row.remoteHostId ? row.agentDeviceId : null,
      };
    });
  });

  /**
   * 批量恢复的 compare-and-set 写口：确认框期间会话可能被删除、由其他入口恢复，
   * 或移动到别的项目。状态与项目身份必须在同一条 UPDATE 中校验，避免 renderer
   * 先 get 再 update 的 TOCTOU 竞态覆盖较新的状态。
   */
  ipcMain.handle(
    'local-db:sessions:restore-if-archived',
    async (_e, id: unknown, expected: unknown) => {
      const sid = requireString(id, 'id');
      const ownerScope = captureOwnerScope();
      const identity = requireObject(expected, 'expected');
      const expectedWorkingDir = identity.workingDir;
      const expectedWorkspaceKind = identity.workspaceKind;
      const expectedRemoteHostId = identity.remoteHostId;

      if (expectedWorkingDir !== null && typeof expectedWorkingDir !== 'string') {
        throwIpcError('INVALID_PARAMS', 'expected.workingDir must be a string or null');
      }
      if (expectedWorkspaceKind !== 'project' && expectedWorkspaceKind !== 'dialogue') {
        throwIpcError('INVALID_PARAMS', 'expected.workspaceKind must be project or dialogue');
      }
      if (expectedRemoteHostId !== null && typeof expectedRemoteHostId !== 'string') {
        throwIpcError('INVALID_PARAMS', 'expected.remoteHostId must be a string or null');
      }

      const db = getDbClient().drizzle;
      invalidateSessionGetFlight(sid);
      const updated = await withStatusWriteLock(db, sid, 'active', async () => {
        if (!isOwnerScopeCurrent(ownerScope)) return null;
        await assertGenericSessionLifecycleAllowed(db, sid);
        // Bulk restore uses this CAS path instead of writeSessionPatch. Persist
        // the same retention before activation, then fence the async owner boundary.
        await noteSessionsRestoring([sid], db);
        if (!isOwnerScopeCurrent(ownerScope)) return null;
        // 显式 .run() 才能从生产 DbClient.drizzle proxy 拿到 changes；隐式 await
        // 会丢弃写结果。CAS 是否命中必须以该原子 UPDATE 的 changes 判定。
        const writeResult = await db
          .update(sessions)
          .set(sessionPatchToRow({ status: 'active' }))
          .where(
            and(
              eq(sessions.id, sid),
              eq(sessions.status, 'archived'),
              expectedWorkingDir === null
                ? isNull(sessions.workingDir)
                : eq(sessions.workingDir, expectedWorkingDir),
              eq(sessions.workspaceKind, expectedWorkspaceKind),
              expectedRemoteHostId === null
                ? isNull(sessions.remoteHostId)
                : eq(sessions.remoteHostId, expectedRemoteHostId),
            ),
          )
          .run();

        if (writeResult.changes === 0) {
          const [existing] = await db
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.id, sid));
          if (!existing) throwIpcError('NOT_FOUND', 'Session 不存在');
          return null;
        }

        const row = await selectSessionWithCount(db, sid);
        if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
        return sessionToCamel(row);
      });
      if (!updated) return null;
      notifyAgentIslandSessionPatch(updated.id, {
        status: updated.status,
        title: updated.title,
        workingDir: updated.workingDir,
        workspaceKind: updated.workspaceKind,
      });
      if (isOwnerScopeCurrent(ownerScope)) {
        broadcastSessionPatched(sid, { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null }, ownerScope);
      }
      scheduleWorktreeRecycleForStatusChange(sid, 'active');
      notifyGhostSessionStatusChange(sid, 'active', updated.workingDir);
      return updated;
    },
  );

  const isBusyForArchive = (id: string) =>
    (opts.isBusyForArchive ?? opts.isBusyForProjectArchive)?.(id) ?? true;

  ipcMain.handle('local-db:sessions:update', async (_e, id: unknown, patch: unknown) => {
    const sid = requireString(id, 'id');
    const p = requireObject(patch, 'patch');
    // renderer payload 不可信:静音是 boolean 语义,字符串 "false" 进 mapper 会被 `!!`
    // 存成 true(开关反转)。出现就必须是真 boolean,与 set-pinned-card-summaries 同口径。
    if (p.notificationsMuted !== undefined && typeof p.notificationsMuted !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'notificationsMuted must be a boolean');
    }
    return updateSessionInDb(sid, p, opts);
  });

  // 窄口径会话元数据编辑(status / title / pinnedAt)。专为 device-link 控制端**远程**
  // 删除/归档/重命名/置顶设计:通用 sessions:update 能写任意字段(workingDir/model/
  // sdkSessionId/orcaRole/clearedAt…),故意不进 allowlist;这个 handler 只放行白名单内的
  // 用户可编辑元数据,是「写库必须经业务 handler、不开裸写」原则下的窄能力(规则 9/13)。
  // 仅被隧道(远程操作)调到 —— 本机操作走 sessions:update + renderer 乐观更新。
  ipcMain.handle('local-db:sessions:discard-unused', async (_e, id: unknown) => {
    const sid = requireString(id, 'id');
    return patchSessionMetaInDb(sid, { status: 'deleted' }, { unusedOnly: true });
  });

  ipcMain.handle(SESSION_DELETE_STATUS_CHANNEL, (_e, ...args: unknown[]) => readRemoteSessionDeletionStatus(args));
  ipcMain.handle('local-db:sessions:patch-meta', async (_e, id: unknown, patch: unknown) => {
    const sid = requireString(id, 'id');
    const p = requireObject(patch, 'patch');
    if ('archiveSideChatParentId' in p && !isDeviceLinkInvoke()) assertTrustedAppRendererEvent(_e);
    const updated = await patchSessionMetaInDb(
      sid,
      p as Parameters<typeof patchSessionMetaInDb>[1],
      { isBusyForArchive },
    );
    return updated;
  });

  ipcMain.handle(PROJECT_ARCHIVE_CHANNEL, async (event, input: unknown) => {
    const viaDeviceLink = isDeviceLinkInvoke();
    if (!viaDeviceLink) assertTrustedAppRendererEvent(event);
    return runProjectArchive(input, viaDeviceLink, {
      busy: isBusyForArchive,
      withLock: withSessionRouteLock,
      write: async (id, status, beforeWrite, projectGuard, preserveFiles) => {
        await patchSessionMetaInDb(id, { status }, { routeLockHeld: true, beforeWrite, projectGuard, preserveFiles });
      },
    });
  });

  // fork-session: 已迁到 maker-ipc/fork.ts (Stage 2 C2), IPC channel 改名 maker:fork。
  // 业务函数 forkSessionAtMessage 仍在 apps/desktop/src/main/maker-orchestration/fork.ts, 内部 SDK 调用
  // 走 maker-core 的 Maker.forkSdkSession (Codex 自动抛 NotSupportedError)。

  // 用户发送同时推进 user_send_at、last_activity_at 和既有 updated_at，不返回 row。
  ipcMain.handle(
    'local-db:sessions:touchUserSend',
    async (_e, id: unknown, atMs: unknown): Promise<void> => {
      const sid = requireString(id, 'id');
      invalidateSessionGetFlight(sid);
      try {
        await touchUserSendInDb(sid, typeof atMs === 'number' ? atMs : undefined);
      } finally {
        invalidateSessionGetFlight(sid);
      }
    },
  );

  // 本机 UI 偏好:置顶段是不是卡片模式。故意不进 device-link allowlist —— 摘要
  // oneShot 只服务本机卡片展示,控制端卡片回退 preview,不把付费生成推到被控端。
  // 新增 handler 一律校验顶层 app renderer(electron-security §5)。
  ipcMain.handle(
    'local-db:sessions:set-pinned-card-summaries',
    async (event, enabled: unknown): Promise<void> => {
      assertTrustedAppRendererEvent(event);
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      }
      const m = await import('../../sessionTaskSummary.js');
      m.setPinnedSectionCardMode(enabled);
    },
  );
}

/**
 * `local-db:sessions:update` 的业务体。renderer 的 sessionService.update 与 MCP
 * 会话操作工具(move / pin / delete 等)共用这一条路径:路由锁 + worktree 锁、
 * review 会话拒改、Pi/Codex 空闲 runtime 关闭、cc 转录目录搬迁、recent-workdir
 * 维护、sessions:patched 广播与 agent-island 通知都在这里,不得另起平行写入链路。
 *
 * 「绑定托管 worktree 的会话不得改到该 worktree 之外」是这里的不变量,所有入口
 * (GUI 侧栏、MCP 工具、device-link)一并生效;GUI 侧的预检只为及时反馈,规则
 * 以本函数为准,不得在入口层另立一份。
 */

/** Pre-lock cancellation is limited to validated terminal intent; commit/cleanup stay locked. */
async function cancelValidatedCreation(
  dbClient: DbClient, sessionId: string, status: unknown,
  assertCurrent: () => void,
  deleteTarget?: SessionDeleteTarget,
): Promise<void> {
  if (status !== 'archived' && status !== 'deleted') return;
  const cancel = captureSessionCreationCancellation(dbClient, sessionId);
  const [target] = await dbClient.drizzle.select(sessionDeletionGuardColumns)
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!target) throwIpcError('NOT_FOUND', 'Session 不存在');
  if (status === 'deleted') assertDeleteTarget(target, deleteTarget);
  await assertGenericSessionLifecycleAllowed(dbClient.drizzle, sessionId);
  assertCurrent();
  if (getDbClient() !== dbClient) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
  // Follow-ups are already persisted. A pending close must not cancel their runtime before commit.
  if (target.source === 'side-chat' && (status === 'deleted' || target.sideChatClosePending)) return;
  cancel();
}

const sessionDeletionGuardColumns = {
  source: sessions.source,
  sideChatPromoted: sessions.sideChatPromoted,
  sideChatClosePending: sessions.sideChatClosePending,
  hasCommittedWorker: sql<number>`CASE WHEN ${sessions.source} = 'side-chat' AND NOT ${sessions.sideChatPromoted}
    THEN ${sql.raw(COMMITTED_SIDE_CHAT_WORKER_SQL)} ELSE 0 END`,
};

function assertDeleteTarget(row: { source: string; sideChatPromoted: boolean; sideChatClosePending: boolean; hasCommittedWorker?: number }, target?: SessionDeleteTarget): void {
  try {
    assertSessionDeleteTarget(row, target);
  } catch (err) {
    throwIpcError('PRECONDITION_FAILED', (err as Error).message);
  }
}

async function assertDeleteTargetInDb(
  db: DbClient['drizzle'], id: string, target?: SessionDeleteTarget,
): Promise<void> {
  const [row] = await db.select(sessionDeletionGuardColumns)
    .from(sessions).where(eq(sessions.id, id)).limit(1);
  if (row) assertDeleteTarget(row, target);
}

function validateDeleteTarget(value: unknown, status: unknown): SessionDeleteTarget | undefined {
  if (value === undefined) return undefined;
  if ((value !== 'side-chat' && value !== 'task') || status !== 'deleted') {
    throwIpcError('INVALID_PARAMS', 'deleteTarget requires status deleted');
  }
  return value;
}

function validateDiscardWorktreeChanges(value: unknown, status: unknown): true | undefined {
  if (value === undefined) return undefined;
  if (value !== true || status !== 'archived') {
    throwIpcError('INVALID_PARAMS', 'discardWorktreeChanges requires status archived');
  }
  return true;
}

export async function updateSessionInDb(
  sid: string,
  { discardWorktreeChanges: discardRequested, deleteTarget: deleteRequested, ...p }: Record<string, unknown>,
  opts: RegisterSessionIpcOpts = registeredSessionIpcOpts,
  moveGuard?: {
    /** Identity only: also used after commit and inside transcript relocation. */
    assertCurrent: () => void;
    /** Runs inside the existing route/worktree locks, including dialogue moves. */
    beforeUpdate: () => Promise<void>;
    /** Mutable running/IM preconditions must not reject an already committed move. */
    beforeWrite?: () => void | Promise<void>;
    preSend?: () => void;
  },
): Promise<ReturnType<typeof sessionToCamel>> {
  moveGuard?.assertCurrent();
  validateSnoozeTime(p.snoozedUntil);
  validateInboxHandledPatch(p);
  const discardWorktreeChanges = validateDiscardWorktreeChanges(discardRequested, p.status);
  const deleteTarget = validateDeleteTarget(deleteRequested, p.status);
  if (discardWorktreeChanges && p.workingDir !== undefined) {
    throwIpcError('INVALID_PARAMS', 'cannot change workingDir when discarding worktree changes');
  }
  const ownerScope = captureOwnerScope();
  const isBusyForArchive = (id: string) =>
    (opts.isBusyForArchive ?? opts.isBusyForProjectArchive)?.(id) ?? true;
  const assertNotBusyForArchive = () => {
    if (p.status === 'archived') assertTaskNotBusyForArchive(sid, isBusyForArchive);
  };
  if (p.extraDirs !== undefined || p.writableDirs !== undefined) {
    throwIpcError(
      'UNSUPPORTED_CAPABILITY',
      'directory grants must be changed through maker:set-*-dirs',
    );
  }
  const dbClient = getDbClient();
  const titleOwner = typeof p.title === 'string' ? readCurrentDbClientSnapshot() : null;
  const db = dbClient.drizzle;
  // 工作目录切换必须和发送/懒启动共用同一把路由锁。否则发送可能在
  // 读取旧目录后、写入新目录前重建 runtime，随后仍在旧目录执行。
  const update = async () => {
    if (moveGuard) {
      moveGuard.assertCurrent();
      await moveGuard.beforeUpdate();
      moveGuard.assertCurrent();
    }
    assertSessionWorkspaceKindPatch(p);
    const ALLOWED_UPDATE_ORCA_ROLES = new Set<string>(['lead', 'worker']);
    if (
      p.orcaRole !== undefined &&
      p.orcaRole !== null &&
      !ALLOWED_UPDATE_ORCA_ROLES.has(p.orcaRole as string)
    ) {
      throwIpcError('INVALID_PARAMS', `invalid orcaRole: ${String(p.orcaRole)}`);
    }
    assertSessionContextWindowBudgetPatch(p);
    normalizeSessionWorkingDirPatch(p);
    await assertReviewSessionPatchAllowed({ db, sid, p });
    if (p.status === 'archived' && p.workingDir !== undefined) assertNotBusyForArchive();
    const beforeMove = await prepareSessionWorkingDirMove({
      db,
      sid,
      p,
      moveGuard,
      opts,
      sessionWorktreeBindingLookup,
    });
    const isSettingsOnly = isSessionSettingsOnlyPatch(p);
    // 任务窗口预算不进入行更新（偏好文件才是它的真源）——从行 patch 里剔除，
    // 否则 mapper 会把未知字段当成非法写入。
    const rowPatch = { ...p };
    delete rowPatch.contextWindowBudget;
    const setObj = sessionPatchToRow(rowPatch as Parameters<typeof sessionPatchToRow>[0], {
      bumpUpdatedAt: !isSettingsOnly,
    });
    if (typeof p.title === 'string') {
      setObj.titleSource = 'user';
    }
    if (p.clearedAt !== undefined) {
      setObj.summary = null;
      setObj.listPreview = null;
      setObj.listPreviewRole = null;
    }
    await relocateClaudeTranscriptsForMove({ sid, p, beforeMove, moveGuard, dbClient, setObj });
    // 用户手动改名(重命名框 / 侧边栏)走这条:告诉自动起名收手。同值改名不会让
    // 条件写落空,不显式说一声的话智能标题会把他刚保存的名字盖掉(review P1)。
    // **必须先于 UPDATE**:写库是一次 worker RPC 往返,改名提交与这里拿到回执之间
    // 有真实时间差,在那期间智能标题仍能满足 `WHERE title = 期望值` 把名字盖掉。
    // 先记号后写库,代价只是写库失败时该会话本进程内不再自动起名 —— 用户毕竟确实
    // 按下过保存,这个方向的偏差是安全的。
    assertNotBusyForArchive();
    if (typeof p.title === 'string') noteUserTitleWritten(sid, titleOwner);
    // 窗口预算不是会话列（见 session-context-budget-store 头注）：旧值从偏好文件读，
    // 下面的应用回调靠它判断「有效窗口是否真的变了」（已重新展开为同一值时不必关掉活实例）。
    // 写入放在 UPDATE 之后（与广播同一顺序），保证 UI 先看到新选择。
    const hasContextWindowBudgetChange = p.contextWindowBudget !== undefined;
    const previousContextWindowBudget: number | null = hasContextWindowBudgetChange
      ? readSessionContextWindowBudget(sid)
      : null;
    await cancelValidatedCreation(dbClient, sid, p.status, () => {
      moveGuard?.assertCurrent();
      if (!isOwnerScopeCurrent(ownerScope)) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
      assertNotBusyForArchive();
    }, deleteTarget);
    let deletedSideChats: SessionsSetTerminalStatusResult['deletedSideChats'] | undefined;
    await withStatusWriteLock(
      db,
      sid,
      p.status,
      async () => {
        moveGuard?.assertCurrent();
        if (p.status !== undefined) await assertGenericSessionLifecycleAllowed(db, sid);
        await moveGuard?.beforeWrite?.();
        moveGuard?.assertCurrent();
        assertNotBusyForArchive();
        const terminal = p.status === 'archived' || p.status === 'deleted';
        if (terminal) {
          if (typeof dbClient.tx === 'function') {
            const { status: _status, archivedAt: _archivedAt, ...nonTerminalPatch } = setObj;
            await writeSessionPatch(db, sid, nonTerminalPatch, undefined);
            assertNotBusyForArchive();
            deletedSideChats = await setTerminalSessionStatus(dbClient, sid, p.status as 'archived' | 'deleted', { deleteTarget });
          } else {
            const prepared = await prepareSharedTaskClosure(sid, dbClient);
            try {
              assertNotBusyForArchive();
              await writeSessionPatch(db, sid, setObj, p.status);
            } catch (error) {
              await rollbackSharedTaskClosure(dbClient, prepared);
              throw error;
            }
            await finalizeSharedTaskClosure(dbClient, prepared);
          }
        } else {
          await writeSessionPatch(
            drizzleForWrite(dbClient, moveGuard?.preSend), sid, setObj, p.status,
            () => {
              moveGuard?.assertCurrent();
              if (!isOwnerScopeCurrent(ownerScope)) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
            },
            p.inboxHandled as string | null | undefined,
          );
        }
        cleanupSessionRuntimeForTerminalStatus(sid, p.status);
        if (terminal) {
          const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
          await closeSharedTaskForTask(sid, dbClient);
        }
      },
      p.workingDir !== undefined,
      discardWorktreeChanges || p.status === 'archived' ? () => {
        if (discardWorktreeChanges && !isOwnerScopeCurrent(ownerScope)) {
          throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
        }
        assertNotBusyForArchive();
      } : undefined,
      false,
      false,
      discardWorktreeChanges,
      false,
      deleteTarget,
    );
    moveGuard?.assertCurrent();
    // session-git-pr-context:/clear 经此处写 clearedAt——边界之前的消息对用户
    // 不可见,PR 引用同步重算(fire-and-forget,内部按 clearedAt/rewindAt 过滤)。
    if (p.clearedAt !== undefined) {
      noteSessionClearBoundary(sid, p.clearedAt as string | null);
      clearSessionRuntimeRouteChange(sid);
      // sidebar-card-mode(codex review):summary 是基于 clear 前内容生成的,clear 后
      // 已过时;置顶卡片优先用 summary 而非 preview,不清就会继续显示旧任务摘要。
      // 与 clearedAt 同一句 UPDATE 置空，避免崩溃后非 NULL 缓存绕过 clear 边界。
      if (isOwnerScopeCurrent(ownerScope)) {
        broadcastSessionPatched(sid, { summary: null, preview: null }, ownerScope);
      }
      void recomputePrRefsForSession(sid).catch(() => undefined);
    }
    const row = await selectSessionWithCount(db, sid);
    moveGuard?.assertCurrent();
    if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
    // 取消置顶后摘要不再有展示面,立刻清掉,避免列表/再次置顶前继续吃旧句。
    if (p.pinnedAt !== undefined && row.pinnedAt == null) {
      await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sid));
      row.summary = null;
    }
    const updated = sessionToCamel(row);
    // 「消息免打扰」是通知面专用标记:同步给进程内索引,免得通知/灵动岛路径逐事件查库。
    if (p.notificationsMuted !== undefined) {
      noteSessionNotificationsMuted(sid, updated.notificationsMuted === true, dbClient);
      // 岛面收敛:静音后要把已经上岛的任务从展示面收走,取消静音要放回来。只影响
      // 展示面 —— 事件仍照常进状态机(侧栏实时活动就长在那份状态上)。
      notifyAgentIslandSessionPatch(sid, { notificationsMuted: updated.notificationsMuted });
    }
    if (updated.status === 'deleted' && isOwnerScopeCurrent(ownerScope)) {
      clearSessionAttention(sid, 'explicit');
    }
    const projectTargetChanged = p.workspaceKind !== undefined || p.workingDir !== undefined;
    const settingsChanged = Object.keys(p).some((key) => REMOTE_PERSIST_FIELDS.has(key));
    const titleChanged = p.title !== undefined;
    // 归档/删除这类纯 status 变化也要广播:本机多窗口收敛靠 sessions:patched,
    // 否则「在新窗口打开」的副窗口无从得知会话已被移除,仍停留在旧视图(#3175)。
    const statusChanged = p.status !== undefined;
    await recordRecentWorkdirForMove({
      projectTargetChanged,
      row,
      dbClient,
      ownerScope,
      touchRecentWorkdir: (raw, at, platform, client) => moveGuard?.preSend
        ? touchRecentWorkdir(raw, at, platform, client, moveGuard.preSend)
        : touchRecentWorkdir(raw, at, platform, client),
      broadcastRecentWorkdirsChanged,
    });
    // status 广播必须用**广播时刻的持久化真值**,不能带请求值 p.status,也不能用
    // 上方读行的快照:写入(withStatusWriteLock)与广播不在同一串行区间,且读行
    // 之后、广播之前还有 await(摘要清理 / recent-workdir / 转录迁移),两个窗口
    // 对同一任务并发操作时,本请求可能在此期间被另一窗口推进到更晚的终态(如
    // 归档写入后被删除)。用过期值广播会把镜像回滚成旧 UI 状态(已删除任务在
    // 副窗/控制端复活),且若本广播是最后一条,镜像不会自愈。
    //
    // 因此含 status 的 patch 在广播前(所有 await 之后)**重读一次**:重读与广播
    // 之间无 await,同进程单事件循环下不可能再插入并发写;即便并发删除的广播
    // 晚于本广播到达,镜像最终也收敛到 deleted。
    let broadcastStatus = updated.status;
    let broadcastArchivedAt = updated.status === 'archived' ? updated.archivedAt : null;
    if (p.status !== undefined) {
      const [currentRow] = await db
        .select({ status: sessions.status, archivedAt: sessions.archivedAt })
        .from(sessions)
        .where(eq(sessions.id, sid))
        .limit(1);
      if (currentRow) {
        broadcastStatus = currentRow.status;
        broadcastArchivedAt =
          currentRow.status === 'archived' && currentRow.archivedAt != null
            ? new Date(currentRow.archivedAt).toISOString()
            : null;
      }
    }
    // The request flag is not a session field; mirrors receive the host-stamped time instead.
    const { inboxHandled, ...fieldPatch } = p;
    const broadcastPatch =
      fieldPatch.pinnedAt === undefined && fieldPatch.status === undefined && setObj.projectDir === undefined
        ? fieldPatch
        : {
            ...fieldPatch,
            // Include mapper-derived changes so every mounted mirror drops the
            // old explicit membership after a move, just as SQLite does.
            ...(setObj.projectDir !== undefined ? { projectDir: updated.projectDir } : {}),
            ...(p.pinnedAt !== undefined ? { pinnedAt: updated.pinnedAt } : {}),
            ...(p.status !== undefined ? { status: broadcastStatus, archivedAt: broadcastArchivedAt } : {}),
            ...(p.pinnedAt !== undefined && updated.pinnedAt === null ? { summary: null } : {}),
            ...(p.pinnedAt !== undefined && updated.pinnedAt !== null
              ? { status: broadcastStatus }
              : {}),
          };
    moveGuard?.assertCurrent();
    if (
      projectTargetChanged ||
      settingsChanged ||
      titleChanged ||
      statusChanged ||
      p.pinnedAt !== undefined ||
      p.notificationsMuted !== undefined ||
      p.snoozedUntil !== undefined ||
      inboxHandled !== undefined
    ) {
      if (isOwnerScopeCurrent(ownerScope)) {
        broadcastSessionPatched(sid, { ...broadcastPatch,
          ...(p.clearedAt !== undefined ? { runtimeLastRouteChange: null } : {}),
          ...(p.snoozedUntil !== undefined || p.status !== undefined ? { snoozedUntil: updated.snoozedUntil, snoozedAt: updated.snoozedAt } : {}),
          ...(inboxHandled !== undefined ? { inboxHandledAt: updated.inboxHandledAt } : {}),
        }, ownerScope);
      }
    }
    // sidebar-card-mode: 会话被置顶那一刻补生成任务摘要(turn-done 路径只覆盖
    // "置顶后又跑过 turn"的会话)。动态 import 避免 localDb → maker-host 的静态
    // 模块环;fire-and-forget,模块内部自带置顶/节流守卫。
    if (p.pinnedAt !== undefined && updated.pinnedAt !== null) {
      void import('../../sessionTaskSummary.js').then((m) =>
        m.maybeGenerateSessionTaskSummary(sid, { force: true }),
      );
    }
    notifyAgentIslandSessionPatch(updated.id, {
      status: updated.status,
      title: updated.title,
      workingDir: updated.workingDir,
      projectDir: updated.projectDir,
      workspaceKind: updated.workspaceKind,
    });
    scheduleWorktreeRecycleForStatusChange(sid, p.status, { ownerScope, mediaDb: db });
    notifyGhostSessionStatusChange(sid, p.status, updated.workingDir);
    // 广播之后再把新预算应用到活实例：UI 先看到新选择，重建/延迟登记失败也不回滚设置。
    // 只有本函数会写这份偏好，不存在平行写入链路；回调缺失（宿主未注入）时静默跳过，
    // 新值在下次启动/恢复时按 start options 生效。
    //
    // 账号边界必须在这里**重新**核对：偏好文件按「当前」账号的 userData 解析
    // （ownerScopedUserDataPath），而 DB 更新是 await 出来的 —— 期间切账号的话，
    // 这条过期请求会把原任务的预算写进新账号的文件，原账号反而没保存
    // （Greptile P1，2026-10-24；相邻广播本来就是同一口径）。
    if (hasContextWindowBudgetChange && isOwnerScopeCurrent(ownerScope)) {
      // 偏好文件不可读时 store 会拒绝写：行更新与广播都已提交，这里只能降级为
      // 「预算未保存」（不回滚其它字段、也不让 IPC 报错盖掉已生效的改名等）——
      // 用户在档位卡上会看到旧值，重设一次即可（GLM-5.3 独立审查，2026-10-24）。
      let nextContextWindowBudget: number | null = null;
      let budgetWritten = false;
      try {
        nextContextWindowBudget = writeSessionContextWindowBudget(sid, p.contextWindowBudget ?? null);
        budgetWritten = true;
      } catch (error) {
        // 纯预算请求（`maker:set-context-window-budget` 就是这种）：这是用户唯一的
        // 意图，必须让它失败，否则「看着成功、实际还是旧窗口」（Greptile P1，2026-10-24）。
        if (Object.keys(p).every((key) => key === 'contextWindowBudget')) throw error;
        console.warn('[sessions] write context window budget failed; row update already applied', {
          sessionId: sid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (budgetWritten && opts.applyContextWindowBudget) {
        try {
          await opts.applyContextWindowBudget(sid, {
            previous: previousContextWindowBudget,
            next: nextContextWindowBudget,
          });
        } catch (error) {
          console.warn('[sessions] apply context window budget failed; takes effect on next start', {
            sessionId: sid,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    cleanupSessionTerminalArtifacts(sid, p.status);
    compactTerminalSessionToolResults(dbClient, sid, p.status);
    if (p.status === 'deleted' && updated.source !== 'side-chat') await deleteDependentSideChats(sid, dbClient, ownerScope, deletedSideChats);
    return updated;
  };
  invalidateSessionGetFlight(sid);
  try {
    return await withSessionWorkingDirMoveLocks({ sid, p, moveGuard, db, update });
  } finally {
    invalidateSessionGetFlight(sid);
  }
}

/** Sending continues an ordinary archived task (archivedTaskRestore.ts), through this status writer. */
export async function restoreArchivedSessionForSend(
  sessionId: string,
  options: { routeLockHeld?: boolean; signal?: AbortSignal; beforeWrite?: () => void } = {},
): Promise<void> {
  await restoreArchivedTaskForSend(sessionId, options, { patchSessionMetaInDb, captureOwnerScope, isOwnerScopeCurrent });
}

async function archiveLinkedSideChatInDb(
  sessionId: string,
  parentId: string,
  options: { signal?: AbortSignal; beforeWrite?: () => void },
): Promise<ReturnType<typeof sessionToCamel>> {
  const cleanup = finishSideChatArchive;
  if (!cleanup) throwIpcError('UNSUPPORTED_CAPABILITY', 'Linked follow-up archive is unavailable');
  const client = getDbClient();
  const scope = captureOwnerScope();
  const assertCurrent = () => {
    if (getDbClient() !== client || !isOwnerScopeCurrent(scope) || options.signal?.aborted)
      throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
    options.beforeWrite?.();
  };
  assertCurrent();
  // Fence requests already admitted to the host that wait behind another close
  // and a restore. Such a request must never begin closing the restored task.
  const readActiveTeam = () => client.drizzle.select({
    status: sessions.status, updatedAt: sessions.updatedAt, teamId: orcaTeams.id,
  }).from(sessions).leftJoin(orcaTeams, and(eq(orcaTeams.leadSessionId, sessions.id), eq(orcaTeams.status, 'active')))
    .where(eq(sessions.id, sessionId)).limit(1);
  const [requested] = await readActiveTeam();
  return withSessionRouteLock(sessionId, async () => {
    assertCurrent();
    const row = await selectSessionWithCount(client.drizzle, sessionId);
    assertCurrent();
    if (!row || row.source !== 'side-chat' || !row.sideChatPromoted || row.parentSessionId !== parentId
      || (row.status !== 'active' && row.status !== 'archived')) {
      throwIpcError('PRECONDITION_FAILED', 'The linked follow-up no longer matches this tab');
    }
    const [current] = await readActiveTeam();
    assertCurrent();
    if (current && row.status === 'archived' && !row.sideChatClosePending && !current.teamId) {
      return sessionToCamel(row);
    }
    // A pending stop can outlive its team row's active status. It can be
    // retried without an active team, but an old request cannot stop a new one.
    const sameTeam = current && (requested?.teamId === current.teamId
      || (row.sideChatClosePending && current.teamId === null));
    if (!requested || !sameTeam || (!row.sideChatClosePending
      && (requested.status !== row.status || requested.updatedAt !== row.updatedAt))) {
      throwIpcError('PRECONDITION_FAILED', 'The follow-up changed while closing. Review and try again.');
    }
    return patchSessionMetaInDb(sessionId, { status: 'archived', pinnedAt: null }, {
      routeLockHeld: true,
      beforeWrite: assertCurrent,
      // Roll forward after an interrupted request. Until cleanup succeeds,
      // keep the durable archive as a fence without announcing tab dismissal.
      linkedArchive: {
        parentId,
        finish: async () => {
          assertCurrent();
          await cleanup(sessionId, async () => assertCurrent());
          assertCurrent();
          const cleared = await client.drizzle.update(sessions).set({ sideChatClosePending: false, orcaRole: null }).where(and(
            eq(sessions.id, sessionId), eq(sessions.status, 'archived'), eq(sessions.sideChatClosePending, true),
          )).run();
          if (cleared.changes !== 1) throwIpcError('PRECONDITION_FAILED', 'The follow-up archive changed during cleanup');
        },
      },
    });
  });
}

export async function patchSessionMetaInDb(
  sessionId: string,
  rawPatch: {
    status?: 'active' | 'archived' | 'deleted';
    discardWorktreeChanges?: true;
    deleteTarget?: SessionDeleteTarget;
    archiveSideChatParentId?: string;
    title?: string;
    pinnedAt?: string | null;
    snoozedUntil?: string | null;
    inboxHandled?: string | null;
  },
  options: { routeLockHeld?: boolean; signal?: AbortSignal; beforeWrite?: () => void; isBusyForArchive?: (sessionId: string) => boolean; idleArchiveCutoff?: number; archivedAt?: number | null; unusedOnly?: boolean; projectGuard?: ProjectArchiveGuard; preserveFiles?: boolean; linkedArchive?: { parentId: string; finish: () => Promise<void> } } = {},
): Promise<ReturnType<typeof sessionToCamel>> {
  const ownerScope = captureOwnerScope();
  const { discardWorktreeChanges: discardRequested, deleteTarget: deleteRequested, archiveSideChatParentId, ...patch } = rawPatch;
  const discardWorktreeChanges = validateDiscardWorktreeChanges(discardRequested, patch.status);
  const deleteTarget = validateDeleteTarget(deleteRequested, patch.status);
  validateSnoozeTime(patch.snoozedUntil);
  validateInboxHandledPatch(rawPatch);
  for (const k of Object.keys(rawPatch)) {
    if (!REMOTE_EDITABLE_META.has(k)) {
      throwIpcError('INVALID_PARAMS', `field not allowed in patch-meta: ${k}`);
    }
  }
  if ('archiveSideChatParentId' in rawPatch) {
    if (typeof archiveSideChatParentId !== 'string' || !archiveSideChatParentId
      || patch.status !== 'archived' || Object.keys(rawPatch).length !== 2) {
      throwIpcError('INVALID_PARAMS', 'Invalid linked follow-up archive intent');
    }
    invalidateSessionGetFlight(sessionId);
    try {
      return await archiveLinkedSideChatInDb(sessionId, archiveSideChatParentId, options);
    } finally {
      invalidateSessionGetFlight(sessionId);
    }
  }
  invalidateSessionGetFlight(sessionId);
  try {
    if (
      patch.status !== undefined &&
      patch.status !== 'active' &&
      patch.status !== 'archived' &&
      patch.status !== 'deleted'
    ) {
      throwIpcError('INVALID_PARAMS', `invalid status: ${String(patch.status)}`);
    }
    if (patch.title !== undefined && typeof patch.title !== 'string') {
      throwIpcError('INVALID_PARAMS', 'title must be a string');
    }

    const checkArchiveNotBusy = () => {
      if (patch.status === 'archived' && !options.linkedArchive) {
        assertTaskNotBusyForArchive(sessionId, options.isBusyForArchive);
      }
    };
    const beforeWrite = () => {
      if ((options.unusedOnly || discardWorktreeChanges) && (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted))
        throwIpcError('PRECONDITION_FAILED', 'Session cleanup aborted');
      options.beforeWrite?.();
      checkArchiveNotBusy();
    };
    const dbClient = getDbClient();
    const db = dbClient.drizzle;
    const setObj = sessionPatchToRow(patch, {
      bumpUpdatedAt: false,
      ...(options.idleArchiveCutoff !== undefined
        ? { archivedAt: null }
        : options.archivedAt !== undefined
          ? { archivedAt: options.archivedAt }
          : {}),
    });
    if (patch.title !== undefined) {
      setObj.titleSource = 'user';
    }
    // 控制端远程改名走这条,与本机改名同口径(同样先记号后写库)。
    checkArchiveNotBusy();
    if (patch.title !== undefined) noteUserTitleWritten(sessionId, readCurrentDbClientSnapshot());
    let deletedSideChats: SessionsSetTerminalStatusResult['deletedSideChats'] | undefined;
    // Guarded cleanup must not cancel a task before its unused check commits.
    if (options.unusedOnly && (patch.status !== 'deleted' || typeof dbClient.tx !== 'function'))
      throwIpcError('PRECONDITION_FAILED', 'Atomic unused cleanup unavailable');
    if (!options.unusedOnly) await cancelValidatedCreation(dbClient, sessionId, patch.status, () => {
      if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted) {
        throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
      }
      beforeWrite();
    }, deleteTarget);
    // A pin-only patch operates on metadata even when the IM turn owns the route lock.
    // Compare and set in one write so retries cannot reorder cards or clear a newer summary.
    const pinOnly = patch.pinnedAt !== undefined && Object.keys(rawPatch).length === 1;
    let pinChanged = false;
    const assertPatchCurrent = () => {
      if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted) throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
      beforeWrite();
    };
    const updated = await withStatusWriteLock(db, sessionId, patch.status, async () => {
      if (patch.status !== undefined) await assertGenericSessionLifecycleAllowed(db, sessionId);
      beforeWrite();
      const terminal = patch.status === 'archived' || patch.status === 'deleted';
      if (terminal) {
        if (typeof dbClient.tx === 'function') {
          const { status: _status, archivedAt: _archivedAt, ...nonTerminalPatch } = setObj;
          await writeSessionPatch(db, sessionId, nonTerminalPatch, undefined);
          beforeWrite();
          deletedSideChats = await setTerminalSessionStatus(dbClient, sessionId, patch.status as 'archived' | 'deleted', {
            idleArchiveCutoff: options.idleArchiveCutoff,
            archivedAt: options.archivedAt,
            unusedOnly: options.unusedOnly,
            projectGuard: options.projectGuard,
            deleteTarget,
            sideChatCloseParentId: options.linkedArchive?.parentId,
          });
        } else {
          const prepared = await prepareSharedTaskClosure(sessionId, dbClient);
          try {
            beforeWrite();
            await writeSessionPatch(db, sessionId, options.linkedArchive
              ? { ...setObj, sideChatClosePending: true } : setObj, patch.status);
          } catch (error) {
            await rollbackSharedTaskClosure(dbClient, prepared);
            throw error;
          }
          await finalizeSharedTaskClosure(dbClient, prepared);
        }
      } else if (pinOnly) {
        assertPatchCurrent();
        const pinning = setObj.pinnedAt != null;
        const result = await db.update(sessions)
          .set(pinning ? setObj : { ...setObj, summary: null })
          .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'deleted'),
            pinning ? isNull(sessions.pinnedAt) : sql`(${sessions.pinnedAt} IS NOT NULL OR ${sessions.summary} IS NOT NULL)`))
          .run();
        pinChanged = result.changes > 0;
      } else if (patch.status === 'active' && typeof dbClient.tx === 'function') {
        // Restore through the same transaction as batch actions, including the
        // group receiver fence for archived rows written by older versions.
        // Undo also uses this branch: persist its fresh retention before any write.
        const assertRestoreCurrent = () => {
          if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted)
            throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
          beforeWrite();
        };
        await noteSessionsRestoring([sessionId], db);
        const { status: _status, archivedAt: _archivedAt, ...nonStatusPatch } = setObj;
        await writeSessionPatch(db, sessionId, nonStatusPatch, undefined, assertRestoreCurrent);
        assertRestoreCurrent();
        await dbClient.tx('sessions.setStatus', { sessionIds: [sessionId], status: 'active', ...(options.projectGuard && { projectGuard: options.projectGuard }) });
      } else {
        // All asynchronous preparation has finished. Once this write is issued,
        // cancellation does not roll back a committed lifecycle transition.
        if (options.signal?.aborted) throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
        await writeSessionPatch(db, sessionId, setObj, patch.status, assertPatchCurrent, patch.inboxHandled);
      }
      const row = await selectSessionWithCount(db, sessionId);
      if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
      if (pinOnly && row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', '已删除的任务不能置顶或取消置顶');
      if (!pinOnly && patch.pinnedAt !== undefined && row.pinnedAt == null) {
        await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sessionId));
        row.summary = null;
      }
      cleanupSessionRuntimeForTerminalStatus(sessionId, patch.status);
      if (terminal) {
        const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
        await closeSharedTaskForTask(sessionId, dbClient);
      }
      return sessionToCamel(row);
    }, options.routeLockHeld, beforeWrite, options.idleArchiveCutoff !== undefined, options.unusedOnly, discardWorktreeChanges, options.preserveFiles, deleteTarget, Boolean(options.linkedArchive));
    if (pinOnly && !pinChanged) return updated;
    await options.linkedArchive?.finish();
    if (updated.status === 'deleted' && isOwnerScopeCurrent(ownerScope)) {
      clearSessionAttention(sessionId, 'explicit');
    }
    notifyAgentIslandSessionPatch(updated.id, {
      status: updated.status,
      title: updated.title,
      workingDir: updated.workingDir,
      workspaceKind: updated.workspaceKind,
    });
    if (patch.status === 'deleted') {
      void imageCacheStore.removeSession(sessionId).catch((err) => {
        log.warn('remote session image cleanup failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
    cleanupSessionTerminalArtifacts(sessionId, patch.status);
    if (!options.preserveFiles) scheduleWorktreeRecycleForStatusChange(sessionId, patch.status, { ownerScope, mediaDb: db });
    notifyGhostSessionStatusChange(sessionId, patch.status, updated.workingDir);
    // 远程 / MCP 改动绕过 renderer 乐观更新,故主动广播 sessions:patched:
    //   - sessionsStore.onPatched → patchLocal,即时反映到 sidebar(删/归档移出 active 桶、改名/置顶刷新);
    //   - CCAgentSessionView.onPatched → 合并进 serverSession。
    // 经 tap 转发:订阅了该被控端 `sessions` topic 的控制端也即时收到这条 patched(push 驱动镜像)。
    const snoozePatch = patch.snoozedUntil !== undefined || patch.status !== undefined
      ? { snoozedUntil: updated.snoozedUntil, snoozedAt: updated.snoozedAt } : {};
    const archivePatch = patch.status !== undefined ? { archivedAt: updated.archivedAt } : {};
    // The request flag is not a session field; mirrors receive the host-stamped time instead.
    const { inboxHandled, ...fieldPatch } = patch;
    const handledPatch = inboxHandled !== undefined ? { inboxHandledAt: updated.inboxHandledAt } : {};
    const broadcastPatch =
      fieldPatch.pinnedAt === undefined ? fieldPatch : {
        ...fieldPatch, pinnedAt: updated.pinnedAt, ...(updated.pinnedAt == null && { summary: null }),
      };
    if (isOwnerScopeCurrent(ownerScope)) {
      broadcastSessionPatched(sessionId, { ...broadcastPatch, ...snoozePatch, ...archivePatch, ...handledPatch, ...(options.linkedArchive && { orcaRole: null }) }, ownerScope);
    }
    if (patch.pinnedAt !== undefined && updated.pinnedAt != null) {
      void import('../../sessionTaskSummary.js').then((m) =>
        m.maybeGenerateSessionTaskSummary(sessionId, { force: true }),
      );
    }
    compactTerminalSessionToolResults(dbClient, sessionId, patch.status);
    if (patch.status === 'deleted' && updated.source !== 'side-chat') await deleteDependentSideChats(sessionId, dbClient, ownerScope, deletedSideChats);
    return options.linkedArchive ? { ...updated, orcaRole: null } : updated;
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

export interface RenameSessionMetaChange {
  sessionId: string;
  title: string;
  expectedCurrentTitle?: string;
  expectedUpdatedAt?: string;
}

export interface RenameSessionMetaItem {
  sessionId: string;
  currentTitle: string | null;
  newTitle: string;
  workingDir: string | null;
  updatedAt: string;
}

export type { AutoRenameSessionTitleResult, AutoRenameSessionTitleSkipReason };

/**
 * 宿主级自动改名守门（`set_current_session_title({ mode: 'auto' })` 统一入口）。
 *
 * 复用 `autoRenameSessionTitleInDrizzle` 的原子 SQLite 条件 UPDATE 守门；
 * 通过守门后同步 Agent Island 并向 renderer 广播标题变更，不触发 `noteUserTitleWritten`。
 */
export async function autoRenameSessionTitleInDb(
  sessionId: string,
  title: string,
): Promise<AutoRenameSessionTitleResult> {
  const ownerScope = captureOwnerScope();
  invalidateSessionGetFlight(sessionId);
  let result: Awaited<ReturnType<typeof autoRenameSessionTitleInDrizzle>>;
  try {
    result = await autoRenameSessionTitleInDrizzle(getDbClient().drizzle, sessionId, title);
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
  if (!result.ok || result.skipped) {
    return result;
  }
  const { updatedRow } = result;
  notifyAgentIslandSessionPatch(updatedRow.id, {
    status: updatedRow.status,
    title: updatedRow.title,
    workingDir: updatedRow.workingDir,
    workspaceKind: updatedRow.workspaceKind,
  });
  if (isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(sessionId, { title: updatedRow.title }, ownerScope);
  }
  return { ok: true, sessionId: updatedRow.id, title: updatedRow.title, skipped: false };
}

export async function renameSessionTitlesInDb(
  changes: RenameSessionMetaChange[],
  dryRun: boolean,
  beforeMutation?: () => Promise<void>,
  preSend?: () => void,
): Promise<RenameSessionMetaItem[]> {
  if (changes.length === 0) return [];
  const ownerScope = captureOwnerScope();

  const dbClient = getDbClient();
  const titleOwner = readCurrentDbClientSnapshot();
  const db = dbClient.drizzle;
  const ids = changes.map((change) => change.sessionId);
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(inArray(sessions.id, ids));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const preview: RenameSessionMetaItem[] = [];
  for (const change of changes) {
    const row = rowById.get(change.sessionId);
    if (!row) {
      throwIpcError('NOT_FOUND', `Session 不存在: ${change.sessionId}`);
    }

    const updatedAt = new Date(row.updatedAt).toISOString();
    if (change.expectedCurrentTitle !== undefined && row.title !== change.expectedCurrentTitle) {
      throwIpcError('PRECONDITION_FAILED', `Session 标题已变化: ${change.sessionId}`);
    }
    if (change.expectedUpdatedAt !== undefined && updatedAt !== change.expectedUpdatedAt) {
      throwIpcError('PRECONDITION_FAILED', `Session updatedAt 已变化: ${change.sessionId}`);
    }

    preview.push({
      sessionId: change.sessionId,
      currentTitle: row.title,
      newTitle: change.title,
      workingDir: row.workingDir,
      updatedAt,
    });
  }

  if (dryRun) return preview;

  await beforeMutation?.();
  const assertTitleOwner = () => {
    if (titleOwner && titleOwner !== readCurrentDbClientSnapshot()) {
      throwIpcError('PRECONDITION_FAILED', 'Account changed before renaming tasks');
    }
  };
  assertTitleOwner();
  // 批量改名(MCP 工具)同样是"人给的名字",自动起名不得再覆盖;与上面两条出口
  // 一样先记号后写库,不给并发的智能标题留窗口。
  const markTitles = () => {
    for (const change of changes) noteUserTitleWritten(change.sessionId, titleOwner);
  };
  if (!preSend) markTitles();
  const applied = await (preSend
    ? dbClient.tx('sessions.renameTitles', { changes }, undefined, () => {
        preSend();
        assertTitleOwner();
        markTitles();
      })
    : dbClient.tx('sessions.renameTitles', { changes }))
    .catch((err) => {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'NOT_FOUND' || code === 'PRECONDITION_FAILED' || code === 'INVALID_PARAMS') {
        throwIpcError(code, message);
      }
      throw err;
    });

  if (!isOwnerScopeCurrent(ownerScope)) return applied;
  for (const item of applied) {
    notifyAgentIslandSessionPatch(item.sessionId, {
      title: item.newTitle,
      workingDir: item.workingDir,
    });
    broadcastSessionPatched(item.sessionId, { title: item.newTitle }, ownerScope);
  }
  return applied;
}

export interface SessionStatusChangeRow {
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  status: 'active' | 'archived';
}

/**
 * 批量归档 / 取消归档:把一组 session 的 status 置为 archived / active。
 *
 * 供 MCP 工具(archive_sessions / unarchive_sessions)调用,让 agent 能批量整理历史会话。
 *  - 归档前在持有会话锁时检查整批运行态，沿用项目归档的保护。
 *  - 原子写入:存在性预检 + 状态更新在 `sessions.setStatus` 事务里一把完成,任一 id 缺失
 *    整批回滚(全有才写,绝不半应用 —— 这点比逐个 patchSessionMetaInDb 更强)。
 *  - 事务提交成功后,再逐个 notifyAgentIslandSessionPatch + 广播 sessions:patched,与
 *    device-link 远程归档(patchSessionMetaInDb)同口径,sidebar / agent-island 即时收敛
 *    (归档移出 active 桶),无需刷新或重启。
 */
export async function setSessionsStatusInDb(
  sessionIds: string[],
  status: 'active' | 'archived',
  { isBusyForArchive, beforeMutation }: {
    isBusyForArchive: (sessionId: string) => boolean;
    beforeMutation?: () => Promise<void>;
  },
): Promise<SessionStatusChangeRow[]> {
  if (sessionIds.length === 0) return [];
  const ownerScope = captureOwnerScope();
  const dbClient = getDbClient();
  const applied = await withSessionRouteLocks(sessionIds, async () => {
    const resources: string[] = [];
    const perSession = new Map<string, string[]>();
    for (const id of sessionIds) {
      const paths = await readSessionWorktreeResources(dbClient.drizzle, id);
      perSession.set(id, paths);
      resources.push(...paths);
    }
    const physicalResources = await Promise.all([...new Set(resources)].map(physicalWorktreeKey));
    return withWorktreeMutation(resources, async () => {
      await beforeMutation?.();
      if (status === 'archived') {
        // An Orca proxy's idle state is not a stop receipt from its execution
        // computer. Keep the whole MCP batch untouched; the dedicated Worker
        // archive path performs the remote confirmation before releasing its slot.
        for (const id of new Set(sessionIds)) {
          const remoteWorker = await getRemoteWorkerByProxySession(id);
          await beforeMutation?.();
          if (remoteWorker) {
            throwIpcError('PRECONDITION_FAILED',
              '跨设备 Worker 请使用 archive_worker 或协同界面的归档操作。未归档任何任务。');
          }
        }
        // Check every target before recording even the first recycle intent.
        const busyId = sessionIds.find(isBusyForArchive);
        if (busyId !== undefined) {
          throwIpcError('PRECONDITION_FAILED', `Task ${busyId} is still running or preparing to run. No tasks were archived.`);
        }
        for (const id of sessionIds) {
          await requestWorktreeRecycle(id, perSession.get(id));
          await beforeMutation?.();
        }
      }
      if (status === 'active') {
        await noteSessionsRestoring(sessionIds, dbClient.drizzle);
        await beforeMutation?.();
      }
      const rows = await dbClient.tx('sessions.setStatus', status === 'archived'
        ? { sessionIds, status, closeSharedTasks: true }
        : { sessionIds, status }).catch((err) => {
          const code = (err as { code?: string }).code;
          const message = err instanceof Error ? err.message : String(err);
          if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
            throwIpcError(code, message);
          }
          throw err;
      });
      for (const item of rows) {
          cleanupSessionRuntimeForTerminalStatus(item.sessionId, item.status);
          if (item.status === 'archived') {
            const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
            await closeSharedTaskForTask(item.sessionId, dbClient);
          }
      }
      for (const resource of physicalResources) notifyWorktreeRecycleOpportunity(resource);
      return rows;
    });
  });
  for (const item of applied) {
    compactTerminalSessionToolResults(dbClient, item.sessionId, item.status);
  }
  if (!isOwnerScopeCurrent(ownerScope))
    return applied.map((item) => ({
      sessionId: item.sessionId,
      title: item.title,
      workingDir: item.workingDir,
      status: item.status,
    }));
  for (const item of applied) {
    notifyAgentIslandSessionPatch(item.sessionId, {
      status: item.status,
      title: item.title,
      workingDir: item.workingDir,
      workspaceKind: item.workspaceKind,
    });
    broadcastSessionPatched(item.sessionId, {
      status: item.status,
      snoozedUntil: null,
      snoozedAt: null,
      archivedAt: item.archivedAt == null ? null : new Date(item.archivedAt).toISOString(),
    }, ownerScope);
    scheduleWorktreeRecycleForStatusChange(item.sessionId, item.status, {
      ownerScope,
      mediaDb: dbClient.drizzle,
    });
    notifyGhostSessionStatusChange(item.sessionId, item.status, item.workingDir);
    cleanupSessionTerminalArtifacts(item.sessionId, item.status);
  }
  return applied.map((item) => ({
    sessionId: item.sessionId,
    title: item.title,
    workingDir: item.workingDir,
    status: item.status,
  }));
}

export interface SessionSnoozeChangeRow {
  sessionId: string;
  title: string | null;
  workingDir: string | null;
  snoozedUntil: string | null;
}

/**
 * Agent 的「稍后处理 / 取回」（snooze_sessions）：逐个走界面同一入口 patchSessionMetaInDb，
 * 校验唤回时间、写库并广播 sessions:patched，收件箱与手机即时收敛。先确认整批存在且未删除
 * 再写；中途失败即停，`changed` 带回已写入的项，调用方据此报告，不重试。
 */
export async function setSessionsSnoozeInDb(
  sessionIds: string[],
  snoozedUntil: string | null,
  beforeMutation?: () => Promise<void>,
  /** Rechecked synchronously right before each row is written, after patch-meta's own waits. */
  beforeWrite?: () => void,
): Promise<{ changed: SessionSnoozeChangeRow[]; error?: { sessionId: string; cause: unknown } }> {
  validateSnoozeTime(snoozedUntil);
  const rows = sessionIds.length === 0 ? [] : await getDbClient().drizzle
    .select({ id: sessions.id, status: sessions.status })
    .from(sessions)
    .where(inArray(sessions.id, sessionIds));
  for (const id of sessionIds) {
    const row = rows.find((item) => item.id === id);
    if (!row) throwIpcError('NOT_FOUND', `Session 不存在: ${id}`);
    if (row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', `已删除的任务不能稍后处理: ${id}`);
  }
  const changed: SessionSnoozeChangeRow[] = [];
  for (const sessionId of sessionIds) {
    try {
      await beforeMutation?.();
      const updated = await patchSessionMetaInDb(sessionId, { snoozedUntil }, { beforeWrite });
      changed.push({
        sessionId,
        title: updated.title ?? null,
        workingDir: updated.workingDir ?? null,
        snoozedUntil: updated.snoozedUntil ?? null,
      });
    } catch (cause) {
      return { changed, error: { sessionId, cause } };
    }
  }
  return { changed };
}

const piSubagentCleanupTimers = new Map<string, NodeJS.Timeout>();
const piSubagentCleanupEpoch = new Map<string, number>();
/** Longer than the adapter's own close budget, so a normal close is never cut short. */
const PI_SUBAGENT_CLEANUP_CLOSE_TIMEOUT_MS = 15_000;

function piSubagentCleanupCurrentEpoch(sessionId: string): number {
  return piSubagentCleanupEpoch.get(sessionId) ?? 0;
}

function cancelDeletedPiSubagentCleanupImpl(sessionId: string): void {
  piSubagentCleanupEpoch.set(sessionId, piSubagentCleanupCurrentEpoch(sessionId) + 1);
  const timer = piSubagentCleanupTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  piSubagentCleanupTimers.delete(sessionId);
}

bindDeletedPiSubagentCleanupCancel(cancelDeletedPiSubagentCleanupImpl);

/**
 * Detach Bot-owned tasks before the owning Profile is permanently removed.
 * Kept transcripts become ordinary archived tasks; discarded transcripts
 * become ordinary deleted tombstones so no inaccessible source=bot orphan is
 * left after the Bot FK graph is cascaded away.
 */
export async function deleteBotProfileAndDetachSessionsInDb(
  botId: string,
  sessionIds: string[],
  keepTaskHistory: boolean,
  projectSessionIds: string[] = [],
): Promise<void> {
  const ids = [...new Set([...sessionIds, ...projectSessionIds])];
  const ownerScope = captureOwnerScope();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const commitDeletion = () =>
    commitBotProfileDeletion({
      botId,
      sessionIds: [...new Set(sessionIds)],
      keepTaskHistory,
      projectSessionIds,
    });
  const prepared: SharedTaskClosurePreparation[] = [];
  let committedStatus = false;
  let committedResult: Awaited<ReturnType<typeof commitBotProfileDeletion>>;
  try {
    for (const id of ids) {
      const closure = await prepareSharedTaskClosure(id, dbClient);
      if (closure) prepared.push(closure);
    }
    committedResult = ids.length > 0 ? await withSessionRouteLocks(ids, commitDeletion) : await commitDeletion();
    committedStatus = true;
  } catch (error) {
    if (!committedStatus) {
      for (const closure of prepared) await rollbackSharedTaskClosure(dbClient, closure);
    }
    throw error;
  }
  const committed = committedResult;
  const status = committed.status;
  const committedSessionIds = [...new Set(committed.sessionIds)];
  const finalStates = new Map(
    committed.sessionStates.map((row) => [row.id, { status: row.status, source: row.source }]),
  );

  for (const closure of prepared) await finalizeSharedTaskClosure(dbClient, closure);

  // Bot profile deletion commits terminal task status through a dedicated
  // transaction, so it bypasses the ordinary session patch/status writers.
  // Close the corresponding shared task only after that durable transition;
  // closeSharedTaskForTask journals network failures and never revives the task.
  if (committedSessionIds.length > 0) {
    const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
    for (const id of committedSessionIds) await closeSharedTaskForTask(id, dbClient);
  }

  for (const id of committedSessionIds) {
    // Each session in a profile deletion may commit to a different terminal
    // status/source (e.g. blank canonical tasks and group/channel lanes stay
    // source='bot' and become 'deleted' while interacted tasks become
    // 'archived' desktop history). Always clean up and broadcast per-session.
    const final = finalStates.get(id);
    const sessionStatus = final?.status ?? status;
    const sessionSource = final?.source ?? 'desktop';
    if (sessionStatus === 'deleted' && isOwnerScopeCurrent(ownerScope)) {
      clearSessionAttention(id, 'explicit');
    }
    notifyAgentIslandSessionPatch(id, { status: sessionStatus });
    broadcastSessionPatched(id, { status: sessionStatus, source: sessionSource }, ownerScope);
    notifyGhostSessionStatusChange(id, sessionStatus, null);
    removeHookAttachmentDir(id, sessionStatus);
    if (sessionStatus === 'deleted') {
      void imageCacheStore.removeSession(id).catch((error) => {
        log.warn('Bot task image cleanup failed', { sessionId: id, error: String(error) });
      });
      void removeImAttachmentsIfStillDeleted(id).catch((error) => {
        log.warn('Bot task attachment cleanup failed', { sessionId: id, error: String(error) });
      });
      void removeDeletedSessionMediaRefs(id, db).catch((error) => {
        log.warn('Bot task media cleanup failed', { sessionId: id, error: String(error) });
      });
    }
  }
}

/**
 * hook 入站附件目录回收(fire-and-forget): deleted/archived 都是终态,
 * 文件在 turn 送出后即无用。所有把 session 置为终态的路径都应调用。
 */
function removeHookAttachmentDir(sessionId: string, status: unknown): void {
  if (status === 'deleted') void recoverGeneratedImagesForHistory(sessionId).catch(() => undefined);
  if (status !== 'deleted' && status !== 'archived') return;
  if (status === 'deleted') {
    void removeTurnChangeSetsForSession(sessionId).catch((err) => {
      log.warn('turn change-set cleanup failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }
  const attachRoot = path.join(app.getPath('userData'), 'hook-attachments');
  const attachDir = path.join(attachRoot, sessionId);
  if (!attachDir.startsWith(attachRoot + path.sep)) return;
  void fs.rm(attachDir, { recursive: true, force: true }).catch((err) => {
    log.warn('hook attachment dir cleanup failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Can this parent task still start a durable Subagent?
 *
 * Only one thing can: the `cindy-subagent` extension, which exists solely
 * inside the parent PI process. `stopAndRemovePiSubagentRuns` finishes by
 * scanning for an empty run root and deleting it — so if the parent is still
 * alive, a launch entering after that scan recreates the root and spawns a
 * detached runner, on the deleted task's inherited provider credentials, with
 * the cleanup already reporting success and its retry timer discarded. The
 * publish-intent-first protocol makes the converse true: a launch that started
 * before the parent died has already written its `queued` status, so the scan
 * sees it and stops it.
 *
 * This function only proves the launcher in *this* process stopped. Other
 * supported instances share userData, so a parent PI elsewhere can still be
 * alive; the per-session tombstone written before the scan is what stops those
 * launches. Not the host-level launch fence: that one blocks *every* session
 * for the duration, and this is one deleted task's cleanup.
 *
 * `closeSession` is idempotent and is issued here rather than waited for
 * elsewhere: the worktree recycle path also closes the session, but the two are
 * unordered and its close is best-effort, so waiting on it could mean waiting
 * forever. It resolves only after `proc.close()` confirms the PI process exited
 * (adapter contract); if the close failed the session is left in `error`, which
 * `isSessionAlive` still reports as alive — so the recheck below stays
 * conservative by construction.
 */
async function piSubagentLauncherProvenStopped(sessionId: string): Promise<boolean> {
  let maker: ReturnType<typeof import('../../maker-host/index.js').getMakerIfReady>;
  try {
    // Dynamic, like every other maker-host use here: localDb must not take a
    // static edge on it.
    const mh = await import('../../maker-host/index.js');
    maker = mh.getMakerIfReady();
  } catch (err) {
    // Unable to ask is not permission to proceed.
    log.warn('PI Subagent cleanup could not reach the Maker host', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  // Nothing loaded in *this* process. Another instance sharing userData may
  // still have the parent PI alive; the deleted-task tombstone (written before
  // this function is used as a scan gate) is what stops its launches. Returning
  // true here only means there is no local launcher left to close.
  if (!maker) return true;
  if (!maker.isSessionAlive(sessionId)) return true;
  const closing = maker.closeSession(sessionId).catch((err: unknown) => {
    log.warn('PI Subagent cleanup close of the deleted parent task failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
  // Bounded. `closeSession` has no deadline of its own, and this path used to
  // await nothing unbounded: a wedged close would otherwise park this attempt
  // forever, and with it the retry that is supposed to keep trying. Giving up
  // returns "not proven stopped", so the backoff re-enters — and `Session.close`
  // hands back the same in-flight promise, so no second close is issued.
  let deadline: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    closing.then(() => true),
    new Promise<boolean>((resolve) => {
      deadline = setTimeout(() => resolve(false), PI_SUBAGENT_CLEANUP_CLOSE_TIMEOUT_MS);
      deadline.unref?.();
    }),
  ]).finally(() => {
    if (deadline) clearTimeout(deadline);
  });
  if (!closed) {
    log.warn('PI Subagent cleanup timed out closing the deleted parent task', { sessionId });
    return false;
  }
  return !maker.isSessionAlive(sessionId);
}

function scheduleDeletedPiSubagentCleanup(sessionId: string, attempt = 0): void {
  if (piSubagentCleanupTimers.has(sessionId)) return;
  const epoch = piSubagentCleanupCurrentEpoch(sessionId);
  const marker = setTimeout(() => undefined, 0);
  marker.unref?.();
  piSubagentCleanupTimers.set(sessionId, marker);
  void (async () => {
    const agentHome = path.join(app.getPath('userData'), 'pi-agent-home');
    const superseded = (): boolean => piSubagentCleanupCurrentEpoch(sessionId) !== epoch;
    try {
      if (superseded()) return;
      // Tombstone first, before asking whether *this* process still has a
      // launcher. Dev, packaged and --passive instances share userData, so a
      // parent PI in another process can still spawn after our local Maker
      // reports the task unloaded. The in-Pi launcher reads this marker after
      // publishing queued and before spawn — same opposite-order protocol as
      // the launch fence. Without it, stopAndRemove deleting an empty root is
      // not a proof.
      try {
        await writePiSubagentDeletedTombstone(agentHome, sessionId);
      } catch (err) {
        log.warn('PI Subagent cleanup could not write the deleted-task tombstone', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      if (superseded()) {
        await clearPiSubagentDeletedTombstone(agentHome, sessionId);
        return;
      }
      // Every attempt, not just the first: the parent may still have been alive
      // when an earlier one gave up, and this is the only thing standing
      // between the conclusive scan and a launch that outruns it.
      if (await piSubagentLauncherProvenStopped(sessionId)) {
        if (superseded()) {
          await clearPiSubagentDeletedTombstone(agentHome, sessionId);
          return;
        }
        const removed = await stopAndRemovePiSubagentRuns(piSubagentRunRoot(agentHome, sessionId));
        if (removed) {
          piSubagentCleanupTimers.delete(sessionId);
          return;
        }
      } else {
        log.warn('PI Subagent cleanup deferred: the deleted parent task is still running', {
          sessionId,
          attempt,
        });
      }
    } catch (err) {
      log.warn('PI Subagent cleanup attempt failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (superseded()) return;
    const delayMs = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
    const timer = setTimeout(() => {
      piSubagentCleanupTimers.delete(sessionId);
      scheduleDeletedPiSubagentCleanup(sessionId, attempt + 1);
    }, delayMs);
    timer.unref?.();
    piSubagentCleanupTimers.set(sessionId, timer);
  })();
}

export async function resumeDeletedPiSubagentCleanup(): Promise<void> {
  const parentRoot = path.join(
    app.getPath('userData'),
    'pi-agent-home',
    'runtime',
    'pi-subagent-runs',
  );
  let idsFromDisk: string[] = [];
  try {
    const entries = await fs.readdir(parentRoot, { withFileTypes: true });
    idsFromDisk = entries
      .filter((entry) => entry.isDirectory() && entry.name && !/[\\/\0]/.test(entry.name))
      .map((entry) => entry.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const db = getDbClient().drizzle;
  // Deleted PI parents must get a tombstone even when they never grew a run
  // root. Crash between the delete commit and the fire-and-forget write would
  // otherwise leave another shared-userData process free to launch later.
  const deletedPi = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.status, 'deleted'), eq(sessions.agentKind, 'pi')));

  const diskDeleted =
    idsFromDisk.length === 0
      ? []
      : await db
          .select({ id: sessions.id })
          .from(sessions)
          .where(and(inArray(sessions.id, idsFromDisk), eq(sessions.status, 'deleted')));

  const ids = new Set<string>();
  for (const row of deletedPi) ids.add(row.id);
  for (const row of diskDeleted) ids.add(row.id);
  for (const id of ids) scheduleDeletedPiSubagentCleanup(id);
}

/**
 * Terminal task artifact cleanup. Archive only removes one-shot hook files;
 * delete additionally stops and removes detached PI Subagents owned by the
 * parent task. All status writers must pass through this helper.
 */
/**
 * 个人 IM 附件目录的删除清理是异步的, 两类后到事件都不能让它删错:
 *   - 同账号内, 确定性 IM 任务删除后再来消息会把同一 session id 原地复活并往同一目录
 *     领养新附件 —— 在路由锁内复查任务仍是 deleted(行不存在也算)再删, 复活就保留;
 *     读库失败按保留处理(宁可多留不可误删);
 *   - 删除后切换账号, 另一账号可能有同 id 的任务 —— 目录根与账号作用域都在发起删除时
 *     同步捕获: 只删发起账号自己的目录; 账号已切走时发起账号的任务不可能再被复活,
 *     不再读(新账号的)库, 直接按捕获的根目录清理。
 * 本函数须在发起删除的同步上下文里调用(捕获发生在第一个 await 之前)。
 */
function removeImAttachmentsIfStillDeleted(sessionId: string): Promise<void> {
  const ownerScope = captureOwnerScope();
  const root = imAttachmentsRoot();
  return withSessionRouteLock(sessionId, async () => {
    if (isOwnerScopeCurrent(ownerScope)) {
      let row: SessionRowSnapshot | null;
      try {
        row = await getSessionRowSnapshotStrict(sessionId);
      } catch {
        return;
      }
      if (row && row.status !== 'deleted') return;
    }
    await removeImSessionAttachmentDirs(sessionId, root);
  });
}

function cleanupSessionTerminalArtifacts(sessionId: string, status: unknown): void {
  if (status !== 'deleted' && status !== 'archived') return;
  if (status === 'deleted') {
    try { removeSessionModelInterface(sessionId); } catch (error) {
      log.warn('session interface snapshot cleanup failed', { sessionId, error: String(error) });
    }
    void removeTurnChangeSetsForSession(sessionId).catch((err) => {
      log.warn('turn change-set cleanup failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    scheduleDeletedPiSubagentCleanup(sessionId);
    // 个人 IM 渠道(含微信)入站文件随任务删除清理 —— 归档保留, 与微信既有口径一致。
    void removeImAttachmentsIfStillDeleted(sessionId).catch((err) => {
      log.warn('IM session attachment cleanup failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }
  const attachRoot = path.join(app.getPath('userData'), 'hook-attachments');
  const attachDir = path.join(attachRoot, sessionId);
  if (!attachDir.startsWith(attachRoot + path.sep)) return;
  void fs.rm(attachDir, { recursive: true, force: true }).catch((err) => {
    log.warn('hook attachment dir cleanup failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

const pendingSessionListProjectionBackfill = new Map<string, SessionListProjectionBackfillItem>();
let sessionListProjectionBackfillInFlight = false;

/**
 * list 算出来的 preview / count 异步写回 sessions。
 * 必须合成一次 RPC：首屏 1000 行每人两条 drizzle UPDATE 会打爆 worker 队列
 * （inFlight=128 queued=512）。两次 list 交错时也先攒进同一批。
 */
function scheduleSessionListProjectionBackfill(rows: readonly SessionListRow[]): void {
  for (const row of rows) {
    const sessionId = row.session.id;
    const item = pendingSessionListProjectionBackfill.get(sessionId) ?? { id: sessionId };
    if (!row.session.listPreview && row.latestMessageExtract != null) {
      const preview = finalizePlainPreview(row.latestMessageExtract, row.latestMessageRole);
      if (preview != null) {
        item.preview = preview;
        item.role = row.latestMessageRole;
      }
    }
    if (row.session.listMessageCount == null) {
      item.count = row.messageCount;
    }
    if (item.preview !== undefined || item.count !== undefined) {
      pendingSessionListProjectionBackfill.set(sessionId, item);
    }
  }
  void drainSessionListProjectionBackfill();
}

async function drainSessionListProjectionBackfill(): Promise<void> {
  if (sessionListProjectionBackfillInFlight) return;
  if (pendingSessionListProjectionBackfill.size === 0) return;
  sessionListProjectionBackfillInFlight = true;
  try {
    while (pendingSessionListProjectionBackfill.size > 0) {
      const items = Array.from(pendingSessionListProjectionBackfill.values());
      pendingSessionListProjectionBackfill.clear();
      try {
        await persistSessionListProjectionBatch(items);
      } catch (err) {
        log.warn('session list projection backfill failed', {
          count: items.length,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    sessionListProjectionBackfillInFlight = false;
    if (pendingSessionListProjectionBackfill.size > 0) {
      void drainSessionListProjectionBackfill();
    }
  }
}

/** 用量历史专用行查询：全量读取 sessions，但跳过 sidebar 的消息预览子查询。 */
function selectSessionUsageRows(
  db: DbClient['drizzle'],
  where: SQL | undefined,
): Promise<
  Array<
    Pick<
      typeof sessions.$inferSelect,
      | 'id'
      | 'title'
      | 'model'
      | 'providerId'
      | 'totalTokenUsage'
      | 'contextTokens'
      | 'contextWindow'
      | 'contextWindowRuntime'
      | 'agentKind'
      | 'userSendAt'
      | 'updatedAt'
    >
  >
> {
  return db
    .select({
      id: sessions.id,
      title: sessions.title,
      model: sessions.model,
      providerId: sessions.providerId,
      totalTokenUsage: sessions.totalTokenUsage,
      contextTokens: sessions.contextTokens,
      contextWindow: sessions.contextWindow,
      contextWindowRuntime: sessions.contextWindowRuntime,
      agentKind: sessions.agentKind,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(where)
    .orderBy(desc(sessions.updatedAt))
    .then((rows) => rows);
}

function clampLimit(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), MAX_LIMIT);
}

function shouldIncludePinnedSessions(options: unknown): boolean {
  return !!(
    options &&
    typeof options === 'object' &&
    (options as { includePinned?: unknown }).includePinned === true
  );
}

function shouldBypassSessionListSingleFlight(options: unknown): boolean {
  return !!(
    options &&
    typeof options === 'object' &&
    (options as { fresh?: unknown }).fresh === true
  );
}

function shouldUseUsageHistoryQuery(options: unknown): boolean {
  return !!(
    options &&
    typeof options === 'object' &&
    (options as { usageHistory?: unknown }).usageHistory === true
  );
}

/**
 * worktree-parallel-sessions: 把 sessions.worktree_path 同步到 DB（反范式快照）。
 * source of truth 是 worktreeStore（electron-store）；DB 字段仅为 sidebar 渲染优化。
 *
 * 故意不通过 sessions:update IPC 暴露——renderer 不应也不能直接改这个字段。
 * 本机插件引擎新任务在完整检出后直接随 INSERT 写入快照；既有任务由 worktreeStore.set 同步，
 * 删除 store 记录时仍保留历史快照（徽标按 store 判定）。
 *
 * 失败仅日志告警，不抛——store 是 source of truth，DB 只是快照，落败不阻塞主流程。
 */
export async function setWorktreePathInDb(
  sessionId: string,
  worktreePath: string | null,
): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  try {
    const db = getDbClient().drizzle;
    await db.update(sessions).set({ worktreePath }).where(eq(sessions.id, sessionId));
  } catch (err) {
    log.warn(
      `[localDb] setWorktreePathInDb failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

/**
 * 无人值守建会话(hook 等)把显式选定的来源(供应商)落 sessions.provider_id。
 *
 * 背景: DesktopSessionStorage.create() 的 INSERT 字段清单不含 provider_id
 * (SessionMeta 接口没有 provider 字段, 该列由 SET_MODEL 回流 / 各无人值守
 * 入口自行补写), 不补的话会话来源恒为 NULL —— 聊天里打开时来源 picker 显示
 * 默认来源、冷 resume 时 register 的 hydrate funnel 读不到用户设置的来源。
 * 与 scheduler 的 backfillSessionMeta({providerId}) 同语义, 但只动这一列,
 * 不碰 hook v1 刻意保留默认值的 permission_mode / source; updatedAt 也不
 * bump(时间轴推进由同流程的 touchUserSendInDb 负责)。
 *
 * 失败仅日志告警, 不抛 —— 运行时路由以 session-provider-store 为准, DB 是
 * 持久化快照, 落败不阻塞 turn 主流程。
 */
export async function setSessionProviderIdInDb(
  sessionId: string,
  providerId: string,
): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  try {
    const db = getDbClient().drizzle;
    await db.update(sessions).set({ providerId }).where(eq(sessions.id, sessionId));
  } catch (err) {
    log.warn(
      `[localDb] setSessionProviderIdInDb failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

/** Persist the provider-facing source for a newly-created shared IM session. */
export async function setSessionSourceInDb(
  sessionId: string,
  source: 'telegram' | 'x' | 'feishu' | 'discord-hook',
): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  try {
    const db = getDbClient().drizzle;
    await db.update(sessions).set({ source }).where(eq(sessions.id, sessionId));
  } catch (err) {
    log.warn(
      `[localDb] setSessionSourceInDb failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

/**
 * Persist external IM channel provenance on sessions.im_channel for tasks whose
 * sessions.source remains 'desktop' (e.g. official Slack hook) so DB slimming
 * does not drop their IM classification when messages are purged.
 */
export async function setSessionImChannelInDb(
  sessionId: string,
  imChannel: string,
): Promise<void> {
  const normalized = imChannel.trim();
  if (!normalized) return;
  invalidateSessionGetFlight(sessionId);
  try {
    const db = getDbClient().drizzle;
    await db.update(sessions).set({ imChannel: normalized }).where(eq(sessions.id, sessionId));
  } catch (err) {
    log.warn(
      `[localDb] setSessionImChannelInDb failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

/**
 * Stamp sessions.im_channel for an IM-relayed plugin task on its first IM turn
 * (or upgrade a generic 'im' marker to the concrete relay platform). Returns
 * true when the row changed and publishes the new channel to task lists.
 */
export async function persistPluginSessionImChannelInDb(
  sessionId: string,
  imChannel: string,
): Promise<boolean> {
  const normalized = imChannel.trim();
  if (!normalized) return false;
  invalidateSessionGetFlight(sessionId);
  const ownerScope = captureOwnerScope();
  try {
    const db = getDbClient().drizzle;
    const updated = await db
      .update(sessions)
      .set({ imChannel: normalized })
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.source, 'plugin'),
          sql`(sessions.im_channel IS NULL OR trim(sessions.im_channel) = '' OR trim(sessions.im_channel) = 'im')`,
          sql`COALESCE(trim(sessions.im_channel), '') <> ${normalized}`,
          sql`NOT EXISTS (
            SELECT 1 FROM messages m
            WHERE m.session_id = sessions.id
              AND m.role = 'user'
              AND (
                CASE
                  WHEN json_valid(m.agent_meta)
                    AND json_type(m.agent_meta, '$.sourcePlugin.relay.platform') = 'text'
                    AND trim(json_extract(m.agent_meta, '$.sourcePlugin.relay.platform')) <> ''
                    THEN 1
                  ELSE 0
                END
              ) = 0
          )`,
        ),
      )
      .returning({ id: sessions.id });
    if (updated.length === 0) return false;
    broadcastSessionPatched(sessionId, { imChannel: normalized }, ownerScope);
    return true;
  } catch (err) {
    log.warn(
      `[localDb] persistPluginSessionImChannelInDb failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  } finally {
    invalidateSessionGetFlight(sessionId);
  }
}

/** Done is the only inbox handling event; the host stamps its own clock, so callers send just `true`. */

/** Only scheduled wake times are subject to the one-year limit. */
function validateSnoozeTime(value: unknown): void {
  if (value === undefined || value === null || value === INDEFINITE_SNOOZE_UNTIL) return;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 366 * 86_400_000) {
    throwIpcError('INVALID_PARAMS', 'snoozedUntil must be a future ISO timestamp within one year');
  }
}
