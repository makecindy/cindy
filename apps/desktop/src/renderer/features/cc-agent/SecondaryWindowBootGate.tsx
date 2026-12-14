import { companionWindowBootRoute } from '../bots/companionChatTarget';

import { useEffect, useState, useSyncExternalStore } from 'react';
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
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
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

export function SecondaryWindowBootGate() {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<ReturnType<typeof sessionEntryFailure> | null>(null);
  const [retry, setRetry] = useState(0);
  const hotAssignment = useSyncExternalStore(
    subscribeSecondaryWindowAssignment,
    getSecondaryWindowAssignment,
  );
  const waitingForAssignment = isSecondaryWindowWaitingForAssignment();

  useEffect(() => {
    if (!waitingForAssignment) return;
    const makerApi = window.electronAPI?.maker;
    const unsubscribe = makerApi?.onSecondaryWindowAssign?.((assignment) => {
      applySecondaryWindowAssignment(assignment);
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
      if (!bootDeviceId) return resolveSessionRoute(bootSessionId);

      const remoteSession = await confirmSessionOrigin(bootSessionId, bootDeviceId, active);
      return resolveSessionRoute(bootSessionId, remoteSession, { remote: true });
    })()
      .then((target) => {
        if (!active()) return;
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
