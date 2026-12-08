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

import { physicalWorktreeKey } from '../../worktree/resourceLock';
import { managedWorktreeRoot } from '../../worktree/managedResourcePath.js';
import { queueSessionWorktreeRecycle } from '../../worktree/recycleQueue';
import { notifyWorktreeRecycleOpportunity } from '../../worktree/recycleEvents';
import type { WorktreeRecycleDisposition } from '../../worktree/managedRecycle';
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
import { sessions, messages, orcaTeams, schedules } from '../schema';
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
  }, undefined, () => 'sessions:promote-side-chat-lead');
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
export type SessionWorktreeRecycle = (
  sessionId: string,
  resources?: readonly string[],
  disposition?: WorktreeRecycleDisposition,
) => Promise<void>;
export interface SessionRecycleScope {
  ownerScope: OwnerScope;
  mediaDb: DbClient['drizzle'];
}

export interface RegisterSessionIpcOpts {
  isBusyForArchive?: (sessionId: string) => boolean;
  isBusyForProjectArchive?: (sessionId: string) => boolean;
  readSessionStatuses?: (ids: string[]) => Promise<PluginSessionStatus[]>;
  localPluginWorktrees?: UserSessionCreatePorts['localPluginWorktrees'];
  resolveContextWindow?: (session: ContextWindowSession) => number | null;
  closeIdleSessionForMove?: (sessionId: string, storedAgentKind: string) => Promise<boolean>;
  applyContextWindowBudget?: (
    sessionId: string,
    change: { previous: number | null; next: number | null },
  ) => Promise<void>;
}
let sessionWorktreeRecycle: SessionWorktreeRecycle | null = null;

type SessionWorktreeBindingLookup = (sessionId: string) => string | null;
let sessionWorktreeBindingLookup: SessionWorktreeBindingLookup | null = null;

export function setSessionWorktreeBindingLookup(
  lookup: SessionWorktreeBindingLookup | null,
): void {
  sessionWorktreeBindingLookup = lookup;
}
export function setSessionWorktreeRecycle(recycle: SessionWorktreeRecycle | null): void {
  sessionWorktreeRecycle = recycle;
}

