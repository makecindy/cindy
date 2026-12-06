import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

export interface RightSidebarHostBridge {
  /** Reads whether the attached RightSidebar is currently visually collapsed. */
  isCollapsed: () => boolean;
  /** Reads whether the RightSidebar is currently detached into a separate window. */
  isDetached?: () => boolean;
  /** Optional reactive subscription to collapsed-state changes without destabilizing the bridge ref. */
  subscribeCollapsed?: (listener: () => void) => () => void;
  getVisibleTabId?: (sessionId: string) => string | null;
  subscribeVisibleTab?: (listener: () => void) => () => void;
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

/** Reactively tracks whether the RightSidebar is detached into a separate window. */
export function useRightSidebarDetached(host: RightSidebarHostBridge | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => host?.subscribeCollapsed?.(listener) ?? NOOP_SUBSCRIBE(),
    [host],
  );
  const getSnapshot = useCallback(() => host?.isDetached?.() ?? false, [host]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function useRightSidebarVisibleTabId(host: RightSidebarHostBridge | null, sessionId: string | null) {
  const subscribe = host?.subscribeVisibleTab ?? NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => sessionId ? host?.getVisibleTabId?.(sessionId) : null,
    [host, sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
