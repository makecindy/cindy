import { useCallback, useEffect, useRef, useState } from 'react';

import { RESEND_COUNTDOWN_MS } from './loginDesignTokens';

export function resendRemainingSeconds(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function useResendCountdown(active: boolean): {
  remaining: number;
  arm: () => void;
} {
  const [deadline, setDeadline] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const wasActive = useRef(active);

  const arm = useCallback(() => {
    setDeadline(Date.now() + RESEND_COUNTDOWN_MS);
    setNow(Date.now());
  }, []);

  useEffect(() => {
    if (wasActive.current && !active) setDeadline(null);
    wasActive.current = active;
  }, [active]);

  useEffect(() => {
    if (!active || deadline == null) return;
    if (deadline <= Date.now()) return;
    const timer = setInterval(() => {
      const ts = Date.now();
      setNow(ts);
      if (ts >= deadline) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [active, deadline]);

  const remaining = active && deadline != null ? resendRemainingSeconds(deadline, now) : 0;
  return { remaining, arm };
}
