import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import type { Href } from 'expo-router';
import { forwardNavigationLock } from '@/utils/navigationLock';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export const SessionDrawerNavigationContext = createContext<((href: Href) => boolean) | undefined>(undefined);

export const TaskListTransitionContext = createContext<((action: () => void) => boolean | void) | undefined>(undefined);

export function useTaskListTransition() {
  const job = useRef<{ action(): void; dispatched: boolean; startedAt: number } | null>(null);
  const [instant, setInstant] = useState(false);
  const finish = useCallback((event?: unknown) => {
    if (!job.current?.dispatched) return;
    const reason = typeof event === 'string' ? event
      : event && typeof event === 'object' && 'type' in event && event.type === 'state' ? 'state' : 'transition';
    mobileDebugLog('debug', 'performance', 'task list navigation settled', {
      elapsedMs: Math.max(0, performance.now() - job.current.startedAt),
      reason,
    });
    job.current = null;
    forwardNavigationLock.reset();
    setInstant(false);
  }, []);
  const run = useCallback((action: () => void): boolean => {
    if (job.current) return false;
    job.current = { action, dispatched: false, startedAt: performance.now() };
    setInstant(true);
    return true;
  }, []);
  useEffect(() => {
    if (!instant) return;
    const current = job.current;
    const frame = requestAnimationFrame(() => {
      if (!current || job.current !== current) return;
      current.dispatched = true;
      try { current.action(); } catch (error) { finish('error'); throw error; }
    });
    const fallback = setTimeout(() => finish('fallback'), 1500);
    return () => { cancelAnimationFrame(frame); clearTimeout(fallback); };
  }, [instant, finish]);
  return { instant, run, finish };
}
