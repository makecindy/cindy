import { projectDmThreadModels } from '../botDmThreadModelCore.js';
import type { SessionModelChoiceCommit } from '../sessionModelChoice.js';
import { SESSION_RECAP_CHANNEL, parseSessionRecapRequest, type SessionRecapResult } from '../../../shared/sessionRecap.js';
import { assertTaskNotBusyForArchive } from '../archiveBusyGuard.js';
import { getRemoteWorkerByProxySession } from '../orcaTeamStore.js';
import type { AccountRecordPorts } from './accountRecordActionsCore.js';
import {
  createSessionExecutors, createSessionPatcher, createStatusWriteLock, writeSessionPatch,
  setTerminalSessionStatus, cancelValidatedCreation, validateDeleteTarget, validateDiscardWorktreeChanges, validateSnoozeTime,
} from './sessionRecordsExecutionCore.js';
import { assertSessionPinAvailable, writeSessionPin, type SessionPinWrite } from './sessionPinCore.js';
import { PROJECT_ARCHIVE_CHANNEL } from '../../../shared/projectArchive.js';
import type { ModelGroupSessionBindingView } from '../../../shared/modelGroups.js';
import { WORKTREE_PROVISIONING_CHANNELS, type WorktreeProvisioningProgress } from '../../../shared/worktreeProvisioning.js';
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
import { pagePermissionSessionChanged } from '../../mcp-apps/pagePermissions.js';
import { scheduleNativeHistoryBackupCleanup } from '../../remote-agent/controller/nativeHistoryBackup.js';
import { removeSessionModelInterface } from '../../maker-host/session-model-interface.js';
import { clearDesktopComposerDraftForLifecycle } from '../../maker-ipc/composerDraftLifecycle.js';
import { getSilentContinuationTiming, isEndedWriteSuppressed } from '../sessionActiveTurn.js';
import { isHostAutoContinuePending, noteHostAutoContinueSessionPatch } from '../sessionInterruptionBoot.js';
import { writePluginSessionImChannel } from '../pluginSessionImChannelCore.js';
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

