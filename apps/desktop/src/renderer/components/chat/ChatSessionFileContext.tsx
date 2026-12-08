import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';

import { useSidebarPanelReachable } from '@/features/cc-agent/embeddedSessionNavigation';
import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  LOCAL_FILE_ORIGIN,
  resolveSessionFileOrigin,
  type SessionFileOrigin,
} from '@/lib/sessionFileOrigin';

export interface ChatSessionFileContextValue {
  sessionId: string | undefined;
  workingDir: string;
  origin: SessionFileOrigin;
  localConfirmed?: boolean;
  taskSidebarReachable?: boolean;
  disableFileSidebar?: boolean;
}

const DEFAULT_VALUE: ChatSessionFileContextValue = Object.freeze({
  sessionId: undefined,
  workingDir: '',
  origin: LOCAL_FILE_ORIGIN,
  localConfirmed: false,
});

const ChatSessionFileContext = createContext<ChatSessionFileContextValue>(DEFAULT_VALUE);

export function useChatSessionFile(): ChatSessionFileContextValue {
  return useContext(ChatSessionFileContext);
}

export function useSessionFileOrigin(): SessionFileOrigin {
  return useContext(ChatSessionFileContext).origin;
}

export function useChatSessionFileValue(
  sessionId: string | undefined,
  workingDir: string,
  remoteHostId: string | null | undefined,
  ownerDeviceId?: string | null,
): ChatSessionFileContextValue {
  const deviceId = useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    sessionId ? getSessionDeviceId(sessionId) : undefined,
  );
  const taskSidebarReachable = useSidebarPanelReachable(sessionId);
  return useMemo<ChatSessionFileContextValue>(() => {
    const origin = resolveSessionFileOrigin(deviceId, remoteHostId, sessionId);
    return {
      sessionId,
      workingDir,
      origin,
      localConfirmed: ownerDeviceId === null && origin.kind === 'local',
      taskSidebarReachable,
    };
  }, [sessionId, workingDir, remoteHostId, deviceId, ownerDeviceId, taskSidebarReachable]);
}

export function ChatSessionFileProvider({
  value,
  children,
}: {
  value: ChatSessionFileContextValue;
  children: ReactNode;
}) {
  return <ChatSessionFileContext.Provider value={value}>{children}</ChatSessionFileContext.Provider>;
}
