import { createContext, useContext } from 'react';

export interface TabGroupHostValue {
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  isMac: boolean;
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  setCompanionVerificationPending?: (pending: boolean) => void;
  sidebarCollapsed: boolean;
  hasRailChromeActions: boolean;
}

const TabGroupHostContext = createContext<TabGroupHostValue | null>(null);

export const TabGroupHostProvider = TabGroupHostContext.Provider;

export function useTabGroupHost(): TabGroupHostValue | null {
  return useContext(TabGroupHostContext);
}
