import { useCallback } from 'react';
import { flushSync } from 'react-dom';
import { sessionRowKey } from '../sidebar/sessionRowKey';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { makeProjectNewMakerRouteState } from '../lib/newMakerRouteState';
import { holdProjectOrderForArchive, releaseProjectOrderHold } from '../lib/projectOrderHold';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import { useSidebarNavigate } from '../sidebar/sidebarNavigation';
import { isSessionRemovalRouteCurrent, useCanRedirectAfterDelete } from '../lib/sessionRemovalNavigation';
import { makeGenericNewMakerRouteState } from '../lib/genericNewMakerRouteState';
import { resolveDocModeFilesSession } from '../workdir-browse/lib/docModeSwitchProjects';
import { getPendingOfflineArchiveUndo, queueOfflineArchiveForSession, undoQueuedOfflineArchive } from '../lib/offlineSessionArchive';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import * as sessionService from '@/lib/sessionService';
import { makerChatStore } from '@/lib/makerChatStore';
import { clearSessionScroll, invalidateSessionScrollBookmark, sessionScrollKey } from '@/lib/sessionScrollStore';
import { discardDraft as discardComposerDraft } from '@/lib/composerDraftStore';
import { cleanupSessionLayoutPrefs } from '@/lib/sessionLayoutPrefs';
import { sessionsStore, type SessionStatusTransitionToken } from '@/lib/sessionsStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import {
  remoteProjectsStore,
  type RemotePendingStatusToken,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
} from '@/features/device-link/remoteSessionActivityStore';
import { createLogger } from '@/lib/logger';
import {
  ArchiveScheduleStateError,
  archiveWithBoundSchedules,
  type ActiveBoundSchedule,
} from '@/features/scheduler/lib/archiveScheduleWarning';
import {
  normalizeTaskArchiveConfirmation,
  type TaskArchiveConfirmation,
} from './useConfirmTaskArchive';
import type { ListStatusFilter } from '@/lib/sessionService';
import type { Session, SessionStatus } from '@/lib/ccAgent.types';
import { isRemoteSessionDeletionUnknown } from '@cindy/device-link';
import { isTaskBusyArchiveBlockedError, type SessionDeleteTarget } from '@cindy/maker-shared/device-link-contract';

const log = createLogger('useSessionLifecycleActions');

const remoteStatusWrites = new Map<string, Promise<unknown>>();

function archiveDraftState(session?: Session | null) {
  const workingDir = session && sessionTaskProjectIconDirectory(session);
  if (!session || !workingDir) return makeGenericNewMakerRouteState('/cc-agent/new');
  return makeProjectNewMakerRouteState({
    workingDir,
    deviceId: session.deviceLinkDeviceId,
    deviceName: session.deviceLinkDeviceName,
    remoteHostId: session.remoteHostId,
    rememberDeviceWorkspace: false,
  });
}

function isActiveArchiveRoute(
  sessionId: string,
  activeSessionId: string | null | undefined,
  target?: sessionService.SessionStatusWriteTarget,
  localSession?: Session | null,
): boolean {
  if (sessionId !== activeSessionId || !isSessionRemovalRouteCurrent(sessionId)) return false;
  if (!target) return true;
  const [routePath, routeQuery] = window.location.hash.slice(1).split('#', 1)[0].split('?');
  const explicitDevice = new URLSearchParams(routeQuery).get('device');
  if (routePath.startsWith('/cc-agent/files/')) {
    const session = resolveDocModeFilesSession(
      sessionsStore.getByFilter('all') ?? [],
      sessionId,
      remoteProjectsStore.getVisibleMergedRemoteSessions(),
      explicitDevice,
    ) ?? (explicitDevice ? null : localSession);
    return !!session && (session.deviceLinkDeviceId ?? undefined) === (target.kind === 'device-link' ? target.deviceId : undefined);
  }
  const routeDevice = explicitDevice === 'local' ? undefined : explicitDevice || getStickySessionDeviceId(sessionId);
  return routeDevice === (target.kind === 'device-link' ? target.deviceId : undefined);
}

function writeStatusInOrder<Result>(
  sessionId: string,
  target: Awaited<ReturnType<typeof sessionService.resolveStatusWriteTarget>>,
  write: () => Promise<Result>,
): Promise<Result> {
  if (target.kind !== 'device-link') return write();
  const key = sessionRowKey({ id: sessionId, deviceLinkDeviceId: target.deviceId });
  const previous = remoteStatusWrites.get(key);
  const next = previous ? previous.then(write, write) : write();
  remoteStatusWrites.set(key, next);
  const release = () => {
    if (remoteStatusWrites.get(key) === next) remoteStatusWrites.delete(key);
  };
  next.then(release, release);
  return next;
}

