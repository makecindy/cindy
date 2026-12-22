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
  const clearTimers = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);
  useEffect(() => clearTimers, [clearTimers]);
  const finishOpening = useCallback(() => {
    clearTimers();
    setOpening(false);
  }, [clearTimers]);
  const open = useCallback((canFocus?: () => boolean) => {
    if (timers.current.length > 0) return;
    setOpening(true);
    setOpenCount(count => count + 1);
    timers.current.push(setTimeout(() => {
      timers.current.push(setTimeout(finishOpening, FOCUS_GRACE_MS));
      if (!canFocus || canFocus()) focusRef.current();
    }, FALLBACK_FOCUS_MS));
  }, [finishOpening]);
  const onCollapsedPress = useCallback(() => open(), [open]);
  const active = enabled && reduceMotion === false;
  return {
    opening,
    finishOpening,
    onCollapsedPress: active ? onCollapsedPress : undefined,
    openForEdit: enabled ? open : undefined,
    expandToken: enabled ? String(openCount) : undefined,
  };
}
