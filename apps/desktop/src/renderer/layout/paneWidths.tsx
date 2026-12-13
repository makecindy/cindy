import { createContext, useContext } from 'react';

export const ContentAvailableWidthContext = createContext<number | null>(null);
export const ContentAvailableWidthProvider = ContentAvailableWidthContext.Provider;

export function useContentAvailableWidth(): number | null {
  return useContext(ContentAvailableWidthContext);
}

export type PaneWidth = number | string;

export const PaneWidthContext = createContext<Record<string, PaneWidth> | null>(null);
export const PaneWidthProvider = PaneWidthContext.Provider;

export function usePanelWidth(kind: string): PaneWidth | null {
  const widths = useContext(PaneWidthContext);
  return widths?.[kind] ?? null;
}
