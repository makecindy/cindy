import { createContext, useContext } from 'react';

const PaneFillContext = createContext(false);
const PaneAtWindowTopContext = createContext(true);
const PaneAtWindowLeftContext = createContext(true);

export const PaneFillProvider = PaneFillContext.Provider;
export const PaneAtWindowTopProvider = PaneAtWindowTopContext.Provider;
export const PaneAtWindowLeftProvider = PaneAtWindowLeftContext.Provider;

export function usePaneFill(): boolean {
  return useContext(PaneFillContext);
}

export function usePaneAtWindowTop(): boolean {
  return useContext(PaneAtWindowTopContext);
}

export function usePaneAtWindowLeft(): boolean {
  return useContext(PaneAtWindowLeftContext);
}
