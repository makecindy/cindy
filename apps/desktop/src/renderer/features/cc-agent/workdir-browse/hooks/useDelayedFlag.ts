import { useEffect, useState } from 'react';

export function useDelayedFlag(active: boolean, delayMs = 300): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!active) {
      setOn(false);
      return;
    }
    const timer = window.setTimeout(() => setOn(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);
  return on;
}
