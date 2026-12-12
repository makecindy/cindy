import { createContext, useContext } from 'react';

const PaneFillContext = createContext(false);
const PaneAtWindowTopContext = createContext(true);
const PaneAtWindowLeftContext = createContext(true);
const PaneVisibleContext = createContext(true);

export const PaneFillProvider = PaneFillContext.Provider;
export const PaneAtWindowTopProvider = PaneAtWindowTopContext.Provider;
export const PaneAtWindowLeftProvider = PaneAtWindowLeftContext.Provider;
export const PaneVisibleProvider = PaneVisibleContext.Provider;

export function usePaneVisible(): boolean {
  return useContext(PaneVisibleContext);
}

export function usePaneFill(): boolean {
  return useContext(PaneFillContext);
}

export function usePaneAtWindowTop(): boolean {
  return useContext(PaneAtWindowTopContext);
}

export function usePaneAtWindowLeft(): boolean {
  return useContext(PaneAtWindowLeftContext);
}
