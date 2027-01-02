import { useEffect, useState } from 'react';

export const HOME_YIELD_MAX_MS = 1500;
const shownBodies = new Set<object>();
const yieldingHomes = new Set<() => void>();

export function releaseYieldingHome() {
  for (const release of [...yieldingHomes]) release();
}

export function releaseYieldingHomeWhen(ready: () => boolean) {
  let frame = 0;
  const check = () => {
    if (ready()) releaseYieldingHome();
    else if (yieldingHomes.size > 0) frame = requestAnimationFrame(check);
  };
  check();
  return () => { cancelAnimationFrame(frame); };
}

export function trackShownBody() {
  const body = {};
  shownBodies.add(body);
  return () => { shownBodies.delete(body); };
}

export function useYieldToOpeningBody(enabled: boolean) {
  const [yielding, setYielding] = useState(() => enabled && shownBodies.size === 0);
  useEffect(() => {
    if (!yielding) return;
    const release = () => setYielding(false);
    yieldingHomes.add(release);
    const timer = setTimeout(release, HOME_YIELD_MAX_MS);
    return () => {
      yieldingHomes.delete(release);
      clearTimeout(timer);
    };
  }, [yielding]);
  return yielding;
}
