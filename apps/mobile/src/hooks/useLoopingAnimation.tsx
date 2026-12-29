import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { isLowPowerModeEnabled, subscribeLowPowerMode } from '@/platform/lowPowerMode';
import { useReduceMotionEnabled } from './useReduceMotion';

const AnimationVisibility = createContext(true);

export function AnimationVisibilityProvider({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentVisible = useContext(AnimationVisibility);
  return <AnimationVisibility.Provider value={parentVisible && visible}>{children}</AnimationVisibility.Provider>;
}

export function useAnimationVisibility(): boolean {
  return useContext(AnimationVisibility);
}

export function useAnimationVisibilityBridge(children: ReactNode): ReactNode {
  const visible = useContext(AnimationVisibility);
  return useMemo(() => (
    <AnimationVisibilityProvider visible={visible}>{children}</AnimationVisibilityProvider>
  ), [visible, children]);
}

const listeners = new Set<() => void>();
let subscription: ReturnType<typeof AppState.addEventListener> | undefined;
function subscribeForeground(listener: () => void) {
  listeners.add(listener);
  if (!subscription) {
    subscription = AppState.addEventListener('change', () => {
      listeners.forEach(notify => notify());
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      subscription?.remove();
      subscription = undefined;
    }
  };
}
const isForeground = () => AppState.currentState === 'active';
const serverForeground = () => false;

export function useLoopingAnimation(enabled = true): boolean {
  const visible = useContext(AnimationVisibility);
  const foreground = useSyncExternalStore(subscribeForeground, isForeground, serverForeground);
  const reduceMotion = useReduceMotionEnabled();
  const lowPower = useSyncExternalStore(subscribeLowPowerMode, isLowPowerModeEnabled, isLowPowerModeEnabled);
  return enabled && visible && foreground && reduceMotion === false && !lowPower;
}
