import {
  PROJECT_ARCHIVE_CHANNEL,
  type ProjectArchiveRequest,
} from '../../../../shared/projectArchive';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getOfflineArchiveReplayWrite,
  getOfflineInboxIntent,
} from '@/features/device-link/offlineInboxIntentsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { emitRefresh } from '@/lib/sessionsBus';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { undoQueuedOfflineArchive } from './offlineSessionArchive';
import { releaseProjectOrderHold } from './projectOrderHold';

const log = createLogger('BulkArchiveUndo');

export const BULK_ARCHIVE_UNDO_TOAST_DURATION_MS = 8000;

export type LocalRestoreIdentity = Pick<
  Session,
  'workingDir' | 'workspaceKind' | 'remoteHostId'
>;

export type BulkArchiveUndoEntry =
  | {
      kind: 'local-session';
      sessionId: string;
      expected: LocalRestoreIdentity | null;
      archivedAt: string | null;
      pinnedAt: string | null;
    }
  | {
      kind: 'local-project';
      sessionId: string;
      directory: string;
      remoteHostId: string | null;
      archivedAt: string | null;
    }
  | {
      kind: 'remote-session';
      sessionId: string;
      deviceId: string;
      archivedAt: string | null;
      pinnedAt: string | null;
    }
  | {
      kind: 'remote-project';
      sessionId: string;
      deviceId: string;
      directory: string;
      remoteHostId: string | null;
      archivedAt: string | null;
    }
  | {
      kind: 'offline-remote';
      sessionId: string;
      deviceId: string;
      intentCreatedAt: string | null;
      pinnedAt: string | null;
    };

type UndoItemOutcome = 'restored' | 'pin-failed' | 'skipped' | 'failed' | 'aborted';

export interface UndoBulkArchivedSessionsOptions {
  entries: readonly BulkArchiveUndoEntry[];
  isOwnerCurrent: () => boolean;
  patchLocal: (id: string, patch: Partial<Session>) => void;
  refreshSessions: () => Promise<unknown>;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export interface ShowBulkArchiveUndoToastOptions extends UndoBulkArchivedSessionsOptions {
  variant: 'success' | 'error';
  message: string;
}

export function buildLocalRestoreIdentity(
  session: Partial<Pick<Session, 'workingDir' | 'workspaceKind' | 'remoteHostId'>> | null | undefined,
): LocalRestoreIdentity | null {
  if (!session) return null;
  if (session.workspaceKind !== 'project' && session.workspaceKind !== 'dialogue') {
    return null;
  }
  return {
    workingDir: session.workingDir ?? null,
    workspaceKind: session.workspaceKind,
    remoteHostId: session.remoteHostId ?? null,
  };
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError && err.code === 'NOT_FOUND') return true;
  if (extractIpcError(err)?.code === 'NOT_FOUND') return true;
  return false;
}

function isPreconditionFailedError(err: unknown): boolean {
  if (err instanceof ApiError && err.code === 'PRECONDITION_FAILED') return true;
  if (extractIpcError(err)?.code === 'PRECONDITION_FAILED') return true;
  return false;
}

function isSessionLike(value: unknown): value is Pick<Session, 'id' | 'status' | 'archivedAt'> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { status?: unknown }).status === 'string'
  );
}

async function readRemoteSession(
  deviceId: string,
  sessionId: string,
): Promise<
  | { kind: 'ok'; session: Pick<Session, 'id' | 'status' | 'archivedAt'> | null }
  | { kind: 'not-found' }
  | { kind: 'error'; error: unknown }
> {
  try {
    const raw = await window.electronAPI.deviceLink.invoke(
      deviceId,
      'local-db:sessions:get',
      [sessionId],
    );
    if (!isSessionLike(raw)) return { kind: 'ok', session: null };
    return { kind: 'ok', session: raw };
  } catch (error) {
    if (isNotFoundError(error)) return { kind: 'not-found' };
    return { kind: 'error', error };
  }
}

async function restorePinIfNeeded(
  sessionId: string,
  pinnedAt: string | null,
  target: sessionService.SessionStatusWriteTarget,
  isOwnerCurrent: () => boolean,
  applyPin: (restoredPin: string) => void,
): Promise<'ok' | 'failed' | 'aborted'> {
  if (!pinnedAt) return 'ok';
  if (!isOwnerCurrent()) return 'aborted';
  try {
    const updated = await sessionService.patchMeta(sessionId, { pinnedAt }, target);
    if (!isOwnerCurrent()) return 'aborted';
    applyPin(updated?.pinnedAt ?? pinnedAt);
    return 'ok';
  } catch (err) {
    if (!isOwnerCurrent()) return 'aborted';
    log.warn('[bulk archive undo] restore pin failed', err);
    return 'failed';
  }
}

