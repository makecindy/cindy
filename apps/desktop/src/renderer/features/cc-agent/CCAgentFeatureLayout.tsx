import { useCallback, useContext, useEffect, useRef, type RefObject } from 'react';
import { matchPath, Outlet, UNSAFE_DataRouterContext, useLocation, useOutletContext, type BlockerFunction, type Location } from 'react-router-dom';

import { focusAnnotationPreviewForHosts } from '@/components/chat/messageStreamAnnotationGuard';
import { resolveAgentIslandVisibleSessionIdFromPath } from '@/lib/agentIslandVisibleSessionRoute';
import { getSessionRouteOwnerId } from '@/lib/orcaSessionIdentity';
import { companionChatTarget } from '../bots/companionChatTarget';
import {
  BotSettingsNavigationBlocker,
  BotSettingsNavigationGuardContext,
  type BotSettingsNavigationGuard,
} from '../bots/botSettingsNavigationGuard';
import { SplitGroup } from './SplitGroup';
import {
  getSplitPaneReplacement,
  getSplitPanes,
  useSplitGroup,
  type SplitPaneNode,
  type SplitPaneRouteSelection,
} from './splitGroupStore';
import { useRegisterCCAgentSidebar } from './useRegisterCCAgentSidebar';
import { saveLastChatView, saveLastDocView } from './lib/lastViewStore';
import { focusOrcaWorkerPreviewBeforeSelection } from './lib/orcaWorkerAnnotationGuard';
import { resolveOrcaWorkerRouteIntent } from './lib/orcaWorkerRouteIntent';

function splitRouteOwner({ pathname, search }: Pick<Location, 'pathname' | 'search'>) {
  return resolveAgentIslandVisibleSessionIdFromPath(pathname) ?? companionChatTarget(pathname, search);
}

function SessionRouteBlocker({
  hostIds,
  splitPanes,
  routeSelectionRef,
}: {
  hostIds: readonly string[];
  splitPanes: readonly SplitPaneNode[] | null;
  routeSelectionRef: RefObject<SplitPaneRouteSelection>;
}) {
  const settingsGuardRef = useContext(BotSettingsNavigationGuardContext);
  const shouldBlockAnnotation = useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
    if (hostIds.length === 0) return false;
    const nextOwner = splitRouteOwner(nextLocation);
    const selection = routeSelectionRef.current;
    const block = () => {
      if (selection.pending?.routeOwnerSessionId === nextOwner) selection.pending = null;
      return true;
    };
    const sameSessionView =
      currentLocation.pathname === nextLocation.pathname && splitRouteOwner(currentLocation) === nextOwner;
    let leavingHostIds: readonly (string | null)[] = hostIds;
    if (splitPanes && nextOwner) {
      leavingHostIds = [getSplitPaneReplacement(splitPanes, nextOwner, selection)?.key ?? null];
    } else if (!splitPanes && sameSessionView) {
      leavingHostIds = [];
    }
    if (focusAnnotationPreviewForHosts(leavingHostIds)) return block();

    const leadSessionId = getSessionRouteOwnerId(nextLocation.pathname);
    if (!leadSessionId) return false;
    const workerIntent = resolveOrcaWorkerRouteIntent(leadSessionId, nextLocation.search, nextLocation.state);
    if (workerIntent && focusOrcaWorkerPreviewBeforeSelection(leadSessionId, workerIntent.workerSessionId)) {
      return block();
    }
    return false;
  }, [hostIds, routeSelectionRef, splitPanes]);
  return (
    <BotSettingsNavigationBlocker
      getConfirmation={(transition) => settingsGuardRef?.current?.(transition) ?? null}
      shouldBlockAnnotation={shouldBlockAnnotation}
    />
  );
}

export function CCAgentFeatureLayout() {
  const location = useLocation();
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const settingsGuardRef = useRef<BotSettingsNavigationGuard | null>(null);
  const activeSessionId = splitRouteOwner(location);
  const routeSelectionRef = useRef<SplitPaneRouteSelection>({
    previousSessionId: activeSessionId ?? undefined,
    pending: null,
  });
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
    <BotSettingsNavigationGuardContext.Provider value={dataRouter ? settingsGuardRef : null}>
      {dataRouter && (
        <SessionRouteBlocker
          hostIds={previewHostIds}
          splitPanes={split ? panes : null}
          routeSelectionRef={routeSelectionRef}
        />
      )}
      <SplitGroup activeSessionId={activeSessionId ?? undefined} routeSelectionRef={routeSelectionRef}>
        <Outlet context={shellContext} />
      </SplitGroup>
    </BotSettingsNavigationGuardContext.Provider>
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
