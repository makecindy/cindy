import {
  isPreconditionFailedRemoteError,
  patchSessionWithDeleteTarget,
} from '@cindy/maker-shared/device-link-contract';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { classifySyncErrorCode, type SyncErrorCode } from '@/debug/syncErrorCode';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isMissingRemoteSessionRow } from './newSessionWorktree';
import type { RemoteSession } from './types';

export type SideChatCloseConfirmKind =
  | 'pending'
  | 'unpromoted'
  | 'promoted'
  | 'promoted-running';

export type SideChatCloseOutcome = 'closed' | 'cancelled';

export interface CloseMobileSideChatParams {
  row: RemoteSession;
  parentId: string;
  shardId: string;
  maker: Pick<MobileMakerTransport, 'getSession'>;
  readLocalSession: (sessionId: string) => RemoteSession | undefined;
  invokePatchMeta: (
    sessionId: string,
    patch: Record<string, unknown>,
  ) => Promise<RemoteSession | void>;
  confirm: (kind: SideChatCloseConfirmKind) => Promise<boolean>;
  isCurrent: () => boolean;
  deferCommit?: (commit: () => void) => void;
  cancelOutbox?: (sessionId: string, deviceId: string) => Promise<void>;
  discardPending: (
    child: Pick<RemoteSession, 'id' | 'parentSessionId'>,
    deviceId: string,
    options?: { applyStoreRemoval?: boolean },
  ) => Promise<void>;
  removePendingId: (
    deviceId: string,
    parentId: string,
    childId: string,
  ) => Promise<void>;
  clearDraft: (sessionId: string) => void;
  applyClosedStatus: (
    shardId: string,
    sessionId: string,
    status: 'deleted' | 'archived',
  ) => void;
}

function matchesSideChat(
  candidate: RemoteSession | null | undefined,
  childId: string,
  parentId: string,
): candidate is RemoteSession {
  return (
    candidate != null
    && candidate.id === childId
    && candidate.parentSessionId === parentId
    && (candidate.source === 'side-chat' || candidate.sideChatPromoted === true)
  );
}

interface CloseProgress {
  stage: 'local' | 'confirm' | 'read' | 'write';
  recheckFailure?: SyncErrorCode;
}
const closeFailures = new WeakMap<CloseMobileSideChatParams['maker'], Map<string, number>>();

export async function closeMobileSideChat(
  params: CloseMobileSideChatParams,
): Promise<SideChatCloseOutcome> {
  const progress: CloseProgress = { stage: 'local' };
  try {
    return await closeSelection(params, progress);
  } catch (error) {
    if (params.isCurrent()) {
      const code = progress.recheckFailure ?? classifySyncErrorCode(error);
      const stage = progress.stage;
      const key = `${stage}:${code}`;
      const logTimes = closeFailures.get(params.maker) ?? new Map<string, number>();
      const last = logTimes.get(key);
      const now = Date.now();
      if (last === undefined || now < last || now - last >= 60_000) {
        logTimes.set(key, now);
        closeFailures.set(params.maker, logTimes);
        mobileDebugLog('warn', 'device-link', 'side chat close failed', { stage, code });
      }
    }
    throw error;
  }
}

