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
  enabled = true,
}: {
  scrollRef: ScrollRef;
  userMessageIds: readonly string[];
  resetKey?: string;
  enabled?: boolean;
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
  const idsRef = useRef(userMessageIds);
  idsRef.current = userMessageIds;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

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
    if (!root || !enabledRef.current) return;
    const ids = idsRef.current;
    if (ids.length === 0) {
      setComputedId(null);
      return;
    }
    const threshold = root.getBoundingClientRect().top + TOP_FUDGE_PX;
    const target = findPrevUserMessageId(root, ids, threshold);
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
    if (!enabledRef.current) return;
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
    if (!enabledRef.current) return;
    setSuppressed((cur) => (cur ? false : cur));
  }, []);

  useEffect(() => {
    if (!enabled) return;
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
  }, [scrollRef, onScroll, onUserInput, enabled]);

  useNavigationKeyListener(onUserInput, enabled);

  useEffect(() => {
    if (!enabled) return;
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(compute);
    }
  }, [userMessageIds, compute, enabled]);

  const suppressAfterClick = useCallback(() => {
    setSuppressed(true);
  }, []);

  const displayId = !enabled || suppressed || idleHidden || scrollingDown ? null : computedId;
  return { displayId, suppressAfterClick };
}

function findPrevUserMessageId(
  root: HTMLDivElement,
  userMessageIds: readonly string[],
  threshold: number,
): string | null {
  let low = 0;
  let high = userMessageIds.length - 1;
  let targetIndex = -1;
  let targetMounted = false;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const rect = getUserMessageRect(root, userMessageIds[mid]);
    if (!rect || rect.bottom < threshold) {
      targetIndex = mid;
      targetMounted = !!rect;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (targetMounted) return userMessageIds[targetIndex];
  for (let index = targetIndex - 1; index >= 0; index -= 1) {
    const rect = getUserMessageRect(root, userMessageIds[index]);
    if (rect && rect.bottom < threshold) return userMessageIds[index];
  }
  return null;
}

function getUserMessageRect(root: HTMLDivElement, id: string): DOMRect | null {
  return root.querySelector(`[data-user-msg-id="${CSS.escape(id)}"]`)?.getBoundingClientRect() ?? null;
}
