import { createContext, useCallback, useRef, useState } from 'react';

export const ProcessDisclosureViewport = createContext<((shrinkingBy: number, userMessageKey?: string) => void) | null>(null);

const OPENING_SHARE_OF_VIEWPORT = 0.6;

export function disclosureOpeningShift({ shownHeight, headerTop, headerBottom, viewportTop, viewportBottom }: {
  shownHeight: number; headerTop: number; headerBottom: number; viewportTop: number; viewportBottom: number;
}): number {
  const wanted = Math.min(shownHeight, (viewportBottom - viewportTop) * OPENING_SHARE_OF_VIEWPORT);
  return Math.max(0, Math.min(headerTop - viewportTop, wanted - Math.max(0, viewportBottom - headerBottom)));
}

export function useProcessDisclosureViewport(read: () => {
  offsetY: number; contentHeight: number; viewportHeight: number;
}, suspendFollow: () => void, onResume?: () => void) {
  const callbacks = useRef({ read, suspendFollow, onResume });
  callbacks.current = { read, suspendFollow, onResume };
  const inspecting = useRef(false);
  const reserve = useRef(0);
  const [footerHeight, setFooterHeight] = useState(0);
  const setReserve = useCallback((height: number) => {
    reserve.current = height;
    setFooterHeight(height);
  }, []);
  const inspect = useCallback((shrinkingBy: number) => {
    inspecting.current = true;
    callbacks.current.suspendFollow();
    const { offsetY, contentHeight, viewportHeight } = callbacks.current.read();
    if (shrinkingBy > 0) setReserve(Math.max(reserve.current, offsetY + viewportHeight - contentHeight + reserve.current + shrinkingBy));
  }, [setReserve]);
  const resume = useCallback(() => {
    inspecting.current = false;
    callbacks.current.onResume?.();
    setReserve(0);
  }, [setReserve]);
  const scroll = useCallback((offsetY: number, previousY: number, userScrolling: boolean, atBottom: boolean) => {
    if (!inspecting.current || !userScrolling) return;
    if (offsetY < previousY) setReserve(Math.max(0, reserve.current - (previousY - offsetY)));
    else if (offsetY > previousY && atBottom) {
      resume();
      return true;
    }
  }, [resume, setReserve]);
  return { inspect, inspecting, footerHeight, resume, scroll };
}