async function closeSelection(
  params: CloseMobileSideChatParams,
  progress: CloseProgress,
): Promise<SideChatCloseOutcome> {
  const {
    row: selection,
    parentId,
    shardId,
    readLocalSession,
    isCurrent,
    deferCommit,
    cancelOutbox,
    discardPending,
    removePendingId,
    clearDraft,
    applyClosedStatus,
  } = params;
  const childId = selection.id;
  const confirm = (kind: SideChatCloseConfirmKind) => {
    progress.stage = 'confirm';
    return params.confirm(kind);
  };
  const readSession = () => {
    progress.stage = 'read';
    return params.maker.getSession(childId);
  };
  const patchSession = (patch: Record<string, unknown>) => {
    progress.stage = 'write';
    return params.invokePatchMeta(childId, patch);
  };
  let row = selection.pendingLocalCreation ? (readLocalSession(childId) ?? selection) : selection;
  if (!matchesSideChat(row, childId, parentId)) return 'cancelled';

  const commitStoreStatus = (status: 'deleted' | 'archived') => {
    const commit = () => {
      if (!isCurrent()) return;
      applyClosedStatus(shardId, childId, status);
    };
    if (deferCommit) deferCommit(commit);
    else commit();
  };

  const finalizeClosed = async (status: 'deleted' | 'archived') => {
    progress.stage = 'local';
    await removePendingId(shardId, parentId, childId).catch(() => {});
    if (status === 'deleted' && cancelOutbox) {
      await cancelOutbox(childId, shardId).catch(() => {});
    }
    clearDraft(childId);
    if (!isCurrent()) return 'cancelled' as const;
    commitStoreStatus(status);
    return 'closed' as const;
  };

  if (row.pendingLocalCreation) {
    if (!(await confirm('pending')) || !isCurrent()) return 'cancelled';
    progress.stage = 'local';
    row = readLocalSession(childId) ?? row;
    if (!matchesSideChat(row, childId, parentId)) return 'cancelled';
    if (row.pendingLocalCreation) {
      await discardPending(row, shardId, { applyStoreRemoval: false });
      if (!isCurrent()) return 'cancelled';
      if (cancelOutbox) await cancelOutbox(childId, shardId).catch(() => {});
      if (!isCurrent()) return 'cancelled';
      clearDraft(childId);
      commitStoreStatus('deleted');
      return 'closed';
    }
  }

  const archivePromoted = async (
    snapshot: RemoteSession,
    alreadyConfirmed?: 'promoted' | 'promoted-running',
  ): Promise<SideChatCloseOutcome> => {
    const warnsAboutWorkers = snapshot.orcaRole != null;
    if (snapshot.status === 'archived' && !warnsAboutWorkers) {
      return finalizeClosed('archived');
    }
    const requiredConfirm: 'promoted' | 'promoted-running' = warnsAboutWorkers
      ? 'promoted-running'
      : 'promoted';
    if (alreadyConfirmed !== requiredConfirm) {
      if (!(await confirm(requiredConfirm)) || !isCurrent()) return 'cancelled';
    }
    if (snapshot.status !== 'archived' && !warnsAboutWorkers) {
      let fresh: RemoteSession | null;
      try {
        fresh = await readSession();
      } catch (err) {
        if (isMissingRemoteSessionRow(err)) return finalizeClosed('deleted');
        throw err;
      }
      if (!isCurrent() || !matchesSideChat(fresh, childId, parentId)) return 'cancelled';
      if (fresh.status === 'deleted') return finalizeClosed('deleted');
      if (fresh.status === 'archived' && fresh.orcaRole == null) {
        return finalizeClosed('archived');
      }
      if (fresh.status !== 'active') return 'cancelled';
      if (fresh.orcaRole != null) {
        if (!(await confirm('promoted-running')) || !isCurrent()) return 'cancelled';
      }
    }
    await patchSession({
      status: 'archived',
      archiveSideChatParentId: parentId,
    });
    if (!isCurrent()) return 'cancelled';
    return finalizeClosed('archived');
  };

  const initialConfirm: SideChatCloseConfirmKind = row.sideChatPromoted
    ? (row.orcaRole != null ? 'promoted-running' : 'promoted')
    : 'unpromoted';
  if (!(await confirm(initialConfirm)) || !isCurrent()) return 'cancelled';

  let latest: RemoteSession | null;
  try {
    latest = await readSession();
  } catch (err) {
    if (isMissingRemoteSessionRow(err)) return finalizeClosed('deleted');
    throw err;
  }
  if (!isCurrent() || !matchesSideChat(latest, childId, parentId)) return 'cancelled';
  if (latest.status === 'deleted') return finalizeClosed('deleted');
  if (latest.sideChatPromoted) {
    return archivePromoted(
      latest,
      initialConfirm === 'promoted' || initialConfirm === 'promoted-running'
        ? initialConfirm
        : undefined,
    );
  }

  try {
    await patchSessionWithDeleteTarget({ status: 'deleted' }, 'side-chat', patchSession);
  } catch (err) {
    if (!isCurrent()) return 'cancelled';
    if (isMissingRemoteSessionRow(err)) {
      return finalizeClosed('deleted');
    }
    if (isPreconditionFailedRemoteError(err)) {
      let linked: RemoteSession | null;
      try {
        linked = await readSession();
      } catch (readErr) {
        if (isMissingRemoteSessionRow(readErr)) return finalizeClosed('deleted');
        progress.recheckFailure = classifySyncErrorCode(readErr);
        throw err;
      }
      if (
        isCurrent()
        && matchesSideChat(linked, childId, parentId)
        && linked.sideChatPromoted
        && (linked.status === 'active' || linked.orcaRole != null)
      ) {
        return archivePromoted(linked);
      }
    }
    progress.stage = 'write';
    throw err;
  }

  if (!isCurrent()) return 'cancelled';
  return finalizeClosed('deleted');
}