async function restoreLocalSessionEntry(
  entry: Extract<BulkArchiveUndoEntry, { kind: 'local-session' }>,
  isOwnerCurrent: () => boolean,
  patchLocal: (id: string, patch: Partial<Session>) => void,
): Promise<UndoItemOutcome> {
  if (!isOwnerCurrent()) return 'aborted';
  let current: Session;
  try {
    current = await sessionService.get(entry.sessionId);
  } catch (err) {
    if (!isOwnerCurrent()) return 'aborted';
    if (isNotFoundError(err)) return 'skipped';
    log.error('[bulk archive undo] read local session failed', err);
    return 'failed';
  }
  if (!isOwnerCurrent()) return 'aborted';
  if (current.status !== 'archived') return 'skipped';
  if (entry.archivedAt && current.archivedAt !== entry.archivedAt) return 'skipped';

  const expected = entry.expected ?? buildLocalRestoreIdentity(current);
  if (!expected) {
    log.warn('[bulk archive undo] missing restore identity for local session', {
      sessionId: entry.sessionId,
    });
    return 'failed';
  }

  let restored: Session | null;
  try {
    restored = await sessionService.restoreIfArchived(entry.sessionId, expected);
  } catch (err) {
    if (!isOwnerCurrent()) return 'aborted';
    if (isNotFoundError(err)) return 'skipped';
    log.error('[bulk archive undo] restore local session failed', err);
    return 'failed';
  }
  if (!isOwnerCurrent()) return 'aborted';
  if (!restored) return 'skipped';

  patchLocal(restored.id, { status: 'active', archivedAt: null });
  releaseProjectOrderHold(sessionRowKey({ id: restored.id }));

  const pinOutcome = await restorePinIfNeeded(
    restored.id,
    entry.pinnedAt,
    { kind: 'local' },
    isOwnerCurrent,
    (restoredPin) => patchLocal(restored.id, { pinnedAt: restoredPin }),
  );
  if (pinOutcome === 'aborted') return 'aborted';
  return pinOutcome === 'failed' ? 'pin-failed' : 'restored';
}

async function restoreLocalProjectEntry(
  entry: Extract<BulkArchiveUndoEntry, { kind: 'local-project' }>,
  isOwnerCurrent: () => boolean,
  patchLocal: (id: string, patch: Partial<Session>) => void,
): Promise<UndoItemOutcome> {
  if (!isOwnerCurrent()) return 'aborted';
  if (entry.archivedAt) {
    try {
      const current = await sessionService.get(entry.sessionId);
      if (!isOwnerCurrent()) return 'aborted';
      if (current.status !== 'archived' || current.archivedAt !== entry.archivedAt) {
        return 'skipped';
      }
    } catch (err) {
      if (!isOwnerCurrent()) return 'aborted';
      if (isNotFoundError(err)) return 'skipped';
      log.error('[bulk archive undo] read local project session failed', err);
      return 'failed';
    }
  }

  const request: ProjectArchiveRequest = {
    operation: 'apply',
    sessionId: entry.sessionId,
    directory: entry.directory,
    action: 'unarchive',
    remoteHostId: entry.remoteHostId,
  };
  invalidateLocalSessionReadFlight();
  let receipt: unknown;
  try {
    receipt = await window.electronAPI.localDb.sessions.projectArchive(request);
  } catch (err) {
    if (!isOwnerCurrent()) return 'aborted';
    if (isNotFoundError(err)) return 'skipped';
    log.error('[bulk archive undo] restore local project session failed', err);
    return 'failed';
  } finally {
    invalidateLocalSessionReadFlight();
  }
  if (!isOwnerCurrent()) return 'aborted';
  if (receipt === 'changed') return 'skipped';
  if (receipt !== 'updated') return 'failed';

  patchLocal(entry.sessionId, { status: 'active', archivedAt: null });
  releaseProjectOrderHold(sessionRowKey({ id: entry.sessionId }));
  return 'restored';
}

