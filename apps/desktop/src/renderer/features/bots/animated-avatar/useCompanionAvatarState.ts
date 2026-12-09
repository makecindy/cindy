import { useEffect, useState } from 'react';
import { resolveCompanionAvatarState, type CompanionAvatarActivity, type CompanionAvatarState } from './companionAvatarState';

export function useCompanionAvatarState(activity: CompanionAvatarActivity | null | undefined): CompanionAvatarState {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const resolution = resolveCompanionAvatarState(activity, Math.max(nowMs, Date.now()));

  useEffect(() => {
    if (resolution.settlesAtMs === null) return;
    const timer = window.setTimeout(() => setNowMs(Date.now()), Math.max(0, resolution.settlesAtMs - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [resolution.settlesAtMs]);

  return resolution.state;
}
