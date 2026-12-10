import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export function useDialogExit(returnFocusRef?: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(true);
  const openerRef = useRef<HTMLElement | null>(null);
  const completionRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const close = useCallback((completion: () => void) => {
    if (!mountedRef.current) { completion(); return; }
    if (completionRef.current) return;
    completionRef.current = completion;
    setOpen(false);
  }, []);

  const onOpenAutoFocus = useCallback(() => {
    openerRef.current = document.activeElement instanceof HTMLElement
      && document.activeElement !== document.body ? document.activeElement : null;
  }, []);

  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    const target = openerRef.current?.isConnected ? openerRef.current : returnFocusRef?.current;
    if (target?.isConnected) target.focus({ preventScroll: true });
    const completion = completionRef.current;
    completionRef.current = null;
    completion?.();
  }, [returnFocusRef]);

  return { open, close, onOpenAutoFocus, onCloseAutoFocus };
}
