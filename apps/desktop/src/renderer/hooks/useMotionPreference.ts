import { useCallback, useRef, useSyncExternalStore } from 'react';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  type MotionPreference,
} from '../../shared/appearanceSettings';
import {
  applyMotionPreference,
  getMotionPreference,
  subscribeMotionPreference,
} from '../lib/motionPreference';

export function useMotionPreference(): {
  motionPreference: MotionPreference;
  setMotionPreference: (next: MotionPreference) => Promise<boolean>;
} {
  const motionPreference = useSyncExternalStore(
    subscribeMotionPreference,
    getMotionPreference,
    () => DEFAULT_APPEARANCE_SETTINGS.motionPreference,
  );
  const requestIdRef = useRef(0);

  const setMotionPreference = useCallback(async (next: MotionPreference): Promise<boolean> => {
    const requestId = ++requestIdRef.current;
    const previous = getMotionPreference();
    applyMotionPreference(next);
    const bridge = window.electronAPI?.appearanceSettings;
    if (!bridge?.setPatch) return true;
    try {
      const saved = await bridge.setPatch({ motionPreference: next });
      if (requestId === requestIdRef.current) {
        applyMotionPreference(normalizeAppearanceSettings(saved).motionPreference);
      }
      return true;
    } catch {
      if (requestId === requestIdRef.current) {
        const snapshot = bridge.getSync?.();
        applyMotionPreference(
          snapshot ? normalizeAppearanceSettings(snapshot).motionPreference : previous,
        );
      }
      return false;
    }
  }, []);

  return { motionPreference, setMotionPreference };
}
