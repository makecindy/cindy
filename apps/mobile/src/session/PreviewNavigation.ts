import { createContext } from 'react';

export interface PreviewNavigation {
  index: number;
  count: number;
  select(index: number): void;
}

export const PreviewNavigationContext = createContext<PreviewNavigation | null>(null);
