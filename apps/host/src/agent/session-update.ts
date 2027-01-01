import { types as utilTypes } from 'node:util';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { eq } from 'drizzle-orm';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import { getCurrentDbClientSnapshot, getDbClient, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions as sessionTable } from '../../../desktop/src/main/localDb/schema.ts';
import { sessionPatchToRow, sessionToCamel } from '../../../desktop/src/main/localDb/mapper.ts';
import { inboxHandledWhere, validateInboxHandledPatch } from '../../../desktop/src/main/localDb/inboxHandled.ts';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertGenericSessionLifecycleAllowed } from '../../../desktop/src/main/localDb/archivedTaskRestore.js';
import { legacyTitleRepeatsInput, type RemoteTitle } from '../../../desktop/src/main/localDb/remoteTitleCore.ts';
import { assertTaskNotBusyForArchive } from '../../../desktop/src/main/localDb/archiveBusyGuard.ts';
import { assertSessionContextWindowBudgetPatch } from '../../../desktop/src/main/localDb/sessionContextWindowBudgetPatch.js';
import { isSessionSettingsOnlyPatch } from '../../../desktop/src/main/localDb/sessionSettingsOnlyPatch.ts';
import { assertSessionPinAvailable, writeSessionPin, type SessionPinWrite } from '../../../desktop/src/main/localDb/ipc/sessionPinCore.ts';
import { touchRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.ts';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.ts';
import {
  assertReviewSessionPatchAllowed,
  assertSessionWorkspaceKindPatch,
  normalizeSessionWorkingDirPatch,
  prepareSessionWorkingDirMove,
  recordRecentWorkdirForMove,
  relocateClaudeTranscriptsForMove,
  withSessionWorkingDirMoveLocks,
  type SessionWorktreeBindingLookup,
} from '../../../desktop/src/main/localDb/ipc/sessionWorkingDirMove.ts';
import { explicitPorts } from './explicit-ports.ts';
import { assertRequestCurrent } from './profile-hold.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';

const log = createLogger('host-session-update');

const DELETE_CLEANUP_ERROR_CODES = new Set([
  'EACCES', 'EBUSY', 'EIO', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS',
  'SQLITE_BUSY', 'SQLITE_IOERR', 'SQLITE_LOCKED', 'SQLITE_READONLY',
]);

function logDeleteCleanupFailure(sessionId: string, error: unknown): void {
  const candidate = utilTypes.isNativeError(error) ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
  const code = typeof candidate === 'string' && DELETE_CLEANUP_ERROR_CODES.has(candidate) ? candidate : 'UNKNOWN';
  log.warn('committed task deletion cleanup failed', { sessionId, code });
}

export interface SessionUpdateOptions {
  deleteTarget?: 'side-chat' | 'task';
  markHandledSilent?: boolean;
  remoteTitle?: RemoteTitle;
}

const UPDATABLE_FIELDS = new Set(['title', 'status', 'pinnedAt', 'notificationsMuted', 'model', 'providerId', 'contextWindowBudget',
  'workingDir', 'workspaceKind', 'snoozedUntil', 'inboxHandled']);
const DEDICATED_ENTRIES: Record<string, string> = {
  effort: '/api/sessions/set-effort (maker:set-effort)',
  fastMode: '/api/sessions/set-fast-mode (maker:set-fast-mode)',
  permissionMode: '/api/sessions/set-permission-mode (maker:set-permission-mode)',
  planModeEnabled: '/api/sessions/set-plan-mode (maker:set-plan-mode)',
};

export function publishDeletedSideChat(sessionId: string, publish: (event: Record<string, unknown>) => void): void {
  publish({ type: 'session_changed', action: 'update', sessionId, patch: { status: 'deleted' }, status: 'deleted' });
}

export function createHostSessionUpdate(deps: {
  isBusyForArchive(sessionId: string): boolean;
  persistSessionFields(sessionId: string, patch: Record<string, unknown>): Promise<void>;
  publish(event: Record<string, unknown>): void;
  restoreTaskToActive(sessionId: string, options?: { publish?: boolean; assertAdmitted?: () => void }): Promise<void>;
  onSoftDelete?(sessionId: string, owner: CurrentDbClientSnapshot): Promise<void>;
  onManualTitleWrite?(sessionId: string): void;
  onPinned(sessionId: string): void;
  setModel(sessionId: string, model: unknown, providerId: unknown, revision: unknown, selection: unknown,
    settings: { useStoredRoute: true }): Promise<unknown>;
  move: {
    lookupSessionWorktreeBinding: SessionWorktreeBindingLookup;
    closeIdleSessionForMove(sessionId: string, storedAgentKind: string): Promise<boolean>;
    broadcastRecentWorkdirsChanged(path: string): void;
  };
}) {
  const applyUpdate = async (sessionId: string, patch: Record<string, unknown>, fields: string[], dbClient: DbClient, deletedIds: string[], assertWriteAllowed: () => void,
    assertOwnerCurrent: () => void, options?: SessionUpdateOptions, onWriteDispatched?: () => void) => {
    const db = dbClient.drizzle;
    if (patch.status === 'archived' || patch.status === 'deleted') {
      await assertGenericSessionLifecycleAllowed(db, sessionId);
      assertWriteAllowed();
    }
    assertSessionWorkspaceKindPatch(patch);
    assertSessionContextWindowBudgetPatch(patch);
    normalizeSessionWorkingDirPatch(patch);
    let preserveSshProjectDir = false;
    if (patch.workingDir !== undefined || patch.workspaceKind === 'project') {
      const [stored] = await db.select({
        remoteHostId: sessionTable.remoteHostId,
        workingDir: sessionTable.workingDir,
        workspaceKind: sessionTable.workspaceKind,
      }).from(sessionTable).where(eq(sessionTable.id, sessionId)).limit(1);
      if (stored?.remoteHostId) {
        if ((patch.workingDir !== undefined && patch.workingDir !== stored.workingDir) ||
            (patch.workspaceKind === 'project' && stored.workspaceKind !== 'project')) {
          throwIpcError('PERMISSION_DENIED', 'Changing a saved SSH project requires a confirmed remote directory');
        }
        preserveSshProjectDir = patch.workspaceKind === 'project';
      }
    }
    await assertReviewSessionPatchAllowed({ db, sid: sessionId, p: patch });
    if (patch.status === 'archived') assertTaskNotBusyForArchive(sessionId, deps.isBusyForArchive);
    const beforeMove = await prepareSessionWorkingDirMove(explicitPorts<Parameters<typeof prepareSessionWorkingDirMove>[0]>({
      db, sid: sessionId, p: patch,
      moveGuard: undefined,
      opts: explicitPorts<Parameters<typeof prepareSessionWorkingDirMove>[0]['opts']>({
        closeIdleSessionForMove: deps.move.closeIdleSessionForMove,
      }),
      sessionWorktreeBindingLookup: deps.move.lookupSessionWorktreeBinding,
    }));
    const isSettingsOnly = isSessionSettingsOnlyPatch(patch);
    const hasBudget = patch.contextWindowBudget !== undefined;
    const budgetOnly = fields.length > 0 && fields.every(key => key === 'contextWindowBudget');
    if (hasBudget) {
      const [target] = await db.select({ id: sessionTable.id }).from(sessionTable)
        .where(eq(sessionTable.id, sessionId)).limit(1);
      if (!target) throwIpcError('NOT_FOUND', 'Session 不存在');
    }
    let runtimeSelection: unknown;
    const routeChange = typeof patch.model === 'string' || Object.hasOwn(patch, 'providerId');
    if (routeChange) {
      const [before] = await db.select({ model: sessionTable.model }).from(sessionTable)
        .where(eq(sessionTable.id, sessionId)).limit(1);
      if (!before) throwIpcError('NOT_FOUND', 'Session 不存在');
      runtimeSelection = await deps.setModel(sessionId, typeof patch.model === 'string' ? patch.model : before.model,
        Object.hasOwn(patch, 'providerId') ? patch.providerId : undefined, undefined, undefined, { useStoredRoute: true });
      patch = { ...patch };
      delete patch.model;
      delete patch.providerId;
    }
    const budget = hasBudget ? patch.contextWindowBudget : undefined;
    if (hasBudget) {
      patch = { ...patch };
      delete patch.contextWindowBudget;
    }
    if (budgetOnly) {
      await deps.persistSessionFields(sessionId, { contextWindowBudget: budget });
      const [row] = await db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).limit(1);
      if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
      return sessionToCamel({ ...row, messageCount: 0 });
    }
    const terminal = patch.status === 'archived' || patch.status === 'deleted';
    const setObj = sessionPatchToRow({
      projectDir: patch.projectDir,
      workingDir: patch.workingDir,
      workspaceKind: patch.workspaceKind,
      snoozedUntil: patch.status !== undefined ? undefined : patch.snoozedUntil,
      inboxHandled: patch.inboxHandled as string | null | { reopen: string } | undefined,
      status: undefined,
    } as Parameters<typeof sessionPatchToRow>[0], { bumpUpdatedAt: false });
    if (preserveSshProjectDir) delete setObj.projectDir;
    if (
      options?.markHandledSilent === true &&
      patch.inboxHandled !== undefined &&
      !(patch.inboxHandled && typeof patch.inboxHandled === 'object')
    ) {
      setObj.lastTurnInboxPolicy = 'silent';
    }
    await relocateClaudeTranscriptsForMove(explicitPorts<Parameters<typeof relocateClaudeTranscriptsForMove>[0]>({
      sid: sessionId, p: patch, beforeMove,
      moveGuard: undefined,
      dbClient, setObj,
    }));
    const remoteTitle = typeof patch.title === 'string' ? options?.remoteTitle : undefined;
    const titleRepeatsInput = remoteTitle !== undefined
      && (remoteTitle.repeatsInput ?? await legacyTitleRepeatsInput(dbClient, sessionId, String(patch.title)));
    const update: Record<string, unknown> = { ...(isSettingsOnly || terminal ? {} : { updatedAt: Date.now() }), ...setObj };
    if (typeof patch.title === 'string') {
      update.title = patch.title;
      update.titleSource = 'user';
    }
    const pinTime = typeof patch.pinnedAt === 'string' ? Date.parse(patch.pinnedAt) : undefined;
    if (patch.pinnedAt === null) { update.pinnedAt = null; update.summary = null; }
    else if (pinTime !== undefined) update.pinnedAt = pinTime || null;
    if (typeof patch.notificationsMuted === 'boolean') update.notificationsMuted = patch.notificationsMuted;
    let deletedSideChats: Array<{ sessionId: string }> = [];
    if (terminal) {
      assertWriteAllowed();
      if (patch.status === 'archived') assertTaskNotBusyForArchive(sessionId, deps.isBusyForArchive);
      onWriteDispatched?.();
      const txResult = await dbClient.tx('sessions.setTerminalStatus', {
        sessionId, status: patch.status,
        ...(options?.deleteTarget ? { deleteTarget: options.deleteTarget } : {}),
      }) as { deletedSideChats?: Array<{ sessionId: string }> } | undefined;
      deletedSideChats = txResult?.deletedSideChats ?? [];
      if (patch.status === 'deleted') deletedIds.push(sessionId, ...deletedSideChats.map(child => child.sessionId));
    }
    assertOwnerCurrent();
    let pinWrite: SessionPinWrite | undefined;
    if (fields.length === 1 && fields[0] === 'pinnedAt' && (patch.pinnedAt === null || Number.isFinite(pinTime))) {
      assertWriteAllowed();
      pinWrite = await writeSessionPin(db, sessionId, pinTime || null, 'update', patch.pinnedAt !== null);
    } else if (patch.inboxHandled !== undefined) {
      assertWriteAllowed();
      const statement = db.update(sessionTable).set(update)
        .where(inboxHandledWhere(sessionId, patch.inboxHandled as string | null | { reopen: string }));
      onWriteDispatched?.();
      const result = await statement.run();
      if (result.changes === 0) throwIpcError('PRECONDITION_FAILED', 'Inbox activity changed before completion');
    } else if (Object.keys(update).length > 0) {
      assertWriteAllowed();
      if (typeof update.title === 'string') deps.onManualTitleWrite?.(sessionId);
      await db.update(sessionTable).set(update).where(eq(sessionTable.id, sessionId));
    }
    if (patch.status === 'active') await deps.restoreTaskToActive(sessionId, { publish: false, assertAdmitted: assertWriteAllowed });
    const rows = await db.select().from(sessionTable)
      .where(eq(sessionTable.id, sessionId)).limit(1);
    const row = rows[0];
    if (!row) throwIpcError('NOT_FOUND', 'Session 不存在');
    assertOwnerCurrent();
    if (pinWrite === 'unchanged') {
      assertSessionPinAvailable(row, patch.pinnedAt !== null);
      return sessionToCamel({ ...row, messageCount: 0 });
    }
    if (pinWrite === 'topic') {
      const topic = sessionToCamel({ ...row, messageCount: 0 });
      deps.publish({ type: 'session_changed', action: 'update', sessionId, patch: { pinnedAt: topic.pinnedAt }, status: row.status });
      return topic;
    }
    if (patch.status === 'deleted') {
      for (const id of deletedIds) {
        try { cleanupSessionRuntimeForTerminalStatus(id, 'deleted'); }
        catch (error) { logDeleteCleanupFailure(id, error); }
      }
      for (const child of deletedSideChats) {
        publishDeletedSideChat(child.sessionId, deps.publish);
      }
    } else {
      cleanupSessionRuntimeForTerminalStatus(sessionId, patch.status);
    }
    await recordRecentWorkdirForMove({
      projectTargetChanged: patch.workspaceKind !== undefined || patch.workingDir !== undefined,
      row, dbClient, ownerScope: null,
      touchRecentWorkdir,
      broadcastRecentWorkdirsChanged: path => deps.move.broadcastRecentWorkdirsChanged(path),
    });
    const { inboxHandled, ...fieldPatch } = patch;
    const published = preserveSshProjectDir || setObj.projectDir !== undefined
      ? { ...fieldPatch, projectDir: row.projectDir }
      : fieldPatch;
    const result = sessionToCamel({ ...row, messageCount: 0 });
    const handled = inboxHandled !== undefined
      ? {
          inboxHandledAt: result.inboxHandledAt,
          ...(setObj.lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy: result.lastTurnInboxPolicy } : {}),
        }
      : {};
    const snooze = patch.snoozedUntil !== undefined || patch.status === 'active' || patch.status === 'archived' || patch.status === 'deleted'
      ? { snoozedUntil: result.snoozedUntil, snoozedAt: result.snoozedAt } : {};
    const archive = patch.status === 'active' || patch.status === 'archived' || patch.status === 'deleted'
      ? {
          archivedAt: result.archivedAt,
          ...(patch.status === 'active' ? { lastTurnInboxPolicy: result.lastTurnInboxPolicy } : {}),
        } : {};
    const clearedSummary = patch.pinnedAt === null ? { summary: null } : {};
    deps.publish({ type: 'session_changed', action: 'update', sessionId, patch: { ...published, ...clearedSummary, ...snooze, ...archive, ...handled }, status: row.status,
      ...(titleRepeatsInput && { titleRepeatsInput }) });
    if (patch.pinnedAt !== undefined && row.pinnedAt !== null) {
      try { deps.onPinned(sessionId); }
      catch (error) { console.warn('[sessions] pinned summary trigger failed', { sessionId, error: error instanceof Error ? error.message : String(error) }); }
    }
    if (hasBudget) {
      try {
        await deps.persistSessionFields(sessionId, { contextWindowBudget: budget });
      } catch (error) {
        console.warn('[sessions] write context window budget failed; row update already applied', {
          sessionId, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { ...result, ...(routeChange ? { runtimeSelection } : {}) };
  };
  return async (sessionId: string, patch: Record<string, unknown>, options?: SessionUpdateOptions,
    assertWriteAllowed?: () => void, onWriteDispatched?: () => void) => {
    if (options?.deleteTarget !== undefined && ((options.deleteTarget !== 'side-chat' && options.deleteTarget !== 'task') || patch.status !== 'deleted')) {
      throwIpcError('INVALID_PARAMS', 'deleteTarget requires status deleted');
    }
    const fields = Object.keys(patch);
    const unknown = fields.filter(key => !UPDATABLE_FIELDS.has(key) && !Object.hasOwn(DEDICATED_ENTRIES, key));
    if (unknown.length > 0) throwIpcError('INVALID_PARAMS', `unsupported session field: ${unknown.join(', ')}`);
    const dedicated = fields.filter(key => Object.hasOwn(DEDICATED_ENTRIES, key));
    if (dedicated.length > 0) {
      throwIpcError('UNSUPPORTED_CAPABILITY', dedicated
        .map(key => `${key} must be changed through ${DEDICATED_ENTRIES[key]}`).join('; '));
    }
    validateInboxHandledPatch(patch);
    const snoozedUntil = patch.snoozedUntil;
    if (snoozedUntil !== undefined && snoozedUntil !== null && snoozedUntil !== INDEFINITE_SNOOZE_UNTIL) {
      const ms = typeof snoozedUntil === 'string' ? Date.parse(snoozedUntil) : NaN;
      if (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 366 * 86_400_000) {
        throwIpcError('INVALID_PARAMS', 'snoozedUntil must be a future ISO timestamp within one year');
      }
    }
    const deletedIds: string[] = [];
    const owner = getCurrentDbClientSnapshot();
    const assertDeleteAccess = getDeviceLinkInvokeContext()?.assertSessionDeleteAccess;
    const assertOwnerCurrent = () => {
      if (getCurrentDbClientSnapshot() !== owner) throwIpcError('NOT_FOUND', 'Host account changed');
    };
    const assertCurrent = () => {
      assertOwnerCurrent();
      assertRequestCurrent();
      assertWriteAllowed?.();
      assertDeleteAccess?.();
    };
    try {
      return await withSendToSessionLock(sessionId, () => {
        assertCurrent();
        const dbClient = getDbClient();
        return withSessionWorkingDirMoveLocks(explicitPorts<Parameters<typeof withSessionWorkingDirMoveLocks>[0]>({
          sid: sessionId, p: patch, moveGuard: undefined, db: dbClient.drizzle,
          update: () => applyUpdate(sessionId, patch, fields, dbClient, deletedIds, assertCurrent, assertOwnerCurrent, options, onWriteDispatched),
        }));
      });
    } finally {
      if (owner && getCurrentDbClientSnapshot() === owner) {
        await Promise.all(deletedIds.map(async id => {
          try { await runOutsideDeviceLinkInvokeContext(() => deps.onSoftDelete?.(id, owner)); }
          catch (error) { logDeleteCleanupFailure(id, error); }
        }));
      }
    }
  };
}