async function restoreRemoteProjectEntry(
  entry: Extract<BulkArchiveUndoEntry, { kind: 'remote-project' }>,
  isOwnerCurrent: () => boolean,
): Promise<UndoItemOutcome> {
  if (!isOwnerCurrent()) return 'aborted';
  if (entry.archivedAt) {
    const read = await readRemoteSession(entry.deviceId, entry.sessionId);
    if (!isOwnerCurrent()) return 'aborted';
    if (read.kind === 'not-found') return 'skipped';
    if (read.kind === 'error') {
      log.error('[bulk archive undo] read remote project session failed', read.error);
      return 'failed';
    }
    if (!read.session || read.session.status !== 'archived' || read.session.archivedAt !== entry.archivedAt) {
      return 'skipped';
    }
  }

  const request: ProjectArchiveRequest = {
    operation: 'apply',
    sessionId: entry.sessionId,
    directory: entry.directory,
    action: 'unarchive',
    remoteHostId: entry.remoteHostId,
  };
  let receipt: unknown;
  try {
    receipt = await window.electronAPI.deviceLink.invoke(
      entry.deviceId,
      PROJECT_ARCHIVE_CHANNEL,
      [request],
    );
  } catch (err) {
    if (!isOwnerCurrent()) return 'aborted';
    if (isNotFoundError(err)) return 'skipped';
    log.error('[bulk archive undo] restore remote project session failed', err);
    return 'failed';
  }
  if (!isOwnerCurrent()) return 'aborted';
  if (receipt === 'changed') return 'skipped';
  if (receipt !== 'updated') return 'failed';

  makerChatStore.releaseRemoteArchivedTombstone?.(entry.sessionId, entry.deviceId);
  remoteProjectsStore.applyPatch(entry.deviceId, entry.sessionId, {
    status: 'active',
    archivedAt: null,
  });
  releaseProjectOrderHold(
    sessionRowKey({ id: entry.sessionId, deviceLinkDeviceId: entry.deviceId }),
  );
  return 'restored';
}

async function restoreRemoteSessionEntry(
  entry: Extract<BulkArchiveUndoEntry, { kind: 'remote-session' }>,
  isOwnerCurrent: () => boolean,
): Promise<UndoItemOutcome> {
  if (!isOwnerCurrent()) return 'aborted';
  const read = await readRemoteSession(entry.deviceId, entry.sessionId);
  if (!isOwnerCurrent()) return 'aborted';
  if (read.kind === 'not-found') return 'skipped';
  if (read.kind === 'error') {
    log.error('[bulk archive undo] read remote session failed', read.error);
    return 'failed';
  }
  if (!read.session || read.session.status !== 'archived') return 'skipped';
  if (entry.archivedAt && read.session.archivedAt !== entry.archivedAt) return 'skipped';

  const target: sessionService.SessionStatusWriteTarget = {
    kind: 'device-link',
    deviceId: entry.deviceId,
  };
  const remoteStatus = remoteProjectsStore.beginPendingStatus(
    entry.deviceId,
    entry.sessionId,
    'active',
  );
  try {
    const persisted = await sessionService.setStatus(entry.sessionId, 'active', target);
    if (!isOwnerCurrent()) {
      remoteProjectsStore.rollbackPendingStatus(remoteStatus);
      return 'aborted';
    }
    makerChatStore.releaseRemoteArchivedTombstone?.(entry.sessionId, entry.deviceId);
    remoteProjectsStore.completePendingStatus(remoteStatus, persisted);
    releaseProjectOrderHold(
      sessionRowKey({ id: entry.sessionId, deviceLinkDeviceId: entry.deviceId }),
    );
  } catch (err) {
    remoteProjectsStore.rollbackPendingStatus(remoteStatus);
    if (!isOwnerCurrent()) return 'aborted';
    if (isNotFoundError(err)) return 'skipped';
    if (isPreconditionFailedError(err)) {
      const recheck = await readRemoteSession(entry.deviceId, entry.sessionId);
      if (!isOwnerCurrent()) return 'aborted';
      if (recheck.kind === 'not-found' || (recheck.kind === 'ok' && recheck.session?.status !== 'archived')) {
        return 'skipped';
      }
    }
    log.error('[bulk archive undo] restore remote session failed', err);
    return 'failed';
  }

  const pinOutcome = await restorePinIfNeeded(
    entry.sessionId,
    entry.pinnedAt,
    target,
    isOwnerCurrent,
    (restoredPin) => remoteProjectsStore.applyPatch(entry.deviceId, entry.sessionId, { pinnedAt: restoredPin }),
  );
  if (pinOutcome === 'aborted') return 'aborted';
  return pinOutcome === 'failed' ? 'pin-failed' : 'restored';
}

