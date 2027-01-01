import {
  getEffectiveAppState,
  subscribeAppForegroundState,
} from '@/platform/appForegroundState';
import { BACKGROUND_STOP_GRACE_MS } from './backgroundConnection';

export function observeTransportAppState(
  setAvailable: (available: boolean) => void,
  backgroundGraceMs = BACKGROUND_STOP_GRACE_MS,
  hold?: { isHeld(): boolean; onReleased(listener: () => void): () => void },
) {
  let deadline: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outlivedGrace = false;
  function graceOver() {
    if (!hold?.isHeld()) { expire(); return; }
    outlivedGrace = true;
    deadline = undefined;
  }
  function expire() {
    outlivedGrace = false;
    clearTimeout(timer);
    timer = undefined;
    deadline = undefined;
    setAvailable(false);
  }
  function change(state: string) {
    if (state === 'inactive') return;
    if (state === 'background') {
      if (backgroundGraceMs === 0) { expire(); return; }
      if (deadline === undefined) {
        deadline = Date.now() + backgroundGraceMs;
        timer = setTimeout(graceOver, backgroundGraceMs);
      }
    } else if (state === 'active') {
      if (deadline !== undefined && Date.now() >= deadline) expire();
      outlivedGrace = false;
      clearTimeout(timer);
      deadline = undefined;
      setAvailable(true);
    } else {
      expire();
    }
  }
  const stopWatchingHold = hold?.onReleased(() => { if (outlivedGrace) expire(); });
  const subscription = subscribeAppForegroundState(change);
  const current = getEffectiveAppState();
  if (current) change(current);
  return () => { subscription.remove(); stopWatchingHold?.(); clearTimeout(timer); };
}
