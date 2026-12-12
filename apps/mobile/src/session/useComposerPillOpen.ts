import { useCallback, useEffect, useRef, useState } from 'react';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';

const FALLBACK_FOCUS_MS = 320;
const FOCUS_GRACE_MS = 400;

export function useComposerPillOpen(enabled: boolean, focus: () => void) {
  const reduceMotion = useReduceMotionEnabled();
  const [opening, setOpening] = useState(false);
  const [openCount, setOpenCount] = useState(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => () => { timers.current.forEach(clearTimeout); }, []);
  const open = useCallback(() => {
    if (timers.current.length > 0) return;
    setOpening(true);
    setOpenCount(count => count + 1);
    timers.current.push(setTimeout(() => {
      focusRef.current();
      timers.current.push(setTimeout(() => {
        timers.current = [];
        setOpening(false);
      }, FOCUS_GRACE_MS));
    }, FALLBACK_FOCUS_MS));
  }, []);
  const active = enabled && reduceMotion === false;
  return {
    opening,
    onCollapsedPress: active ? open : undefined,
    expandToken: active ? String(openCount) : undefined,
  };
}
