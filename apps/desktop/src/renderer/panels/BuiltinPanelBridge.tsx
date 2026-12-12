import { createContext, useContext, type ReactNode } from 'react';

export interface BuiltinPanelBridge {
  sessionList: ReactNode;
  chatMain: ReactNode;
  rightTabs: ReactNode;
}

const BuiltinPanelBridgeContext = createContext<BuiltinPanelBridge | null>(null);

export const BuiltinPanelBridgeProvider = BuiltinPanelBridgeContext.Provider;

export function useBuiltinPanelBridge(): BuiltinPanelBridge | null {
  return useContext(BuiltinPanelBridgeContext);
}
