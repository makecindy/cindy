import { useContext, useEffect } from 'react';
import { matchPath, Outlet, UNSAFE_DataRouterContext, useBlocker, useLocation, useOutletContext, type Location } from 'react-router-dom';

import { focusAnnotationPreviewForHosts } from '@/components/chat/messageStreamAnnotationGuard';
import { resolveAgentIslandVisibleSessionIdFromPath } from '@/lib/agentIslandVisibleSessionRoute';
import { getSessionRouteOwnerId } from '@/lib/orcaSessionIdentity';
import { companionChatTarget } from '../bots/companionChatTarget';
import { SplitGroup } from './SplitGroup';
import { getSplitPanes, useSplitGroup } from './splitGroupStore';
import { useRegisterCCAgentSidebar } from './useRegisterCCAgentSidebar';
import { saveLastChatView, saveLastDocView } from './lib/lastViewStore';
import { focusOrcaWorkerPreviewBeforeSelection } from './lib/orcaWorkerAnnotationGuard';
import { resolveOrcaWorkerRouteIntent } from './lib/orcaWorkerRouteIntent';

function splitRouteOwner({ pathname, search }: Pick<Location, 'pathname' | 'search'>) {
  return resolveAgentIslandVisibleSessionIdFromPath(pathname) ?? companionChatTarget(pathname, search);
}

function RouteAnnotationBlocker({
  hostIds,
  split,
}: {
  hostIds: readonly string[];
  split: boolean;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const nextOwner = splitRouteOwner(nextLocation);
    const retainsLayout = split
      ? nextOwner !== null
      : currentLocation.pathname === nextLocation.pathname && splitRouteOwner(currentLocation) === nextOwner;
    if (!retainsLayout && focusAnnotationPreviewForHosts(hostIds)) return true;

    const leadSessionId = getSessionRouteOwnerId(nextLocation.pathname);
    if (!leadSessionId) return false;
    const workerIntent = resolveOrcaWorkerRouteIntent(leadSessionId, nextLocation.search, nextLocation.state);
    return workerIntent !== null &&
      focusOrcaWorkerPreviewBeforeSelection(leadSessionId, workerIntent.workerSessionId);
  });
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);
  return null;
}

export function CCAgentFeatureLayout() {
  const location = useLocation();
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const activeSessionId = splitRouteOwner(location);
  const panes = getSplitPanes(useSplitGroup().root);
  const split = activeSessionId !== null && panes.length > 1;
  const routeHostId = activeSessionId ??
    matchPath('/cc-agent/files/:sessionId', location.pathname)?.params.sessionId ??
    matchPath('/cc-agent/orca/:sessionId', location.pathname)?.params.sessionId;
  const previewHostIds = split ? panes.map((pane) => pane.key) : routeHostId ? [routeHostId] : [];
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
    <>
      {dataRouter && previewHostIds.length > 0 && <RouteAnnotationBlocker hostIds={previewHostIds} split={split} />}
      <SplitGroup activeSessionId={activeSessionId ?? undefined}>
        <Outlet context={shellContext} />
      </SplitGroup>
    </>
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
