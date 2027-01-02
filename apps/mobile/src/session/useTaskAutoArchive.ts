import { formatRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import type { ReadTaskArchiveStatus, TaskArchiveSnapshot, TaskPrArchiveStatus } from '@cindy/maker-shared/ghost-card-task-archive';
import { useEffect, useRef } from 'react';
import { useIsFocused, usePathname } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { getRemoteResource } from '@/device-link/remoteResources';
import { lastUserAuthoredClientId, taskAutoArchive } from '@/plugins/taskAutoArchive';
import { loadConfirmedActiveBoundScheduleNames } from '@/session/archiveScheduleConfirm';
import { readComposerDocumentDraft, readComposerDraft } from '@/session/composerDraftStore';
import { hasSyncedComposerDraft } from '@/session/syncedComposerDraftStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { showTaskArchiveUndo } from '@/session/TaskArchiveUndoNotice';
import type { RemoteMessage, RemoteSession } from '@/session/types';

type PatchSession = (session: RemoteSession, patch: { status: 'archived' | 'active' }) => Promise<void>;

export function useTaskAutoArchive({
  session,
  deviceId,
  invoke,
  enabled,
  historyLoaded,
  messages,
  archive,
  patchSession,
}: {
  session: RemoteSession | null;
  deviceId: string | undefined;
  invoke: RemoteInvoke;
  enabled: boolean;
  historyLoaded: boolean;
  messages: readonly RemoteMessage[];
  archive: () => void;
  patchSession: PatchSession;
}): void {
  const { t } = useTranslation();
  const sessionId = session?.id ?? null;

  const archiveRef = useRef(archive);
  archiveRef.current = archive;
  useEffect(() => {
    if (!sessionId) return;
    return taskAutoArchive.onArchiveRequest((id) => {
      if (id === sessionId) archiveRef.current();
    });
  }, [sessionId]);

  const latest = useRef(new Map<string, LeaveSnapshot>());
  if (session && deviceId) {
    latest.current.delete(session.id);
    latest.current.set(session.id, { session, deviceId, invoke, patchSession, t });
    for (const key of latest.current.keys()) {
      if (latest.current.size <= LEAVE_SNAPSHOTS_KEPT) break;
      latest.current.delete(key);
    }
  }
  const focused = useIsFocused();
  const pathname = usePathname();
  const movedToOtherTask = !focused && isOtherTaskPath(pathname, sessionId);
  const lastFocusedTask = useRef<string | null>(null);
  if (focused) lastFocusedTask.current = sessionId;
  else if (movedToOtherTask) lastFocusedTask.current = null;
  const canAutoArchive = lastFocusedTask.current === sessionId && enabled && !!deviceId && session?.status === 'active' && session?.pinnedAt == null;
  useEffect(() => {
    if (!sessionId || !canAutoArchive) return;
    const owner = getMobileAuthOwner();
    const disable = taskAutoArchive.enable(sessionId);
    return () => {
      const cards = taskAutoArchive.armedCards(sessionId);
      const continuedWithoutCard = disable();
      const snapshot = latest.current.get(sessionId);
      if (!snapshot) return;
      let hostTracksChanges = false;
      taskAutoArchive.checkAfterLeave(
        sessionId,
        {
          continuedWithoutCard,
          isOwnerCurrent: () => isMobileAuthOwnerCurrent(owner),
          read: async () => {
            const facts = await hostArchiveStatus(snapshot.invoke, snapshot.deviceId, sessionId, hostTracksChanges ? [] : cards);
            hostTracksChanges ||= facts.humanRevision !== undefined;
            return facts;
          },
        },
        async (current, readStatus) => {
          try {
            const next = await autoArchiveLeftTask({ ...snapshot, readStatus, owner, current });
            return hostTracksChanges ? next : undefined;
          } catch (error) {
            if (hostTracksChanges && isMobileAuthOwnerCurrent(owner) && isTransientRemoteError(error)) return 'waiting';
            throw error;
          }
        },
      );
    };
  }, [sessionId, canAutoArchive]);

  const lastUserMessage = canAutoArchive && historyLoaded ? lastUserAuthoredClientId(messages) : undefined;
  useEffect(() => {
    if (sessionId && lastUserMessage !== undefined) taskAutoArchive.noteUserMessage(sessionId, lastUserMessage);
  }, [sessionId, canAutoArchive, lastUserMessage]);
}

function isOtherTaskPath(pathname: string, sessionId: string | null): boolean {
  const match = /^\/sessions\/([^/?#]+)/.exec(pathname);
  if (!match || !sessionId) return false;
  try { return decodeURIComponent(match[1]) !== sessionId; } catch { return true; }
}

interface LeaveSnapshot {
  session: RemoteSession;
  deviceId: string;
  invoke: RemoteInvoke;
  patchSession: PatchSession;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const LEAVE_SNAPSHOTS_KEPT = 4;

const CARD_PRIMITIVES = ['plugin-card-actions', 'plugin-card-forms', 'plugin-card-rich'];

async function hostArchiveStatus(invoke: RemoteInvoke, deviceId: string, sessionId: string, cards: readonly string[]): Promise<TaskArchiveSnapshot> {
  try {
    const result = await getRemoteResource(invoke, { deviceId, deviceName: deviceId },
      { collectionId: 'plugin-results', kind: 'card', id: sessionId }, undefined, CARD_PRIMITIVES, 'task-auto-archive');
    const data = result.blocks?.find(block => block.id === 'archive')?.data as { archiveStatus?: TaskPrArchiveStatus; humanRevision?: string; hasUnmergedPr?: unknown; optedOut?: unknown } | undefined;
    const status = data?.archiveStatus;
    if (status === 'disabled') return data?.optedOut === true ? { status, optedOut: true } : { status };
    if ((status === 'ready' || status === 'waiting') && typeof data?.humanRevision === 'string')
      return { status, humanRevision: data.humanRevision, ...(data.hasUnmergedPr === true ? { hasUnmergedPr: true } : {}) };
    return { status: 'disabled' };
  } catch (error) {
    const reason = formatRemoteError(error);
    if (!reason.includes('NOT_FOUND') ||
      (!reason.includes('Card does not exist') && !reason.includes('Task archive status unavailable'))) throw error;
  }
  for (const callId of cards) {
    try {
      const resource = await getRemoteResource(invoke, { deviceId, deviceName: deviceId },
        { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([sessionId, callId]) }, undefined, CARD_PRIMITIVES);
      const data = resource.blocks?.find((block) => block.primitive === 'plugin-card-actions')?.data as { taskArchive?: { auto?: unknown } } | undefined;
      if (data?.taskArchive?.auto === true) return { status: 'ready' };
    } catch {
    }
  }
  return { status: 'disabled' };
}

async function worktreeConfirmedClean(invoke: RemoteInvoke, deviceId: string, sessionId: string): Promise<boolean> {
  const preview = await invoke<{ hasWorktree?: unknown; dirty?: unknown; state?: unknown }>(deviceId, 'worktree:removal-preview', [sessionId]);
  if (!preview || typeof preview !== 'object') return false;
  if (preview.hasWorktree === false) return true;
  if (preview.hasWorktree !== true || typeof preview.dirty !== 'boolean') return false;
  if (preview.state !== undefined) return preview.state === 'clean' && preview.dirty === false;
  return preview.dirty === false;
}

async function hasComposerDraft(sessionId: string): Promise<boolean> {
  const [text, document, synced] = await Promise.all([
    readComposerDraft(sessionId).catch(() => 'unknown'),
    readComposerDocumentDraft(sessionId).catch(() => true),
    hasSyncedComposerDraft(sessionId).catch(() => false),
  ]);
  return !!text?.trim() || !!document || synced;
}

async function autoArchiveLeftTask({ session, deviceId, invoke, patchSession, t, readStatus, owner, current: visitCurrent }: LeaveSnapshot & {
  current: () => boolean;
  readStatus: ReadTaskArchiveStatus;
  owner: ReturnType<typeof getMobileAuthOwner>;
}): Promise<'waiting' | void> {
  const sessionId = session.id;
  const current = () => remoteSessionStore.getSessions().find((s) => s.id === sessionId
    && (s.deviceLinkDeviceId === deviceId || (s.source !== 'plugin-page' && s.canonicalDeviceId === deviceId)));
  const stillAway = () => visitCurrent() && isMobileAuthOwnerCurrent(owner);
  const isPinned = () => {
    const live = current();
    return live ? live.pinnedAt != null : session.pinnedAt != null;
  };
  const mayContinue = () => stillAway() && (current()?.status ?? 'active') === 'active' && !isPinned();
  const ok = () => mayContinue() && !remoteSessionStore.isSessionRunning(sessionId);
  const activeTarget = async (): Promise<RemoteSession | undefined> => {
    const cached = current();
    if (cached) return cached.status === 'active' && cached.pinnedAt == null ? cached : undefined;
    const row = await invoke<RemoteSession | null>(deviceId, 'local-db:sessions:get', [sessionId]);
    if (row?.id !== sessionId || row.status !== 'active' || row.pinnedAt != null) return undefined;
    return { ...session, ...row, deviceLinkDeviceId: deviceId };
  };
  const waitIfActive = async () => (await activeTarget()) && mayContinue() ? 'waiting' as const : undefined;
  if (!mayContinue()) return;
  const status = await readStatus();
  if (!mayContinue() || status === 'disabled') return;
  if (status === 'waiting' || remoteSessionStore.isSessionRunning(sessionId))
    return waitIfActive();
  if (!ok()) return;
  let scheduleReadError: unknown;
  const readSchedule: RemoteInvoke = <T,>(...args: Parameters<RemoteInvoke>) => invoke<T>(...args).catch(error => {
    if (isTransientRemoteError(error)) scheduleReadError = error;
    throw error;
  });
  const bound = await loadConfirmedActiveBoundScheduleNames({
    deviceId,
    invoke: readSchedule,
    sessionId,
    source: session.source,
    orcaRole: session.orcaRole,
  });
  if (!ok()) return;
  if (!bound && scheduleReadError) throw scheduleReadError;
  if (!bound) return;
  if (bound.length > 0) return waitIfActive();
  if (await hasComposerDraft(sessionId) || !ok()) return;
  if (await hasSyncedComposerDraft(sessionId, deviceId) || !ok()) return;
  if (!await worktreeConfirmedClean(invoke, deviceId, sessionId) || !ok()) return;
  const target = await activeTarget();
  if (!target || !ok()) return;
  const confirmed = await readStatus();
  if (!ok() || confirmed === 'disabled') return;
  if (confirmed === 'waiting') return 'waiting';
  try {
    await patchSession(target, { status: 'archived' });
  } catch {
    return;
  }
  if (current()?.status === 'active' || !isMobileAuthOwnerCurrent(owner)) return;
  const title = projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')).trim() || t('devices.list.untitled');
  showTaskArchiveUndo(title, () => {
    if (!isMobileAuthOwnerCurrent(owner)) return;
    void patchSession({ ...target, status: 'archived' }, { status: 'active' }).then(() => {
      if (isMobileAuthOwnerCurrent(owner)) taskAutoArchive.resetAfterRestore(sessionId);
    }).catch(() => {});
  });
}
