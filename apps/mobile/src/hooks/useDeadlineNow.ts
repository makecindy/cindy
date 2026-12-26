import { useEffect, useState } from 'react';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';

export function useDeadlineNow(deadline: number | undefined, stepMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadline === undefined || !Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const remaining = deadline - current;
      if (remaining <= 0) {
        subscription.remove();
      } else {
        timer = setTimeout(tick, Math.max(1, remaining % stepMs || stepMs));
      }
    };
    const sync = (state: string) => {
      clearTimeout(timer);
      if (state === 'active' || state === 'unknown') tick();
    };
    const subscription = subscribeAppForegroundState(sync);
    sync(getEffectiveAppState());
    return () => {
      subscription.remove();
      clearTimeout(timer);
    };
  }, [deadline, stepMs]);
  return now;
}
