import { useSyncExternalStore } from 'react';
import { createMinuteClock, type MinuteClockActivity } from '@cindy/maker-shared/minute-clock';

function documentActivity(): MinuteClockActivity | undefined {
  if (typeof document === 'undefined' || typeof window === 'undefined') return undefined;
  return {
    isActive: () => !document.hidden && document.documentElement.dataset.appHidden !== 'true',
    watch(onChange) {
      const observer = new MutationObserver(onChange);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-app-hidden'] });
      document.addEventListener('visibilitychange', onChange);
      window.addEventListener('pageshow', onChange);
      window.addEventListener('focus', onChange);
      return () => {
        observer.disconnect();
        document.removeEventListener('visibilitychange', onChange);
        window.removeEventListener('pageshow', onChange);
        window.removeEventListener('focus', onChange);
      };
    },
  };
}

const sharedClock = createMinuteClock({ activity: documentActivity() });

const subscribeNever = () => () => {};
const idleSnapshot = () => 0;

export function useMinuteClock(enabled = true): number {
  return useSyncExternalStore(
    enabled ? sharedClock.subscribe : subscribeNever,
    enabled ? sharedClock.getSnapshot : idleSnapshot,
    sharedClock.getSnapshot,
  );
}
