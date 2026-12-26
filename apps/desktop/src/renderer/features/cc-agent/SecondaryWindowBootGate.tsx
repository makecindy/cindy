import { companionWindowBootRoute } from '../bots/companionChatTarget';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  applySecondaryWindowAssignment,
  getBootDeviceId,
  getBootMessageClientId,
  getBootSessionId,
  getSecondaryWindowAssignment,
  isSecondaryWindowWaitingForAssignment,
  subscribeSecondaryWindowAssignment,
} from '@/lib/secondaryWindow';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { retryDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import {
  isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';
import { resolveLocalDmThreadRoute } from '../bots/botSessionOwners';
import * as sessionService from '@/lib/sessionService';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import {
  clearDesktopRemoteOutboxRuntimeState,
  hydrateDesktopRemoteOutbox,
} from '@/lib/desktopRemoteOutbox';
import { makerChatStore } from '@/lib/makerChatStore';
import { rebaseDraftFromStorage } from '@/state/newMakerDraft';
import {
  makeNewTaskSecondaryWindowRouteState,
  NEW_TASK_SECONDARY_WINDOW_TARGET,
  parseNewTaskSecondaryWindowTarget,
} from './lib/newTaskSecondaryWindow';
import { SessionEntryError, sessionEntryFailure } from './SessionEntryError';
import { createLogger } from '@/lib/logger';

const log = createLogger('SecondaryWindowBootGate');

function notifyPresentationReadyAfterCommit(assignmentId: number): void {
  if (assignmentId <= 0) return;
  const notify = window.electronAPI?.maker?.notifySecondaryWindowPresentationReady;
  if (!notify) return;
  let sent = false;
  const flush = () => {
    if (sent) return;
    sent = true;
    notify(assignmentId);
  };
  const fallbackTimer = window.setTimeout(flush, 50);
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        window.clearTimeout(fallbackTimer);
        flush();
      });
    });
  }
}

interface ReloadedAssignmentRecord {
  assignmentId: number;
  sessionIds: Set<string>;
}

function isRemoteDeviceId(deviceId: string | null | undefined): deviceId is string {
  return typeof deviceId === 'string' && deviceId.length > 0 && deviceId !== 'local';
}

function resolveDirectLocalBootSessionId(assignment: {
  sessionId?: string | null;
  deviceId?: string | null;
}): string | null {
  const sessionId = assignment.sessionId;
  if (!sessionId || isRemoteDeviceId(assignment.deviceId)) return null;
  if (parseNewTaskSecondaryWindowTarget(sessionId)) return null;
  if (companionWindowBootRoute(sessionId)) return null;
  return sessionId;
}

