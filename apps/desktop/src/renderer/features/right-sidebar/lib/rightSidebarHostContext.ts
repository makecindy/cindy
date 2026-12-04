import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

export interface RightSidebarHostBridge {
  /** Reads whether the attached RightSidebar is currently visually collapsed. */
  isCollapsed: () => boolean;
  /** Optional reactive subscription to collapsed-state changes without destabilizing the bridge ref. */
  subscribeCollapsed?: (listener: () => void) => () => void;
  setAvailable: (available: boolean) => void;
  setSessionId: (
    sessionId: string | null,
    opts?: {
      initialCollapsed?: boolean;
      writeInitialCollapsedRecord?: boolean;
      subagentsAvailable?: boolean;
    },
  ) => void;
  setWorkdir: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}

const RightSidebarHostContext = createContext<RightSidebarHostBridge | null>(null);

export const RightSidebarHostProvider = RightSidebarHostContext.Provider;

/** Non-null when rendered inside MainLayout's workspace shell. */
export function useRightSidebarHost(): RightSidebarHostBridge | null {
  return useContext(RightSidebarHostContext);
}

const NOOP_SUBSCRIBE = () => () => {};

/** Reactively tracks whether the attached RightSidebar is collapsed. */
export function useRightSidebarCollapsed(host: RightSidebarHostBridge | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => host?.subscribeCollapsed?.(listener) ?? NOOP_SUBSCRIBE(),
    [host],
  );
  const getSnapshot = useCallback(() => host?.isCollapsed() ?? true, [host]);
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}
