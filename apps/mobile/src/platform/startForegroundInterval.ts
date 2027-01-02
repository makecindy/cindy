import { getEffectiveAppState, subscribeAppForegroundState } from './appForegroundState';

export function startForegroundInterval(run: () => void, intervalMs: number) {
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    const now = Date.now();
    if (next <= now || next - now > intervalMs) {
      next = now + intervalMs;
      timer = setTimeout(tick, intervalMs);
      run();
    } else {
      timer = setTimeout(tick, next - now);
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
}
