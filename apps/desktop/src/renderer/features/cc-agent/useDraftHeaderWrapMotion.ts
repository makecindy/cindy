import { useLayoutEffect, type RefObject } from 'react';

export function useDraftHeaderWrapMotion(
  rowRef: RefObject<HTMLElement | null>,
  chipsRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null> | null,
  logoHeight: number,
): void {
  useLayoutEffect(() => {
    const row = rowRef.current;
    const chips = chipsRef.current;
    const content = contentRef?.current;
    if (!row || !chips || !content) return;
    const baseMargin = parseFloat(getComputedStyle(content).marginTop) || 0;
    const read = () => ({
      left: chips.offsetLeft,
      top: chips.offsetTop,
      height: chips.offsetHeight,
      contentTop: content.offsetTop,
    });
    let from = read();
    const shifted = () => {
      const style = getComputedStyle(chips);
      const matrix = style.transform === 'none' ? null : new DOMMatrixReadOnly(style.transform);
      const margin = parseFloat(getComputedStyle(content).marginTop) || 0;
      return {
        left: from.left + (matrix?.m41 ?? 0),
        top: from.top + (matrix?.m42 ?? 0),
        height: from.height,
        contentTop: from.contentTop + margin - baseMargin,
      };
    };
    let stacked = chips.offsetTop >= logoHeight;
    let measured = chips.offsetHeight > 0;
    let animations: Animation[] = [];
    const settleBaseline = () => {
      const live = read();
      const margin = parseFloat(getComputedStyle(content).marginTop) || 0;
      from = { ...live, contentTop: live.contentTop - (margin - baseMargin) };
    };
    const observer = new ResizeObserver(() => {
      if (chips.offsetHeight <= 0) {
        measured = false;
        return;
      }
      const next = chips.offsetTop >= logoHeight;
      if (!measured) {
        measured = true;
        stacked = next;
        settleBaseline();
        return;
      }
      if (next === stacked) {
        settleBaseline();
        return;
      }
      const start = animations.length > 0 ? shifted() : from;
      stacked = next;
      for (const animation of animations) animation.cancel();
      animations = [];
      from = read();
      const style = getComputedStyle(chips);
      const token = style.getPropertyValue('--motion-base').trim();
      const duration = (parseFloat(token) || 0) * (token.endsWith('ms') ? 1 : 1000);
      if (!duration || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const easing = style.getPropertyValue('--motion-ease-move').trim() || 'linear';
      const dx = start.left - chips.offsetLeft;
      const dy = start.top - chips.offsetTop;
      const grown = Math.max(0, chips.offsetHeight - start.height);
      const dContent = start.contentTop + grown - content.offsetTop;
      if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
        const corner = stacked ? `translate(${dx}px, 0)` : `translate(0, ${dy}px)`;
        animations.push(
          chips.animate(
            [
              { transform: `translate(${dx}px, ${dy}px)` },
              { transform: corner, offset: 0.5 },
              { transform: 'none' },
            ],
            { duration, easing },
          ),
        );
      }
      if (Math.abs(dContent) >= 0.5) {
        animations.push(
          content.animate(
            [
              { marginTop: `${baseMargin + dContent}px` },
              { marginTop: `${baseMargin + (stacked ? 0 : dContent)}px`, offset: 0.5 },
              { marginTop: `${baseMargin}px` },
            ],
            { duration, easing },
          ),
        );
      }
      const running = animations;
      void Promise.allSettled(running.map((animation) => animation.finished)).then(() => {
        if (animations !== running) return;
        animations = [];
        from = read();
      });
    });
    observer.observe(row);
    observer.observe(chips);
    return () => {
      observer.disconnect();
      for (const animation of animations) animation.cancel();
    };
  }, [rowRef, chipsRef, contentRef, logoHeight]);
}
