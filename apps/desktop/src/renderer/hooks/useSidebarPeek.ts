import { useCallback, useEffect, useRef, useState } from 'react';

export type SidebarPeekState = 'idle' | 'peeking' | 'peekClosing' | 'pinning';

export const PEEK_OPEN_DELAY_MS = 120;
export const PEEK_CLOSE_GRACE_MS = 160;
export const PEEK_CLOSE_ANIM_MS = 200;
export const PEEK_PIN_FREEZE_MS = 300;

const PEEK_KEEPALIVE_SELECTOR =
  '[data-sidebar-peek-drawer],[data-sidebar-peek-trigger],[data-sidebar-peek-keepalive],[data-radix-popper-content-wrapper],[role="dialog"]';

export interface SidebarPeekTriggerProps {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  'data-sidebar-peek-trigger': string;
}

export interface SidebarPeekDrawerProps {
  onMouseEnter: () => void;
  onMouseLeave: (event: React.MouseEvent<HTMLElement>) => void;
  'data-sidebar-peek-drawer': string;
}

export interface UseSidebarPeekOptions {
  isCollapsed: boolean;
  enabled: boolean;
}

export interface UseSidebarPeekResult {
  peekState: SidebarPeekState;
  isPeekVisible: boolean;
  triggerProps: SidebarPeekTriggerProps;
  drawerProps: SidebarPeekDrawerProps;
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function useSidebarPeek({ isCollapsed, enabled }: UseSidebarPeekOptions): UseSidebarPeekResult {
  const [peekState, setPeekState] = useState<SidebarPeekState>('idle');
  const [hoverLocked, setHoverLocked] = useState(false);

  const stateRef = useRef(peekState);
  stateRef.current = peekState;
  const isCollapsedRef = useRef(isCollapsed);
  isCollapsedRef.current = isCollapsed;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const hoverLockedRef = useRef(hoverLocked);
  hoverLockedRef.current = hoverLocked;

  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeGraceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeAnimTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = (ref: React.MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };
  const clearAllTimers = useCallback(() => {
    clearTimer(openTimer);
    clearTimer(closeGraceTimer);
    clearTimer(closeAnimTimer);
    clearTimer(pinTimer);
  }, []);

  useEffect(() => clearAllTimers, [clearAllTimers]);

  const beginClose = useCallback(() => {
    if (stateRef.current !== 'peeking') return;
    clearTimer(closeGraceTimer);
    setPeekState('peekClosing');
    closeAnimTimer.current = setTimeout(() => {
      closeAnimTimer.current = null;
      setPeekState('idle');
    }, PEEK_CLOSE_ANIM_MS);
  }, []);

  const scheduleClose = useCallback(() => {
    if (stateRef.current !== 'peeking') return;
    if (closeGraceTimer.current) return;
    closeGraceTimer.current = setTimeout(() => {
      closeGraceTimer.current = null;
      beginClose();
    }, PEEK_CLOSE_GRACE_MS);
  }, [beginClose]);

  const cancelScheduledClose = useCallback(() => {
    clearTimer(closeGraceTimer);
  }, []);

  const handleTriggerEnter = useCallback(() => {
    if (!enabledRef.current || !isCollapsedRef.current || hoverLockedRef.current) return;
    const state = stateRef.current;
    if (state === 'peeking') {
      cancelScheduledClose();
      return;
    }
    if (state === 'pinning') return;
    if (openTimer.current) return;
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      if (!enabledRef.current || !isCollapsedRef.current || hoverLockedRef.current) return;
      const current = stateRef.current;
      if (current !== 'idle' && current !== 'peekClosing') return;
      clearTimer(closeAnimTimer);
      setPeekState('peeking');
    }, PEEK_OPEN_DELAY_MS);
  }, [cancelScheduledClose]);

  const handleTriggerLeave = useCallback(() => {
    setHoverLocked(false);
    clearTimer(openTimer);
    scheduleClose();
  }, [scheduleClose]);

  const handleDrawerEnter = useCallback(() => {
    cancelScheduledClose();
  }, [cancelScheduledClose]);

  const handleDrawerLeave = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (eventTargetElement(event.relatedTarget)?.closest(PEEK_KEEPALIVE_SELECTOR)) {
        cancelScheduledClose();
      } else {
        scheduleClose();
      }
    },
    [cancelScheduledClose, scheduleClose],
  );

  const prevCollapsedRef = useRef(isCollapsed);
  useEffect(() => {
    const prev = prevCollapsedRef.current;
    prevCollapsedRef.current = isCollapsed;
    if (prev === isCollapsed) return;
    if (isCollapsed) {
      setHoverLocked(true);
      clearTimer(openTimer);
      if (stateRef.current === 'pinning') {
        clearTimer(pinTimer);
        setPeekState('idle');
      }
      return;
    }
    setHoverLocked(false);
    const state = stateRef.current;
    if (state === 'peeking' || state === 'peekClosing') {
      clearAllTimers();
      setPeekState('pinning');
      pinTimer.current = setTimeout(() => {
        pinTimer.current = null;
        setPeekState('idle');
      }, PEEK_PIN_FREEZE_MS);
    }
  }, [isCollapsed, clearAllTimers]);

  useEffect(() => {
    if (enabled) return;
    clearAllTimers();
    setPeekState('idle');
    setHoverLocked(false);
  }, [enabled, clearAllTimers]);

  useEffect(() => {
    if (peekState !== 'peeking') return;
    const onPointerMove = (event: PointerEvent) => {
      const element = eventTargetElement(event.target);
      if (element?.closest(PEEK_KEEPALIVE_SELECTOR)) {
        cancelScheduledClose();
      } else {
        scheduleClose();
      }
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [peekState, cancelScheduledClose, scheduleClose]);

  useEffect(() => {
    if (peekState !== 'peeking') return;
    const onBlur = () => beginClose();
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [peekState, beginClose]);

  useEffect(() => {
    if (!hoverLocked) return;
    const onPointerMove = (event: PointerEvent) => {
      const element = eventTargetElement(event.target);
      if (element?.closest('[data-sidebar-peek-trigger]')) return;
      setHoverLocked(false);
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [hoverLocked]);

  return {
    peekState,
    isPeekVisible: peekState !== 'idle',
    triggerProps: {
      onMouseEnter: handleTriggerEnter,
      onMouseLeave: handleTriggerLeave,
      'data-sidebar-peek-trigger': 'true',
    },
    drawerProps: {
      onMouseEnter: handleDrawerEnter,
      onMouseLeave: handleDrawerLeave,
      'data-sidebar-peek-drawer': 'true',
    },
  };
}