function extractCcAgentRouteSessionId(route: string): string | null {
  const match = /^\/cc-agent\/([^/?#]+)(?:[?#]|$)/.exec(route);
  if (!match?.[1]) return null;
  let segment = match[1];
  try {
    segment = decodeURIComponent(segment);
  } catch {
  }
  if (segment === 'new' || segment === 'boot') return null;
  return segment;
}

function reloadAssignedSessionOnce(
  ref: { current: ReloadedAssignmentRecord | null },
  assignmentId: number,
  sessionId: string,
  opts?: { allowCacheHydrate?: boolean },
): boolean {
  if (assignmentId <= 0 || !sessionId) return false;
  let entry = ref.current;
  if (!entry || entry.assignmentId !== assignmentId) {
    entry = { assignmentId, sessionIds: new Set() };
    ref.current = entry;
  }
  if (entry.sessionIds.has(sessionId)) return false;
  entry.sessionIds.add(sessionId);
  if (opts) {
    makerChatStore.reloadMessages?.(sessionId, opts);
  } else {
    makerChatStore.reloadMessages?.(sessionId);
  }
  return true;
}

export function SecondaryWindowBootGate() {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<ReturnType<typeof sessionEntryFailure> | null>(null);
  const [retry, setRetry] = useState(0);
  const reloadedAssignmentRef = useRef<ReloadedAssignmentRecord | null>(null);
  const hotAssignment = useSyncExternalStore(
    subscribeSecondaryWindowAssignment,
    getSecondaryWindowAssignment,
  );
  const waitingForAssignment = isSecondaryWindowWaitingForAssignment();

  useEffect(() => {
    if (!waitingForAssignment) return;
    const makerApi = window.electronAPI?.maker;
    const unsubscribe = makerApi?.onSecondaryWindowAssign?.((assignment) => {
      makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary?.({ finalizeSessions: false });
      clearDesktopRemoteOutboxRuntimeState();
      void hydrateDesktopRemoteOutbox(getDataOwnerGeneration().dataOwnerId);
      applySecondaryWindowAssignment(assignment);
      retryDeviceLinkDeviceList();
      const directLocalSessionId = resolveDirectLocalBootSessionId(assignment);
      if (directLocalSessionId) {
        reloadAssignedSessionOnce(reloadedAssignmentRef, assignment.assignmentId, directLocalSessionId);
      }
      makerChatStore.syncActiveTurnsFromMain();
    });
    makerApi?.notifySecondaryWindowRendererReady?.();
    return () => {
      unsubscribe?.();
    };
  }, [waitingForAssignment]);

  useEffect(() => {
    if (waitingForAssignment) return;

    const assignmentId = hotAssignment?.assignmentId ?? 0;
    const bootSessionId = getBootSessionId();
    if (!bootSessionId) {
      navigate('/cc-agent', { replace: true });
      notifyPresentationReadyAfterCommit(assignmentId);
      return;
    }
    const newTaskDraftHint = parseNewTaskSecondaryWindowTarget(bootSessionId);
    if (newTaskDraftHint) {
      rebaseDraftFromStorage();
      navigate(NEW_TASK_SECONDARY_WINDOW_TARGET, {
        replace: true,
        state: makeNewTaskSecondaryWindowRouteState(getBootDeviceId(), newTaskDraftHint),
      });
      notifyPresentationReadyAfterCommit(assignmentId);
      return;
    }

    setFailure(null);
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const active = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    const bootDeviceId = getBootDeviceId();
    const messageClientId = getBootMessageClientId();
    const companionRoute = companionWindowBootRoute(bootSessionId);
    void (async () => {
      if (companionRoute) return companionRoute;
      if (!isRemoteDeviceId(bootDeviceId) && messageClientId) {
        const session = await sessionService.get(bootSessionId);
        if (!active() || session.status === 'deleted') return '/cc-agent';
        if (session.source === 'bot') {
          const route = await resolveLocalDmThreadRoute(bootSessionId, active);
          if (route) return route;
        }
        return resolveSessionRoute(bootSessionId, session, { messageClientId });
      }
      if (!bootDeviceId) return resolveSessionRoute(bootSessionId);

      const remoteSession = await confirmSessionOrigin(bootSessionId, bootDeviceId, active);
      return resolveSessionRoute(bootSessionId, remoteSession, { remote: true });
    })()
      .then((target) => {
        if (!active()) return;
        if (hotAssignment && !companionRoute) {
          const isRemoteBoot = isRemoteDeviceId(bootDeviceId);
          if (!isRemoteBoot || !isRemoteDeviceMarkedDisconnected(bootDeviceId)) {
            const reloadOpts = isRemoteBoot ? { allowCacheHydrate: true } : undefined;
            reloadAssignedSessionOnce(reloadedAssignmentRef, assignmentId, bootSessionId, reloadOpts);
            const routeSessionId = extractCcAgentRouteSessionId(target);
            if (routeSessionId && routeSessionId !== bootSessionId) {
              if (!isRemoteBoot) {
                if (reloadAssignedSessionOnce(reloadedAssignmentRef, assignmentId, routeSessionId)) {
                  makerChatStore.syncActiveTurnsFromMain();
                }
              } else if (remoteProjectsStore.getSessionDeviceId(routeSessionId) === bootDeviceId) {
                reloadAssignedSessionOnce(reloadedAssignmentRef, assignmentId, routeSessionId, reloadOpts);
              }
            }
          }
        }
        navigate(target, {
          replace: true,
          ...(!companionRoute && messageClientId
            ? {
                state: {
                  searchJump: {
                    kind: 'conversation-search',
                    sessionId: bootSessionId,
                    messageId: messageClientId,
                    messageIdKind: 'clientId',
                    messageClientId,
                  },
                },
              }
            : {}),
        });
        notifyPresentationReadyAfterCommit(assignmentId);
      })
      .catch((err) => {
        log.warn('failed to resolve boot session route', {
          bootSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!active()) return;
        if (bootDeviceId) setFailure(sessionEntryFailure(err));
        else navigate('/cc-agent', { replace: true });
        notifyPresentationReadyAfterCommit(assignmentId);
      });

    return () => {
      cancelled = true;
    };
  }, [hotAssignment, navigate, retry, waitingForAssignment]);

  if (failure) return <SessionEntryError reason={failure} onRetry={() => setRetry(value => value + 1)} />;

  return <div className="h-full w-full bg-content-area" />;
}
