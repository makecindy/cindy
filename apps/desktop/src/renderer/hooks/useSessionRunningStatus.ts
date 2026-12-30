import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { makerChatStore } from '@/lib/makerChatStore';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import {
  addSessionAttention,
  clearSessionAttention,
  getSessionAttentionKind,
  hasSessionAttention,
  isManualUnreadHeld,
  registerActiveViewedSession,
  releaseManualUnreadHold,
  useSessionAttentionSnapshot,
} from '@/lib/sessionAttentionStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { isViewedElsewhere } from '@/lib/reminderViewing';
import { noteSessionCompletedAway } from '@/lib/strongReminder';
import {
  clearCompletedSchedulerOwnedRunForNewActivity,
  clearCompletedSilencedRunForNewActivity,
  isSessionTerminalNotificationOwnedByScheduler,
  isSessionDoneSilenced,
} from '@/lib/silencedSessionDoneStore';
import {
  noteSessionTurnStartedForAlerts,
  refreshPendingAlerts,
} from '@/hooks/usePendingAlertAttention';
import {
  ensureAgentIslandActivitySubscribed,
  isSessionCompletionHeldByAgentIsland,
} from '@/state/agentIslandActivity';

const QUEUE_DEBOUNCE_MS = 500;

let pendingReminderOwnerId: string | null = null;
const notifiedPendingRequests = new Map<string, Set<string>>();

const ALERT_EVENT_ID_MAX_LENGTH = 256;

function shortAlertKeyHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function sessionAlertEventId(
  kind: 'error' | 'needs-reply',
  turnStartedAt: number | null | undefined,
  requestKey?: string,
): string | undefined {
  if (typeof turnStartedAt !== 'number' || !Number.isFinite(turnStartedAt) || turnStartedAt <= 0) {
    return undefined;
  }
  const turn = `turn:${Math.floor(turnStartedAt)}`;
  if (kind === 'error') return `${turn}:error`;
  const key = requestKey && requestKey.length > 0 ? requestKey : 'needs-reply';
  const raw = `${turn}:${key}`;
  if (raw.length <= ALERT_EVENT_ID_MAX_LENGTH) return raw;
  const digest = shortAlertKeyHash(key);
  const room = ALERT_EVENT_ID_MAX_LENGTH - turn.length - 1 - 1 - digest.length;
  return `${turn}:${key.slice(0, Math.max(0, room))}#${digest}`;
}

export function isOrdinaryViewedSessionSource(source: string | null | undefined): boolean {
  return source !== undefined && source !== 'plugin-page';
}

interface UseSessionRunningStatusOptions {
  viewedSessionSource?: string | null;
  viewedSessionDeviceId?: string | null;
  registerViewed?: boolean;
  onSessionDone?: (sessionId: string, alertEventId?: string) => void;
  onSessionError?: (sessionId: string, alertEventId?: string) => void;
  onSessionNeedsReply?: (
    sessionId: string,
    options?:
      | { inputHandoff: true; inputHandoffRequestId?: string; alertEventId?: string }
      | { alertEventId: string },
  ) => void;
}

