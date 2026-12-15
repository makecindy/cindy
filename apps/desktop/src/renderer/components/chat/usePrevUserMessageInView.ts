import { useCallback, useEffect, useRef, useState } from 'react';

import { useNavigationKeyListener } from './useNavigationKeyListener';

const TOP_FUDGE_PX = 8;

const IDLE_HIDE_MS = 3000;

const DIRECTION_DEAD_ZONE_PX = 1;

type ScrollRef = { readonly current: HTMLDivElement | null };

export function usePrevUserMessageInView({
  scrollRef,
  userMessageIds,
  resetKey,
}: {
  scrollRef: ScrollRef;
  userMessageIds: string[];
  resetKey?: string;
}): {
  displayId: string | null;
  suppressAfterClick: () => void;
} {
  const [computedId, setComputedId] = useState<string | null>(null);
  const [suppressed, setSuppressed] = useState(false);
  const [idleHidden, setIdleHidden] = useState(false);
  const [scrollingDown, setScrollingDown] = useState(false);

  const rafRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef<number>(0);
  const idsRef = useRef<string[]>(userMessageIds);
  idsRef.current = userMessageIds;

  useEffect(() => {
    setComputedId(null);
    setSuppressed(false);
    setIdleHidden(false);
    setScrollingDown(false);
    lastScrollTopRef.current = 0;
  }, [resetKey]);

  const compute = useCallback(() => {
    rafRef.current = null;
    const root = scrollRef.current;
    if (!root) return;
    const ids = idsRef.current;
    if (ids.length === 0) {
      setComputedId(null);
      return;
    }
    const containerRect = root.getBoundingClientRect();
    const threshold = containerRect.top + TOP_FUDGE_PX;

    let target: string | null = null;
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i];
      const el = root.querySelector(
        `[data-user-msg-id="${CSS.escape(id)}"]`,
      ) as HTMLElement | null;
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom < threshold) {
        target = id;
        break;
      }
    }
    setComputedId((cur) => (cur === target ? cur : target));
  }, [scrollRef]);

  const resetIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    setIdleHidden((cur) => (cur ? false : cur));
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      setIdleHidden(true);
    }, IDLE_HIDE_MS);
  }, []);

  const onScroll = useCallback(() => {
    const root = scrollRef.current;
    if (root) {
      const cur = root.scrollTop;
      const delta = cur - lastScrollTopRef.current;
      if (delta > DIRECTION_DEAD_ZONE_PX) {
        setScrollingDown((prev) => (prev ? prev : true));
      } else if (delta < -DIRECTION_DEAD_ZONE_PX) {
        setScrollingDown((prev) => (prev ? false : prev));
      }
      lastScrollTopRef.current = cur;
    }
    resetIdleTimer();
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(compute);
    }
  }, [compute, resetIdleTimer, scrollRef]);

  const onUserInput = useCallback(() => {
    setSuppressed((cur) => (cur ? false : cur));
  }, []);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;

    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('wheel', onUserInput, { passive: true });
    root.addEventListener('touchstart', onUserInput, { passive: true });

    const ro = new ResizeObserver(() => onScroll());
    ro.observe(root);

    onScroll();

    return () => {
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('wheel', onUserInput);
      root.removeEventListener('touchstart', onUserInput);
      ro.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [scrollRef, onScroll, onUserInput]);

  useNavigationKeyListener(onUserInput);

  useEffect(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(compute);
    }
  }, [userMessageIds, compute]);

  const suppressAfterClick = useCallback(() => {
    setSuppressed(true);
  }, []);

  const displayId =
    suppressed || idleHidden || scrollingDown ? null : computedId;
  return { displayId, suppressAfterClick };
}
