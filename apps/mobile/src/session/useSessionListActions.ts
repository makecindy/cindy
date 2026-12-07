import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { isRemoteSessionDeletionUnknown, isSharedTaskPeer } from '@cindy/device-link';
import { extractForkErrorCode } from '@cindy/maker-shared/fork-request';
import { patchSessionWithDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { aiRenameFailureKey, sessionMenuAllowsRename } from './sessionMenu';
import { isHostManagedSession } from './hostManagedSession';
import { forkLatestSessionReply, sessionAllowsListFork } from './sessionListFork';
import { remoteActionErrorI18nKey } from './agentErrorI18n';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { captureMobileRemoteControlScope } from '@/device-link/accessRevoked';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { removeMissingHomeSession } from '@/session/mobileHomeListCache';
import {
  getMobileOfflineInboxIntent,
  isOfflineInboxTransientError,
  queueMobileOfflineInboxComplete,
  queueMobileOfflineInboxSnooze,
  removeMobileOfflineInboxIntent,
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
import { withNewSessionCreationRemoval } from '@/session/newSessionCreation';
import { confirmArchiveWithSchedules, loadActiveBoundScheduleNames } from '@/session/archiveScheduleConfirm';
import { playHaptic, type HapticKind } from '@/platform/haptics';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  clearMobileRemoteAttentionReplay,
  confirmMobileScheduleRunRead,
  enqueueMobileRemoteAttentionReplay,
  isMobileRemoteAttentionReceiptCurrent,
  markMobileScheduleRunsReadOptimistically,
  revertMobileScheduleRunRead,
} from '@/session/remoteReadReplay';
import type {
  SessionRemovalAdvanceHandle,
  SessionRemovalAdvanceOptions,
} from '@/session/sessionRemovalNavigation';

/** Suppress phantom swipe haptics if a retried RPC only settles long after the gesture. */
const SWIPE_HAPTIC_FRESH_MS = 4_000;

/**
 * 首页与设备详情共用的任务行写回 / 滑动 / 选项菜单 / 重命名。
 * 写序契约与原先首页 patchHomeSession 一致:字段级 LatestWriteGuard + 串行队列 +
 * 乐观 patch + 失败按字段回滚。守卫与队列是 app 级单例,跨页共享。
 */
/**
 * animateListChange:列表页传入的过渡入口(listDisclosureTransition 的 run)。归档 / 置顶
 * 这类会让行移走或移位的乐观写入与失败回滚经它落地,行的移动与列表让位带动画;
 * 不传时直接写入。
 */
export function useSessionListActions(options?: {
  animateListChange?: (apply: () => void) => void;
  preferredRpcDeviceId?: string;
  forkNavigation?: { scope: string; open(session: RemoteSession): void };
  /** Whether an active automation is bound to the task (inbox Done then only marks it read). */
  hasActiveAutomation?: (session: RemoteSession) => boolean;
  /** Enables offline queuing for inbox Complete / Snooze actions when the owning computer is offline. */
  inboxMode?: boolean;
  /** Optional live getter when caller declares inbox mode after this hook. */
  isInboxMode?: () => boolean;
  /** Signed-in user ID used to persist queued offline inbox intents per account. */
  userId?: string;
  /** Returns true when the task's owning computer is currently known to be offline. */
  isDeviceOffline?: (deviceId: string) => boolean;
  /** Snapshots dual-pane list order before removing/completing a task and returns a paired commit/cancel handle. */
  prepareSessionRemovalAdvance?: (
    session: RemoteSession,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null;
  /** Called when explicit mark-read settles while unchanged so caller can drop local unread schedule badges without flicker. */
  onMarkedRead?: (sessionId: string, runIds: readonly string[]) => void;
  /** Optional getter for cached unread schedule run IDs so explicit mark-read clears badges at 0ms. */
  getCachedUnreadRunIds?: (sessionId: string) => readonly string[];
}) {
  const animateListChange = options?.animateListChange;
  const hasActiveAutomationRef = useRef(options?.hasActiveAutomation);
  hasActiveAutomationRef.current = options?.hasActiveAutomation;
  const isInboxModeRef = useRef<() => boolean>(() => false);
  isInboxModeRef.current = options?.isInboxMode ?? (() => options?.inboxMode === true);
  const userIdRef = useRef(options?.userId ?? '');
  userIdRef.current = options?.userId ?? '';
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
  const { invoke, status: linkStatus, connectionEpoch, getConnectionState, getConnectionEpoch,
    getPresenceAvailability, getDevicePresenceEpoch } = useDeviceLink();
  const swipeRegistry = useMemo(() => createSwipeRowRegistry(), []);
  const [actionSheetSession, setActionSheetSession] = useState<RemoteSession | null>(null);
  /** Where the options sheet was opened; undefined keeps the list mode's default. */
  const [actionSheetContext, setActionSheetContext] = useState<SessionOptionsContext | undefined>(undefined);
  const [renameSessionTarget, setRenameSessionTarget] = useState<RemoteSession | null>(null);
  const [renameSessionDraft, setRenameSessionDraft] = useState('');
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
  const [snoozeSessionTarget, setSnoozeSessionTarget] = useState<RemoteSession | null>(null);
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
    const cacheUserId = getMobileAuthOwner().accountId;
    const removing = patch.status === 'deleted' || patch.status === 'archived';
    const deletionCurrent = removing ? captureMobileRemoteControlScope(rpcDeviceId) : () => true;
    if (!deletionCurrent()) return false;
    // Snooze and archive timestamps are host-derived; mask, settle and roll them back with status.
    const localPatch = patch.status !== undefined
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
    // 预检只取代旧预检、观察 status；取消时不能作废此前仍在重试的元数据写。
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
    const applyOptimistic = () => {
      if (!write.isLatest()) return;
      rollbackSession = remoteSessionStore.getSessions().find((s) => s.id === session.id) ?? session;
      remoteSessionStore.applySessionPatch(shardId, session.id, localPatch);
      onApplied?.();
      applied = true;
    };
    const releasePending = sessionPendingWrites.track(session.id, fields);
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
        // 只有确认后才取代全部元数据写，并真正移除详情/清理消息。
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
          // patch-meta's missing database row is distinct from a hidden resource
          // or an unconfirmed write. Only the row's own Host can settle its mirror.
          if (removing && rpcDeviceId === (session.canonicalDeviceId || shardId)
              && isMissingRemoteSessionRow(error)) {
            missingTargetError = error;
          }
          throw error;
        })),
        patch.status === 'deleted' ? 1 : undefined,
      )), () => write.isLatest() && deletionCurrent(), error => !!missingTargetError && error === missingTargetError);
      if (patch.snoozedUntil !== undefined && write.isLatest() && updated?.snoozedUntil !== patch.snoozedUntil) {
        throw new Error('UNSUPPORTED_CAPABILITY');
      }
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
      if (!deletionCurrent()) return false;
      const reseed = patch.status !== 'deleted' || !isRemoteSessionDeletionUnknown(err);
      if (!applied) {
        releasePending();
        if (reseed) remoteSessionStore.requestReseed(shardId);
      } else if (write.isLatest()) {
        if (fields.includes('status')) {
          if (missingTargetError && err === missingTargetError) {
            remoteSessionStore.applySessionPatch(shardId, session.id, { status: 'deleted' });
            await removeMissingHomeSession(cacheUserId, shardId, session.id,
              () => write.isLatest() && deletionCurrent());
            return write.isLatest() && deletionCurrent();
          }
          if (!removing && isExplicitRemoteNotFoundError(err)) {
            remoteSessionStore.applySessionPatch(shardId, session.id, { status: 'deleted' });
            remoteSessionStore.requestReseed(shardId);
            return false;
          }
          // 先释放本笔在途登记:upsertDeviceSession 会挡掉 status 在途、已被乐观移出的行。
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
          // 置顶失败回滚同样会让行移位。
          if (fields.includes('pinnedAt') && animateListChange) animateListChange(rollback);
          else rollback();
        }
      } else if (reseed) {
        remoteSessionStore.requestReseed(shardId);
      }
      throw err;
    } finally {
      releasePending();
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
  ): Promise<boolean> | null => {
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) return null;
    const rawHostSession =
      remoteSessionStore.getSessions().find((row) => row.id === session.id) ?? session;
    return new Promise<boolean>((resolve) => {
      const run = () => {
        const promise =
          kind === 'undo-complete'
            ? removeMobileOfflineInboxIntent(userIdRef.current, devices.rpcDeviceId, session.id)
            : kind === 'complete'
              ? queueMobileOfflineInboxComplete(
                  userIdRef.current,
                  devices.rpcDeviceId,
                  session.id,
                  rawHostSession,
                )
              : queueMobileOfflineInboxSnooze(
                  userIdRef.current,
                  devices.rpcDeviceId,
                  session.id,
                  rawHostSession,
                  snoozedUntil ?? null,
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

  // 归档预检提示 active 自动化后续会恢复原任务；沿用乐观归档事务，取消时恢复行。
  const runSwipeAction = useCallback((
    session: RemoteSession,
    action: Exclude<SessionSwipeAction, 'rename' | 'aiRename' | 'fork' | 'snooze' | 'wake'>,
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
    // Inbox Done is one tap: it archives without the automation reminder (quiet runs re-archive).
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
        // Reset freshness after any confirmation dialog so user reading time does not suppress feedback.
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
      Alert.alert(t('devices.list.alert.deleteTitle'), t('devices.list.alert.deleteMessage', { title }), [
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
            void applyOfflineInboxAction(session, 'snooze', until);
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
      discardRenameDraft(session.id);
      setRenameSessionDraft(projectDraftSessionTitle(session.title, t('session.menu.unnamedTitle')));
      setRenameSessionTarget(session);
      return;
    }
    if (action === 'aiRename') {
      void generateTitle(session, false);
      return;
    }
    runSwipeAction(session, action);
  }, [applyOfflineInboxAction, discardRenameDraft, generateTitle, isSessionHostOffline, patchSession, runSwipeAction, t]);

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
      // Android Compose BottomSheet、iOS Expo BottomSheet、系统 Alert 都不能在 Sheet
      // dismiss 过程中再 present,否则会被吞掉或压在后面。归档可能弹自动化确认,同样延后。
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
    discardRenameDraft();
    setRenameSessionTarget(null);
  }, [discardRenameDraft]);

  const confirmRenameSession = useCallback(() => {
    const target = renameSessionTarget;
    const title = renameSessionDraft.trim();
    if (!target || !title) return;
    closeRenameSession();
    if (title === (target.title ?? '')) return;
    if (title === projectDraftSessionTitle(target.title, t('session.menu.unnamedTitle'))) return;
    void patchSession(target, { title }).catch((err: unknown) => {
      Alert.alert(t('devices.list.alert.renameFailed'), humanizeRemoteError(err));
    });
  }, [closeRenameSession, patchSession, renameSessionDraft, renameSessionTarget, t]);

  const toggleSessionPinned = useCallback((session: RemoteSession) => {
    runSwipeAction(session, session.pinnedAt ? 'unpin' : 'pin');
  }, [runSwipeAction]);

  const archiveSession = useCallback((session: RemoteSession) => {
    const { action } = statusToggleAction(session.status);
    runSwipeAction(session, action, { hapticOnSuccess: 'commit' });
  }, [runSwipeAction]);

  const showSessionOptions = useCallback((session: RemoteSession, context?: SessionOptionsContext) => {
    const device = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    const owner = device && !isSharedTaskPeer(device.rpcDeviceId) && captureMobileRemoteControlScope(device.rpcDeviceId);
    // Reopening another menu, revisiting a device or losing the account grant
    // supersedes native callbacks captured when this menu was first shown.
    const current = (): boolean => forkMenuScope.current === current && forkViewRef.current === forkView
      && !!owner && owner() && !getMobileAuthOwner().switching;
    forkMenuScope.current = owner && forkNavigationRef.current ? current : null;
    setActionSheetContext(context);
    setActionSheetSession(session);
  }, [forkView, preferredRpcDeviceId]);

  const snoozeSession = useCallback((session: RemoteSession) => {
    swipeRegistry.closeOpenRow();
    const until = taskSnoozeUntil(session);
    applySessionSheetAction(session, until > Date.now() ? 'wake' : 'snooze');
  }, [applySessionSheetAction, swipeRegistry]);

  const confirmSnooze = useCallback((until: string) => {
    const session = snoozeSessionTarget;
    if (!session) return;
    setSnoozeSessionTarget(null);
    // Present any save error only after the native sheet has finished dismissing.
    pendingSnoozeActionRef.current = () => {
      if (isInboxModeRef.current() && isSessionHostOffline(session)) {
        void applyOfflineInboxAction(session, 'snooze', until);
        return;
      }
      void patchSession(session, { snoozedUntil: until }).then(
        () => {},
        (err: unknown) => {
          if (isInboxModeRef.current() && isOfflineInboxTransientError(err)) {
            if (applyOfflineInboxAction(session, 'snooze', until)) {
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
      ?? { cleared: false, incomingEpoch: remoteSessionStore.getSessionActivityIncomingEpoch?.(session.id) ?? 0, receiptVersion: undefined };
    const { incomingEpoch: incomingEpochAtSwipe, receiptVersion } = optimistic;
    const cachedRunIds = options?.cachedUnreadRunIds ?? [];
    const archived = session.status === 'archived';
    const mayHaveSchedules = sessionMayHaveScheduleRuns(devices.rpcDeviceId, session.id, session.source, archived);
    const superseded = new Error('RECEIPT_SUPERSEDED');
    const isCurrent = () => isMobileAuthOwnerCurrent(owner)
      && (remoteSessionStore.getSessionActivityIncomingEpoch?.(session.id) ?? incomingEpochAtSwipe) === incomingEpochAtSwipe
      && remoteSessionStore.getSessionRunStatus(session.id) === runAtSwipe;
    const isAttentionCurrent = () => isMobileRemoteAttentionReceiptCurrent(session.id, incomingEpochAtSwipe, receiptVersion);
    if (options?.allowOfflineQueue && isSessionHostOffline(session)) {
      enqueueMobileRemoteAttentionReplay(devices.rpcDeviceId, session.id, 'explicit', incomingEpochAtSwipe, receiptVersion);
      if (mayHaveSchedules || cachedRunIds.length > 0) {
        markMobileScheduleRunsReadOptimistically(devices.rpcDeviceId, session.id, cachedRunIds, {
          pendingReplay: true,
          needsIndexScan: cachedRunIds.length === 0 && mayHaveSchedules,
          incomingEpoch: incomingEpochAtSwipe,
        });
      }
      return Promise.resolve(true);
    }
    if (cachedRunIds.length > 0) {
      markMobileScheduleRunsReadOptimistically(devices.rpcDeviceId, session.id, cachedRunIds);
    }
    let scheduleReadFailed = false;
    let scheduleSucceeded = !mayHaveSchedules;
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
                  // Recheck after reconnect/backpressure. A new run invalidates even an identical completion label.
                  if (!isCurrent() || (channel === 'notification:clear-session-attention' && !isAttentionCurrent())) throw superseded;
                },
                onRequestWritten: () => {
                  if (!scheduleReadFailed) onDispatched();
                },
              }
            : {
                preSend: () => {
                  // Recheck after reconnect/backpressure. A new run invalidates even an identical completion label.
                  if (!isCurrent() || (channel === 'notification:clear-session-attention' && !isAttentionCurrent())) throw superseded;
                },
              },
        ),
    });
    const scheduleRead = mayHaveSchedules
      ? markSessionScheduleRunsRead(maker, session.id, devices.rpcDeviceId, isCurrent, {
        archived,
        queueTransientReplay: options?.allowOfflineQueue === true,
      }).then((markedRunIds) => {
        scheduleSucceeded = true;
        return markedRunIds;
      }).catch((err: unknown) => {
        scheduleReadFailed = true;
        if (!isCurrent()) throw superseded;
        throw err;
      }) : Promise.resolve(undefined);
    // Clear attention last: its normal relay echo must not invalidate this gesture's schedule reads.
    // A schedule lookup failure still permits the independent attention write, and remains reportable.
    const attentionRead = scheduleRead.catch(() => undefined)
      .then(() => maker.clearSessionAttention(session.id, 'explicit')).then(() => {
        attentionSucceeded = true;
      }).catch((err: unknown) => {
        // Older Hosts lack this channel; schedule-read has already been attempted.
        // Rethrow superseded so callers (haptics / inbox clear) see a cancelled receipt without alerting.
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
        for (const runId of markedRunIds ?? []) {
          confirmMobileScheduleRunRead(devices.rpcDeviceId, runId);
        }
        if (options?.clearAttentionLocally) {
          if (isCurrent()) {
            const currentActivity = remoteSessionStore.getSessionLiveActivity(session.id);
            if (currentActivity === activityAtSwipe) {
              remoteSessionStore.clearSessionAttentionIfUnchanged?.(session.id, activityAtSwipe);
            }
            // The normal `attention=false` relay echo often deletes liveActivity before the RPC
            // resolves; still clear local schedule unread state as long as no newer run/activity started.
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
          // Keep the optimistic local clear and replay only the parts that actually failed transiently.
          if (isCurrent()) {
            if (!attentionSucceeded) {
              enqueueMobileRemoteAttentionReplay(devices.rpcDeviceId, session.id, 'explicit', incomingEpochAtSwipe, receiptVersion);
            }
            if (!scheduleSucceeded && (scheduleReadFailed || cachedRunIds.length > 0)) {
              markMobileScheduleRunsReadOptimistically(devices.rpcDeviceId, session.id, cachedRunIds, {
                pendingReplay: true,
                needsIndexScan: cachedRunIds.length === 0 && scheduleReadFailed && mayHaveSchedules,
                incomingEpoch: incomingEpochAtSwipe,
              });
            }
          }
          return true;
        }
        if (optimistic.cleared && !attentionSucceeded) {
          remoteSessionStore.revertOptimisticSessionAttention?.(session.id, incomingEpochAtSwipe, receiptVersion);
        }
        if (!scheduleSucceeded) {
          for (const runId of cachedRunIds) {
            revertMobileScheduleRunRead(devices.rpcDeviceId, runId);
          }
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

  // Reading never settles a task: Done on a task that stays open records the handled time on its
  // computer, which stamps its own clock. A host that predates the field reports none; reading
  // still settles its tasks, so nothing is written there.
  const recordInboxHandled = useCallback(async (session: RemoteSession): Promise<boolean> => {
    if (session.inboxHandledAt === undefined) return true;
    const devices = resolveSessionWriteDevices(session.id, session, preferredRpcDeviceId);
    if (!devices) {
      Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.error.sessionDeviceNotFound'));
      return false;
    }
    const inboxHandled = session.lastActivityAt ?? session.userSendAt ?? null;
    try {
      const updated = await withTransientRemoteRetry(() => invoke<RemoteSession>(
        devices.rpcDeviceId,
        'local-db:sessions:patch-meta',
        [session.id, { inboxHandled }],
      ));
      if (typeof updated?.inboxHandledAt !== 'string') {
        Alert.alert(t('devices.list.alert.actionFailed'));
        return false;
      }
      remoteSessionStore.applySessionPatch(devices.shardId, session.id, { inboxHandledAt: updated.inboxHandledAt });
      return true;
    } catch (err) {
      Alert.alert(t('devices.list.alert.actionFailed'), humanizeRemoteError(err));
      return false;
    }
  }, [invoke, preferredRpcDeviceId, t]);

  // Done settles this round without archiving a pinned task or recycling an automation's worktree.
  // Committed rows disappear in place (never bouncing back to 0 like a canceled swipe); only
  // failures or still-waiting rows close back.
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
    // Mark-read alone does not clear `needs-interaction` or `snoozedUntil`, so a pinned /
    // active-automation row in those states stays mounted and must close after settling.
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
    if (session.pinnedAt || hasActiveAutomationRef.current?.(session)) {
      const endPreview = beginInboxPreview();
      void executeMarkSessionRead(session, () => haptic.fireOnce(), { clearAttentionLocally: true })
        .then(async (read) => read && recordInboxHandled(session))
        .then((succeeded) => {
          endPreview(succeeded);
          if (!succeeded || staysInCurrentListOnRead) closeRow?.();
          finishComplete(succeeded);
        });
      return;
    }
    // An Orca Lead's active Worker may sit outside the 200-row home window; check authoritatively
    // before archiving so inbox Done cannot mis-archive a Lead with an active Worker automation.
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
              void executeMarkSessionRead(session, () => haptic.fireOnce(), { clearAttentionLocally: true })
                .then(async (read) => read && recordInboxHandled(session))
                .then((succeeded) => {
                  endPreview(succeeded);
                  if (!succeeded || staysInCurrentListOnRead) closeRow?.();
                  finishComplete(succeeded);
                });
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