function captureOwnerScope(): OwnerScope {
  try {
    const capture = broadcastTap.captureDataOwnerBroadcastScope;
    return capture ? capture() : null;
  } catch {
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

function collectErrorMessages(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cursor: unknown = err;
  while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof Error) {
      if (cursor.message) parts.push(cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    } else if (typeof cursor === 'object' && 'message' in cursor) {
      const msg = (cursor as { message?: unknown }).message;
      if (typeof msg === 'string' && msg) parts.push(msg);
      cursor = (cursor as { cause?: unknown }).cause;
    } else {
      parts.push(String(cursor));
      break;
    }
  }
  return parts.join('\n');
}

function isMissingWorktreeSessionSchemaError(err: unknown): boolean {
  return /no such (?:table:\s*["'`]?sessions["'`]?|column:\s*(?:["'`]?sessions["'`]?\.)?["'`]?(?:working_dir|worktree_path|remote_host_id|status|source)["'`]?)/i.test(
    collectErrorMessages(err),
  );
}

export function isSessionRecycleScopeCurrent(scope: SessionRecycleScope): boolean {
  try {
    return isOwnerScopeCurrent(scope.ownerScope) && getDbClient().drizzle === scope.mediaDb;
  } catch {
    return false;
  }
}

export function assertSessionRecycleScopeCurrent(scope: SessionRecycleScope): void {
  if (!isSessionRecycleScopeCurrent(scope)) {
    throwIpcError('PRECONDITION_FAILED', 'Account changed; automation update cancelled');
  }
}

async function hasActiveBoundAutomationSafe(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(and(eq(schedules.targetSessionId, sessionId), eq(schedules.status, 'active')))
      .limit(1);
    return typeof row?.id === 'string' && row.id.length > 0;
  } catch (err) {
    const message = collectErrorMessages(err);
    if (/no such table:\s*schedules/i.test(message)) return false;
    log.warn('active automation lookup failed; preserving worktree', { sessionId, message });
    return true;
  }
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
  let stage = `sessions:status-write:${String(status ?? 'meta')}:prepare`;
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
      const hasWorktreeResource =
        resources.length > 0 || Boolean(sessionWorktreeBindingLookup?.(sessionId));
      const retainForAutomation =
        status === 'archived' && !preserveFiles && hasWorktreeResource
          ? await hasActiveBoundAutomationSafe(db, sessionId)
          : false;
      let discardOnTransition = false;
      if (discardWorktreeChanges && !retainForAutomation) {
        const [current] = await db.select({ status: sessions.status })
          .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        discardOnTransition = current?.status === 'active';
        beforeWrite?.();
      }
      stage = `sessions:status-write:${String(status ?? 'meta')}:recycle-request`;
      if (!recycleAfterWrite && (status === 'archived' || status === 'deleted')
        && (!discardWorktreeChanges || discardOnTransition || retainForAutomation)) {
        const disposition: WorktreeRecycleDisposition | undefined = preserveFiles
          ? 'keep'
          : retainForAutomation
            ? 'wait-automation'
            : undefined;
        await requestWorktreeRecycle(sessionId, resources, disposition);
      }
      beforeWrite?.();
      stage = `sessions:status-write:${String(status ?? 'meta')}:commit`;
      const result = await task();
      const stillRetainedForAutomation =
        status === 'archived' && !preserveFiles && hasWorktreeResource
          ? await hasActiveBoundAutomationSafe(db, sessionId)
          : false;
      if (recycleAfterWrite) {
        await requestWorktreeRecycle(
          sessionId,
          resources,
          stillRetainedForAutomation ? 'wait-automation' : undefined,
        );
      } else if (retainForAutomation !== stillRetainedForAutomation) {
        await requestWorktreeRecycle(
          sessionId,
          resources,
          stillRetainedForAutomation ? 'wait-automation' : undefined,
        );
      }
      if (discardOnTransition && !stillRetainedForAutomation) {
        try {
          beforeWrite?.();
          await requestWorktreeRecycle(sessionId, resources, true);
        } catch (error) {
          log.warn('could not mark archived worktree changes for discard', { sessionId, error });
        }
      }
      if (!stillRetainedForAutomation) {
        for (const resource of physicalResources) notifyWorktreeRecycleOpportunity(resource);
      }
      return result;
    };
    return withWorktreeMutation(resources, mutate);
  };
  if (status === undefined || alreadyLocked) return write();
  return withSessionRouteLock(sessionId, write, undefined, () => stage);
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
  disposition?: WorktreeRecycleDisposition,
): Promise<void> {
  const recycle = sessionWorktreeRecycle;
  if (!recycle) throw new Error('worktree recycle implementation is not wired');
  if (disposition) await recycle(sessionId, resources, disposition);
  else await recycle(sessionId, resources);
}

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

