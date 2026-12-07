import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useContext, useRef } from 'react';

const MIN_VISIBLE_BAR_HEIGHT = 32;

export function useOptionalHeaderHeight(): number {
  const reported = useContext(HeaderHeightContext) ?? 0;
  const lastVisible = useRef(0);
  if (reported >= MIN_VISIBLE_BAR_HEIGHT) lastVisible.current = reported;
  return reported > 0 && reported < MIN_VISIBLE_BAR_HEIGHT && lastVisible.current > 0
    ? lastVisible.current
    : reported;
}
