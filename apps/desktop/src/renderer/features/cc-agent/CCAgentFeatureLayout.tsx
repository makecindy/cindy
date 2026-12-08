import { useEffect } from 'react';
import { Outlet, useLocation, matchPath, useOutletContext } from 'react-router-dom';

import { resolveAgentIslandVisibleSessionIdFromPath } from '@/lib/agentIslandVisibleSessionRoute';
import { companionChatTarget } from '../bots/companionChatTarget';
import { SplitGroup } from './SplitGroup';
import { useRegisterCCAgentSidebar } from './useRegisterCCAgentSidebar';
import { saveLastChatView, saveLastDocView } from './lib/lastViewStore';

export function CCAgentFeatureLayout() {
  const location = useLocation();
  useRegisterCCAgentSidebar();

  useTrackLastView();

  const shellContext = useOutletContext<{
    sidebarWidth?: number;
    rightSidebarCollapsed?: boolean;
    onToggleRightSidebar?: () => void;
    rightSidebarSide?: 'left' | 'right';
    setRightSidebarAvailable?: (available: boolean) => void;
    setRightSidebarSessionId?: (sessionId: string | null) => void;
    setRightSidebarWorkdir?: (
      workdir: string,
      remoteHostId?: string | null,
      deviceLinkDeviceId?: string | null,
    ) => void;
  } | null>();
  return (
    <SplitGroup
      activeSessionId={resolveAgentIslandVisibleSessionIdFromPath(location.pathname) ?? companionChatTarget(location.pathname, location.search) ?? undefined}
    >
      <Outlet context={shellContext} />
    </SplitGroup>
  );
}

function useTrackLastView(): void {
  const location = useLocation();

  useEffect(() => {
    const path = location.pathname;

    if (matchPath('/cc-agent/new', path)) {
      saveLastChatView({ kind: 'new' });
      return;
    }

    const filesMatch = matchPath('/cc-agent/files/:sessionId', path);
    if (filesMatch?.params.sessionId) {
      saveLastDocView({ sessionId: filesMatch.params.sessionId });
      return;
    }

    const orcaMatch = matchPath('/cc-agent/orca/:sessionId', path);
    if (orcaMatch?.params.sessionId) {
      saveLastChatView({ kind: 'session', sessionId: orcaMatch.params.sessionId });
      return;
    }

    const sessionMatch = matchPath('/cc-agent/:sessionId', path);
    const sid = sessionMatch?.params.sessionId;
    if (sid && sid !== 'new' && sid !== 'scheduled' && sid !== 'files' && sid !== 'boot') {
      saveLastChatView({ kind: 'session', sessionId: sid });
    }
  }, [location.pathname]);
}