export interface RunSessionActionOptions {
  statusWriteTarget?: sessionService.SessionStatusWriteTarget;
  prepareArchive?: (isCurrent: () => boolean) => Promise<TaskArchiveConfirmation>;
  activeSessionId: string | null | undefined;
  deleteRedirectRoute?: string | null;
  deleteTarget?: SessionDeleteTarget;
}

export function useSessionLifecycleActions(options?: { includeArchived?: ListStatusFilter }) {
  const navigate = useSidebarNavigate();
  const canRedirectAfterDelete = useCanRedirectAfterDelete();
  const { t } = useTranslation();
  const { refreshSessions, patchLocal } = useCCSessions(options);
  const listFilter: ListStatusFilter = options?.includeArchived ?? 'active';

  const archiveBlockedByRunning = useCallback((sessionId: string, deviceId?: string | null) => {
    const running = makerChatStore.getRunningSnapshot().get(sessionId)?.isRunning ||
      (deviceId && isRemoteSessionActivityActive(getRemoteSessionActivity(sessionId, deviceId)));
    if (running) toast.warning(t('ccAgent.sidebar.archiveBlocked.running'));
    return Boolean(running);
  }, [t]);

  const beginRemoteArchive = useCallback(
    (
      sessionId: string,
      deviceId: string,
      holdOrder: () => void,
      leaveArchivedSession?: () => void,
    ): RemotePendingStatusToken => {
      const archivedRowStaysInList = listFilter === 'all';
      const redirectFirst = archivedRowStaysInList && leaveArchivedSession;
      if (redirectFirst) {
        flushSync(holdOrder);
        redirectFirst();
      }
      let token!: RemotePendingStatusToken;
      flushSync(() => {
        if (!redirectFirst) holdOrder();
        token = remoteProjectsStore.beginPendingStatus(deviceId, sessionId, 'archived');
      });
      if (!archivedRowStaysInList) leaveArchivedSession?.();
      return token;
    },
    [listFilter],
  );

  const runSessionAction = useCallback(
    async (
      sessionId: string,
      action: 'delete' | 'archive',
      { activeSessionId, deleteRedirectRoute, prepareArchive, deleteTarget, statusWriteTarget: rowTarget }: RunSessionActionOptions,
    ) => {
      const actionStartedAt = performance.now();
      const owner = getDataOwnerGeneration();
      const targetStatus: SessionStatus = action === 'delete' ? 'deleted' : 'archived';
      const statusWriteTarget = rowTarget ?? await sessionService.resolveStatusWriteTarget(sessionId);
      const isDeviceLinkSession = statusWriteTarget.kind === 'device-link';
      const deviceId = statusWriteTarget.kind === 'device-link' ? statusWriteTarget.deviceId : undefined;
      const archivedSession = action === 'archive' && sessionId === activeSessionId
        ? deviceId
          ? remoteProjectsStore.getVisibleMergedRemoteSessions().find(row => row.id === sessionId && row.deviceLinkDeviceId === deviceId)
          : sessionsStore.findById(sessionId) ?? await sessionService.get(sessionId).catch(() => null)
        : null;
      if (!isDataOwnerGenerationCurrent(owner)) return;
      let rollbackOrder: (() => void) | undefined;
      const archiveProjectKey = archivedSession ? projectIdentityKeyForSession(archivedSession) : null;
      const isActiveArchive = () => isActiveArchiveRoute(sessionId, activeSessionId, rowTarget, deviceId ? null : archivedSession);
      const holdOrder = () => {
        const rowKey = sessionRowKey({ id: sessionId, deviceLinkDeviceId: deviceId });
        const targetProjectKey = archiveProjectKey && isActiveArchive() ? archiveProjectKey : undefined;
        rollbackOrder = holdProjectOrderForArchive(rowKey, targetProjectKey);
      };
      const leaveArchivedSession = () => {
        if (isActiveArchive()) {
          navigate('/cc-agent/new', { state: archiveDraftState(archivedSession), flushSync: true });
        }
      };
      if (action === 'archive' && deviceId) {
        const pendingUndo = getPendingOfflineArchiveUndo(deviceId, sessionId);
        if (pendingUndo) await pendingUndo.catch(() => {});
        if (!isDataOwnerGenerationCurrent(owner)) return;
      }
      if (action === 'archive' && archiveBlockedByRunning(sessionId, deviceId)) return;
      let statusTransition: SessionStatusTransitionToken | null = null;
      let remoteStatus: RemotePendingStatusToken | null = null;
      let discardWorktreeChanges: true | undefined;
      let schedulesToDelete: readonly ActiveBoundSchedule[] = [];

      if (action === 'archive' && prepareArchive) {
        if (isDeviceLinkSession) {
          remoteStatus = beginRemoteArchive(sessionId, statusWriteTarget.deviceId, holdOrder);
        }
        try {
          const confirmation = normalizeTaskArchiveConfirmation(
            await prepareArchive(
              () => !remoteStatus || remoteProjectsStore.isPendingStatusCurrent(remoteStatus),
            ),
          );
          if (!confirmation.confirmed || !isDataOwnerGenerationCurrent(owner) || archiveBlockedByRunning(sessionId, deviceId)) {
            rollbackOrder?.();
            if (remoteStatus) remoteProjectsStore.rollbackPendingStatus(remoteStatus);
            return;
          }
          if (confirmation.discardWorktreeChanges) discardWorktreeChanges = true;
          schedulesToDelete = confirmation.deleteSchedules;
          if (remoteStatus && !remoteProjectsStore.isPendingStatusCurrent(remoteStatus)) {
            rollbackOrder?.();
            return;
          }
        } catch (err) {
          rollbackOrder?.();
          if (remoteStatus) remoteProjectsStore.rollbackPendingStatus(remoteStatus);
          log.error('[archive preparation]', err);
          toast.error(t('ccAgent.sidebar.archiveFailed'));
          return;
        }
      }

      if (action === 'archive' && isDeviceLinkSession) {
        if (!remoteStatus) {
          remoteStatus = beginRemoteArchive(sessionId, statusWriteTarget.deviceId, holdOrder, leaveArchivedSession);
        } else {
          leaveArchivedSession();
        }
      } else if (action === 'archive') {
        const archivedRowStaysInList = listFilter === 'all';
        statusTransition = await sessionsStore.beginStatusTransitionWhenReady(
          sessionId,
          {
            status: 'archived',
            pinnedAt: null,
            archivedAt: new Date().toISOString(),
          },
          (begin) => {
            if (archiveBlockedByRunning(sessionId, deviceId)) return null;
            if (archivedRowStaysInList) {
              flushSync(holdOrder);
              leaveArchivedSession();
            }
            let transition: SessionStatusTransitionToken | null = null;
            flushSync(() => {
              if (!archivedRowStaysInList) holdOrder();
              transition = begin();
            });
            return transition;
          },
        );
        if (!statusTransition) {
          rollbackOrder?.();
          return;
        }
        if (!archivedRowStaysInList) {
          leaveArchivedSession();
        }
      }

      if (action === 'delete') {
        if (rowTarget) makerChatStore.closeSessionQuery(sessionId, deviceId ?? null);
        else makerChatStore.closeSessionQuery(sessionId);
      }

      const statusWriteStartedAt = performance.now();
      let statusWriteFinishedAt = statusWriteStartedAt;
      let persisted: Session;
      let failed: ActiveBoundSchedule[] = [];
      try {
        const write = () => deleteTarget
          ? sessionService.setStatus(sessionId, targetStatus, statusWriteTarget, undefined, deleteTarget)
          : discardWorktreeChanges
            ? sessionService.setStatus(sessionId, targetStatus, statusWriteTarget, true)
            : sessionService.setStatus(sessionId, targetStatus, statusWriteTarget);
        if (schedulesToDelete.length > 0) {
          ({ value: persisted, failed } = await writeStatusInOrder(sessionId, statusWriteTarget, () =>
            archiveWithBoundSchedules(schedulesToDelete, owner, write)));
          if (!isDataOwnerGenerationCurrent(owner)) return;
        } else {
          persisted = await writeStatusInOrder(sessionId, statusWriteTarget, write);
        }
        statusWriteFinishedAt = performance.now();
        if (statusTransition) {
          sessionsStore.completeStatusTransition(statusTransition, persisted);
        }
        if (remoteStatus) remoteProjectsStore.completePendingStatus(remoteStatus, persisted);
      } catch (err) {
        log.error('[session action]', err);
        rollbackOrder?.();
        if (statusTransition) sessionsStore.rollbackStatusTransition(statusTransition);
        if (remoteStatus) remoteProjectsStore.rollbackPendingStatus(remoteStatus);
        if (action === 'archive') {
          const failedAt = performance.now();
          log.warn('archive timing', {
            event: 'renderer.session.archive.timing',
            outcome: 'failed',
            sessionId,
            deviceLink: isDeviceLinkSession,
            preWriteMs: Math.round(statusWriteStartedAt - actionStartedAt),
            writeMs: Math.round(failedAt - statusWriteStartedAt),
            totalMs: Math.round(failedAt - actionStartedAt),
          });
        }
        if (err instanceof ArchiveScheduleStateError) {
          toast.error(t('ccAgent.sidebar.confirmArchive.checkSchedules'));
        } else if (action === 'delete' && isRemoteSessionDeletionUnknown(err)) {
          toast.warning(t('ccAgent.sidebar.deleteUnconfirmed'));
        } else if (action === 'archive' && isTaskBusyArchiveBlockedError(err)) {
          toast.warning(t('ccAgent.sidebar.archiveBlocked.running'));
        } else {
          toast.error(action === 'delete' ? t('ccAgent.sidebar.deleteFailed') : t('ccAgent.sidebar.archiveFailed'));
        }
        return;
      }
      const statusConvergedAt = performance.now();

      if (action === 'archive') {
        if (rowTarget) makerChatStore.closeSessionQuery(sessionId, deviceId ?? null, { onlyIfIdle: true });
        else makerChatStore.closeSessionQuery(sessionId, undefined, { onlyIfIdle: true });
      }

      if (action === 'delete') {
        if (statusWriteTarget.kind === 'device-link') {
          remoteProjectsStore.applyPatch(statusWriteTarget.deviceId, sessionId, { status: 'deleted' });
        } else {
          patchLocal(sessionId, persisted);
        }
      }

      const isOtherDeviceChat = action === 'archive' && rowTarget?.kind === 'local' &&
        getStickySessionDeviceId(sessionId) !== undefined;
      if ((!rowTarget || !isDeviceLinkSession) && !isOtherDeviceChat) makerChatStore.purgeSession(sessionId);
      if (action === 'archive') {
        invalidateSessionScrollBookmark(sessionId, deviceId);
      } else {
        clearSessionScroll(sessionScrollKey(sessionId, deviceId));
      }
      if (action === 'delete') {
        if (!rowTarget || !isDeviceLinkSession) {
          discardComposerDraft(sessionId);
          void window.electronAPI.cleanupSessionImages(sessionId).catch((err: unknown) => {
            log.warn('[session delete] cleanup images failed', err);
          });
          cleanupSessionLayoutPrefs(sessionId);
        }
      }
      if (failed.length > 0) {
        log.warn('[session archive] failed to delete linked automations', {
          sessionId,
          failedIds: failed.map((item) => item.id),
        });
        toast.error(
          t('ccAgent.sidebar.confirmArchive.deleteScheduleFailed', { count: failed.length }),
        );
      }
      if (action === 'archive') {
        const finishedAt = performance.now();
        log.info('archive timing', {
          event: 'renderer.session.archive.timing',
          outcome: 'success',
          sessionId,
          deviceLink: isDeviceLinkSession,
          preWriteMs: Math.round(statusWriteStartedAt - actionStartedAt),
          writeMs: Math.round(statusWriteFinishedAt - statusWriteStartedAt),
          convergeMs: Math.round(statusConvergedAt - statusWriteFinishedAt),
          cleanupMs: Math.round(finishedAt - statusConvergedAt),
          totalMs: Math.round(finishedAt - actionStartedAt),
        });
      }

      if (action === 'delete' && sessionId === activeSessionId && canRedirectAfterDelete()) {
        const route = deleteRedirectRoute ?? '/cc-agent';
        if (route === '/cc-agent/new') {
          navigate(route, { state: makeGenericNewMakerRouteState('/cc-agent/new') });
        } else {
          navigate(route);
        }
      }
      return true;
    },
    [navigate, canRedirectAfterDelete, patchLocal, listFilter, beginRemoteArchive, archiveBlockedByRunning, t],
  );

  const unarchiveSession = useCallback(
    async (sessionId: string, rowTarget?: sessionService.SessionStatusWriteTarget) => {
      const statusWriteTarget = rowTarget ?? await sessionService.resolveStatusWriteTarget(sessionId);
      const isDeviceLinkSession = statusWriteTarget.kind === 'device-link';
      const statusTransition = isDeviceLinkSession
        ? null
        : await sessionsStore.beginStatusTransitionWhenReady(sessionId, { status: 'active', archivedAt: null });
      if (!isDeviceLinkSession && !statusTransition) return;
      const remoteStatus = isDeviceLinkSession
        ? remoteProjectsStore.beginPendingStatus(statusWriteTarget.deviceId, sessionId, 'active')
        : null;
      try {
        const persisted = await writeStatusInOrder(sessionId, statusWriteTarget, () =>
          sessionService.setStatus(sessionId, 'active', statusWriteTarget));
        if (statusTransition) {
          sessionsStore.completeStatusTransition(statusTransition, persisted);
        }
        if (remoteStatus) {
          makerChatStore.releaseRemoteArchivedTombstone(sessionId, remoteStatus.deviceId);
          remoteProjectsStore.completePendingStatus(remoteStatus, persisted);
        }
        releaseProjectOrderHold(sessionRowKey({ id: sessionId, deviceLinkDeviceId: remoteStatus?.deviceId }));
      } catch (err) {
        log.error('[session unarchive]', err);
        if (statusTransition) sessionsStore.rollbackStatusTransition(statusTransition);
        if (remoteStatus) remoteProjectsStore.rollbackPendingStatus(remoteStatus);
        toast.error(t('ccAgent.sidebar.unarchiveFailed'));
        if (!statusTransition && !isDeviceLinkSession) {
          try {
            await refreshSessions();
          } catch (refreshErr) {
            log.error('[session unarchive] refresh sessions failed', refreshErr);
          }
        }
        return;
      }
    },
    [refreshSessions, t],
  );

  const queueOfflineArchive = useCallback(
    async (
      session: Session,
      activeSessionId: string | null | undefined,
    ): Promise<boolean> => {
      const owner = getDataOwnerGeneration();
      const deviceId = session.deviceLinkDeviceId;
      const pendingUndo = deviceId ? getPendingOfflineArchiveUndo(deviceId, session.id) : undefined;
      if (pendingUndo) await pendingUndo.catch(() => {});
      if (!isDataOwnerGenerationCurrent(owner) || archiveBlockedByRunning(session.id, deviceId)) return false;
      const targetProjectKey = deviceId && isActiveArchiveRoute(session.id, activeSessionId, { kind: 'device-link', deviceId })
        ? projectIdentityKeyForSession(session) : undefined;
      const rollbackOrder = holdProjectOrderForArchive(sessionRowKey(session), targetProjectKey ?? undefined);
      const result = await queueOfflineArchiveForSession(session);
      if (result === 'automation' || result === 'failed') rollbackOrder();
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (result === 'automation') {
        toast.warning(t('ccAgent.sidebar.offlineArchive.automationNeedsOnline'));
        return false;
      }
      if (result === 'failed') {
        toast.error(t('ccAgent.sidebar.archiveFailed'));
        return false;
      }
      if (deviceId && isActiveArchiveRoute(session.id, activeSessionId, { kind: 'device-link', deviceId })) {
        navigate('/cc-agent/new', { state: archiveDraftState(session), flushSync: true });
      }
      toast.info(t('ccAgent.sidebar.offlineArchive.queued'), {
        duration: 5000,
        action: {
          label: t('shortcuts.toast.undo'),
          onClick: () => {
            if (!deviceId || !isDataOwnerGenerationCurrent(owner)) return;
            void undoQueuedOfflineArchive(deviceId, session.id, unarchiveSession)
              .then((handled) => {
                if (handled || !isDataOwnerGenerationCurrent(owner)) return;
                const replayed = remoteProjectsStore.getDeviceSessions(deviceId)
                  .some((row) => row.id === session.id && row.status === 'archived');
                if (replayed) {
                  return unarchiveSession(session.id, { kind: 'device-link', deviceId });
                }
              })
              .catch(() => {
                if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ccAgent.sidebar.unarchiveFailed'));
              });
          },
        },
      });
      return true;
    },
    [archiveBlockedByRunning, navigate, t, unarchiveSession],
  );

  return { runSessionAction, unarchiveSession, archiveBlockedByRunning, queueOfflineArchive };
}
