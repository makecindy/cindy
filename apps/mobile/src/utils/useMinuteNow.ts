import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { createMinuteClock, type MinuteClockActivity } from '@cindy/maker-shared/minute-clock';

const appStateActivity: MinuteClockActivity = {
  isActive: () => {
    const state = AppState.currentState;
    return state !== 'background' && state !== 'inactive';
  },
  watch(onChange) {
    const subscription = AppState.addEventListener('change', onChange);
    return () => subscription.remove();
  },
};

const minuteClock = createMinuteClock({ activity: appStateActivity });

export function useMinuteNow(): number {
  return useSyncExternalStore(minuteClock.subscribe, minuteClock.getSnapshot, minuteClock.getSnapshot);
}
