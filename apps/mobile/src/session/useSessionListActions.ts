import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { isRemoteSessionDeletionUnknown, isSharedTaskPeer } from '@cindy/device-link';
import { extractForkErrorCode } from '@cindy/maker-shared/fork-request';
import { patchSessionWithDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import { isDefaultDraftSessionTitle, projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { aiRenameFailureKey, sessionMenuAllowsRename } from './sessionMenu';
import { isHostManagedSession } from './hostManagedSession';
import { forkLatestSessionReply, sessionAllowsListFork } from './sessionListFork';
import { remoteActionErrorI18nKey } from './agentErrorI18n';
import { useDeviceLinkConnectionReader, useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { captureMobileRemoteControlScope } from '@/device-link/accessRevoked';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import {
  cacheConfirmedHomeSessionStatus,
  getHomeDeviceDirectoryScopeKey,
  removeMissingHomeSession,
} from '@/session/mobileHomeListCache';
import { notifyCacheWriteFailure } from '@/session/cacheWriteNotice';
import {
  beginOnlineInboxWrite,
  captureSentReminders,
  getMobileOfflineInboxIntent,
  isInboxActivityConflict,
  isOfflineInboxTransientError,
  hydrateMobileOfflineInboxIntents,
  queueMobileOfflineInboxComplete,
  queueMobileOfflineInboxSnooze,
  removeMobileOfflineInboxIntent,
  warnOfflineInboxSaveFailed,
} from '@/session/offlineInboxIntents';
import { isExplicitRemoteNotFoundError, isMissingRemoteSessionRow, isWorktreeChannelNotAllowedError } from '@/session/newSessionWorktree';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { markSessionScheduleRunsRead } from '@/session/scheduleRunRead';
import { sessionMayHaveScheduleRuns } from '@/session/scheduleIndex';
import type { SessionMetaPatch } from '@/device-link/mobileMakerTransport';
import {
  remoteSessionStore,
  resolveSessionWriteDevices,
  sessionMetaWriteGuard,
  sessionMetaWriteQueue,
  sessionPendingWrites,
} from '@/session/remoteSessionStore';
import type { SessionSwipeControls } from '@/session/SwipeableSessionRow';
import {
  createSwipeRowRegistry,
  pickWriteFields,
  retryPatchWhileLatest,
  statusToggleAction,
  swipeActionPatch,
  writeGuardFields,
  type SessionSwipeAction,
  type SessionOptionsContext,
} from '@/session/swipeRowRegistry';
import type { RemoteSession } from '@/session/types';
import { HomePopupsDismissedContext, useHomePopupState } from '@/session/homePopupState';
import { withNewSessionCreationRemoval } from '@/session/newSessionCreation';
import { confirmArchiveWithSchedules, loadActiveBoundScheduleNames } from '@/session/archiveScheduleConfirm';
import { playHaptic, type HapticKind } from '@/platform/haptics';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  clearMobileRemoteAttentionReplay,
  enqueueMobileRemoteAttentionReplay,
  isMobileRemoteAttentionReceiptCurrent,
  markMobileScheduleRunsReadOptimistically,
} from '@/session/remoteReadReplay';
import type {
  SessionRemovalAdvanceHandle,
  SessionRemovalAdvanceOptions,
} from '@/session/sessionRemovalNavigation';

const SWIPE_HAPTIC_FRESH_MS = 4_000;
const pendingReminders = new Set<{
  owner: ReturnType<typeof getMobileAuthOwner>;
  deviceId: string;
  sessionId: string;
  snoozedAt: string | null;
  snoozedUntil: string | null;
  sentUntil?: string | null;
  outcome?: 'confirmed' | 'denied';
  isLatest: () => boolean;
}>();

const remindersInFlight = (sessionId: string, deviceId: string) => [...pendingReminders].filter(entry =>
  entry.sessionId === sessionId && entry.deviceId === deviceId && isMobileAuthOwnerCurrent(entry.owner));

function getSessionForWrite(sessionId: string, { rpcDeviceId, shardId }: { rpcDeviceId: string; shardId: string }) {
  const target = remoteSessionStore.getDeviceSessions(rpcDeviceId).find(row => row.id === sessionId);
  if (target || shardId === rpcDeviceId) return target;
  return remoteSessionStore.getDeviceSessions(shardId)
    .find(row => row.id === sessionId && row.canonicalDeviceId === rpcDeviceId);
}

export function canMarkSessionUnread(
  session: RemoteSession | null | undefined,
  state: {
    isOffline: boolean;
    liveActivity: ReturnType<typeof remoteSessionStore.getSessionLiveActivity>;
    runStatus?: ReturnType<typeof remoteSessionStore.getSessionRunStatus>;
    hasUnreadScheduleRuns?: boolean;
    hasPendingInteraction?: boolean;
  },
): boolean {
  if (!session || session.status !== 'active' || session.source === 'plugin-page') return false;
  if (isSharedTaskPeer(session.deviceLinkDeviceId) || isSharedTaskPeer(session.canonicalDeviceId)) return false;
  const emptyDraft =
    isDefaultDraftSessionTitle(session.title)
    && (session._count !== undefined
      ? session._count.messages === 0
      : !session.lastTurnEndedAt && !session.userSendAt);
  if (emptyDraft || state.isOffline || state.hasUnreadScheduleRuns || state.hasPendingInteraction) return false;
  if (state.runStatus?.isRunning || state.runStatus?.sideTaskRunning) return false;
  if (
    state.liveActivity
    && (state.liveActivity.attention === true
      || state.liveActivity.phase === 'running'
      || state.liveActivity.phase === 'needs-interaction'
      || state.liveActivity.phase === 'error')
  ) {
    return false;
  }
  if (hasPendingSessionInterruption(session)) return false;
  return true;
}

function isMarkUnreadUnsupportedError(error: unknown): boolean {
  if (isWorktreeChannelNotAllowedError(error)) return true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  return /CHANNEL_NOT_ALLOWED|CHANNEL_UNSUPPORTED|UNSUPPORTED_CHANNEL|No handler registered/i.test(text);
}

export function useSessionListActions(options?: {
  animateListChange?: (apply: () => void) => void;
  preferredRpcDeviceId?: string;
  forkNavigation?: { scope: string; open(session: RemoteSession): void };
  onInboxActivityChanged?: (session: RemoteSession) => void;
  hasActiveAutomation?: (session: RemoteSession) => boolean;
  inboxMode?: boolean;
  isInboxMode?: () => boolean;
  userId?: string;
  isDeviceOffline?: (deviceId: string) => boolean;
  prepareSessionRemovalAdvance?: (
    session: RemoteSession,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null;
  onMarkedRead?: (sessionId: string, runIds: readonly string[]) => void;
  getCachedUnreadRunIds?: (sessionId: string) => readonly string[];
}) {
  const animateListChange = options?.animateListChange;
  const onInboxActivityChangedRef = useRef(options?.onInboxActivityChanged);
  onInboxActivityChangedRef.current = options?.onInboxActivityChanged;
  const hasActiveAutomationRef = useRef(options?.hasActiveAutomation);
  hasActiveAutomationRef.current = options?.hasActiveAutomation;
  const inboxMode = options?.inboxMode === true;
  const isInboxModeRef = useRef<() => boolean>(() => false);
  isInboxModeRef.current = options?.isInboxMode ?? (() => inboxMode);
  const userIdRef = useRef(options?.userId ?? '');
  userIdRef.current = options?.userId ?? '';
  const queueToLoad = options?.userId ? '' : getMobileAuthOwner().accountId;
  useEffect(() => {
    if (queueToLoad) void hydrateMobileOfflineInboxIntents(queueToLoad);
  }, [queueToLoad]);
  const isDeviceOfflineRef = useRef(options?.isDeviceOffline);
  isDeviceOfflineRef.current = options?.isDeviceOffline;
  const prepareSessionRemovalAdvanceRef = useRef(options?.prepareSessionRemovalAdvance);
  prepareSessionRemovalAdvanceRef.current = options?.prepareSessionRemovalAdvance;
  const onMarkedReadRef = useRef(options?.onMarkedRead);
  onMarkedReadRef.current = options?.onMarkedRead;
  const getCachedUnreadRunIdsRef = useRef(options?.getCachedUnreadRunIds);
  getCachedUnreadRunIdsRef.current = options?.getCachedUnreadRunIds;
  const preferredRpcDeviceId = options?.preferredRpcDeviceId;
  const forkView = useMemo(() => ({}), [options?.forkNavigation?.scope, preferredRpcDeviceId]);
  const forkViewRef = useRef<object | null>(forkView);
  useLayoutEffect(() => {
    forkViewRef.current = forkView;
    return () => { forkViewRef.current = null; };
  }, [forkView]);
  const forkNavigationRef = useRef(options?.forkNavigation);
  forkNavigationRef.current = options?.forkNavigation;
  const { t } = useTranslation();
  const { invoke, getConnectionEpoch, getPresenceAvailability, getDevicePresenceEpoch } = useDeviceLinkActions();
  const { status: linkStatus, connectionEpoch } = useDeviceLinkPeerConnection();
  const getConnectionState = useDeviceLinkConnectionReader();
  const swipeRegistry = useMemo(() => createSwipeRowRegistry(), []);
  const [actionSheetSession, setActionSheetSession] = useHomePopupState<RemoteSession | null>(null);
  const [actionSheetContext, setActionSheetContext] = useState<SessionOptionsContext | undefined>(undefined);
  const [renameSessionTarget, setRenameSessionTarget] = useHomePopupState<RemoteSession | null>(null);
  const [renameSessionDraft, setRenameSessionDraft] = useState('');
  const renameSessionGeneration = useRef(0);
  const [generatingFor, setGeneratingFor] = useState<string | null>(null);
  const pendingGeneration = useRef<{ sessionId: string; draftOnly: boolean } | null>(null);
  const unsupportedHosts = useRef(new Map<string, string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingGeneration.current = null;
    };
  }, []);

  const createSwipeHapticReceipt = useCallback((kind: HapticKind | undefined) => {
    let fired = false;
    let startedAt = Date.now();
    return {
      resetFreshness() {
        startedAt = Date.now();
      },
      fireOnce() {
        if (fired || !kind || !mountedRef.current) return;
        if (Date.now() - startedAt > SWIPE_HAPTIC_FRESH_MS) return;
        fired = true;
        playHaptic(kind);
      },
    };
  }, []);

  const discardRenameDraft = useCallback((editingSessionId?: string) => {
    const pending = pendingGeneration.current;
    if (pending && (pending.draftOnly || pending.sessionId === editingSessionId)) {
      pendingGeneration.current = null;
      setGeneratingFor(null);
    }
  }, []);
  const popupsDismissed = useContext(HomePopupsDismissedContext);
  useEffect(() => {
    if (popupsDismissed) {
      renameSessionGeneration.current += 1;
      discardRenameDraft();
    }
  }, [discardRenameDraft, popupsDismissed]);
  const [snoozeSessionTarget, setSnoozeSessionTarget] = useHomePopupState<RemoteSession | null>(null);
  const pendingSnoozeActionRef = useRef<(() => void) | null>(null);
  const pendingSheetActionRef = useRef<(() => void) | null>(null);
  const forkMenuScope = useRef<(() => boolean) | null>(null);

  const patchSession = useCallback(async (
    session: RemoteSession,
    patch: SessionMetaPatch,
    prepare?: (isLatest: () => boolean) => Promise<boolean>,
    onApplied?: () => void,
    onDispatched?: () => void,
  ): Promise<boolean> => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) throw new Error(t('devices.list.error.sessionDeviceNotFound'));
    const { rpcDeviceId, shardId } = devices;
    const cacheOwner = getMobileAuthOwner();
    const cacheUserId = cacheOwner.accountId;
    const cacheScopeKey = cacheOwner.accountKey
      ? getHomeDeviceDirectoryScopeKey(cacheOwner.accountKey)
      : cacheUserId;
    const removing = patch.status === 'deleted' || patch.status === 'archived';
    const deletionCurrent = removing ? captureMobileRemoteControlScope(rpcDeviceId) : () => true;
    if (!deletionCurrent()) return false;
    const localPatch: SessionMetaPatch & { snoozedAt?: string | null; archivedAt?: string | null } = patch.status !== undefined
      ? {
          ...patch,
          snoozedUntil: null,
          snoozedAt: null,
          archivedAt:
            patch.status === 'archived'
              ? (session.status === 'archived' && session.archivedAt
                  ? session.archivedAt
                  : new Date().toISOString())
              : null,
        }
      : patch.snoozedUntil !== undefined
        ? { ...patch, snoozedAt: patch.snoozedUntil === null ? null : new Date().toISOString() }
        : patch;
    const fields = Object.keys(localPatch);
    let write = prepare
      ? sessionMetaWriteGuard.begin(session.id, ['archive-preflight'], ['status'])
      : sessionMetaWriteGuard.begin(session.id, writeGuardFields(localPatch));
    let rollbackSession = session;
    let applied = false;
    let missingTargetError: Error | undefined;
    let finishPreview: (() => void) | undefined;
    const updateList = (apply: () => void): Promise<void> => new Promise((resolve, reject) => {
      const commit = () => {
        try { apply(); resolve(); } catch (err) { reject(err); }
      };
      if (animateListChange) animateListChange(commit);
      else commit();
    });
    const unrecordedChange = sessionPendingWrites.pendingFields(session.id)
      .some(field => field === 'snoozedAt' || field === 'snoozedUntil');
    const [sending] = remindersInFlight(session.id, rpcDeviceId);
    let reminder: Parameters<typeof pendingReminders.add>[0] | undefined;
    const applyOptimistic = () => {
      if (!write.isLatest()) return;
      const current = getSessionForWrite(session.id, devices);
      rollbackSession = current ?? session;
      const [earlier = sending] = remindersInFlight(session.id, rpcDeviceId);
      if (localPatch.snoozedAt !== undefined && (earlier || !unrecordedChange)) {
        const { snoozedAt, snoozedUntil } = earlier ?? rollbackSession;
        reminder = {
          owner: cacheOwner, deviceId: rpcDeviceId, sessionId: session.id,
          snoozedAt: snoozedAt ?? null, snoozedUntil: snoozedUntil ?? null, sentUntil: localPatch.snoozedUntil ?? null, isLatest: write.isLatest,
        };
        pendingReminders.add(reminder);
      }
      remoteSessionStore.applySessionPatch(shardId, session.id, localPatch);
      onApplied?.();
      applied = true;
    };
    const releasePending = sessionPendingWrites.track(session.id, fields);
    const finishInboxWrite = localPatch.snoozedUntil !== undefined
      ? beginOnlineInboxWrite(userIdRef.current || cacheUserId, rpcDeviceId, session.id, localPatch.snoozedUntil)
      : undefined;
    let inboxConfirmed = false;
    const restoreSession = (reseed: boolean) => {
      const shardName = remoteSessionStore.getSessions()
        .find((s) => s.deviceLinkDeviceId === shardId)?.deviceLinkDeviceName
        ?? session.deviceLinkDeviceName
        ?? shardId;
      releasePending();
      const rollback = () => {
        remoteSessionStore.upsertDeviceSession(shardId, shardName, rollbackSession);
        if (reseed) remoteSessionStore.requestReseed(shardId);
      };
      if (animateListChange) animateListChange(rollback);
      else rollback();
    };
    try {
      if (prepare) {
        await updateList(() => {
          if (write.isLatest()) finishPreview = remoteSessionStore.beginSessionListRemovalPreview(session.id);
        });
        if (!write.isLatest()) return false;
        const confirmed = await prepare(write.isLatest);
        if (!write.isLatest()) return false;
        if (!confirmed) {
          releasePending();
          remoteSessionStore.requestReseed(shardId);
          return false;
        }
        write = sessionMetaWriteGuard.begin(session.id, writeGuardFields(localPatch));
      }
      if (patch.status !== undefined || patch.pinnedAt !== undefined || patch.snoozedUntil !== undefined) await updateList(applyOptimistic);
      else applyOptimistic();
      if (!applied) return false;
      const deleteTarget = patch.status === 'deleted'
        ? session.sideChatPromoted ? 'task' : session.source === 'side-chat' ? 'side-chat' : undefined
        : undefined;
      const updated = await withNewSessionCreationRemoval(session.id, rpcDeviceId, patch.status,
        () => sessionMetaWriteQueue.enqueue(session.id, fields, () => retryPatchWhileLatest(
        () => write.isLatest() && deletionCurrent(),
        (assertStillLatest) => patchSessionWithDeleteTarget(patch, deleteTarget, body => invoke<RemoteSession>(
          rpcDeviceId,
          'local-db:sessions:patch-meta',
          [session.id, body],
          onDispatched
            ? { preSend: assertStillLatest, onRequestWritten: onDispatched }
            : { preSend: assertStillLatest },
        ).catch((error: unknown) => {
          if (removing && rpcDeviceId === (session.canonicalDeviceId || shardId)
              && isMissingRemoteSessionRow(error)) {
            missingTargetError = error;
          }
          throw error;
        })),
        patch.status === 'deleted' ? 1 : undefined,
      ).then(confirmed => {
        if (confirmed && (patch.status === 'archived' || patch.status === 'active')) {
          void cacheConfirmedHomeSessionStatus(cacheUserId, shardId, session.id, confirmed,
            () => isMobileAuthOwnerCurrent(cacheOwner) && deletionCurrent(), cacheScopeKey);
        }
        return confirmed;
      })), () => write.isLatest() && deletionCurrent(), error => !!missingTargetError && error === missingTargetError);
      if (patch.snoozedUntil !== undefined && write.isLatest() && updated?.snoozedUntil !== patch.snoozedUntil) {
        throw new Error('UNSUPPORTED_CAPABILITY');
      }
      if (updated ? localPatch.snoozedAt !== undefined : localPatch.snoozedAt) {
        const { snoozedAt = null, snoozedUntil = null } = updated ?? { ...localPatch, snoozedAt: new Date().toISOString() };
        for (const entry of remindersInFlight(session.id, rpcDeviceId)) {
          if (updated || snoozedAt! > (entry.snoozedAt ?? '')) Object.assign(entry, { snoozedAt, snoozedUntil, ...(updated ? { outcome: 'confirmed' as const } : {}) });
        }
      }
      inboxConfirmed = !!updated && deletionCurrent()
        && (patch.snoozedUntil === undefined || updated.snoozedUntil === patch.snoozedUntil);
      if (updated && write.isLatest() && deletionCurrent()) {
        const currentUpdatedAt = remoteSessionStore.getSessions()
          .find((s) => s.id === session.id)?.updatedAt ?? null;
        const settled = pickWriteFields(updated, fields, currentUpdatedAt);
        if (patch.status !== undefined && !Object.prototype.hasOwnProperty.call(updated, 'archivedAt')) {
          settled.archivedAt = null;
        }
        remoteSessionStore.applySessionPatch(
          shardId,
          session.id,
          settled,
        );
        if (sessionPendingWrites.consumeMaskedPush(session.id, fields) && patch.status !== 'deleted') {
          remoteSessionStore.requestReseed(shardId);
        }
      }
    } catch (err) {
      if (reminder && !isOfflineInboxTransientError(err)) reminder.outcome = 'denied';
      if (!deletionCurrent()) return false;
      const reseed = patch.status !== 'deleted' || !isRemoteSessionDeletionUnknown(err);
      if (!applied) {
        releasePending();
        if (reseed) remoteSessionStore.requestReseed(shardId);
      } else if (write.isLatest()) {
        for (const key of ['snoozedAt', 'snoozedUntil'] as const) {
          if (reminder && reminder[key] !== (rollbackSession[key] ?? null)) rollbackSession = { ...rollbackSession, [key]: reminder[key] };
        }
        if (fields.includes('status')) {
          if (missingTargetError && err === missingTargetError) {
            remoteSessionStore.applySessionPatch(shardId, session.id, { status: 'deleted' });
            await removeMissingHomeSession(cacheUserId, shardId, session.id,
              () => write.isLatest() && deletionCurrent(), cacheScopeKey);
            return write.isLatest() && deletionCurrent();
          }
          if (!removing && isExplicitRemoteNotFoundError(err)) {
            remoteSessionStore.applySessionPatch(shardId, session.id, { status: 'deleted' });
            remoteSessionStore.requestReseed(shardId);
            return false;
          }
          restoreSession(reseed);
        } else {
          const rollback = () => {
            const currentUpdatedAt = remoteSessionStore.getSessions()
              .find((s) => s.id === session.id)?.updatedAt ?? null;
            remoteSessionStore.applySessionPatch(
              shardId,
              session.id,
              pickWriteFields(rollbackSession, fields, currentUpdatedAt),
            );
            remoteSessionStore.requestReseed(shardId);
          };
          if (fields.includes('pinnedAt') && animateListChange) animateListChange(rollback);
          else rollback();
        }
      } else if (reseed) {
        remoteSessionStore.requestReseed(shardId);
      }
      throw err;
    } finally {
      releasePending();
      if (reminder) pendingReminders.delete(reminder);
      if (finishInboxWrite) {
        await finishInboxWrite(inboxConfirmed && isMobileAuthOwnerCurrent(cacheOwner)).catch(() => {
          warnOfflineInboxSaveFailed('clear-superseded-intent');
          notifyCacheWriteFailure();
        });
      }
      if (finishPreview) await updateList(finishPreview);
    }
    return write.isLatest() && deletionCurrent();
  }, [animateListChange, invoke, preferredRpcDeviceId, t]);

  const patchSessionWithoutOutcome = useCallback(async (
    session: RemoteSession,
    patch: SessionMetaPatch,
    prepare?: (isLatest: () => boolean) => Promise<boolean>,
    onApplied?: () => void,
    onConfirmed?: () => void,
    onCancelled?: () => void,
  ): Promise<void> => {
    let confirmed = false;
    try {
      confirmed = await patchSession(session, patch, prepare, onApplied);
    } finally {
      if (confirmed) onConfirmed?.();
      else onCancelled?.();
    }
  }, [patchSession]);

  const applyOfflineInboxAction = useCallback((
    session: RemoteSession,
    kind: 'complete' | 'snooze' | 'undo-complete',
    snoozedUntil?: string | null,
    alreadySent?: boolean,
  ): Promise<boolean> | null => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) return null;
    const current = getSessionForWrite(session.id, devices);
    const source = session.canonicalDeviceId || session.deviceLinkDeviceId;
    if (!current && source && source !== devices.rpcDeviceId && kind !== 'undo-complete') return null;
    const rawHostSession = current ?? session;
    const pending = remindersInFlight(session.id, devices.rpcDeviceId).find(entry => entry.isLatest());
    const activityAtComplete =
      kind === 'complete'
        ? remoteSessionStore.getSessionLiveActivity(session.id, devices.rpcDeviceId)
        : null;
    const expectedCompletionToken =
      activityAtComplete?.phase === 'completed' ? activityAtComplete.completionToken : undefined;
    const owner = getMobileAuthOwner();
    const userId = userIdRef.current || owner.accountId;
    const sent = captureSentReminders(userId, devices.rpcDeviceId, session.id);
    return new Promise<boolean>((resolve) => {
      const run = () => {
        if (!isMobileAuthOwnerCurrent(owner)) return resolve(false);
        const baseline = pending ? { ...rawHostSession, snoozedAt: pending.snoozedAt } : rawHostSession;
        const sentValues = pending?.outcome && pending.sentUntil != null
          ? sent.filter((until, i, all) => pending.outcome === 'confirmed' ? until !== pending.sentUntil : until !== pending.sentUntil || all.indexOf(until) !== i)
          : sent;
        const promise =
          kind === 'undo-complete'
            ? removeMobileOfflineInboxIntent(userId, devices.rpcDeviceId, session.id, { keepSent: true })
            : kind === 'complete'
              ? queueMobileOfflineInboxComplete(
                  userId,
                  devices.rpcDeviceId,
                  session.id,
                  baseline,
                  expectedCompletionToken ? { expectedCompletionToken } : undefined,
                  sentValues,
                )
              : queueMobileOfflineInboxSnooze(
                  userId,
                  devices.rpcDeviceId,
                  session.id,
                  baseline,
                  snoozedUntil ?? null,
                  alreadySent,
                  sentValues,
                );
        void promise.then(
          () => resolve(true),
          () => {
            if (kind === 'snooze') {
              Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.menu.inbox.snoozeFailed'));
            } else {
              Alert.alert(t('devices.list.alert.actionFailed'));
            }
            resolve(false);
          },
        );
      };
      if (animateListChange) animateListChange(run);
      else run();
    });
  }, [animateListChange, preferredRpcDeviceId, t]);

  const isSessionHostOffline = useCallback((session: RemoteSession): boolean => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    return Boolean(devices && isDeviceOfflineRef.current?.(devices.rpcDeviceId));
  }, [preferredRpcDeviceId]);

  const runSwipeAction = useCallback((
    session: RemoteSession,
    action: Exclude<SessionSwipeAction, 'rename' | 'aiRename' | 'fork' | 'snooze' | 'wake' | 'markUnread'>,
    options: {
      skipScheduleConfirm?: boolean;
      inboxComplete?: boolean;
      advance?: SessionRemovalAdvanceHandle | null;
      hapticOnSuccess?: HapticKind;
      onApplied?: () => void;
      onSettled?: (succeeded: boolean) => void;
      closeRow?: (() => void) | null;
    } = {},
  ) => {
    const closeRow = options.closeRow === undefined ? swipeRegistry.captureSessionRowClose(session.id) : options.closeRow;
    const haptic = createSwipeHapticReceipt(options.hapticOnSuccess);
    if (action === 'restore') {
      const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
      if (
        devices &&
        getMobileOfflineInboxIntent(devices.rpcDeviceId, session.id)?.kind === 'complete' &&
        isSessionHostOffline(session)
      ) {
        const undone = applyOfflineInboxAction(session, 'undo-complete');
        if (undone) {
          void undone.then((succeeded) => {
            closeRow?.();
            if (succeeded) haptic.fireOnce();
          });
        } else {
          closeRow?.();
        }
        return;
      }
    }
    const advance = options.advance !== undefined
      ? options.advance
      : action === 'archive' || action === 'delete'
        ? prepareSessionRemovalAdvanceRef.current?.(session, {
            preferInboxPending: options.inboxComplete === true,
            includeArchived: action === 'delete' && session.status === 'archived',
          }) ?? null
        : null;
    const settleAndAdvance = (succeeded: boolean) => {
      options.onSettled?.(succeeded);
      if (!succeeded || action === 'restore') closeRow?.();
      if (succeeded) haptic.fireOnce();
      if (succeeded) advance?.commit();
      else advance?.cancel();
    };
    if (action === 'archive' && options.inboxComplete && isSessionHostOffline(session)) {
      const queued = applyOfflineInboxAction(session, 'complete');
      if (queued) {
        void queued.then((succeeded) => {
          settleAndAdvance(succeeded);
        });
      } else {
        settleAndAdvance(false);
      }
      return;
    }
    void patchSession(
      session,
      swipeActionPatch(action),
      action === 'archive' && !options.skipScheduleConfirm ? async (isLatest) => {
        const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
        const names = devices ? await loadActiveBoundScheduleNames({
          deviceId: devices.rpcDeviceId,
          invoke,
          sessionId: session.id,
          source: session.source,
          orcaRole: session.orcaRole,
        }) : [];
        return isLatest() && confirmArchiveWithSchedules(t, names);
      } : undefined,
      () => {
        haptic.resetFreshness();
        options.onApplied?.();
      },
      options.hapticOnSuccess ? () => haptic.fireOnce() : undefined,
    ).then(
      settleAndAdvance,
      (err: unknown) => {
        if (
          action === 'archive' &&
          (options.inboxComplete || isInboxModeRef.current()) &&
          isOfflineInboxTransientError(err)
        ) {
          const queued = applyOfflineInboxAction(session, 'complete');
          if (queued) {
            void queued.then((succeeded) => {
              settleAndAdvance(succeeded);
            });
            return;
          }
        }
        settleAndAdvance(false);
        if (action === 'delete' && isRemoteSessionDeletionUnknown(err)) {
          Alert.alert(t('session.screen.deleteUnconfirmed'));
        } else {
          Alert.alert(t('devices.list.alert.actionFailed'), humanizeRemoteError(err));
        }
      },
    );
  }, [applyOfflineInboxAction, createSwipeHapticReceipt, invoke, isSessionHostOffline, patchSession, preferredRpcDeviceId, swipeRegistry, t]);

  const getTitleHostEpoch = useCallback((deviceId: string) => {
    const relayEpoch = getConnectionEpoch?.(deviceId) ?? connectionEpoch ?? 0;
    const presenceEpoch = getDevicePresenceEpoch?.(deviceId) ?? 0;
    return `${relayEpoch}:${presenceEpoch}`;
  }, [connectionEpoch, getConnectionEpoch, getDevicePresenceEpoch]);

  const canGenerateTitle = useCallback((session: RemoteSession | null) => {
    if (!session || !sessionMenuAllowsRename(session, isHostManagedSession(session))) return false;
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices || isSessionHostOffline(session) || getPresenceAvailability?.(devices.rpcDeviceId) === false) return false;
    const status = getConnectionState?.(devices.rpcDeviceId).status ?? linkStatus;
    return (status === undefined || status === 'online')
      && unsupportedHosts.current.get(devices.rpcDeviceId) !== getTitleHostEpoch(devices.rpcDeviceId);
  }, [getConnectionState, getPresenceAvailability, getTitleHostEpoch, isSessionHostOffline, linkStatus, preferredRpcDeviceId]);

  const generateTitle = useCallback(async (session: RemoteSession, draftOnly: boolean) => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices || !canGenerateTitle(session) || pendingGeneration.current) return;
    const currentScope = captureMobileRemoteControlScope(devices.rpcDeviceId);
    const request = { sessionId: session.id, draftOnly };
    const epoch = getTitleHostEpoch(devices.rpcDeviceId);
    const write = sessionMetaWriteGuard.begin(session.id, [], ['title', 'status']);
    const current = () => pendingGeneration.current === request && currentScope() && write.isLatest();
    pendingGeneration.current = request;
    setGeneratingFor(session.id);
    try {
      const maker = createMobileMakerTransport({ deviceId: devices.rpcDeviceId, invoke, isCurrent: current });
      const { title } = await maker.regenerateSessionTitle(session.id);
      if (!current()) return;
      const next = title?.trim().slice(0, 128);
      if (!next) throw new Error('[TITLE_NO_MATERIAL]');
      if (draftOnly) setRenameSessionDraft(next);
      else if (next !== session.title) await patchSession(session, { title: next });
    } catch (error) {
      if (pendingGeneration.current !== request || !currentScope()) return;
      const failure = aiRenameFailureKey(error);
      if (failure === 'session.menu.aiRenameUnsupported') unsupportedHosts.current.set(devices.rpcDeviceId, epoch);
      Alert.alert(t('devices.list.alert.renameFailed'), t(failure));
    } finally {
      if (pendingGeneration.current === request) {
        pendingGeneration.current = null;
        setGeneratingFor(null);
      }
    }
  }, [canGenerateTitle, getTitleHostEpoch, invoke, patchSession, preferredRpcDeviceId, t]);

  const onlineForFork = (deviceId: string) =>
    (getConnectionState?.(deviceId).status ?? linkStatus) === 'online'
    && !isDeviceOfflineRef.current?.(deviceId) && getPresenceAvailability?.(deviceId) !== false;
  const forkOnlineRef = useRef(onlineForFork);
  forkOnlineRef.current = onlineForFork;

  const prepareFork = useCallback((session: RemoteSession, current: () => boolean) => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices || !current()) return;
    const deviceId = devices.rpcDeviceId;
    const assertCurrent = () => { if (!current()) throw new Error('Fork superseded'); };
    const assertSendable = () => {
      assertCurrent();
      if (!forkOnlineRef.current(deviceId)) throw new Error('[DEVICE_OFFLINE]');
    };
    const maker = createMobileMakerTransport({
      deviceId, invoke: (id, channel, args) => invoke(id, channel, args, { preSend: assertSendable }),
    });
    const run = async (checkOnly: boolean) => {
      if (!current()) return;
      try {
        assertSendable();
        const result = await forkLatestSessionReply(maker, deviceId, session.id, assertCurrent, checkOnly);
        if (!current()) return;
        if (result.state === 'complete') {
          const deviceName = session.deviceLinkDeviceName || deviceId;
          const child = { ...result.session, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceName };
          remoteSessionStore.upsertDeviceSession(deviceId, deviceName, child);
          forkNavigationRef.current?.open(child);
        } else if (result.state === 'pending') {
          Alert.alert(t('session.forkRecovery.pendingTitle'), t('session.menu.forkPending'), [
            { text: t('session.screen.forkCancel'), style: 'cancel' },
            { text: t('session.forkRecovery.check'), onPress: () => run(true) },
          ]);
        } else if (result.state === 'check-list') {
          Alert.alert(t('session.forkRecovery.pendingTitle'), t('session.menu.forkCheckList'));
        }
      } catch (error) {
        if (!current()) return;
        const code = extractForkErrorCode(error);
        const key = code === 'NO_PRIOR_ASSISTANT' || code === 'SOURCE_NEVER_RAN' ? 'session.menu.forkNoReply'
          : code === 'DEVICE_OFFLINE' ? 'session.menu.aiRenameOffline'
          : code === 'FORK_UNSUPPORTED_HISTORY' || code === 'UNSUPPORTED_CAPABILITY' || code === 'CODEX_FORK_STATE_UNAVAILABLE' ? 'session.forkRecovery.unavailableTitle'
          : code === 'FORK_RECEIPT_UNAVAILABLE' ? 'session.menu.forkCheckList'
          : remoteActionErrorI18nKey(String(error));
        Alert.alert(t('session.menu.forkFailed'), key ? t(key) : code === 'FORK_FAILED' ? undefined : humanizeRemoteError(error));
      }
    };
    if (!forkOnlineRef.current(deviceId)) {
      Alert.alert(t('session.menu.forkFailed'), t('session.menu.aiRenameOffline'));
      return;
    }
    let confirmed = false;
    Alert.alert(t('session.menu.fork'), t('session.menu.forkDescription'), [
      { text: t('session.screen.forkCancel'), style: 'cancel' },
      { text: t('session.screen.forkConfirm'), onPress: () => {
        if (confirmed) return;
        confirmed = true;
        return run(false);
      } },
    ]);
  }, [invoke, preferredRpcDeviceId, t]);

  const applySessionSheetAction = useCallback((session: RemoteSession, action: Exclude<SessionSwipeAction, 'fork'>) => {
    if (action === 'delete') {
      const title = projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')).trim()
        || t('devices.list.untitled');
      const message = t('devices.list.alert.deleteMessage', { title });
      const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
      const { orcaRole } = (
        devices
          ? remoteSessionStore.getDeviceSessions(devices.rpcDeviceId).find((row) => row.id === session.id)
          : undefined
      ) ?? session;
      Alert.alert(t('devices.list.alert.deleteTitle'), orcaRole === 'lead' ? `${message}\n\n${t('session.menu.deleteCollabHint')}` : message, [
        { style: 'cancel', text: t('devices.common.cancel') },
        { onPress: () => runSwipeAction(session, 'delete'), style: 'destructive', text: t('devices.common.delete') },
      ]);
      return;
    }
    if (action === 'snooze' || action === 'wake') {
      const write = (until: string | null) => {
        if (isInboxModeRef.current() && isSessionHostOffline(session)) {
          void applyOfflineInboxAction(session, 'snooze', until);
          return;
        }
        void patchSession(session, { snoozedUntil: until }).catch((err: unknown) => {
          if (isInboxModeRef.current() && isOfflineInboxTransientError(err)) {
            void applyOfflineInboxAction(session, 'snooze', until, true);
            return;
          }
          Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.menu.inbox.snoozeFailed'));
        });
      };
      if (action === 'wake') write(null);
      else setSnoozeSessionTarget(session);
      return;
    }
    if (action === 'rename') {
      renameSessionGeneration.current += 1;
      discardRenameDraft(session.id);
      setRenameSessionDraft(projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')));
      setRenameSessionTarget(session);
      return;
    }
    if (action === 'aiRename') {
      void generateTitle(session, false);
      return;
    }
    if (action === 'markUnread') {
      void markSessionUnreadRef.current(session);
      return;
    }
    runSwipeAction(session, action, action === 'pin' || action === 'unpin' ? { hapticOnSuccess: 'selection' } : undefined);
  }, [applyOfflineInboxAction, discardRenameDraft, generateTitle, isSessionHostOffline, patchSession, preferredRpcDeviceId, runSwipeAction, t]);

  const applySessionSheetActionRef = useRef(applySessionSheetAction);
  applySessionSheetActionRef.current = applySessionSheetAction;

  const handleSessionSheetAction = useCallback((action: SessionSwipeAction) => {
    const session = actionSheetSession;
    setActionSheetSession(null);
    if (!session) return;
    if (action === 'fork') {
      const current = forkMenuScope.current;
      if (current && current() && sessionAllowsListFork(session)) {
        pendingSheetActionRef.current = () => prepareFork(session, current);
      }
      return;
    }
    if (action === 'rename' || action === 'delete' || action === 'archive' || action === 'snooze' || action === 'wake' || action === 'aiRename') {
      pendingSheetActionRef.current = () => applySessionSheetAction(session, action);
      return;
    }
    applySessionSheetAction(session, action);
  }, [actionSheetSession, applySessionSheetAction, prepareFork]);

  const handleSessionSheetClosed = useCallback(() => {
    const pending = pendingSheetActionRef.current;
    pendingSheetActionRef.current = null;
    pending?.();
  }, []);

  const closeRenameSession = useCallback(() => {
    renameSessionGeneration.current += 1;
    discardRenameDraft();
    setRenameSessionTarget(null);
  }, [discardRenameDraft]);

  const renameGeneration = renameSessionGeneration.current;
  const confirmRenameSession = useCallback((titleOverride?: string) => {
    if (renameSessionGeneration.current !== renameGeneration) return;
    const target = renameSessionTarget;
    const title = (titleOverride ?? renameSessionDraft).trim();
    if (!target || !title) return;
    closeRenameSession();
    if (title === (target.title ?? '')) return;
    if (title === projectDraftSessionTitle(target.title, t('session.menu.unnamedTitle'))) return;
    void patchSession(target, { title }).catch((err: unknown) => {
      Alert.alert(t('devices.list.alert.renameFailed'), humanizeRemoteError(err));
    });
  }, [closeRenameSession, patchSession, renameGeneration, renameSessionDraft, renameSessionTarget, t]);

  const toggleSessionPinned = useCallback((session: RemoteSession) => {
    runSwipeAction(session, session.pinnedAt ? 'unpin' : 'pin', { hapticOnSuccess: 'selection' });
  }, [runSwipeAction]);

  const recordInboxHandled = useCallback(async (
    session: RemoteSession,
    reopen = false,
    onRequestWritten?: () => void,
  ): Promise<boolean> => {
    if (session.inboxHandledAt === undefined) return true;
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) {
      Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.error.sessionDeviceNotFound'));
      return false;
    }
    const current = captureMobileRemoteControlScope(devices.rpcDeviceId);
    if (!current()) return false;
    const inboxHandled = reopen && session.inboxHandledAt
      ? { reopen: session.inboxHandledAt }
      : session.lastActivityAt ?? session.userSendAt ?? null;
    try {
      const updated = await withTransientRemoteRetry(() => invoke<RemoteSession>(
        devices.rpcDeviceId,
        'local-db:sessions:patch-meta',
        [session.id, { inboxHandled }],
        {
          preSend: () => {
            if (!current()) throw new Error('RECEIPT_SUPERSEDED');
          },
          onRequestWritten,
        },
      ));
      if (!current()) return false;
      if (reopen ? updated?.inboxHandledAt !== null : typeof updated?.inboxHandledAt !== 'string') {
        Alert.alert(t('devices.list.alert.actionFailed'));
        return false;
      }
      remoteSessionStore.applySessionPatch(devices.shardId, session.id, {
        inboxHandledAt: updated.inboxHandledAt,
        ...(updated.lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy: updated.lastTurnInboxPolicy } : {}),
      });
      return true;
    } catch (err) {
      if (!current()) return false;
      if (isInboxActivityConflict(err)) {
        remoteSessionStore.requestReseed(devices.shardId);
        if (!reopen) onInboxActivityChangedRef.current?.(session);
        return false;
      }
      Alert.alert(t('devices.list.alert.actionFailed'), humanizeRemoteError(err));
      return false;
    }
  }, [invoke, preferredRpcDeviceId, t]);

  const archiveSession = useCallback((session: RemoteSession) => {
    if (isInboxModeRef.current() && isHandledCompletedTask(session)) {
      void recordInboxHandled(session, true);
      return;
    }
    const { action } = statusToggleAction(session.status);
    runSwipeAction(session, action, { hapticOnSuccess: 'commit' });
  }, [recordInboxHandled, runSwipeAction]);

  const showSessionOptions = useCallback((session: RemoteSession, context?: SessionOptionsContext) => {
    const device = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    const owner = device && !isSharedTaskPeer(device.rpcDeviceId) && captureMobileRemoteControlScope(device.rpcDeviceId);
    const view = forkViewRef.current;
    const current = (): boolean => forkMenuScope.current === current && view !== null && forkViewRef.current === view
      && !!owner && owner() && !getMobileAuthOwner().switching;
    forkMenuScope.current = owner && forkNavigationRef.current ? current : null;
    setActionSheetContext(context);
    setActionSheetSession(session);
  }, [preferredRpcDeviceId]);

  const snoozeSession = useCallback((session: RemoteSession) => {
    swipeRegistry.closeOpenRow();
    const until = taskSnoozeUntil(session);
    applySessionSheetActionRef.current(session, until > Date.now() ? 'wake' : 'snooze');
  }, [swipeRegistry]);

  const confirmSnooze = useCallback((until: string) => {
    const session = snoozeSessionTarget;
    if (!session) return;
    setSnoozeSessionTarget(null);
    pendingSnoozeActionRef.current = () => {
      if (isInboxModeRef.current() && isSessionHostOffline(session)) {
        void applyOfflineInboxAction(session, 'snooze', until);
        return;
      }
      void patchSession(session, { snoozedUntil: until }).then(
        () => {},
        (err: unknown) => {
          if (isInboxModeRef.current() && isOfflineInboxTransientError(err)) {
            if (applyOfflineInboxAction(session, 'snooze', until, true)) {
              return;
            }
          }
          Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.menu.inbox.snoozeFailed'));
        },
      );
    };
  }, [applyOfflineInboxAction, isSessionHostOffline, snoozeSessionTarget, patchSession, t]);
  const closeSnooze = useCallback(() => setSnoozeSessionTarget(null), []);
  const handleSnoozeClosed = useCallback(() => {
    const pending = pendingSnoozeActionRef.current;
    pendingSnoozeActionRef.current = null;
    pending?.();
  }, []);

  const executeMarkSessionRead = useCallback((
    session: RemoteSession,
    onDispatched?: () => void,
    options?: {
      clearAttentionLocally?: boolean;
      allowOfflineQueue?: boolean;
      onConfirmed?: () => void;
      cachedUnreadRunIds?: readonly string[];
    },
  ): Promise<boolean> => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) {
      Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.error.sessionDeviceNotFound'));
      return Promise.resolve(false);
    }
    const owner = getMobileAuthOwner();
    const activityAtSwipe = remoteSessionStore.getSessionLiveActivity(session.id);
    const runAtSwipe = remoteSessionStore.getSessionRunStatus(session.id);
    const optimistic = remoteSessionStore.acknowledgeSessionAttentionOptimistically?.(session.id, 'explicit')
      ?? { cleared: false, previous: null, incomingEpoch: remoteSessionStore.getSessionActivityIncomingEpoch?.(session.id) ?? 0, receiptVersion: undefined };
    const { incomingEpoch: incomingEpochAtSwipe, receiptVersion } = optimistic;
    const activityForToken = optimistic.previous ?? activityAtSwipe;
    const expectedCompletionToken =
      activityForToken?.phase === 'completed' ? activityForToken.completionToken : undefined;
    const cachedRunIds = options?.cachedUnreadRunIds ?? [];
    const archived = session.status === 'archived';
    const mayHaveSchedules = sessionMayHaveScheduleRuns(devices.rpcDeviceId, session.id, session.source, archived);
    const superseded = new Error('RECEIPT_SUPERSEDED');
    const isCurrent = () => isMobileAuthOwnerCurrent(owner)
      && (remoteSessionStore.getSessionActivityIncomingEpoch?.(session.id) ?? incomingEpochAtSwipe) === incomingEpochAtSwipe
      && remoteSessionStore.getSessionRunStatus(session.id) === runAtSwipe;
    const isAttentionCurrent = () => isMobileRemoteAttentionReceiptCurrent(session.id, incomingEpochAtSwipe, receiptVersion);
    if (options?.allowOfflineQueue && isSessionHostOffline(session)) {
      enqueueMobileRemoteAttentionReplay(
        devices.rpcDeviceId,
        session.id,
        'explicit',
        incomingEpochAtSwipe,
        receiptVersion,
        expectedCompletionToken,
      );
      if (mayHaveSchedules || cachedRunIds.length > 0) {
        markMobileScheduleRunsReadOptimistically(devices.rpcDeviceId, session.id, cachedRunIds, {
          pendingReplay: true,
          needsIndexScan: cachedRunIds.length === 0 && mayHaveSchedules,
          incomingEpoch: incomingEpochAtSwipe,
        });
      }
      return Promise.resolve(true);
    }
    let scheduleReadFailed = false;
    let scheduleIndexLoaded = false;
    let attentionSucceeded = false;
    const maker = createMobileMakerTransport({
      deviceId: devices.rpcDeviceId,
      invoke: (deviceId, channel, args) => channel !== 'notification:clear-session-attention'
        && channel !== 'maker:schedule:mark-run-read'
        ? invoke(deviceId, channel, args)
        : invoke(
          deviceId,
          channel,
          args,
          onDispatched
            ? {
                preSend: () => {
                  if (!isCurrent() || (channel === 'notification:clear-session-attention' && !isAttentionCurrent())) throw superseded;
                },
                onRequestWritten: () => {
                  if (!scheduleReadFailed) onDispatched();
                },
              }
            : {
                preSend: () => {
                  if (!isCurrent() || (channel === 'notification:clear-session-attention' && !isAttentionCurrent())) throw superseded;
                },
              },
        ),
    });
    const scheduleRead = cachedRunIds.length > 0 || mayHaveSchedules
      ? markSessionScheduleRunsRead(maker, session.id, devices.rpcDeviceId, isCurrent, {
        archived,
        knownUnreadRunIds: cachedRunIds.length > 0 ? cachedRunIds : undefined,
        queueTransientReplay: options?.allowOfflineQueue === true,
        onIndex: () => { scheduleIndexLoaded = true; },
      }).catch((err: unknown) => {
        scheduleReadFailed = true;
        if (!isCurrent()) throw superseded;
        throw err;
      }) : Promise.resolve(undefined);
    const attentionRead = scheduleRead.catch(() => undefined)
      .then(() => (
        expectedCompletionToken
          ? maker.clearSessionAttention(session.id, 'explicit', expectedCompletionToken)
          : maker.clearSessionAttention(session.id, 'explicit')
      )).then(() => {
        attentionSucceeded = true;
      }).catch((err: unknown) => {
        if (err === superseded || !isWorktreeChannelNotAllowedError(err)) throw err;
        attentionSucceeded = true;
      });
    return Promise.allSettled([scheduleRead, attentionRead]).then(([schedule, attention]) => {
      if (attention.status === 'rejected') throw attention.reason;
      if (schedule.status === 'rejected') throw schedule.reason;
      return [schedule.value] as const;
    }).then(
      ([markedRunIds]) => {
        if (!isMobileAuthOwnerCurrent(owner)) return false;
        clearMobileRemoteAttentionReplay(devices.rpcDeviceId, session.id, 'explicit', incomingEpochAtSwipe, receiptVersion);
        remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(session.id, incomingEpochAtSwipe, receiptVersion);
        if (options?.clearAttentionLocally) {
          if (isCurrent()) {
            const currentActivity = remoteSessionStore.getSessionLiveActivity(session.id);
            if (currentActivity === activityAtSwipe) {
              remoteSessionStore.clearSessionAttentionIfUnchanged?.(session.id, activityAtSwipe);
            }
            if (markedRunIds?.length) {
              onMarkedReadRef.current?.(session.id, markedRunIds);
            }
          }
        }
        options?.onConfirmed?.();
        return true;
      },
      (err: unknown) => {
        if (!isMobileAuthOwnerCurrent(owner)) return false;
        if (err === superseded) {
          return false;
        }
        if (attentionSucceeded) {
          clearMobileRemoteAttentionReplay(devices.rpcDeviceId, session.id, 'explicit', incomingEpochAtSwipe, receiptVersion);
          remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(session.id, incomingEpochAtSwipe, receiptVersion);
        }
        if (options?.allowOfflineQueue && (isTransientRemoteError(err) || isOfflineInboxTransientError(err))) {
          if (isCurrent()) {
            if (!attentionSucceeded) {
              enqueueMobileRemoteAttentionReplay(
                devices.rpcDeviceId,
                session.id,
                'explicit',
                incomingEpochAtSwipe,
                receiptVersion,
                expectedCompletionToken,
              );
            }
            if (cachedRunIds.length === 0 && scheduleReadFailed && !scheduleIndexLoaded) {
              markMobileScheduleRunsReadOptimistically(devices.rpcDeviceId, session.id, [], {
                pendingReplay: true,
                needsIndexScan: true,
                incomingEpoch: incomingEpochAtSwipe,
              });
            }
          }
          return true;
        }
        if (optimistic.cleared && !attentionSucceeded) {
          remoteSessionStore.revertOptimisticSessionAttention?.(session.id, incomingEpochAtSwipe, receiptVersion);
        }
        Alert.alert(t('devices.list.alert.actionFailed'), humanizeRemoteError(err));
        return false;
      },
    );
  }, [invoke, isSessionHostOffline, preferredRpcDeviceId, t]);

  const markSessionRead = useCallback((session: RemoteSession): Promise<boolean> => {
    const haptic = createSwipeHapticReceipt('read');
    return executeMarkSessionRead(session, () => haptic.fireOnce(), {
      allowOfflineQueue: true,
      onConfirmed: () => haptic.fireOnce(),
      cachedUnreadRunIds: getCachedUnreadRunIdsRef.current?.(session.id),
    });
  }, [createSwipeHapticReceipt, executeMarkSessionRead]);

  const markSessionUnread = useCallback(async (session: RemoteSession): Promise<boolean> => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) {
      Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.error.sessionDeviceNotFound'));
      return false;
    }
    if (isSessionHostOffline(session)) {
      Alert.alert(t('devices.list.alert.actionFailed'), t('session.menu.aiRenameOffline'));
      return false;
    }
    const owner = getMobileAuthOwner();
    const incomingEpochAtAction = remoteSessionStore.getSessionActivityIncomingEpoch?.(session.id) ?? 0;
    const manualUnreadHold =
      remoteSessionStore.holdManualUnreadWhileViewed?.(session.id, devices.rpcDeviceId) ?? null;
    const maker = createMobileMakerTransport({
      deviceId: devices.rpcDeviceId,
      invoke,
    });
    try {
      const result = await maker.markSessionUnread(session.id);
      if (!isMobileAuthOwnerCurrent(owner)) {
        manualUnreadHold?.release();
        return false;
      }
      if (!result?.marked) {
        manualUnreadHold?.release();
        return false;
      }
      const applied = remoteSessionStore.applyManualSessionUnread?.(
        devices.rpcDeviceId,
        session.id,
        result.completionToken,
        incomingEpochAtAction,
      ) ?? true;
      const liveAfter = applied
        ? null
        : remoteSessionStore.getSessionLiveActivity(session.id, devices.rpcDeviceId);
      const keptByLivePush =
        !applied
        && liveAfter?.phase === 'completed'
        && liveAfter.attention === true
        && (!result.completionToken || liveAfter.completionToken === result.completionToken);
      if (applied || keptByLivePush) {
        manualUnreadHold?.bind(result.completionToken);
        createSwipeHapticReceipt('read').fireOnce();
        return true;
      }
      manualUnreadHold?.release();
      return false;
    } catch (err: unknown) {
      manualUnreadHold?.release();
      if (!isMobileAuthOwnerCurrent(owner)) return false;
      Alert.alert(
        t('devices.list.alert.actionFailed'),
        isMarkUnreadUnsupportedError(err) ? t('session.menu.markUnreadUnsupported') : humanizeRemoteError(err),
      );
      return false;
    }
  }, [createSwipeHapticReceipt, invoke, isSessionHostOffline, preferredRpcDeviceId, t]);

  const markSessionUnreadRef = useRef(markSessionUnread);
  markSessionUnreadRef.current = markSessionUnread;

  const completeSession = useCallback((session: RemoteSession) => {
    const closeRow = swipeRegistry.captureSessionRowClose(session.id);
    const advance = prepareSessionRemovalAdvanceRef.current?.(session, { preferInboxPending: true }) ?? null;
    const haptic = createSwipeHapticReceipt('commit');
    const finishComplete = (succeeded: boolean) => {
      if (succeeded) haptic.fireOnce();
      if (succeeded) advance?.commit();
      else advance?.cancel();
    };
    const isWaitingForInteraction =
      remoteSessionStore.getSessionLiveActivity?.(session.id)?.phase === 'needs-interaction';
    const isSnoozed = taskSnoozeUntil(session) > Date.now();
    const staysInCurrentListOnRead = isWaitingForInteraction || isSnoozed;
    const beginInboxPreview = () => {
      if (staysInCurrentListOnRead) {
        return (_succeeded: boolean) => {};
      }
      let releasePreview: (() => void) | null = null;
      let ended = false;
      const start = () => {
        if (ended) return;
        releasePreview = remoteSessionStore.beginInboxCompletePreview?.(session.id) ?? null;
      };
      if (animateListChange) animateListChange(start);
      else start();
      return (succeeded: boolean) => {
        if (ended) return;
        ended = true;
        const release = releasePreview;
        releasePreview = null;
        if (!release) return;
        if (!succeeded && animateListChange) animateListChange(release);
        else release();
      };
    };
    if (isSessionHostOffline(session)) {
      const queued = applyOfflineInboxAction(session, 'complete');
      if (queued) {
        void queued.then((succeeded) => {
          if (!succeeded) closeRow?.();
          finishComplete(succeeded);
        });
      } else {
        closeRow?.();
        finishComplete(false);
      }
      return;
    }
    const swipeEpoch = remoteSessionStore.getSessionActivityIncomingEpoch(session.id);
    const completeInPlace = async (endPreview: (succeeded: boolean) => void) => {
      const stillSameTurn = () => remoteSessionStore.getSessionActivityIncomingEpoch(session.id) === swipeEpoch;
      let succeeded = false;
      try {
        if (!stillSameTurn()) return;
        if (session.inboxHandledAt !== undefined) {
          if (!await recordInboxHandled(session, false, haptic.fireOnce) || !stillSameTurn()) return;
          const latest = remoteSessionStore.getSessions().find(row => row.id === session.id);
          if (!latest || latest.status !== 'active'
            || (latest.lastActivityAt ?? latest.userSendAt) !== (session.lastActivityAt ?? session.userSendAt)) return;
        }
        succeeded = await executeMarkSessionRead(session, haptic.fireOnce, { clearAttentionLocally: true })
          && stillSameTurn();
      } finally {
        endPreview(succeeded);
        if (!succeeded || staysInCurrentListOnRead) closeRow?.();
        finishComplete(succeeded);
      }
    };
    if (session.imInboxBound || session.pinnedAt || hasActiveAutomationRef.current?.(session)) {
      void completeInPlace(beginInboxPreview());
      return;
    }
    if (session.orcaRole === 'lead') {
      const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
      if (devices) {
        const endPreview = beginInboxPreview();
        void loadActiveBoundScheduleNames({
          deviceId: devices.rpcDeviceId,
          invoke,
          sessionId: session.id,
          source: session.source,
          orcaRole: session.orcaRole,
        })
          .then((names) => {
            if (names.length > 0) {
              void completeInPlace(endPreview);
              return;
            }
            runSwipeAction(session, 'archive', {
              skipScheduleConfirm: true,
              inboxComplete: true,
              advance,
              hapticOnSuccess: 'commit',
              closeRow: closeRow ?? null,
              onApplied: () => endPreview(true),
              onSettled: (succeeded) => endPreview(succeeded),
            });
          })
          .catch(() => {
            runSwipeAction(session, 'archive', {
              skipScheduleConfirm: true,
              inboxComplete: true,
              advance,
              hapticOnSuccess: 'commit',
              closeRow: closeRow ?? null,
              onApplied: () => endPreview(true),
              onSettled: (succeeded) => endPreview(succeeded),
            });
          });
        return;
      }
    }
    runSwipeAction(session, 'archive', {
      skipScheduleConfirm: true,
      inboxComplete: true,
      advance,
      hapticOnSuccess: 'commit',
    });
  }, [animateListChange, applyOfflineInboxAction, createSwipeHapticReceipt, executeMarkSessionRead, isSessionHostOffline, invoke, preferredRpcDeviceId, recordInboxHandled, runSwipeAction, swipeRegistry]);

  const sessionSwipeControls = useMemo<SessionSwipeControls>(() => ({
    onSnooze: snoozeSession,
    onMarkRead: markSessionRead,
    onArchive: archiveSession,
    onComplete: completeSession,
    onShowOptions: showSessionOptions,
    onTogglePin: toggleSessionPinned,
    registry: swipeRegistry,
  }), [archiveSession, completeSession, markSessionRead, showSessionOptions, snoozeSession, swipeRegistry, toggleSessionPinned]);

  return {
    snoozeSessionTarget, confirmSnooze, closeSnooze, handleSnoozeClosed,
    patchSession: patchSessionWithoutOutcome,
    actionSheetSession,
    actionSheetContext,
    archiveSession,
    closeRenameSession,
    confirmRenameSession,
    handleSessionSheetAction,
    handleSessionSheetClosed,
    renameSessionDraft,
    renameSessionTarget,
    allowMenuAiRename: canGenerateTitle(actionSheetSession) && generatingFor === null,
    allowMenuFork: !!actionSheetSession && sessionAllowsListFork(actionSheetSession) && !!forkMenuScope.current?.()
      && onlineForFork(resolveSessionWriteDevices(actionSheetSession.id, actionSheetSession, preferredRpcDeviceId)?.rpcDeviceId ?? ''),
    allowMenuMarkUnread: canMarkSessionUnread(actionSheetSession, {
      isOffline: actionSheetSession ? isSessionHostOffline(actionSheetSession) : true,
      liveActivity: actionSheetSession
        ? remoteSessionStore.getSessionLiveActivity(
            actionSheetSession.id,
            actionSheetSession.deviceLinkDeviceId ?? actionSheetSession.canonicalDeviceId,
          )
        : null,
      runStatus: actionSheetSession ? remoteSessionStore.getSessionRunStatus(actionSheetSession.id) : undefined,
      hasUnreadScheduleRuns: actionSheetSession
        ? (getCachedUnreadRunIdsRef.current?.(actionSheetSession.id)?.length ?? 0) > 0
        : false,
      hasPendingInteraction: actionSheetSession
        ? remoteSessionStore.getPendingInteractions(
            actionSheetSession.id,
            actionSheetSession.deviceLinkDeviceId ?? actionSheetSession.canonicalDeviceId,
          ).length > 0
        : false,
    }),
    markSessionUnread,
    aiRenameBusy: generatingFor !== null && generatingFor === renameSessionTarget?.id,
    generateAiRename: renameSessionTarget && (generatingFor === renameSessionTarget.id
      || (generatingFor === null && canGenerateTitle(renameSessionTarget)))
      ? () => { void generateTitle(renameSessionTarget, true); } : undefined,
    sessionSwipeControls,
    setActionSheetSession,
    setRenameSessionDraft,
    showSessionOptions,
    swipeRegistry,
    toggleSessionPinned,
  };
}