async function deleteDependentSideChats(
  parentId: string,
  dbClient: DbClient,
  ownerScope: OwnerScope,
  committed?: SessionsSetTerminalStatusResult['deletedSideChats'],
): Promise<void> {
  if (committed) {
    for (const child of committed) {
      if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) return;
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

let sessionStatusPatchedListener: ((sessionId: string) => void) | null = null;

export function setSessionStatusPatchedListener(next: ((sessionId: string) => void) | null): void {
  sessionStatusPatchedListener = next;
}

let sessionSnoozePatchedListener: ((sessionId: string) => void) | null = null;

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
    if (isProvisionalSession(sessionId)) {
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
  if (patch.status !== undefined && !isProvisionalSession(sessionId)) {
    try {
      sessionStatusPatchedListener?.(sessionId);
    } catch {
    }
  }
  if (('snoozedUntil' in patch || 'lastTurnEndedAt' in patch) && !isProvisionalSession(sessionId)) {
    try {
      sessionSnoozePatchedListener?.(sessionId);
    } catch {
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

export function broadcastWorktreeChanged(sessionId: string): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(w)) continue;
    w.webContents.send('worktree:changed', { sessionId });
  }
}

export async function recycleSessionWorktreeForStatusChange(
  sessionId: string,
  status: unknown,
  capturedScope?: SessionRecycleScope,
): Promise<void> {
  if (status !== 'deleted' && status !== 'archived') return;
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
      await cindyMakeManager.settleTasksForSession(targetSessionId);
      let stage = 'sessions:worktree-recycle:quiesce';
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
        stage = 'sessions:worktree-recycle:cindy-make';
        await recycleCindyMakeTask(targetSessionId, mediaDb, ownerIsCurrent);

        stage = 'sessions:worktree-recycle:media-refs';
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
        stage = 'sessions:worktree-recycle:git-remove';
        await recycle.recycleWorktreeForRemovedSession(targetSessionId, {
          scanOwners,
          db: mediaDb,
          isOwnerCurrent: ownerIsCurrent,
          isSessionRuntimeAlive: (candidateSessionId) =>
            mh.getMakerIfReady()?.isSessionAlive(candidateSessionId),
          recycleOwner: (ownerSessionId) => closeAndRecycle(ownerSessionId, false),
        });
      }, undefined, () => stage);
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

export async function recycleArchivedSessionWorktreeAfterAutomationRelease(
  sessionId: string,
  capturedScope?: SessionRecycleScope,
): Promise<void> {
  const scope = capturedScope ?? captureSessionRecycleScope();
  const { ownerScope, mediaDb } = scope;
  const ownerIsCurrent = (): boolean =>
    isOwnerScopeCurrent(ownerScope) && getDbClient().drizzle === mediaDb;
  if (!ownerIsCurrent()) return;
  let shouldTriggerRecycle = false;
  let physicalResources: string[] = [];
  let stage = 'sessions:worktree-recycle-after-automation-release:check';
  await withSessionRouteLock(
    sessionId,
    async () => {
      if (!ownerIsCurrent()) return;
      const [row] = await mediaDb
        .select({ status: sessions.status, source: sessions.source })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!ownerIsCurrent()) return;
      if (!row || row.source === 'bot' || row.status !== 'archived') return;
      if (await hasActiveBoundAutomationSafe(mediaDb, sessionId)) return;
      const resources = await readSessionWorktreeResources(mediaDb, sessionId);
      const registeredPath = sessionWorktreeBindingLookup?.(sessionId) ?? null;
      const effectiveResources = registeredPath && !resources.includes(registeredPath)
        ? [...resources, registeredPath]
        : resources;
      if (!ownerIsCurrent() || effectiveResources.length === 0) return;
      physicalResources = await Promise.all(effectiveResources.map(physicalWorktreeKey));
      stage = 'sessions:worktree-recycle-after-automation-release:request';
      await withWorktreeMutation(effectiveResources, async () => {
        if (!ownerIsCurrent()) return;
        const [latest] = await mediaDb
          .select({ status: sessions.status, source: sessions.source })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!latest || latest.source === 'bot' || latest.status !== 'archived') return;
        if (await hasActiveBoundAutomationSafe(mediaDb, sessionId)) return;
        if (sessionWorktreeRecycle) {
          await requestWorktreeRecycle(sessionId, effectiveResources);
        }
        shouldTriggerRecycle = true;
      });
    },
    undefined,
    () => stage,
  );
  if (!shouldTriggerRecycle || !ownerIsCurrent()) return;
  for (const resource of physicalResources) notifyWorktreeRecycleOpportunity(resource);
  await recycleSessionWorktreeForStatusChange(sessionId, 'archived', scope);
}

