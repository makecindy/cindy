import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useMatch } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { useViewedBotSessionId } from '@/features/bots/useViewedBotSessionId';
import { getSessionDeviceId, remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { useCCSessions, useCCSessionsAllStatuses } from '@/hooks/useCCSessions';
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import { useStableCallback } from '@/hooks/useStableCallback';
import type { Session } from '@/lib/ccAgent.types';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { registerActiveViewedSession, useViewedSessionSource } from '@/lib/sessionAttentionStore';
import {
  BOT_GROUP_LANE_SESSION,
  botOwnedSessionNotificationTitle,
  findSessionNotificationSession,
  isReviewSessionNotificationTarget,
  isBackgroundTaskNotificationTarget,
  sendSessionEventNotification,
} from '@/lib/sessionEventNotification';
import { isReviewSessionSource } from '../../../shared/sessionSource';
import {
  findOrcaLeadSessionIdForWorker,
  formatOrcaWorkerNotificationTitle,
  shouldNotifyOrcaWorkerEvent,
} from './lib/orcaLeadWorkerAttention';
import { provisionalDraftTaskId, subscribeProvisionalDraftTask } from './provisionalDraftTask';
import { useOrcaWorkerAttentionWatcher } from './hooks/useOrcaWorkerAttentionWatcher';

function useSessionScope() {
  const allSessionsForAttentionRaw = useCCSessionsAllStatuses();
  const allSessionsForAttention = useMemo(
    () => CINDY_MAKE_ENABLED
      ? allSessionsForAttentionRaw
      : allSessionsForAttentionRaw.filter((session) => !isCindyMakeSource(session.source)),
    [allSessionsForAttentionRaw],
  );
  const remoteProjectSessionsRaw = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    remoteProjectsStore.getMergedRemoteSessions,
  );
  const remoteProjectSessions = useRemoteProjectSessions();
  const match = useMatch('/cc-agent/:sessionId');
  const orcaMatch = useMatch('/cc-agent/orca/:sessionId');
  const filesMatch = useMatch('/cc-agent/files/:sessionId');
  const provisionalDraftId = useSyncExternalStore(subscribeProvisionalDraftTask, provisionalDraftTaskId);
  const routeSessionId = orcaMatch?.params.sessionId ?? match?.params.sessionId;
  const { search } = useLocation();
  const activeSessionId =
    routeSessionId === 'new' && provisionalDraftId ? provisionalDraftId : routeSessionId;
  const filesSessionId = filesMatch?.params.sessionId;
  const viewedBotSessionId = useViewedBotSessionId();
  const viewedSessionId = activeSessionId ?? filesSessionId;
  const activeViewedSessionId = viewedSessionId ?? viewedBotSessionId;
  const rawRouteDeviceId = viewedSessionId ? new URLSearchParams(search).get('device') : null;
  const activeViewedDeviceId = activeViewedSessionId
    ? rawRouteDeviceId === 'local'
      ? undefined
      : rawRouteDeviceId ??
        (viewedSessionId && !allSessionsForAttention.some((session) => session.id === viewedSessionId)
          ? getSessionDeviceId(viewedSessionId) ??
            remoteProjectSessions.find((session) => session.id === viewedSessionId)?.deviceLinkDeviceId
          : undefined)
    : undefined;
  useEffect(() => {
    if (!activeViewedSessionId) return;
    return registerActiveViewedSession(activeViewedSessionId, activeViewedDeviceId);
  }, [activeViewedSessionId, activeViewedDeviceId]);
  const viewedDetailSource = useViewedSessionSource(viewedSessionId);
  const viewedListRow = viewedSessionId ? remoteProjectSessions.find(session => session.id === viewedSessionId)
    ?? allSessionsForAttention.find(session => session.id === viewedSessionId) : undefined;
  const viewedSessionSource = viewedDetailSource !== undefined ? viewedDetailSource
    : viewedListRow ? viewedListRow.source ?? null : viewedSessionId ? undefined : null;
  return useMemo(() => ({
    allSessionsForAttention, remoteProjectSessions, activeSessionId, filesSessionId, viewedSessionId,
    activeViewedSessionId, activeViewedDeviceId, viewedSessionSource,
    allSessionsForNotification: allSessionsForAttentionRaw,
    remoteSessionsForNotification: remoteProjectSessionsRaw,
  }), [
    allSessionsForAttention, remoteProjectSessions, activeSessionId, filesSessionId, viewedSessionId,
    activeViewedSessionId, activeViewedDeviceId, viewedSessionSource, allSessionsForAttentionRaw, remoteProjectSessionsRaw,
  ]);
}

const SessionScopeContext = createContext<ReturnType<typeof useSessionScope> | null>(null);
const SessionStatusContext = createContext<{
  status: ReturnType<typeof useSessionRunningStatus>;
  sessionsRef: { current: Session[] };
} | null>(null);

