import { createContext, useContext, type ReactNode } from 'react';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { useSplitPaneFocus } from './splitPaneFocus';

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

export function useOwnsWindowSurface(): boolean {
  const navigationMode = useSessionNavigationMode();
  const paneFocused = useSplitPaneFocus();
  return navigationMode === 'route-owner' && paneFocused && !isSidebarWindow();
}

export function useSidebarTargetSessionId(contentSessionId?: string): string | undefined {
  const sidebarTargetSessionId = useContext(SidebarTargetSessionIdContext);
  if (!contentSessionId) return undefined;
  return sidebarTargetSessionId ?? contentSessionId;
}

export function useSidebarPanelReachable(contentSessionId?: string): boolean {
  const panelHostSessionId = useContext(SidebarPanelHostSessionIdContext);
  if (!contentSessionId) return false;
  return panelHostSessionId === contentSessionId;
}
