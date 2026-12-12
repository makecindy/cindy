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
    if (openerRef.current?.isConnected) return;
    openerRef.current = document.activeElement instanceof HTMLElement
      && document.activeElement !== document.body ? document.activeElement : null;
  }, []);

  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    if (!completionRef.current) return;
    const target = openerRef.current?.isConnected ? openerRef.current : returnFocusRef?.current;
    openerRef.current = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
    const completion = completionRef.current;
    completionRef.current = null;
    completion();
  }, [returnFocusRef]);

  return { open, close, onOpenAutoFocus, onCloseAutoFocus };
}
