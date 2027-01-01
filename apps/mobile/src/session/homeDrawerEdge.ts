import { createContext, useContext, useMemo } from 'react';
import { usePaneEdgeInset } from './SessionPaneDivider';

export const HOME_DRAWER_EDGE = 24;
export const HomeDrawerEdgeContext = createContext(0);

export function useHomeSwipeHitSlop(minLeft = 0) {
  const left = Math.max(minLeft, useContext(HomeDrawerEdgeContext));
  const right = usePaneEdgeInset();
  return useMemo(() => left > 0 ? { left: -left, right: -right } : { right: -right }, [left, right]);
}