export async function withAutomationBindingWorktreeLock<T>(
  sessionId: string,
  capturedScope: SessionRecycleScope,
  task: () => Promise<T>,
): Promise<T> {
  const { mediaDb } = capturedScope;
  const ownerIsCurrent = (): boolean => isSessionRecycleScopeCurrent(capturedScope);
  assertSessionRecycleScopeCurrent(capturedScope);
  let stage = 'sessions:automation-binding:prepare';
  return withSessionRouteLock(
    sessionId,
    async () => {
      assertSessionRecycleScopeCurrent(capturedScope);
      let row: {
        workingDir: string | null;
        worktreePath: string | null;
        remoteHostId: string | null;
        status: string;
        source: string | null;
      } | undefined;
      try {
        [row] = await mediaDb
          .select({
            workingDir: sessions.workingDir,
            worktreePath: sessions.worktreePath,
            remoteHostId: sessions.remoteHostId,
            status: sessions.status,
            source: sessions.source,
          })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
      } catch (err) {
        if (isMissingWorktreeSessionSchemaError(err)) {
          assertSessionRecycleScopeCurrent(capturedScope);
          stage = 'sessions:automation-binding:commit';
          return task();
        }
        throwIpcError('PRECONDITION_FAILED', 'Worktree references are temporarily unavailable');
      }
      assertSessionRecycleScopeCurrent(capturedScope);
      const resources =
        !row || row.remoteHostId
          ? []
          : [row.workingDir, row.worktreePath].flatMap((value) => {
              const root = value ? managedWorktreeRoot(value) : null;
              return root ? [root] : [];
            });
      const registeredPath = sessionWorktreeBindingLookup?.(sessionId) ?? null;
      const effectiveResources = registeredPath && !resources.includes(registeredPath)
        ? [...resources, registeredPath]
        : resources;
      if (effectiveResources.length === 0) {
        stage = 'sessions:automation-binding:commit';
        return task();
      }
      stage = 'sessions:automation-binding:worktree-lock';
      return withWorktreeMutation(effectiveResources, async () => {
        assertSessionRecycleScopeCurrent(capturedScope);
        stage = 'sessions:automation-binding:commit';
        const result = await task();
        if (!ownerIsCurrent() || !sessionWorktreeRecycle) return result;
        let latest: { status: string; source: string | null } | undefined;
        try {
          [latest] = await mediaDb
            .select({ status: sessions.status, source: sessions.source })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .limit(1);
        } catch (err) {
          if (isMissingWorktreeSessionSchemaError(err)) return result;
          log.warn('could not re-read session status after automation activation', {
            sessionId,
            err: collectErrorMessages(err),
          });
          return result;
        }
        if (
          ownerIsCurrent()
          && latest?.status === 'archived'
          && latest.source !== 'bot'
          && await hasActiveBoundAutomationSafe(mediaDb, sessionId)
        ) {
          try {
            await requestWorktreeRecycle(sessionId, effectiveResources, 'wait-automation');
          } catch (err) {
            log.warn('could not mark worktree recycle as wait-automation after activation', {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return result;
      });
    },
    undefined,
    () => stage,
  );
}

export function scheduleWorktreeRecycleAfterAutomationRelease(
  sessionId: string,
  capturedScope?: SessionRecycleScope,
): void {
  try {
    const scope = capturedScope ?? captureSessionRecycleScope();
    void recycleArchivedSessionWorktreeAfterAutomationRelease(sessionId, scope).catch((err) => {
      log.warn('worktree recycle after automation release failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  } catch (err) {
    log.warn('worktree recycle after automation release scheduling postponed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

let ghostBrainModulePromise: Promise<typeof import('../../cindy-brain/index.js')> | null = null;

function loadGhostBrainModule(): Promise<typeof import('../../cindy-brain/index.js')> {
  if (!ghostBrainModulePromise) {
    ghostBrainModulePromise = import('../../cindy-brain/index.js').catch((err) => {
      ghostBrainModulePromise = null;
      throw err;
    });
  }
  return ghostBrainModulePromise;
}

function notifyGhostSessionStatusChange(
  sessionId: string,
  status: unknown,
  workingDir?: string | null,
): void {
  if (status === 'active' || status === 'archived') requestSessionArchiveSync();
  if (status !== 'archived') return;
  void loadGhostBrainModule()
    .then((m) =>
      m.notifyGhostSessionEvent('archived', {
        sessionId,
        ...(workingDir ? { workdir: workingDir } : {}),
      }),
    )
    .catch(() => {});
}

export async function applyAgentSwitchToSessionRow(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  modelChoiceCommit?: SessionModelChoiceCommit,
): Promise<void> {
  await applyAgentSwitchToSessionRowWithPorts(sessionId, patch, { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched }, modelChoiceCommit);
}

export async function applyAgentSwitchResumeFallbackAtomically(
  sessionId: string,
  boundaryClientId: string,
  content: unknown,
): Promise<void> {
  await applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, boundaryClientId, content, {
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, rebroadcastAgentSwitchBoundary, log,
  });
}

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

export async function touchUserSendInDb(id: string, atMs?: number): Promise<void> {
  invalidateSessionGetFlight(id);
  const ownerScope = captureOwnerScope();
  const ts =
    typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  let updated: Awaited<ReturnType<typeof touchUserSendRow>>;
  try {
    updated = await touchUserSendRow(db, id, ts);
  } finally {
    invalidateSessionGetFlight(id);
  }
  if (updated.length === 0) return;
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

const sessionDraftPorts = {
  emitSessionCreated: (...args: Parameters<typeof emitSessionCreated>) => emitSessionCreated(...args),
  emitSessionListChangedLocally: (...args: Parameters<typeof emitSessionListChangedLocally>) => emitSessionListChangedLocally(...args),
  notifyPluginSessionCreated: (input: { sessionId: string; workdir?: string }) => {
    void loadGhostBrainModule().then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
  },
};
export const commitProvisionalSession = (sessionId: string) => commitSessionDraft(sessionId, sessionDraftPorts);
export const discardProvisionalSessionRow = (sessionId: string) => discardSessionDraft(sessionId, sessionDraftPorts);

const FORK_PLACEHOLDER_TITLE_PREFIX = '[Fork';

type UserTitleListener = (sessionId: string, owner: ReturnType<typeof readCurrentDbClientSnapshot>) => void;
let _onUserTitleWritten: UserTitleListener | null = null;

type StartupAutoResumeSummaryReader = () => Promise<{
  mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
  count: number;
}>;
let startupAutoResumeSummaryReader: StartupAutoResumeSummaryReader | null = null;

export function setStartupAutoResumeSummaryReader(reader: StartupAutoResumeSummaryReader | null): void {
  startupAutoResumeSummaryReader = reader;
}

type StartupAutoResumeCoveredReader = (sessionIds: readonly string[]) => Promise<ReadonlySet<string>>;
let startupAutoResumeCoveredReader: StartupAutoResumeCoveredReader | null = null;

export function setStartupAutoResumeCoveredReader(reader: StartupAutoResumeCoveredReader | null): void {
  startupAutoResumeCoveredReader = reader;
}

export function setOnUserSessionTitleWritten(fn: UserTitleListener | null): void {
  _onUserTitleWritten = fn;
}

function noteUserTitleWritten(sessionId: string, owner: ReturnType<typeof readCurrentDbClientSnapshot>): void {
  try {
    _onUserTitleWritten?.(sessionId, owner);
  } catch {
  }
}

export interface OverwritableAutoTitleTarget {
  title: string;
  agentKind: 'claude-code' | 'codex' | 'pi' | null;
  isDefaultDraftTitle: boolean;
}

export async function getOverwritableAutoTitle(
  id: string,
  synthesizedPlaceholder?: string | null,
): Promise<OverwritableAutoTitleTarget | null> {
  const db = getDbClient().drizzle;
  const row = await selectSessionWithCount(db, id);
  if (!row) return null;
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

export async function isUntitledSessionAwaitingAutoTitle(
  id: string,
  synthesizedPlaceholder?: string | null,
): Promise<boolean> {
  return (await getOverwritableAutoTitle(id, synthesizedPlaceholder)) !== null;
}

export async function persistSessionTitleIfStillDraft(
  sessionId: string,
  title: string,
  expectedTitle: string = DEFAULT_DRAFT_SESSION_TITLE,
): Promise<boolean> {
  const ownerScope = captureOwnerScope();
  const cleanTitle = normalizeAutoTitle(title);
  if (!cleanTitle || cleanTitle === DEFAULT_DRAFT_SESSION_TITLE) return false;

  const db = getDbClient().drizzle;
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

export async function clearSessionContextInDb(sessionId: string, atMs?: number): Promise<void> {
  invalidateSessionGetFlight(sessionId);
  clearSessionRuntimeRouteChange(sessionId);
  const ownerScope = captureOwnerScope();
  const ts =
    typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.floor(atMs) : Date.now();
  noteSessionClearBoundary(sessionId, ts);
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({
      sdkSessionId: null,
      codexPlanJson: null,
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

let registeredSessionIpcOpts: RegisterSessionIpcOpts = {};

export function registerSessionIpc(
  readSessionListLogScope: () => string | null = () => null,
  opts: RegisterSessionIpcOpts = {},
): void {
  registeredSessionIpcOpts = opts;
  configureProvisionalSessions(() => app.getPath('userData'), {
    onSwept: (sessionId) => emitSessionListChangedLocally(sessionId),
  });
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
      if (usageHistory) assertTrustedAppRendererEvent(event);
      const ownerScope = captureSessionReadOwner();
      const snapshot = readCurrentDbClientSnapshot();
      const db = snapshot?.client.drizzle ?? getDbClient().drizzle;
      const userId = snapshot?.userId ?? readCurrentDbClientUserId();
      const clientEpoch = snapshot?.clientEpoch ?? 0;
      void import('../../sessionTaskSummary.js').then((m) => m.backfillPinnedSessionSummaries());
      void ensureSessionFlagRegistryLoaded();
      await sweepLeftoverProvisionalSessions().catch(() => undefined);
      assertSessionReadOwnerCurrent(ownerScope);
      void import('../../maker-ipc/register.js')
        .then((m) => m.getHandoffProvisioningService()?.reconcileForCurrentOwner())
        .catch(() => undefined);
      const cap = clampLimit(limit, 20);
      const includePinned = shouldIncludePinnedSessions(options);
      const fresh = shouldBypassSessionListSingleFlight(options);
      const rawBefore = options && typeof options === 'object' ? (options as { before?: unknown }).before : undefined;
      let before: { updatedAt: number; id: string } | undefined;
      if (rawBefore !== undefined) {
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
        const sourceFilter = inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES);
        const statusWhere = () =>
          statusFilter ? eq(sessions.status, statusFilter) : ne(sessions.status, 'deleted');
        const rows = await settleSessionRead(ownerScope, selectSessionUsageRows(db, and(sourceFilter, statusWhere())));
        return rows.map((row) =>
          sessionUsageToCamel(projectSessionContextWindow(row, opts.resolveContextWindow)),
        );
      };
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
        void loadGhostBrainModule().then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
      },
    });
  });

  ipcMain.handle('local-db:sessions:interrupted-pending', async () => {
    const ownerScope = captureSessionReadOwner();
    const rows = await settleSessionRead(ownerScope, listInterruptedPendingRows());
    return rows.filter(({ sessionId, startedAt }) => !isHostAutoContinuePending(sessionId, startedAt)).map(({ sessionId }) => sessionId);
  });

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

  ipcMain.handle('local-db:sessions:startup-auto-resume-summary', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (!startupAutoResumeSummaryReader) {
      return { mode: 'none' as const, count: 0 };
    }
    return startupAutoResumeSummaryReader();
  });

  ipcMain.handle('local-db:sessions:error-tail-pending', async (event) => {
    assertTrustedAppRendererEvent(event);
    return listErrorTailPendingSessionIds();
  });

  const MAX_DISMISS_SESSION_IDS = 500;
  const MAX_SESSION_ID_LENGTH = 128;
  ipcMain.handle('local-db:sessions:dismiss-pending-alerts', async (event, ids: unknown) => {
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
      const landed = await ackSessionTurnEndedIfUnchanged(row.sessionId, row.startedAt);
      if (landed) processed.add(row.sessionId);
      else failed.add(row.sessionId);
    }
    for (const id of failed) processed.delete(id);
    return { dismissed: processed.size, processed: [...processed], failed: [...failed] };
  });

  ipcMain.handle('local-db:sessions:ack-interrupted', async (_e, id: unknown) => {
    const sid = requireString(id, 'id');
    invalidateSessionGetFlight(sid);
    try {
      await ackSessionTurnEndedDurable(sid);
    } finally {
      invalidateSessionGetFlight(sid);
    }
    return { ok: true };
  });

  ipcMain.handle('local-db:sessions:get-many', async (event, value: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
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
        await noteSessionsRestoring([sid], db);
        if (!isOwnerScopeCurrent(ownerScope)) return null;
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
    if (p.notificationsMuted !== undefined && typeof p.notificationsMuted !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'notificationsMuted must be a boolean');
    }
    return updateSessionInDb(sid, p, opts);
  });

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
    assertCurrent: () => void;
    beforeUpdate: () => Promise<void>;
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
    assertNotBusyForArchive();
    if (typeof p.title === 'string') noteUserTitleWritten(sid, titleOwner);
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
    if (p.clearedAt !== undefined) {
      noteSessionClearBoundary(sid, p.clearedAt as string | null);
      clearSessionRuntimeRouteChange(sid);
      if (isOwnerScopeCurrent(ownerScope)) {
        broadcastSessionPatched(sid, { summary: null, preview: null }, ownerScope);
      }
      void recomputePrRefsForSession(sid).catch(() => undefined);
    }
    const row = await selectSessionWithCount(db, sid);
    moveGuard?.assertCurrent();
    if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
    if (p.pinnedAt !== undefined && row.pinnedAt == null) {
      await db.update(sessions).set({ summary: null }).where(eq(sessions.id, sid));
      row.summary = null;
    }
    const updated = sessionToCamel(row);
    if (p.notificationsMuted !== undefined) {
      noteSessionNotificationsMuted(sid, updated.notificationsMuted === true, dbClient);
      notifyAgentIslandSessionPatch(sid, { notificationsMuted: updated.notificationsMuted });
    }
    if (updated.status === 'deleted' && isOwnerScopeCurrent(ownerScope)) {
      clearSessionAttention(sid, 'explicit');
    }
    const projectTargetChanged = p.workspaceKind !== undefined || p.workingDir !== undefined;
    const settingsChanged = Object.keys(p).some((key) => REMOTE_PERSIST_FIELDS.has(key));
    const titleChanged = p.title !== undefined;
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
    const { inboxHandled, ...fieldPatch } = p;
    const broadcastPatch =
      fieldPatch.pinnedAt === undefined && fieldPatch.status === undefined && setObj.projectDir === undefined
        ? fieldPatch
        : {
            ...fieldPatch,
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
    if (hasContextWindowBudgetChange && isOwnerScopeCurrent(ownerScope)) {
      let nextContextWindowBudget: number | null = null;
      let budgetWritten = false;
      try {
        nextContextWindowBudget = writeSessionContextWindowBudget(sid, p.contextWindowBudget ?? null);
        budgetWritten = true;
      } catch (error) {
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
    const sameTeam = current && (requested?.teamId === current.teamId
      || (row.sideChatClosePending && current.teamId === null));
    if (!requested || !sameTeam || (!row.sideChatClosePending
      && (requested.status !== row.status || requested.updatedAt !== row.updatedAt))) {
      throwIpcError('PRECONDITION_FAILED', 'The follow-up changed while closing. Review and try again.');
    }
    return patchSessionMetaInDb(sessionId, { status: 'archived', pinnedAt: null }, {
      routeLockHeld: true,
      beforeWrite: assertCurrent,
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
  }, undefined, () => 'sessions:archive-linked-side-chat');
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
    checkArchiveNotBusy();
    if (patch.title !== undefined) noteUserTitleWritten(sessionId, readCurrentDbClientSnapshot());
    let deletedSideChats: SessionsSetTerminalStatusResult['deletedSideChats'] | undefined;
    if (options.unusedOnly && (patch.status !== 'deleted' || typeof dbClient.tx !== 'function'))
      throwIpcError('PRECONDITION_FAILED', 'Atomic unused cleanup unavailable');
    if (!options.unusedOnly) await cancelValidatedCreation(dbClient, sessionId, patch.status, () => {
      if (!isOwnerScopeCurrent(ownerScope) || options.signal?.aborted) {
        throwIpcError('PRECONDITION_FAILED', 'Session send aborted');
      }
      beforeWrite();
    }, deleteTarget);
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
    const snoozePatch = patch.snoozedUntil !== undefined || patch.status !== undefined
      ? { snoozedUntil: updated.snoozedUntil, snoozedAt: updated.snoozedAt } : {};
    const archivePatch = patch.status !== undefined ? { archivedAt: updated.archivedAt } : {};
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
    const retainedByAutomation = new Set<string>();
    for (const id of sessionIds) {
      const paths = await readSessionWorktreeResources(dbClient.drizzle, id);
      perSession.set(id, paths);
      resources.push(...paths);
    }
    const perSessionPhysical = new Map<string, string[]>();
    for (const [id, paths] of perSession) {
      perSessionPhysical.set(id, await Promise.all(paths.map(physicalWorktreeKey)));
    }
    return withWorktreeMutation(resources, async () => {
      await beforeMutation?.();
      if (status === 'archived') {
        for (const id of new Set(sessionIds)) {
          const remoteWorker = await getRemoteWorkerByProxySession(id);
          await beforeMutation?.();
          if (remoteWorker) {
            throwIpcError('PRECONDITION_FAILED',
              '跨设备 Worker 请使用 archive_worker 或协同界面的归档操作。未归档任何任务。');
          }
        }
        const busyId = sessionIds.find(isBusyForArchive);
        if (busyId !== undefined) {
          throwIpcError('PRECONDITION_FAILED', `Task ${busyId} is still running or preparing to run. No tasks were archived.`);
        }
        for (const id of sessionIds) {
          const sessionPaths = perSession.get(id) ?? [];
          const hasWorktreeResource =
            sessionPaths.length > 0 || Boolean(sessionWorktreeBindingLookup?.(id));
          const retain =
            hasWorktreeResource && await hasActiveBoundAutomationSafe(dbClient.drizzle, id);
          if (retain) retainedByAutomation.add(id);
          await requestWorktreeRecycle(id, sessionPaths, retain ? 'wait-automation' : undefined);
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
          const sessionPaths = perSession.get(item.sessionId) ?? [];
          const hasWorktreeResource =
            sessionPaths.length > 0 || Boolean(sessionWorktreeBindingLookup?.(item.sessionId));
          if (hasWorktreeResource) {
            const stillRetained = await hasActiveBoundAutomationSafe(dbClient.drizzle, item.sessionId);
            if (retainedByAutomation.has(item.sessionId) && !stillRetained) {
              await requestWorktreeRecycle(item.sessionId, sessionPaths);
              retainedByAutomation.delete(item.sessionId);
            } else if (!retainedByAutomation.has(item.sessionId) && stillRetained) {
              await requestWorktreeRecycle(item.sessionId, sessionPaths, 'wait-automation');
              retainedByAutomation.add(item.sessionId);
            }
          }
        }
      }
      const notifyResources = new Set<string>();
      for (const [id, physical] of perSessionPhysical) {
        if (status === 'archived' && retainedByAutomation.has(id)) continue;
        for (const resource of physical) notifyResources.add(resource);
      }
      for (const resource of notifyResources) notifyWorktreeRecycleOpportunity(resource);
      return rows;
    });
  }, () => `sessions:set-status:${status}`);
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

export async function setSessionsSnoozeInDb(
  sessionIds: string[],
  snoozedUntil: string | null,
  beforeMutation?: () => Promise<void>,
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
    committedResult = ids.length > 0
      ? await withSessionRouteLocks(ids, commitDeletion, () => 'sessions:commit-bot-profile-deletion')
      : await commitDeletion();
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

  if (committedSessionIds.length > 0) {
    const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
    for (const id of committedSessionIds) await closeSharedTaskForTask(id, dbClient);
  }

  for (const id of committedSessionIds) {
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

async function piSubagentLauncherProvenStopped(sessionId: string): Promise<boolean> {
  let maker: ReturnType<typeof import('../../maker-host/index.js').getMakerIfReady>;
  try {
    const mh = await import('../../maker-host/index.js');
    maker = mh.getMakerIfReady();
  } catch (err) {
    log.warn('PI Subagent cleanup could not reach the Maker host', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  if (!maker) return true;
  if (!maker.isSessionAlive(sessionId)) return true;
  const closing = maker.closeSession(sessionId).catch((err: unknown) => {
    log.warn('PI Subagent cleanup close of the deleted parent task failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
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
  }, undefined, () => 'sessions:remove-im-attachments');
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

function validateSnoozeTime(value: unknown): void {
  if (value === undefined || value === null || value === INDEFINITE_SNOOZE_UNTIL) return;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 366 * 86_400_000) {
    throwIpcError('INVALID_PARAMS', 'snoozedUntil must be a future ISO timestamp within one year');
  }
}
