import { useEffect, useRef } from 'react';

/** Preserve the visible content below a review while its occupied height changes. */
export function useReviewScrollAnchor() {
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);

  return (region: HTMLElement | null) => {
    stop.current?.();
    if (!region) return;
    let scroller = region.parentElement;
    while (scroller && (!/^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY)
      || scroller.scrollHeight <= scroller.clientHeight)) scroller = scroller.parentElement;
    const viewport = scroller ?? document.scrollingElement;
    if (!viewport || viewport.scrollTop <= 0) return;

    const position = () => region.getBoundingClientRect().bottom - (scroller?.getBoundingClientRect().top ?? 0);
    const original = position();
    if (original >= viewport.clientHeight) return;

    const observer = new ResizeObserver(() => {
      const delta = position() - original;
      // Chromium may already have compensated via native scroll anchoring.
      if (Math.abs(delta) >= 1) viewport.scrollBy({ top: delta, behavior: 'instant' });
    });
    const target = scroller ?? document;
    const finish = () => {
      observer.disconnect();
      clearTimeout(timeout);
      target.removeEventListener('wheel', finish);
      target.removeEventListener('touchmove', finish);
      target.removeEventListener('pointerdown', finish);
      stop.current = undefined;
    };
    const timeout = setTimeout(finish, 320);
    stop.current = finish;
    target.addEventListener('wheel', finish, { passive: true });
    target.addEventListener('touchmove', finish, { passive: true });
    target.addEventListener('pointerdown', finish, { passive: true });
    observer.observe(region);
  };
}
