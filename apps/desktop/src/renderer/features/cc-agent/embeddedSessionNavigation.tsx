import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { useNavigate, type NavigateFunction } from 'react-router-dom';

import { focusAnnotationPreviewForHost } from '@/components/chat/messageStreamAnnotationGuard';
import { getSessionRouteOwnerId } from '@/lib/orcaSessionIdentity';
import { getSplitPanes, splitGroupStore } from './splitGroupStore';

export type SessionNavigationMode = 'route-owner' | 'sidebar-embedded' | 'split-pane';

const SessionNavigationModeContext = createContext<SessionNavigationMode>('route-owner');
export type SessionNavigationIntentReporter = (
  targetSessionId: string,
  routeOwnerSessionId?: string,
) => void;
const SessionNavigationIntentContext = createContext<SessionNavigationIntentReporter | null>(null);
const SidebarTargetSessionIdContext = createContext<string | null>(null);
const SidebarPanelHostSessionIdContext = createContext<string | null>(null);

export function SessionNavigationModeProvider({
  mode,
  onSessionNavigate,
  sidebarTargetSessionId,
  sidebarPanelHostSessionId,
  children,
}: {
  mode: SessionNavigationMode;
  onSessionNavigate?: SessionNavigationIntentReporter;
  sidebarTargetSessionId?: string;
  sidebarPanelHostSessionId?: string;
  children: ReactNode;
}) {
  return (
    <SessionNavigationModeContext.Provider value={mode}>
      <SessionNavigationIntentContext.Provider value={onSessionNavigate ?? null}>
        <SidebarTargetSessionIdContext.Provider value={sidebarTargetSessionId ?? null}>
          <SidebarPanelHostSessionIdContext.Provider value={sidebarPanelHostSessionId ?? null}>
            {children}
          </SidebarPanelHostSessionIdContext.Provider>
        </SidebarTargetSessionIdContext.Provider>
      </SessionNavigationIntentContext.Provider>
    </SessionNavigationModeContext.Provider>
  );
}

export function useSessionNavigationMode(): SessionNavigationMode {
  return useContext(SessionNavigationModeContext);
}

export function useSessionNavigationIntent(): SessionNavigationIntentReporter | null {
  return useContext(SessionNavigationIntentContext);
}

export function isInteractiveSessionNavigationMode(mode: SessionNavigationMode): boolean {
  return mode !== 'sidebar-embedded';
}

export function useSidebarTargetSessionId(contentSessionId?: string): string | undefined {
  const sidebarTargetSessionId = useContext(SidebarTargetSessionIdContext);
  if (!contentSessionId) return undefined;
  return sidebarTargetSessionId ?? contentSessionId;
}

function pathnameOf(route: string): string {
  return route.split(/[?#]/, 1)[0];
}

function isSameSessionMessageJump(
  route: unknown,
  currentPath: string,
  options: unknown,
): boolean {
  if (typeof route !== 'string' || pathnameOf(route) !== pathnameOf(currentPath)) return false;
  const state = (options as { state?: unknown } | undefined)?.state;
  return Boolean(
    state &&
    typeof state === 'object' &&
    (state as { searchJump?: unknown }).searchJump,
  );
}

export function useGuardedSessionNavigate(): NavigateFunction {
  const navigate = useNavigate();
  return useCallback(
    ((...args: Parameters<NavigateFunction>) => {
      const route = args[0];
      const options = (args as unknown[])[1];
      const currentPath = window.location.hash
        ? window.location.hash.slice(1).split(/[?#]/, 1)[0]
        : window.location.pathname;
      const currentSessionId = getSessionRouteOwnerId(currentPath);
      const targetSessionId = typeof route === 'string' ? getSessionRouteOwnerId(route) : null;
      const retainedInSplitPane = targetSessionId
        ? getSplitPanes(splitGroupStore.getSnapshot().root).some(
            (pane) => pane.sessionId === targetSessionId,
          )
        : false;
      const sameSessionMessageJump = isSameSessionMessageJump(route, currentPath, options);
      if (
        !sameSessionMessageJump &&
        !retainedInSplitPane &&
        focusAnnotationPreviewForHost(currentSessionId)
      ) return;
      return (navigate as (...args: Parameters<NavigateFunction>) => ReturnType<NavigateFunction>)(...args);
    }) as NavigateFunction,
    [navigate],
  );
}

export function useSidebarPanelReachable(contentSessionId?: string): boolean {
  const panelHostSessionId = useContext(SidebarPanelHostSessionIdContext);
  if (!contentSessionId) return false;
  return panelHostSessionId === contentSessionId;
}
