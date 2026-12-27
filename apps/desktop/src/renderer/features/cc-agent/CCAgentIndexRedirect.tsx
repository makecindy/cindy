import { useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';

import { useCCSessions } from '@/hooks/useCCSessions';
import {
  getSessionDeviceId,
  remoteProjectsStore,
  useRemoteBootstrapLoadingDeviceIds,
  useRemoteInitialDiscoverySettled,
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import { isOrcaLeadSession, isOrcaWorkerSession } from '@/lib/orcaSessionIdentity';
import { orcaWorkflowsFor } from '@/lib/makerTransport';
import { markAutomaticSessionRouteRestore } from '@/state/pendingProjectFocus';
import { loadLastChatView } from './lib/lastViewStore';
import { makeEntryNewMakerRouteState } from './lib/newMakerRouteState';
import { mergeSessionSources } from './lib/mergeSessionSources';
import { useCanRedirectAfterDelete, useSessionRemovalOriginKey } from './lib/sessionRemovalNavigation';

export function CCAgentIndexRedirect() {
  const { t } = useTranslation();
  const { sessions: localSessions, isLoading } = useCCSessions();
  const remoteSessions = useRemoteProjectSessions();
  const remoteLoadingDeviceIds = useRemoteBootstrapLoadingDeviceIds();
  const remoteInitialDiscoverySettled = useRemoteInitialDiscoverySettled();
  const allSessions = useMemo(
    () => mergeSessionSources(localSessions, remoteSessions),
    [localSessions, remoteSessions],
  );
  const sessions = useMemo(
    () =>
      allSessions.filter(
        (session) =>
          session.orcaRemoteLead == null &&
          session.status !== 'archived' &&
          session.status !== 'deleted' &&
          session.source !== 'bot' &&
          session.source !== 'side-chat' &&
          (CINDY_MAKE_ENABLED || !isCindyMakeSource(session.source)),
      ),
    [allSessions],
  );
  const navigate = useNavigate();
  const sessionRemovalOriginKey = useSessionRemovalOriginKey();
  const canRedirectAfterDelete = useCanRedirectAfterDelete();
  const hasRedirected = useRef(false);

  useEffect(() => {
    if (isLoading || hasRedirected.current) return;

    let cancelled = false;
    const redirect = (route: string, genericNew = false) => {
      if (cancelled || hasRedirected.current) return;
      if (sessionRemovalOriginKey && !canRedirectAfterDelete()) return;
      hasRedirected.current = true;
      markAutomaticSessionRouteRestore(route);
      const state = genericNew ? makeEntryNewMakerRouteState() : undefined;
      navigate(route, {
        replace: true,
        state: sessionRemovalOriginKey ? { ...state, sessionRemovalOriginKey } : state,
      });
    };
    void (async () => {
      const last = loadLastChatView();
      const sessionIdSet = new Set(sessions.map((s) => s.id));
      const routeForSession = async (
        session: (typeof sessions)[number],
      ): Promise<string | null> => {
        if (isOrcaLeadSession(session)) return `/cc-agent/${session.id}`;
        if (!isOrcaWorkerSession(session)) return `/cc-agent/${session.id}`;
        const workflow = await orcaWorkflowsFor(session.id)
          .getByWorkerSession(session.id)
          .catch(() => null);
        if (!workflow) return null;
        if (!sessionIdSet.has(workflow.leadSessionId)) return null;
        return `/cc-agent/${workflow.leadSessionId}?worker=${session.id}`;
      };

      if (last?.kind === 'new') {
        redirect('/cc-agent/new', true);
        return;
      }

      if (last?.kind === 'session') {
        const lastSession = sessions.find((s) => s.id === last.sessionId);
        if (!lastSession && !allSessions.some((s) => s.id === last.sessionId)) {
          await Promise.resolve();
          if (cancelled || !remoteProjectsStore.getInitialDiscoverySettled()) return;
          const deviceId = getSessionDeviceId(last.sessionId);
          if (deviceId ? remoteLoadingDeviceIds.has(deviceId) : remoteLoadingDeviceIds.size > 0)
            return;
        }
        const route = lastSession ? await routeForSession(lastSession) : null;
        if (cancelled) return;
        if (route) {
          redirect(route);
          return;
        }
      }

      for (const session of sessions) {
        if (cancelled) return;
        const route = await routeForSession(session);
        if (route) {
          redirect(route);
          return;
        }
      }
      redirect('/cc-agent/new', true);
    })();

    return () => {
      cancelled = true;
    };
  }, [isLoading, sessions, allSessions, remoteLoadingDeviceIds, remoteInitialDiscoverySettled, navigate,
    sessionRemovalOriginKey, canRedirectAfterDelete]);

  return (
    <div className="flex h-full w-full items-center justify-center">
      <p className="text-sm text-sidebar-muted">{t('ccAgent.common.loading')}</p>
    </div>
  );
}
