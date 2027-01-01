import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

export interface RightSidebarHostBridge {
  isCollapsed: () => boolean;
  isDetached?: () => boolean;
  subscribeCollapsed?: (listener: () => void) => () => void;
  getVisibleTabId?: (sessionId: string) => string | null;
  subscribeVisibleTab?: (listener: () => void) => () => void;
  getTabAvailabilityInput?: (sessionId: string) => {
    remoteHostId: string | null;
    deviceLinkDeviceId?: string | null;
    subagentsAvailable?: boolean;
  } | null;
  setAvailable: (available: boolean) => void;
  setSessionId: (
    sessionId: string | null,
    opts?: {
      initialCollapsed?: boolean;
      writeInitialCollapsedRecord?: boolean;
      subagentsAvailable?: boolean;
      partnerScope?: boolean;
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

export function useRightSidebarHost(): RightSidebarHostBridge | null {
  return useContext(RightSidebarHostContext);
}

const NOOP_SUBSCRIBE = () => () => {};

export function useRightSidebarCollapsed(host: RightSidebarHostBridge | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => host?.subscribeCollapsed?.(listener) ?? NOOP_SUBSCRIBE(),
    [host],
  );
  const getSnapshot = useCallback(() => host?.isCollapsed() ?? true, [host]);
  return useSyncExternalStore(subscribe, getSnapshot, () => true);
}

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
