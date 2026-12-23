import { useEffect, useLayoutEffect, useRef } from 'react';
import { useIsFocused } from 'expo-router';
import { BackHandler, Platform } from 'react-native';
import { localBackOwned } from './localBackOwners';

export function useDetachedReadingBack(active: boolean, onExit: (() => void) | undefined, enabled = true) {
  const focused = useIsFocused();
  const onExitRef = useRef(onExit);
  useLayoutEffect(() => { onExitRef.current = onExit; });
  const hasExit = onExit !== undefined;
  useEffect(() => {
    if (Platform.OS !== 'android' || !active || !focused || !enabled || !hasExit) return;
    let subscription: ReturnType<typeof BackHandler.addEventListener> | null = null;
    let disposed = false;
    queueMicrotask(() => {
      if (disposed) return;
      subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        const exit = onExitRef.current;
        if (!exit || localBackOwned()) return false;
        exit();
        return true;
      });
    });
    return () => {
      disposed = true;
      subscription?.remove();
      subscription = null;
    };
  }, [active, enabled, focused, hasExit]);
}
