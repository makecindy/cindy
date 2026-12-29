import { useEffect, useRef, useState } from 'react';
import {
  companionAvatarSettleDelayMs,
  observeCompanionAvatarTerminal,
  resolveCompanionAvatarState,
  type CompanionAvatarActivity,
  type CompanionAvatarHold,
  type CompanionAvatarState,
} from './companionAvatarState';

export function useCompanionAvatarState(activity: CompanionAvatarActivity | null | undefined): CompanionAvatarState {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const previousHold = useRef<CompanionAvatarHold | null>(null);
  const observedAtMs = Date.now();
  const hold = observeCompanionAvatarTerminal(previousHold.current, activity, observedAtMs);
  previousHold.current = hold;
  const resolution = resolveCompanionAvatarState(activity, Math.max(nowMs, observedAtMs), hold);
  const delayMs = companionAvatarSettleDelayMs(resolution, Date.now());

  useEffect(() => {
    if (delayMs === null) return;
    const timer = window.setTimeout(() => setNowMs(Date.now()), delayMs + 1);
    return () => window.clearTimeout(timer);
  }, [delayMs]);

  return resolution.state;
}