export function useSidebarSessionScope() {
  const scope = useContext(SessionScopeContext);
  if (!scope) throw new Error('Missing SessionNotificationProvider');
  return scope;
}

export function useSidebarSessionStatus(sessions: Session[]) {
  const value = useContext(SessionStatusContext);
  if (!value) throw new Error('Missing SessionNotificationProvider');
  const { sessionsRef, status } = value;
  useLayoutEffect(() => {
    sessionsRef.current = sessions;
    return () => { sessionsRef.current = []; };
  }, [sessionsRef, sessions]);
  return status;
}

export function SessionNotificationProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const scope = useSessionScope();
  const { allSessionsForNotification, remoteSessionsForNotification } = scope;
  const activeSessions = useCCSessions();
  useOrcaWorkerAttentionWatcher(activeSessions.sessions, scope.activeSessionId);
  const sessionsRef = useRef<Session[]>([]);
  const allSessionsForNotificationRef = useRef(allSessionsForNotification);
  allSessionsForNotificationRef.current = allSessionsForNotification;
  const remoteSessionsForNotificationRef = useRef(remoteSessionsForNotification);
  remoteSessionsForNotificationRef.current = remoteSessionsForNotification;
  const unnamedLabelRef = useRef('');
  unnamedLabelRef.current = t('ccAgent.common.unnamedSession');
  const fireSessionNotification = useStableCallback(
    (sessionId: string, kind: 'done' | 'error' | 'needs-reply', options?: {
      inputHandoff?: true;
      inputHandoffRequestId?: string;
      alertEventId?: string;
    }) => {
      const session = findSessionNotificationSession(sessionId, [
        sessionsRef.current,
        allSessionsForNotificationRef.current,
        remoteSessionsForNotificationRef.current,
      ]);
      if (!CINDY_MAKE_ENABLED && session && isCindyMakeSource(session.source)) return;
      if (session && !isTaskListSession(session)) {
        if (!shouldNotifyOrcaWorkerEvent(kind, session)) return;
        const leadSessionId = findOrcaLeadSessionIdForWorker(sessionId);
        const leadSession = leadSessionId
          ? findSessionNotificationSession(leadSessionId, [
              sessionsRef.current,
              allSessionsForNotificationRef.current,
            ])
          : null;
        const title = formatOrcaWorkerNotificationTitle(
          projectDraftSessionTitle(session.title, unnamedLabelRef.current),
          leadSession ? projectDraftSessionTitle(leadSession.title, unnamedLabelRef.current) : null,
        );
        if (options) sendSessionEventNotification(sessionId, title, kind, options);
        else sendSessionEventNotification(sessionId, title, kind);
        return;
      }
      if (session && isReviewSessionSource(session.source)) return;
      if (session && isBackgroundTaskNotificationTarget(session)) return;
      if (session) {
        if (session.companion?.role === 'group' || session.companion?.role === 'channel') return;
        const title = projectDraftSessionTitle(session.title, unnamedLabelRef.current);
        sendSessionEventNotification(sessionId, title, kind, {
          remoteDevice: !!session.deviceLinkDeviceId,
          remoteDeviceId: session.deviceLinkDeviceId,
          ...options,
        });
        return;
      }
      void (async () => {
        if (await isReviewSessionNotificationTarget(sessionId)) return;
        const botTitle = await botOwnedSessionNotificationTitle(sessionId);
        if (botTitle === BOT_GROUP_LANE_SESSION) return;
        if (options) sendSessionEventNotification(sessionId, botTitle ?? unnamedLabelRef.current, kind, options);
        else sendSessionEventNotification(sessionId, botTitle ?? unnamedLabelRef.current, kind);
      })();
    },
  );
  const handleSessionDone = useStableCallback((sessionId: string) =>
    fireSessionNotification(sessionId, 'done'),
  );
  const handleSessionError = useStableCallback((sessionId: string, alertEventId?: string) =>
    fireSessionNotification(sessionId, 'error', alertEventId ? { alertEventId } : undefined),
  );
  const handleSessionNeedsReply = useStableCallback(
    (sessionId: string, options?: {
      inputHandoff?: true;
      inputHandoffRequestId?: string;
      alertEventId?: string;
    }) => fireSessionNotification(sessionId, 'needs-reply', options),
  );

  const status = useSessionRunningStatus(
    scope.activeViewedSessionId,
    {
      viewedSessionSource: scope.viewedSessionSource,
      viewedSessionDeviceId: scope.activeViewedDeviceId,
      ...(isSecondaryWindow() ? {} : {
        onSessionDone: handleSessionDone,
        onSessionError: handleSessionError,
        onSessionNeedsReply: handleSessionNeedsReply,
      }),
    },
  );
  return (
    <SessionScopeContext.Provider value={scope}>
      <SessionStatusContext.Provider value={{ status, sessionsRef }}>
        {children}
      </SessionStatusContext.Provider>
    </SessionScopeContext.Provider>
  );
}
