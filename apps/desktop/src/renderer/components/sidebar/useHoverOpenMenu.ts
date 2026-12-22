import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

type OutsideInteractEvent = {
  detail: { originalEvent: { target: EventTarget | null } };
  preventDefault: () => void;
};

export function useHoverOpenMenu({
  openDelay = 90,
  closeDelay = 160,
  onOpenChange: onOpenChangeProp,
  onCloseAutoFocus: onCloseAutoFocusProp,
}: {
  openDelay?: number;
  closeDelay?: number;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
} = {}) {
  const [open, setOpenState] = useState(false);
  const openRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedViaHover = useRef(false);
  const onOpenChangeRef = useRef(onOpenChangeProp);
  onOpenChangeRef.current = onOpenChangeProp;

  const clearTimers = useCallback(() => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  const setOpen = useCallback((next: boolean) => {
    if (openRef.current === next) return;
    openRef.current = next;
    setOpenState(next);
    onOpenChangeRef.current?.(next);
  }, []);

  const scheduleOpen = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    if (openRef.current || openTimer.current) return;
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      openedViaHover.current = true;
      setOpen(true);
    }, openDelay);
  }, [openDelay, setOpen]);

  const scheduleClose = useCallback(() => {
    if (openTimer.current) clearTimeout(openTimer.current);
    openTimer.current = null;
    if (!openRef.current || closeTimer.current) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, closeDelay);
  }, [closeDelay, setOpen]);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const onOpenChange = useCallback((next: boolean) => {
    clearTimers();
    if (next) openedViaHover.current = false;
    setOpen(next);
  }, [clearTimers, setOpen]);

  const onTriggerPointerDown = useCallback((event: ReactPointerEvent) => {
    if (openRef.current && event.button === 0 && !event.ctrlKey) event.preventDefault();
  }, []);

  const onInteractOutside = useCallback((event: OutsideInteractEvent) => {
    const target = event.detail.originalEvent.target;
    if (target instanceof Node && triggerRef.current?.contains(target)) event.preventDefault();
  }, []);

  const onOpenAutoFocus = useCallback((event: Event) => {
    if (openedViaHover.current) event.preventDefault();
  }, []);

  const onCloseAutoFocus = useCallback((event: Event) => {
    onCloseAutoFocusProp?.(event);
    if (openedViaHover.current) event.preventDefault();
  }, [onCloseAutoFocusProp]);

  return {
    open,
    onOpenChange,
    triggerProps: {
      ref: triggerRef,
      onMouseEnter: scheduleOpen,
      onMouseLeave: scheduleClose,
      onPointerDown: onTriggerPointerDown,
    },
    contentProps: {
      onMouseEnter: cancelClose,
      onMouseLeave: scheduleClose,
      onOpenAutoFocus,
      onCloseAutoFocus,
      onInteractOutside,
    },
  };
}