export function useSessionRunningStatus(
  viewedSessionId: string | undefined,
  options?: UseSessionRunningStatusOptions,
) {
  const activeSessionId = options && 'viewedSessionSource' in options &&
    !isOrdinaryViewedSessionSource(options.viewedSessionSource) ? undefined : viewedSessionId;
  const statusMap = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
    makerChatStore.getRunningSnapshot,
  );

  const onSessionDoneRef = useRef(options?.onSessionDone);
  const onSessionErrorRef = useRef(options?.onSessionError);
  const onSessionNeedsReplyRef = useRef(options?.onSessionNeedsReply);
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  useEffect(() => {
    onSessionDoneRef.current = options?.onSessionDone;
    onSessionErrorRef.current = options?.onSessionError;
    onSessionNeedsReplyRef.current = options?.onSessionNeedsReply;
  }, [options?.onSessionDone, options?.onSessionError, options?.onSessionNeedsReply]);
  useEffect(() => {
    ensureAgentIslandActivitySubscribed();
  }, []);

  const prevRunningRef = useRef(new Set<string>());

  const prevPendingRef = useRef(new Set<string>());
  const prevPendingKeysRef = useRef(new Map<string, Set<string>>());
  const prevPendingOwnerRef = useRef(getDataOwnerGeneration().dataOwnerId);

  const liveErrorMarkedRef = useRef(new Set<string>());
  const recoveryAttemptRunningRef = useRef(new Set<string>());
  const errorAlertTurnRef = useRef(new Map<string, number>());

  const pendingDoneTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const notifications = useSessionAttentionSnapshot();

  useEffect(() => {
    const currentRunningSet = deriveRunningSet(statusMap);
    const prevRunning = prevRunningRef.current;

    for (const sessionId of currentRunningSet) {
      if (!prevRunning.has(sessionId)) {
        if (makerChatStore.hasSessionRecoveryPending(sessionId)) {
          recoveryAttemptRunningRef.current.add(sessionId);
        } else {
          recoveryAttemptRunningRef.current.delete(sessionId);
        }
        clearCompletedSilencedRunForNewActivity(sessionId);
        clearCompletedSchedulerOwnedRunForNewActivity(sessionId);
        if (isManualUnreadHeld(sessionId)) {
          releaseManualUnreadHold(sessionId);
          if (getSessionAttentionKind(sessionId) === 'done') {
            clearSessionAttention(sessionId);
          }
        }
        if (getSessionAttentionKind(sessionId) !== 'error') {
          liveErrorMarkedRef.current.delete(sessionId);
        } else if (!makerChatStore.hasSessionTerminalError(sessionId)) {
          liveErrorMarkedRef.current.delete(sessionId);
          clearSessionAttention(sessionId, { intent: 'explicit' });
        }
        noteSessionTurnStartedForAlerts(sessionId);
        const pendingTimer = pendingDoneTimersRef.current.get(sessionId);
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer);
          pendingDoneTimersRef.current.delete(sessionId);
        }
      }
    }

    for (const sessionId of prevRunning) {
      if (!currentRunningSet.has(sessionId)) {
        const recoveryAttempt = recoveryAttemptRunningRef.current.delete(sessionId);
        const info = statusMap.get(sessionId);
        const isSideTaskStop = info?.sideTask ?? makerChatStore.wasLastStopSideTask(sessionId);
        if (isSideTaskStop) continue;
        const hasError = info?.hasError ?? makerChatStore.hasSessionTerminalError(sessionId);
        const isSilencedDone = !hasError && (isSessionDoneSilenced(sessionId)
          || makerChatStore.wasLastStopQuietCompletion(sessionId));
        const notificationOwnedByScheduler =
          isSessionTerminalNotificationOwnedByScheduler(sessionId);
        if (makerChatStore.wasLastStopGroupLane(sessionId)) continue;
        if (hasError) {
          addSessionAttention(sessionId, 'error', undefined, { occurredAtMs: Date.now() });
          liveErrorMarkedRef.current.add(sessionId);
          if (!notificationOwnedByScheduler) {
            const turnAlertId = sessionAlertEventId('error', info?.turnStartedAt);
            const turnClock = turnAlertId
              ? Number(/^turn:(\d+):error$/.exec(turnAlertId)?.[1])
              : undefined;
            const repeatedRecoveryFailure = recoveryAttempt
              && turnClock !== undefined
              && errorAlertTurnRef.current.get(sessionId) === turnClock;
            if (turnClock !== undefined && !repeatedRecoveryFailure) {
              errorAlertTurnRef.current.set(sessionId, turnClock);
            }
            const alertEventId = repeatedRecoveryFailure ? undefined : turnAlertId;
            if (alertEventId) onSessionErrorRef.current?.(sessionId, alertEventId);
            else onSessionErrorRef.current?.(sessionId);
          }
          continue;
        }

        if (isSilencedDone) continue;

        if (makerChatStore.hasSessionRecoveryPending(sessionId)) continue;

        if (
          getSessionAttentionKind(sessionId) === 'error' &&
          !makerChatStore.hasSessionTerminalError(sessionId)
        ) {
          if (liveErrorMarkedRef.current.delete(sessionId)) {
            clearSessionAttention(sessionId, { intent: 'explicit' });
          }
          void refreshPendingAlerts();
        }

        const existing = pendingDoneTimersRef.current.get(sessionId);
        if (existing !== undefined) clearTimeout(existing);
        const wasActiveAtCompletion = sessionId === activeSessionId;
        const wasViewedInForeground = wasActiveAtCompletion && document.hasFocus();
        const completedSession = {
          id: sessionId,
          deviceLinkDeviceId: getStickySessionDeviceId(sessionId),
        };
        const wasViewedElsewhere = isViewedElsewhere(completedSession);
        const timer = setTimeout(() => {
          pendingDoneTimersRef.current.delete(sessionId);
          if (makerChatStore.hasSessionRecoveryPending(sessionId)) return;
          if (
            isSessionCompletionHeldByAgentIsland(
              sessionId,
              makerChatStore.hasPausedQueue(sessionId),
            )
          ) {
            return;
          }
          const runningSnapshot = makerChatStore.getRunningSnapshot();
          const cur = runningSnapshot.get(sessionId);
          const isActive = sessionId === activeSessionIdRef.current;
          const isRunning = cur?.isRunning === true;
          const hasTerminalError = makerChatStore.hasSessionTerminalError(sessionId);
          const stillPending =
            !!cur &&
            (cur.hasPendingAskUser ||
              cur.hasPendingPermission ||
              cur.hasPendingPlanReview ||
              cur.hasPendingPluginSetup ||
              cur.hasPendingInputHandoff === true);
          if (!hasTerminalError && (isSessionDoneSilenced(sessionId)
            || makerChatStore.wasLastStopQuietCompletion(sessionId))) return;
          const ownedNow = isSessionTerminalNotificationOwnedByScheduler(sessionId);
          if (
            !wasActiveAtCompletion &&
            !isActive &&
            !isRunning &&
            !hasTerminalError &&
            !stillPending &&
            getSessionAttentionKind(sessionId) !== 'error' &&
            !ownedNow
          ) {
            const groupReply = makerChatStore.getLastGroupTaskReply(sessionId);
            if (groupReply) addSessionAttention(sessionId, 'done', groupReply);
            else addSessionAttention(sessionId, 'done');
          }
          if (!wasViewedInForeground && !ownedNow && !hasTerminalError && !isRunning) {
            if (wasActiveAtCompletion && !wasViewedElsewhere && !stillPending) {
              noteSessionCompletedAway(completedSession);
            }
            onSessionDoneRef.current?.(sessionId);
          }
        }, QUEUE_DEBOUNCE_MS);
        pendingDoneTimersRef.current.set(sessionId, timer);
      }
    }

    const ownerId = getDataOwnerGeneration().dataOwnerId;
    if (pendingReminderOwnerId !== ownerId) {
      pendingReminderOwnerId = ownerId;
      notifiedPendingRequests.clear();
    }
    if (prevPendingOwnerRef.current !== ownerId) {
      prevPendingOwnerRef.current = ownerId;
      prevPendingRef.current.clear();
      prevPendingKeysRef.current.clear();
    }
    const currentPendingSet = new Set<string>();
    const currentPendingKeys = new Map<string, Set<string>>();
    const previouslyPending = new Set([
      ...prevPendingRef.current,
      ...notifiedPendingRequests.keys(),
    ]);
    for (const [id, info] of statusMap) {
      if (
        info.hasPendingAskUser ||
        info.hasPendingPermission ||
        info.hasPendingPlanReview ||
        info.hasPendingPluginSetup ||
        info.hasActionableInputHandoff === true
      ) {
        currentPendingSet.add(id);
        const isActive = id === activeSessionId;
        const keys = info.hasActionableInputHandoff
          ? info.pendingRequestKeys
          : info.pendingRequestKeys?.filter((key) => !key.startsWith('handoff:'));
        const newKeys = keys?.filter((key) =>
          !notifiedPendingRequests.get(id)?.has(key)
          && !prevPendingKeysRef.current.get(id)?.has(key));
        const wasAlreadyPending = keys?.length
          ? newKeys?.length === 0
          : prevPendingRef.current.has(id);
        if (keys?.length) currentPendingKeys.set(id, new Set(keys));
        if (!isActive && !wasAlreadyPending) {
          addSessionAttention(id, 'awaiting');
        }
        if (!wasAlreadyPending) {
          const handoffOnly = newKeys?.length
            ? newKeys.every((key) => key.startsWith('handoff:'))
            : info.hasActionableInputHandoff === true
              && !info.hasPendingAskUser
              && !info.hasPendingPermission
              && !info.hasPendingPlanReview
              && !info.hasPendingPluginSetup;
          const alertEventId = sessionAlertEventId(
            'needs-reply',
            info.turnStartedAt,
            (newKeys ?? keys)?.join(','),
          );
          if (handoffOnly) {
            const handoffKey = (newKeys ?? keys)?.find((key) => key.startsWith('handoff:'));
            const requestId = handoffKey?.slice('handoff:'.length, handoffKey.lastIndexOf(':'));
            onSessionNeedsReplyRef.current?.(id, {
              inputHandoff: true,
              ...(requestId ? { inputHandoffRequestId: requestId } : {}),
              ...(alertEventId ? { alertEventId } : {}),
            });
          } else if (alertEventId) {
            onSessionNeedsReplyRef.current?.(id, { alertEventId });
          } else {
            onSessionNeedsReplyRef.current?.(id);
          }
        }
        if (keys?.length && onSessionNeedsReplyRef.current) {
          const seen = notifiedPendingRequests.get(id) ?? new Set<string>();
          for (const key of keys) seen.add(key);
          notifiedPendingRequests.set(id, seen);
        }
      }
    }

    for (const [id, seen] of notifiedPendingRequests) {
      const current = currentPendingKeys.get(id);
      const stillPending = statusMap.get(id)?.pendingRequestKeys;
      for (const key of seen) {
        if (!current?.has(key) && !stillPending?.includes(key)) seen.delete(key);
      }
      if (seen.size === 0) notifiedPendingRequests.delete(id);
    }

    for (const sessionId of previouslyPending) {
      if (
        !currentPendingSet.has(sessionId) &&
        hasSessionAttention(sessionId) &&
        getSessionAttentionKind(sessionId) === 'awaiting'
      ) {
        clearSessionAttention(sessionId);
      }
    }

    prevRunningRef.current = new Set(currentRunningSet);
    prevPendingRef.current = currentPendingSet;
    prevPendingKeysRef.current = currentPendingKeys;
  }, [statusMap, activeSessionId]);

  useEffect(() => {
    const timers = pendingDoneTimersRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  const registerViewed = options?.registerViewed !== false;
  const viewedSessionDeviceId = options?.viewedSessionDeviceId ?? undefined;

  useEffect(() => {
    if (!activeSessionId || !registerViewed) return;
    if (viewedSessionDeviceId) clearSessionAttention(activeSessionId, { deviceId: viewedSessionDeviceId });
    else clearSessionAttention(activeSessionId);
    const pendingTimer = pendingDoneTimersRef.current.get(activeSessionId);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingDoneTimersRef.current.delete(activeSessionId);
    }
    return registerActiveViewedSession(activeSessionId, viewedSessionDeviceId);
  }, [activeSessionId, registerViewed, viewedSessionDeviceId]);

  const clearNotification = useCallback((sessionId: string, deviceId?: string | null) => {
    if (deviceId) clearSessionAttention(sessionId, { deviceId });
    else clearSessionAttention(sessionId);
  }, []);

  const runningSessionIds = useMemo(() => deriveRunningSet(statusMap), [statusMap]);

  return {
    runningSessionIds,
    notifications,
    clearNotification,
  } as const;
}

function deriveRunningSet(statusMap: ReadonlyMap<string, SessionStatusInfo>): ReadonlySet<string> {
  const set = new Set<string>();
  for (const [id, info] of statusMap) {
    if (info.isRunning) set.add(id);
  }
  return set;
}