async function restoreOfflineRemoteEntry(
  entry: Extract<BulkArchiveUndoEntry, { kind: 'offline-remote' }>,
  isOwnerCurrent: () => boolean,
): Promise<UndoItemOutcome> {
  if (!isOwnerCurrent()) return 'aborted';
  const currentIntent = getOfflineInboxIntent(entry.deviceId, entry.sessionId);
  const activeWrite = getOfflineArchiveReplayWrite(entry.deviceId, entry.sessionId);
  if (
    currentIntent?.kind === 'archive' &&
    entry.intentCreatedAt !== null &&
    currentIntent.createdAt !== entry.intentCreatedAt
  ) {
    return 'skipped';
  }

  if (currentIntent?.kind === 'archive' || activeWrite) {
    let replayedOutcome: UndoItemOutcome | null = null;
    try {
      const handled = await undoQueuedOfflineArchive(
        entry.deviceId,
        entry.sessionId,
        async (id, target) => {
          replayedOutcome = await restoreRemoteSessionEntry(
            {
              kind: 'remote-session',
              sessionId: id,
              deviceId: target.kind === 'device-link' ? target.deviceId : entry.deviceId,
              archivedAt: null,
              pinnedAt: entry.pinnedAt,
            },
            isOwnerCurrent,
          );
          if (replayedOutcome === 'failed') {
            throw new Error('Failed to restore replayed offline archive');
          }
        },
      );
      if (!isOwnerCurrent()) return 'aborted';
      if (handled) return replayedOutcome ?? 'restored';
    } catch (err) {
      if (!isOwnerCurrent()) return 'aborted';
      log.error('[bulk archive undo] cancel offline archive failed', err);
      return 'failed';
    }
  }

  if (!isOwnerCurrent()) return 'aborted';
  if (currentIntent) return 'skipped';

  const replayed = remoteProjectsStore
    .getDeviceSessions(entry.deviceId)
    .some((row) => row.id === entry.sessionId && row.status === 'archived');
  if (!replayed) return 'skipped';

  return restoreRemoteSessionEntry(
    {
      kind: 'remote-session',
      sessionId: entry.sessionId,
      deviceId: entry.deviceId,
      archivedAt: null,
      pinnedAt: entry.pinnedAt,
    },
    isOwnerCurrent,
  );
}

export async function undoBulkArchivedSessions({
  entries,
  isOwnerCurrent,
  patchLocal,
  refreshSessions,
  t,
}: UndoBulkArchivedSessionsOptions): Promise<void> {
  if (!isOwnerCurrent() || entries.length === 0) return;

  let restoredCount = 0;
  let failedCount = 0;
  let restoredLocal = false;

  for (const entry of entries) {
    if (!isOwnerCurrent()) return;
    let outcome: UndoItemOutcome;
    if (entry.kind === 'local-session') {
      outcome = await restoreLocalSessionEntry(entry, isOwnerCurrent, patchLocal);
      if (outcome === 'restored' || outcome === 'pin-failed') restoredLocal = true;
    } else if (entry.kind === 'local-project') {
      outcome = await restoreLocalProjectEntry(entry, isOwnerCurrent, patchLocal);
      if (outcome === 'restored') restoredLocal = true;
    } else if (entry.kind === 'remote-project') {
      outcome = await restoreRemoteProjectEntry(entry, isOwnerCurrent);
    } else if (entry.kind === 'remote-session') {
      outcome = await restoreRemoteSessionEntry(entry, isOwnerCurrent);
    } else {
      outcome = await restoreOfflineRemoteEntry(entry, isOwnerCurrent);
    }
    if (outcome === 'aborted' || !isOwnerCurrent()) return;
    if (outcome === 'restored') restoredCount += 1;
    else if (outcome === 'failed' || outcome === 'pin-failed') failedCount += 1;
  }

  if (restoredLocal) {
    try {
      await refreshSessions();
    } catch (err) {
      log.error('[bulk archive undo] refresh sessions failed', err);
    }
    if (!isOwnerCurrent()) return;
    emitRefresh();
  }

  if (!isOwnerCurrent()) return;
  if (failedCount > 0) {
    toast.error(
      t('ccAgent.sidebar.unarchiveAll.partialFailure', {
        ok: restoredCount,
        fail: failedCount,
      }),
    );
  } else if (restoredCount > 0) {
    toast.success(
      t('ccAgent.sidebar.unarchiveAll.unarchived', { count: restoredCount }),
    );
  } else {
    toast.warning(t('ccAgent.sidebar.unarchiveAll.nothingToRestore'));
  }
}

export function showBulkArchiveUndoToast({
  variant,
  message,
  entries,
  isOwnerCurrent,
  patchLocal,
  refreshSessions,
  t,
}: ShowBulkArchiveUndoToastOptions): void {
  if (!isOwnerCurrent()) return;
  if (entries.length === 0) {
    toast[variant](message);
    return;
  }
  let consumed = false;
  let unsubscribeOwner: (() => void) | undefined;
  const stopOwnerWatch = () => {
    unsubscribeOwner?.();
    unsubscribeOwner = undefined;
  };
  const onClick = () => {
    if (consumed || !isOwnerCurrent()) return;
    consumed = true;
    stopOwnerWatch();
    void undoBulkArchivedSessions({
      entries,
      isOwnerCurrent,
      patchLocal,
      refreshSessions,
      t,
    });
  };
  const toastId = toast[variant](message, {
    duration: BULK_ARCHIVE_UNDO_TOAST_DURATION_MS,
    action: {
      label: t('taskManagement.undo'),
      onClick,
    },
    onClose: stopOwnerWatch,
  });
  if (typeof toastId === 'string') {
    unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      if (isOwnerCurrent()) return;
      stopOwnerWatch();
      toast.dismiss?.(toastId);
    });
  }
}
