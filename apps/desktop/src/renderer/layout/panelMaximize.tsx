import { createContext, useContext } from 'react';

export interface PanelMaximizeState {
  maximizedKind: string | null;
  toggle: (kind: string) => void;
}

export const PanelMaximizeContext = createContext<PanelMaximizeState | null>(null);

export function usePanelMaximize(): PanelMaximizeState | null {
  return useContext(PanelMaximizeContext);
}
