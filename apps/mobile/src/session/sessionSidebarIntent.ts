import { createContext, useContext } from 'react';
import type { ViewInstance } from 'react-native';

export interface SessionSidebarToggleState {
  onToggle(origin?: ViewInstance | null): void;
}

export const SidebarCollapsedIntentContext = createContext(false);

export function useSessionSidebarCollapsedIntent() {
  return useContext(SidebarCollapsedIntentContext);
}