import { clearUnusedNativeSessionInDrizzle } from '../contextRebuildPersistence.js';
import { getDbClient } from '../client/current';
import { isDbTransportOutcomeUnknown } from '../client/DbTransport.js';
import { retainDbClient } from '../client/pendingOperations.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../appSessionState.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import * as currentDb from '../client/current';
import type { DbClient } from '../client/DbClient';
import type { SessionsSetTerminalStatusResult } from '../client/tx/types';
import { sessions, messages } from '../schema';
import {
  autoRenameSessionTitleInDrizzle,
  type AutoRenameSessionTitleResult,
  type AutoRenameSessionTitleSkipReason,
} from '../autoRenameSessionTitle';
import { clearSessionAttention } from '../../appBadgeService';
import {
  selectOrdinarySessionListRows,
  touchUserSendRow,
  userSendTimestamp,
  selectSessionWithCount,
  isSessionImAttachedInDb,
  projectSessionDetail,
  readSessionListWithPreviews,
  projectSessionListRows,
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
import { validateInboxHandledPatch } from '../inboxHandled.js';
import {
  pruneSessionContextWindowBudget,
  readSessionContextWindowBudget,
  writeSessionContextWindowBudget,
} from '../../maker-host/session-context-budget-store.js';
import { assertRendererSessionSourceAllowed } from './sessionSourceGuard.js';
import { projectSessionBatch, readSessionBatch, resolveSessionReferences } from '../sessionBatchReads';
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
import { backgroundTurnPredatesSessionClear, noteSessionClearBoundary, whenTurnErrorPersisted } from '../../messagePersistBroadcaster.desktop';
import {
  ackSessionTurnEndedDurable,
  listErrorTailPendingSessionIds,
  listInterruptedPendingRows,
  setOnSessionTurnEndedPersisted,
} from '../sessionActiveTurn';
import {
  listInterruptedAwaitingAnswer,
  listInterruptedResumeCandidateRows,
} from '../interruptedResumeCandidates';
import { formatIslandToolDetail } from '../../agent-island/toolDetail';
import { createLocalizedToolRowWording } from '../../agent-island/toolWording';
import { dismissSessionAlerts } from '../sessionAlertActions.js';
import { resolveInboxCompletionIntent } from '../completeSessionsCore.js';
import { isDataOwnerPushStamp } from '../../../shared/dataOwnerPush.js';
import { broadcastMessageRow, rebroadcastAgentSwitchBoundary } from './messages';
import { SESSION_READ_BATCH_LIMIT } from '../../../shared/sessionRead';
import { parseSessionStatusIds, SESSION_STATUS_PROJECTION, type PluginSessionStatus } from '../../../shared/pluginObserve.js';
import { isScopedPeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { readRemoteTitle } from '../remoteTitleCore.js';
import { readRemoteTaskPage } from './remoteTaskPage.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../../security/trustedAppRenderer.js';
import { removeTurnChangeSetsForSession } from '../../turn-change-set/store.js';
import { quiesceSessionBeforeWorktreeRecycle } from './sessionRemovalOperations.js';
import { withSessionRouteLock, withSessionRouteLocks } from '../sessionRouteLock.js';
import type { SessionDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { COMMITTED_SIDE_CHAT_WORKER_SQL } from '../sessionDeleteTarget.js';
import { noteSessionsRestoring } from '../sessionRestoreRetention.js';
import { assertGenericSessionLifecycleAllowed, restoreArchivedTaskForSend } from '../archivedTaskRestore.js';
import { applyAgentSwitchResumeFallbackAtomicallyWithPorts, applyAgentSwitchToSessionRowWithPorts, readLatestAgentSwitchAttribution, type AgentSwitchRowPatch, type AgentSwitchWriteAdmission } from '../agentSwitchRows.js';
import { clearSessionRuntimeRouteChange } from '../../maker-ipc/sessionRuntimeControl.js';
import { cleanupSessionRuntimeForTerminalStatus, notifySessionTerminalStatusAdmitted } from '../sessionRuntimeCleanup.js';
import { readRemoteSessionDeletionStatus } from '../remoteSessionDeletionStatus.js';
import { SESSION_DELETE_STATUS_CHANNEL } from '@cindy/device-link';
import { requestSessionArchiveSync } from '../sessionArchiveSync.js';
import { cindyMakeManager } from '../../cindy-make/manager.js';
import { recycleCindyMakeTask } from '../../cindy-make/taskManagement.js';
import { broadcastSubagentRunsInvalidated } from './subagentRuns.js';
import { compactSessionToolResultsBestEffort } from '../toolResultCompaction.js';
import { consumeWritableDirectoryPickerGrants, WritableDirectoryPickerGrantError } from '../../maker-ipc/writableDirectoryPickerGrant.js';
import { botSessionInputBlockReason, isShadowedCompanionSession } from '../../maker-ipc/botSessionInputGuard.js';
import { tryBeginSessionWrite } from '../../maker-ipc/clearSessionBoundary.js';
import { isCompanionShadowed } from '../../companion-cloud/homes.js';

export { setSessionRuntimeCleanup } from '../sessionRuntimeCleanup.js';

const log = createLogger('sessions');
let finishSideChatArchive: ((sessionId: string, assertCurrent: () => Promise<void>) => Promise<void>) | undefined;

export function setSideChatArchiveCleanup(cleanup: typeof finishSideChatArchive): void {
  finishSideChatArchive = cleanup;
}
const initialSessionListLogged = new Set<string>();
const SLOW_SESSION_LIST_MS = 250;

export async function promoteSideChatLeadInDb(
  sessionId: string, teamId: string, workerId: string, assertCurrent?: () => Promise<void>, assertLease?: () => void,
): Promise<void> {
  const dbClient = getDbClient();
  const ownerScope = captureOwnerScope();
  const assertCommit = () => {
    assertLease?.();
    if (!isOwnerScopeCurrent(ownerScope) || getDbClient() !== dbClient) {
      throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
    }
  };
  return withSessionRouteLock(sessionId, async () => {
    await assertCurrent?.();
    assertCommit();
    const changed = await dbClient.tx('orca.promoteSideChatLead', { sessionId, teamId, workerId }, [], assertCommit);
    if (!changed) return;
    await assertCurrent?.();
    assertCommit();
    broadcastSessionPatched(sessionId, { source: 'desktop', sideChatPromoted: true, parentSessionId: changed.parentSessionId }, ownerScope);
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
  guard?: () => void;
  ownerScope: OwnerScope;
  mediaDb: DbClient['drizzle'];
}

export interface RegisterSessionIpcOpts {
  completeInbox?(sessionId: string): Promise<unknown>;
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

const withStatusWriteLock = createStatusWriteLock(requestWorktreeRecycle, withSessionRouteLock);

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

export async function requestSessionWorktreeRecycle(
  db: DbClient['drizzle'],
  sessionId: string,
  guard?: () => void,
): Promise<void> {
  const resources = await readSessionWorktreeResources(db, sessionId);
  guard?.();
  await requestWorktreeRecycle(sessionId, resources);
}


function notifyRestoredSession(updated: ReturnType<typeof sessionToCamel>, ownerScope: OwnerScope) {
  const sid = updated.id;
  notifyAgentIslandSessionPatch(updated.id, {
    status: updated.status,
    title: updated.title,
    workingDir: updated.workingDir,
    workspaceKind: updated.workspaceKind,
  });
  if (isOwnerScopeCurrent(ownerScope)) {
    broadcastSessionPatched(sid, { status: 'active', snoozedUntil: null, snoozedAt: null, archivedAt: null, lastTurnInboxPolicy: null }, ownerScope);
  }
  scheduleWorktreeRecycleForStatusChange(sid, 'active');
  notifyGhostSessionStatusChange(sid, 'active', updated.workingDir);
}

export function createAccountSessionExecutors(client: DbClient, busy: (id: string) => boolean, owner: () => void):
  Pick<AccountRecordPorts, 'withSessionLock' | 'beforeRestore' | 'afterRestore' | 'projectMembers' | 'busy' | 'patch'> {
  return createSessionExecutors(client, busy, owner, withSessionRouteLock, patchSessionMetaInDb,
    row => notifyRestoredSession(row, captureOwnerScope()));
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

let sessionStatusPatchedListener: ((sessionId: string, deleted: boolean) => void) | null = null;

export function setSessionStatusPatchedListener(next: ((sessionId: string, deleted: boolean) => void) | null): void {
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
  titleRepeatsInput = false,
): void {
  invalidateSessionGetFlight(sessionId);
  if (ownerScope !== undefined && !isOwnerScopeCurrent(ownerScope)) return;
  if (!titleRepeatsInput) notifyGhostSessionChange(sessionId, { title: rawPatch.title }, ownerScope === undefined ? undefined : () => isOwnerScopeCurrent(ownerScope));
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
  if (patch.status === 'deleted' && !isProvisionalSession(sessionId)) {
    void clearDesktopComposerDraftForLifecycle(sessionId, 'deleted').catch(() => log.warn('Failed to clear deleted session draft'));
  }
  pagePermissionSessionChanged(sessionId, patch);
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope ? ownerScope.ownerStamp : getSafeOwnerPushStamp();
  if (hasTaskChangeListener('state') && !isProvisionalSession(sessionId) && patch.status !== undefined) {
    publishTaskChange({ kind: 'state', sessionId, state: { status: patch.status } }, ownerStamp);
  }
  try {
    const binding = patch.modelGroupBinding as ModelGroupSessionBindingView | null | undefined;
    let remotePatch = patch;
    if (binding?.alignmentTarget?.agentDeviceId) {
      const { alignmentTarget, ...remoteBinding } = binding;
      remotePatch = { ...patch, modelGroupBinding: remoteBinding };
    }
    if (isProvisionalSession(sessionId)) {
    } else if (hasCapturedScope) {
      broadcastTap.tapWindowBroadcast(
        'local-db:sessions:patched',
        { sessionId, patch: remotePatch },
        ownerStamp,
      );
    } else if (ownerStamp === undefined) {
      broadcastTap.tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch: remotePatch });
    } else {
      broadcastTap.tapWindowBroadcast(
        'local-db:sessions:patched',
        { sessionId, patch: remotePatch },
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
      sessionStatusPatchedListener?.(sessionId, patch.status === 'deleted' && isOwnerScopeCurrent(ownerScope ?? null));
    } catch {
    }
  }
  if (('snoozedUntil' in patch || 'lastTurnEndedAt' in patch || 'clearedAt' in patch) && !isProvisionalSession(sessionId)) {
    try {
      sessionSnoozePatchedListener?.(sessionId);
    } catch {
    }
  }
  if (('snoozedUntil' in patch || 'snoozedAt' in patch || 'userSendAt' in patch || 'lastTurnEndedAt' in patch || 'inboxHandledAt' in patch || 'lastTurnInboxPolicy' in patch) && !isProvisionalSession(sessionId)) {
    if ('lastTurnInboxPolicy' in patch) {
      const nextPolicy = patch.lastTurnInboxPolicy === 'silent' || patch.lastTurnInboxPolicy === 'notify'
        ? patch.lastTurnInboxPolicy
        : null;
      notifyAgentIslandInboxFactsChanged(sessionId, nextPolicy);
    } else {
      notifyAgentIslandInboxFactsChanged(sessionId);
    }
  }
  sendSessionPatchToWindows(sessionId, patch, ownerStamp, hasCapturedScope);
}

export function broadcastDmThreadModelSelected(sessionId: string): void {
  sendSessionPatchToWindows(sessionId, { dmThreadFollowsRoot: false }, getSafeOwnerPushStamp());
}

function sendSessionPatchToWindows(
  sessionId: string, patch: Record<string, unknown>, ownerStamp: ReturnType<typeof getSafeOwnerPushStamp>,
  hasCapturedScope = false,
): void {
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
    const ownerIsCurrent = (): boolean => {
      capturedScope.guard?.();
      return isOwnerScopeCurrent(ownerScope) && getDbClient().drizzle === mediaDb;
    };
    if (!ownerIsCurrent()) return;
    const [mh, recycle] = await Promise.all([
      import('../../maker-host/index.js'),
      import('../../worktree/sessionRemovalRecycle.js'),
    ]);
    const isStillRemovable = async (id: string): Promise<boolean> =>
      ownerIsCurrent() && recycle.isSessionStillRemovable(id, mediaDb);
    const closeAndRecycle = async (targetSessionId: string, scanOwners: boolean): Promise<void> => {
      if (!(await isStillRemovable(targetSessionId)) || !ownerIsCurrent()) return;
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

        if (!ownerIsCurrent()) return;
        await removeDeletedSessionMediaRefs(targetSessionId, capturedScope.guard ? drizzleForWrite(getDbClient(), capturedScope.guard) : mediaDb)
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

function notifyGhostSessionStatusChange(
  sessionId: string,
  status: unknown,
  workingDir?: string | null,
  isCurrent?: () => boolean,
): void {
  notifyGhostSessionChange(sessionId, { status, workingDir }, isCurrent);
}

function notifyGhostSessionChange(
  sessionId: string,
  change: { status?: unknown; workingDir?: string | null; title?: unknown },
  isCurrent?: () => boolean,
): void {
  if (change.status === 'active' || change.status === 'archived') requestSessionArchiveSync();
  const archived = change.status === 'archived';
  const title = change.title;
  const renamed = typeof title === 'string' && !isProvisionalSession(sessionId);
  if (!archived && !renamed) return;
  void import('../../cindy-brain/index.js')
    .then((m) => {
      if (isCurrent?.() === false) return;
      if (archived) {
        m.notifyGhostSessionEvent('archived', {
          sessionId,
          ...(change.workingDir ? { workdir: change.workingDir } : {}),
        });
      }
      if (renamed) m.notifyGhostSessionEvent('updated', { sessionId, changes: { title } });
    })
    .catch(() => {});
}

export async function applyAgentSwitchToSessionRow(
  sessionId: string,
  patch: AgentSwitchRowPatch,
  modelChoiceCommit?: SessionModelChoiceCommit,
  admission?: AgentSwitchWriteAdmission,
): Promise<void> {
  await applyAgentSwitchToSessionRowWithPorts(sessionId, patch, { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched }, modelChoiceCommit, admission);
}

export async function applyAgentSwitchResumeFallbackAtomically(
  sessionId: string,
  boundaryClientId: string,
  content: unknown,
  admission?: AgentSwitchWriteAdmission,
): Promise<void> {
  await applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, boundaryClientId, content, {
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched, rebroadcastAgentSwitchBoundary, log,
  }, admission);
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

export async function touchUserSendInDb(id: string, atMs?: number, assertCommit?: () => void): Promise<void> {
  invalidateSessionGetFlight(id);
  const ownerScope = captureOwnerScope();
  const ts = userSendTimestamp(atMs);
  const dbClient = getDbClient();
  const db = assertCommit && dbClient.drizzleWithPreSend ? dbClient.drizzleWithPreSend(assertCommit) : dbClient.drizzle;
  assertCommit?.();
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
    touchRecentWorkdir: (path, ts, platform, client) => { assertCommit?.(); return touchRecentWorkdir(path, ts, platform, client, assertCommit); },
    broadcastRecentWorkdirsChanged,
  });
}

const sessionDraftPorts = {
  emitSessionCreated: (...args: Parameters<typeof emitSessionCreated>) => emitSessionCreated(...args),
  emitSessionListChangedLocally: (...args: Parameters<typeof emitSessionListChangedLocally>) => emitSessionListChangedLocally(...args),
  notifyPluginSessionCreated: (input: { sessionId: string; workdir?: string }) => {
    void import('../../cindy-brain/index.js').then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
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
  repeatsInput = false,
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
    broadcastSessionPatched(sessionId, { title: cleanTitle }, ownerScope, repeatsInput);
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
      listMessageCount: null,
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
    notifyAgentIslandSessionPatch(sessionId, { clearedAt: effectiveClearedAt });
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

export async function clearUnusedNativeSessionInDb(
  sessionId: string,
  expectedClearedAt: number | null,
  expectedSdkSessionId: string,
): Promise<{ updatedAt: number }> {
  invalidateSessionGetFlight(sessionId);
  return clearUnusedNativeSessionInDrizzle(
    getDbClient().drizzle,
    sessionId,
    expectedClearedAt,
    expectedSdkSessionId,
  );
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
      const assertCurrent = () => assertSessionReadOwnerCurrent(ownerScope);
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
      const taskPage = options && typeof options === 'object' && 'taskPage' in options && options.taskPage === true;
      if (taskPage) {
        const peer = getDeviceLinkInvokeContext();
        if (!peer?.controllerDeviceId || peer.channel !== 'local-db:sessions:list' || peer.sharedTask || isScopedPeer(peer.controllerDeviceId)) {
          throwIpcError('PERMISSION_DENIED', 'An account-owned link is required');
        }
      }
      const rawBefore = options && typeof options === 'object' ? (options as { before?: unknown }).before : undefined;
      let before: { updatedAt: number; id: string } | undefined;
      if (rawBefore !== undefined) {
        if (!taskPage) assertTrustedAppRendererEvent(event);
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
      if (taskPage) {
        return readRemoteTaskPage({
          limit: Math.min(cap, 200), before, includePinned,
          resolveContextWindow: opts.resolveContextWindow,
          assertCurrent,
          async read(size, cursor, pins) {
            const rows = await settleSessionRead(ownerScope, readSessionListWithPreviews(() =>
              selectOrdinarySessionListRows(db, {
                cap: size, statusFilter, includePinned: pins, separatePinned: true, before: cursor, includePluginSession: true,
              }), assertCurrent));
            scheduleSessionListProjectionBackfill(rows);
            return rows;
          },
        });
      }
      const loadRows = async () => {
        if (ids?.length === 0) return { rows: [], queryElapsedMs: 0, mapElapsedMs: 0 };
        const queryStartedAt = performance.now();
        let queryMs = 0;
        const rows = await settleSessionRead(ownerScope, readSessionListWithPreviews(async () => {
          const start = performance.now();
          const result = await selectOrdinarySessionListRows(db, { cap, statusFilter, includePinned, before, ids, includePluginSession: true });
          queryMs += performance.now() - start;
          return result;
        }, assertCurrent));
        scheduleSessionListProjectionBackfill(rows);
        const mapped = projectSessionListRows(rows, opts.resolveContextWindow);
        const mapFinishedAt = performance.now();
        return {
          rows: mapped,
          queryElapsedMs: Math.round(queryMs),
          mapElapsedMs: Math.round(mapFinishedAt - queryStartedAt - queryMs),
        };
      };
      const loadUsageHistoryRows = async () => {
        const sourceFilter = inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES);
        const statusWhere = () =>
          statusFilter ? eq(sessions.status, statusFilter) : ne(sessions.status, 'deleted');
        const queryStartedAt = performance.now();
        const rows = await settleSessionRead(ownerScope, selectSessionUsageRows(db, and(sourceFilter, statusWhere())));
        const mapStartedAt = performance.now();
        const mapped = rows.map((row) =>
          sessionUsageToCamel(projectSessionContextWindow(row, opts.resolveContextWindow)),
        );
        const mapFinishedAt = performance.now();
        return {
          rows: mapped,
          queryElapsedMs: Math.round(mapStartedAt - queryStartedAt),
          mapElapsedMs: Math.round(mapFinishedAt - mapStartedAt),
        };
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
        ? (loaded.rows.filter((row) => !isProvisionalSession(row.id)) as typeof loaded.rows)
        : loaded.rows;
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
        queryElapsedMs: loaded.queryElapsedMs,
        mapElapsedMs: loaded.mapElapsedMs,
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
    const sender = event.sender;
    const onWorktreeCreateProgress =
      !isDeviceLinkInvoke() && typeof sender?.send === 'function'
        ? (sessionId: string, progress: WorktreeProvisioningProgress) => {
            if (sender.isDestroyed?.()) return;
            sender.send(WORKTREE_PROVISIONING_CHANNELS.CREATE_PROGRESS, { sessionId, progress });
          }
        : undefined;
    return createUserSession(body, {
      senderId: event.sender.id,
      userDataDir: app.getPath('userData'),
      localPluginWorktrees: opts.localPluginWorktrees,
      ...(onWorktreeCreateProgress ? { onWorktreeCreateProgress } : {}),
      notifyPluginSessionCreated: (input) => {
        void import('../../cindy-brain/index.js').then(m => m.notifyGhostSessionEvent('created', input)).catch(() => {});
      },
    });
  });

  ipcMain.handle('local-db:sessions:interrupted-pending', async () => {
    const ownerScope = captureSessionReadOwner();
    const rows = await settleSessionRead(ownerScope, listInterruptedPendingRows());
    return rows.filter(({ sessionId, startedAt }) => !isHostAutoContinuePending(sessionId, startedAt)).map(({ sessionId }) => sessionId);
  });

  ipcMain.handle('local-db:sessions:interrupted-awaiting-answer', async (event) => {
    assertTrustedAppRendererEvent(event);
    const ownerScope = captureSessionReadOwner();
    return settleSessionRead(ownerScope, listInterruptedAwaitingAnswer(getDbClient()));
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

  function sessionActionScope(origin: unknown) {
    const owner = captureSessionReadOwner();
    const snapshot = readCurrentDbClientSnapshot();
    const assertCommit = () => {
      const stamp = getSafeOwnerPushStamp();
      if (!snapshot || !stamp || !isDataOwnerPushStamp(origin) || !origin.dataOwnerId
        || snapshot.userId !== origin.dataOwnerId || stamp.dataOwnerId !== origin.dataOwnerId
        || stamp.ownerGeneration !== origin.ownerGeneration || snapshot !== readCurrentDbClientSnapshot()) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      assertSessionReadOwnerCurrent(owner);
    };
    assertCommit();
    return { owner, client: snapshot!.client, assertCommit };
  }
  ipcMain.handle('local-db:sessions:dismiss-pending-alerts', async (event, ids: unknown, origin: unknown) => {
    assertTrustedAppRendererEvent(event);
    const scope = sessionActionScope(origin);
    const result = await dismissSessionAlerts(ids, { ...scope,
      waitForError: (sessionId, clientId) => whenTurnErrorPersisted(sessionId, clientId),
      publishMessage: message => { if (isOwnerScopeCurrent(scope.owner)) broadcastMessageRow(message.sessionId, message, scope.owner); },
      publishTiming: (id, patch) => { if (isOwnerScopeCurrent(scope.owner)) broadcastSessionPatched(id, patch, scope.owner); },
    });
    scope.assertCommit();
    return result;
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
    const client = getDbClient();
    const batch = await settleSessionRead(ownerScope, readSessionBatch(client.drizzle, ids));
    return settleSessionRead(ownerScope, projectDmThreadModels(
      client, projectSessionBatch(batch, opts.resolveContextWindow), isDeviceLinkInvoke() ? 'remote' : 'local',
    ));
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
      const [projected] = await projectDmThreadModels(dbClient, [
        projectSessionDetail(row, opts.resolveContextWindow, timing?.startedAt ?? undefined, timing?.settledEndAt),
      ], callerScope);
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
    if (sessionIds.length === 0) return [];
    return resolveSessionReferences(getDbClient().drizzle, sessionIds);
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
      notifyRestoredSession(updated, ownerScope);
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
  ipcMain.handle('local-db:sessions:patch-meta', async (_e, id: unknown, patch: unknown, titleOptions?: unknown) => {
    const sid = requireString(id, 'id');
    const p = requireObject(patch, 'patch');
    const completion = resolveInboxCompletionIntent(p, getDeviceLinkInvokeContext(), opts.completeInbox);
    if (completion) return completion.complete(sid);
    if ('archiveSideChatParentId' in p && !isDeviceLinkInvoke()) assertTrustedAppRendererEvent(_e);
    const remoteTitle = isDeviceLinkInvoke() ? readRemoteTitle(p, titleOptions) : undefined;
    const updated = await patchSessionMetaInDb(
      sid,
      p as Parameters<typeof patchSessionMetaInDb>[1],
      { isBusyForArchive, remoteTitle },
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
    async (event, id: unknown, atMs: unknown, origin: unknown): Promise<void> => {
      assertTrustedAppRendererEvent(event);
      const scope = sessionActionScope(origin);
      const sid = requireString(id, 'id');
      invalidateSessionGetFlight(sid);
      try {
        await touchUserSendInDb(sid, typeof atMs === 'number' ? atMs : undefined, scope.assertCommit);
        scope.assertCommit();
      } finally {
        invalidateSessionGetFlight(sid);
      }
    },
  );

  const loadSessionTaskSummary = () => import('../../sessionTaskSummary.js');

  ipcMain.handle(
    'local-db:sessions:set-pinned-card-summaries',
    async (event, enabled: unknown): Promise<void> => {
      assertTrustedAppRendererEvent(event);
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      }
      (await loadSessionTaskSummary()).setPinnedSectionCardMode(enabled);
    },
  );

  ipcMain.handle(
    SESSION_RECAP_CHANNEL,
    async (event, body: unknown): Promise<SessionRecapResult> => {
      assertTrustedAppRendererEvent(event);
      const request = parseSessionRecapRequest(body);
      if (!request) throwIpcError('INVALID_PARAMS', 'invalid session recap request');
      return (await loadSessionTaskSummary()).requestSessionRecap(request);
    },
  );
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
      setObj.listMessageCount = null;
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
    let pinWrite: SessionPinWrite | undefined;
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
        } else if (p.pinnedAt !== undefined && Object.keys(p).length === 1) {
          if (!isOwnerScopeCurrent(ownerScope)) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
          pinWrite = await writeSessionPin(drizzleForWrite(dbClient, moveGuard?.preSend), sid, setObj.pinnedAt ?? null, 'update');
        } else {
          await writeSessionPatch(
            drizzleForWrite(dbClient, moveGuard?.preSend), sid, setObj, p.status,
            () => {
              moveGuard?.assertCurrent();
              if (!isOwnerScopeCurrent(ownerScope)) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
            },
            p.inboxHandled as string | null | { reopen: string } | undefined,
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
    if (pinWrite === 'unchanged') {
      assertSessionPinAvailable(row, setObj.pinnedAt != null);
      return sessionToCamel(row);
    }
    if (pinWrite === 'topic') {
      const topic = sessionToCamel(row);
      if (isOwnerScopeCurrent(ownerScope)) {
        moveGuard?.preSend?.();
        broadcastSessionPatched(sid, { pinnedAt: topic.pinnedAt }, ownerScope);
      }
      return topic;
    }
    if (!pinWrite && p.pinnedAt !== undefined && row.pinnedAt == null) {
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
      broadcastRecentWorkdirsChanged: (directory, scope) => {
        moveGuard?.preSend?.();
        broadcastRecentWorkdirsChanged(directory, scope);
      },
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
            ...(p.status === 'active' ? { lastTurnInboxPolicy: updated.lastTurnInboxPolicy } : {}),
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
        moveGuard?.preSend?.();
        broadcastSessionPatched(sid, { ...broadcastPatch,
          ...(p.clearedAt !== undefined ? { runtimeLastRouteChange: null } : {}),
          ...(p.snoozedUntil !== undefined || p.status !== undefined ? { snoozedUntil: updated.snoozedUntil, snoozedAt: updated.snoozedAt } : {}),
          ...(inboxHandled !== undefined
            ? {
                inboxHandledAt: updated.inboxHandledAt,
                ...(setObj.lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy: updated.lastTurnInboxPolicy } : {}),
              }
            : {}),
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
  const releaseClear = p.clearedAt !== undefined ? tryBeginSessionWrite(sid, 'clear') : undefined;
  if (releaseClear === null) throwIpcError('PRECONDITION_FAILED', 'COMPANION_HOME_CHANGING');
  invalidateSessionGetFlight(sid);
  try {
    return await withSessionWorkingDirMoveLocks({ sid, p, moveGuard, db, update });
  } finally {
    releaseClear?.();
    invalidateSessionGetFlight(sid);
  }
}

export async function restoreArchivedSessionForSend(
  sessionId: string,
  options: { routeLockHeld?: boolean; signal?: AbortSignal; beforeWrite?: () => void } = {},
): Promise<void> {
  await restoreArchivedTaskForSend(sessionId, options, { patchSessionMetaInDb, captureOwnerScope, isOwnerScopeCurrent });
}

export const patchSessionMetaInDb = createSessionPatcher<OwnerScope>({
  captureOwnerScope, isOwnerScopeCurrent, withSessionLock: withSessionRouteLock,
  recycle: requestWorktreeRecycle,
  linkedCleanup: () => finishSideChatArchive,
  titleWritten: id => noteUserTitleWritten(id, readCurrentDbClientSnapshot()),
  legacyClosure: { prepare: prepareSharedTaskClosure, rollback: rollbackSharedTaskClosure, finalize: finalizeSharedTaskClosure },
  async closeShared(id, db) {
    const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
    await closeSharedTaskForTask(id, db);
  },
  terminalEffects(updated, status, ownerScope, dbClient, preserveFiles, guard) {
    const sessionId = updated.id;
    if (updated.status === 'deleted' && isOwnerScopeCurrent(ownerScope)) {
      clearSessionAttention(sessionId, 'explicit');
    }
    notifyAgentIslandSessionPatch(updated.id, {
      status: updated.status,
      title: updated.title,
      workingDir: updated.workingDir,
      workspaceKind: updated.workspaceKind,
    });
    if (status === 'deleted') {
      void imageCacheStore.removeSession(sessionId).catch((err) => {
        log.warn('remote session image cleanup failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
    cleanupSessionTerminalArtifacts(sessionId, status);
    if (!preserveFiles) scheduleWorktreeRecycleForStatusChange(sessionId, status, {
      ownerScope, mediaDb: dbClient.drizzle, guard,
    });
    notifyGhostSessionStatusChange(sessionId, status, updated.workingDir);
  },
  publish: broadcastSessionPatched,
  async finish(sessionId, status, ownerScope, dbClient, parent, summarize, deletedSideChats) {
    if (summarize) {
      void import('../../sessionTaskSummary.js').then((m) =>
        m.maybeGenerateSessionTaskSummary(sessionId, { force: true }),
      );
    }
    compactTerminalSessionToolResults(dbClient, sessionId, status);
    if (status === 'deleted' && parent) await deleteDependentSideChats(sessionId, dbClient, ownerScope, deletedSideChats);
  },
});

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
  { isBusyForArchive, beforeMutation, requireNoWorktree }: {
    isBusyForArchive: (sessionId: string) => boolean;
    beforeMutation?: () => Promise<void>;
    requireNoWorktree?: boolean;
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
        if (requireNoWorktree && resources.length > 0) {
          throwIpcError('PRECONDITION_FAILED', 'Task has a worktree');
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
      if (status === 'archived') {
        for (const id of sessionIds) notifySessionTerminalStatusAdmitted(id);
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
      ...(item.status === 'active' && { lastTurnInboxPolicy: null }),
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
  options?: {
    preserveProjectSessions?: boolean;
    oldProjectDir?: string;
    retainedProjectDir?: string;
    recycleWorktrees?: boolean;
  },
): Promise<void> {
  const ids = options?.preserveProjectSessions
    ? [...new Set(sessionIds)]
    : [...new Set([...sessionIds, ...projectSessionIds])];
  const ownerScope = captureOwnerScope();
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const owner = activeOwnerScopeKey();
  const snapshot = currentDb.getCurrentDbClientSnapshot();
  const controller = new AbortController();
  const isCurrent = () => !controller.signal.aborted && !isAppSessionBoundaryPending() &&
    activeOwnerScopeKey() === owner && snapshot === currentDb.getCurrentDbClientSnapshot() &&
    getDbClient() === dbClient;
  const assertCurrent = () => {
    controller.signal.throwIfAborted();
    if (!isCurrent()) throwIpcError('PRECONDITION_FAILED', 'Session owner changed');
  };
  let deletionStarted = false;
  const commitDeletion = () => {
    assertCurrent();
    deletionStarted = true;
    return commitBotProfileDeletion({
      botId,
      sessionIds: [...new Set(sessionIds)],
      keepTaskHistory,
      projectSessionIds,
      preserveProjectSessions: options?.preserveProjectSessions,
      oldProjectDir: options?.oldProjectDir,
      retainedProjectDir: options?.retainedProjectDir,
      assertCurrent,
    });
  };
  const prepared: SharedTaskClosurePreparation[] = [];
  const unsubscribe = onAppSessionInvalidated(() =>
    controller.abort(createIpcError('PRECONDITION_FAILED', 'Session owner changed')));
  const release = retainDbClient(dbClient);
  let committed: Awaited<ReturnType<typeof commitBotProfileDeletion>> | undefined;
  try {
    for (const id of ids) {
      assertCurrent();
      const closure = await prepareSharedTaskClosure(id, dbClient);
      if (closure) prepared.push(closure);
    }
    committed = await withSessionRouteLocks(ids, commitDeletion, controller.signal);
    for (const closure of prepared) await finalizeSharedTaskClosure(dbClient, closure);
  } catch (error) {
    if (!committed && !(deletionStarted && isDbTransportOutcomeUnknown(error))) {
      for (const closure of prepared) await rollbackSharedTaskClosure(dbClient, closure);
    }
    throw error;
  } finally {
    unsubscribe();
    release();
  }
  const status = committed.status;
  const committedSessionIds = [...new Set(committed.sessionIds)];
  const finalStates = new Map(
    committed.sessionStates.map((row) => [row.id, { status: row.status, source: row.source }]),
  );

  if (committedSessionIds.length > 0) {
    const { closeSharedTaskForTask } = await import('../../device-link/sharedTaskRuntime.js');
    for (const id of committedSessionIds) {
      if (!isCurrent()) return;
      try {
        await closeSharedTaskForTask(id, dbClient);
      } catch (error) {
        if (!isCurrent()) return;
        throw error;
      }
    }
  }

  for (const id of committedSessionIds) {
    if (!isCurrent() || !isOwnerScopeCurrent(ownerScope)) return;
    const final = finalStates.get(id);
    const sessionStatus = final?.status ?? status;
    const sessionSource = final?.source ?? 'desktop';
    if (sessionStatus === 'deleted') clearSessionAttention(id, 'explicit');
    notifyAgentIslandSessionPatch(id, { status: sessionStatus }, isCurrent);
    broadcastSessionPatched(id, { status: sessionStatus, source: sessionSource }, ownerScope);
    notifyGhostSessionStatusChange(id, sessionStatus, null, isCurrent);
    const releaseFiles = retainDbClient(dbClient);
    void removeHookAttachmentDir(id, sessionStatus, isCurrent).catch((error) => {
      log.warn('Bot task file cleanup failed', { sessionId: id, error: String(error) });
    }).finally(releaseFiles);
    if (sessionStatus === 'deleted') {
      if (options?.recycleWorktrees !== false) {
        void recycleSessionWorktreeForStatusChange(id, 'deleted', { ownerScope, mediaDb: db, guard: assertCurrent }).catch((error) => {
          log.warn('Bot task worktree cleanup failed', { sessionId: id, error: String(error) });
        });
      }
      void imageCacheStore.removeSession(id, assertCurrent).catch((error) => {
        log.warn('Bot task image cleanup failed', { sessionId: id, error: String(error) });
      });
      void removeImAttachmentsIfStillDeleted(id, isCurrent).catch((error) => {
        log.warn('Bot task attachment cleanup failed', { sessionId: id, error: String(error) });
      });
      void removeDeletedSessionMediaRefs(id, db).catch((error) => {
        log.warn('Bot task media cleanup failed', { sessionId: id, error: String(error) });
      });
    }
  }
}

async function removeHookAttachmentDir(sessionId: string, status: unknown, isCurrent: () => boolean): Promise<void> {
  if (status !== 'deleted') return;
  void recoverGeneratedImagesForHistory(sessionId).catch(() => undefined);
  await removeTurnChangeSetsForSession(sessionId).catch((err) => {
    log.warn('turn change-set cleanup failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
  await removeHookAttachmentsIfStillDeleted(sessionId, isCurrent);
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

function removeImAttachmentsIfStillDeleted(sessionId: string, isCurrent?: () => boolean): Promise<void> {
  const ownerScope = captureOwnerScope();
  const root = imAttachmentsRoot();
  return withSessionRouteLock(sessionId, async () => {
    if (isCurrent?.() === false) return;
    if (isOwnerScopeCurrent(ownerScope)) {
      let row: SessionRowSnapshot | null;
      try {
        row = await getSessionRowSnapshotStrict(sessionId);
      } catch {
        return;
      }
      if (row && row.status !== 'deleted') return;
    }
    if (isCurrent?.() === false) return;
    await removeImSessionAttachmentDirs(sessionId, root);
  });
}

function removeHookAttachmentsIfStillDeleted(sessionId: string, isCurrent?: () => boolean): Promise<void> {
  const ownerScope = captureOwnerScope();
  const attachRoot = path.join(app.getPath('userData'), 'hook-attachments');
  const attachDir = path.join(attachRoot, sessionId);
  if (!attachDir.startsWith(attachRoot + path.sep)) return Promise.resolve();
  return withSessionRouteLock(sessionId, async () => {
    if (isCurrent?.() === false || !isOwnerScopeCurrent(ownerScope)) return;
    let row: SessionRowSnapshot | null;
    try {
      row = await getSessionRowSnapshotStrict(sessionId);
    } catch {
      return;
    }
    if (row && row.status !== 'deleted') return;
    if (isCurrent?.() === false || !isOwnerScopeCurrent(ownerScope)) return;
    await fs.rm(attachDir, { recursive: true, force: true }).catch((err) => {
      log.warn('hook attachment dir cleanup failed', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

function cleanupSessionTerminalArtifacts(sessionId: string, status: unknown): void {
  if (status !== 'deleted') return;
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
  void removeHookAttachmentsIfStillDeleted(sessionId).catch((err) => {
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
      const preview = row.preparedPreview;
      if (preview != null) {
        item.preview = preview;
        item.role = row.latestMessageRole;
      }
    }
    if (row.session.listMessageCount == null) {
      item.count = row.messageCount;
    }
    if (
      row.session.imChannel === null &&
      row.imChannel == null &&
      row.messageCount > 0 &&
      (row.session.source === 'desktop' || row.session.source === 'plugin')
    ) {
      item.verifyImChannel = true;
    }
    if (item.preview !== undefined || item.count !== undefined || item.verifyImChannel) {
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
      | 'agentDeviceId'
      | 'remoteHostId'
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
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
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
  source: 'telegram' | 'x' | 'feishu' | 'discord-hook' | 'wecom-hook' | 'dingtalk-hook' | 'taptap-hook',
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
  if (!imChannel.trim()) return false;
  invalidateSessionGetFlight(sessionId);
  const ownerScope = captureOwnerScope();
  try {
    const written = await writePluginSessionImChannel(getDbClient().drizzle, sessionId, imChannel);
    if (!written) return false;
    broadcastSessionPatched(sessionId, { imChannel: written }, ownerScope);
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
