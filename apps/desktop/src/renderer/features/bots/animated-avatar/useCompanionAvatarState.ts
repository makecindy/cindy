import { useEffect, useState } from 'react';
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
  const [hold, setHold] = useState<CompanionAvatarHold | null>(null);
  const nextHold = observeCompanionAvatarTerminal(hold, activity, Date.now());
  const resolution = resolveCompanionAvatarState(activity, Math.max(nowMs, Date.now()), nextHold);
  const delayMs = companionAvatarSettleDelayMs(resolution, Date.now());

  useEffect(() => {
    if (nextHold !== hold) setHold(nextHold);
  }, [nextHold, hold]);

  useEffect(() => {
    if (delayMs === null) return;
    const timer = window.setTimeout(() => setNowMs(Date.now()), delayMs + 1);
    return () => window.clearTimeout(timer);
  }, [delayMs]);

  return resolution.state;
}
