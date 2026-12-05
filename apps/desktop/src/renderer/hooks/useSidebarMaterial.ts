import { useLayoutEffect, type RefObject } from 'react';

const GEOMETRY_TRANSITION_PROPS = new Set([
  'width',
  'transform',
  'translate',
  'left',
  'right',
  'margin-left',
  'flex-basis',
  'max-width',
  'min-width',
]);

/** The native material follows the painted sidebar, including intermediate
 * collapse/peek frames. No polling when idle, and no persisted geometry. */
export function useSidebarMaterial(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = ref.current;
    const theme = window.electronAPI?.theme;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const send = window.electronAPI?.platform === 'darwin' ? theme?.setSidebarWidth : undefined;
    let lastWidth = -1;
    let frame = 0;
    let activeMotions = 0;
    let unchangedFrames = 0;
    const sync = (): boolean => {
      const rect = element.getBoundingClientRect();
      // Left-anchored peek slides partly outside the viewport. Clip the material
      // to the visible portion rather than keeping the expanded-width rectangle.
      // Round to integer CSS px so ease-out tails do not emit sub-pixel noise to :root / IPC.
      const width = rect.height > 0
        ? Math.round(Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(0, rect.left)))
        : 0;
      if (width === lastWidth) return false;
      lastWidth = width;
      // The shared veil must leave this area clear; otherwise a 0%-transparent
      // main background paints over the native sidebar before it can be seen.
      root.style.setProperty('--sidebar-visible-width', `${width}px`);
      send?.(width);
      return true;
    };
    const tick = () => {
      frame = 0;
      // Check getAnimations() only as a fallback BEFORE sync() writes to :root:
      // calling getAnimations() immediately after mutating documentElement.style
      // forces a synchronous full-document UpdateLayoutTree across every node.
      if (activeMotions > 0 && unchangedFrames >= 2) {
        const stillRunning = element.getAnimations?.().some(animation => animation.playState === 'running') ?? false;
        if (!stillRunning) {
          activeMotions = 0;
          unchangedFrames = 0;
          sync();
          return;
        }
      }
      const changed = sync();
      unchangedFrames = changed ? 0 : unchangedFrames + 1;
      if (activeMotions > 0) {
        frame = requestAnimationFrame(tick);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const finishMotion = () => {
      activeMotions = Math.max(0, activeMotions - 1);
      if (activeMotions === 0) {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        sync();
      }
    };
    // transitionrun / animationstart bubble from every descendant inside the
    // sidebar (row hovers, breathing status dots, spinners, title marquees).
    // Only track geometry transitions/animations owned by the sidebar itself.
    const onTransitionRun = (event: TransitionEvent) => {
      if (event.target !== element) return;
      if (event.propertyName && !GEOMETRY_TRANSITION_PROPS.has(event.propertyName)) return;
      activeMotions++;
      unchangedFrames = 0;
      schedule();
    };
    const onTransitionDone = (event: TransitionEvent) => {
      if (event.target !== element) return;
      if (event.propertyName && !GEOMETRY_TRANSITION_PROPS.has(event.propertyName)) return;
      finishMotion();
    };
    const onAnimationStart = (event: AnimationEvent) => {
      if (event.target !== element) return;
      activeMotions++;
      unchangedFrames = 0;
      schedule();
    };
    const onAnimationDone = (event: AnimationEvent) => {
      if (event.target !== element) return;
      finishMotion();
    };
    const observer = new ResizeObserver(() => {
      // During own geometry transitions the rAF loop already syncs every frame;
      // deferring to schedule() avoids a duplicate getBoundingClientRect() per frame.
      if (activeMotions > 0) {
        schedule();
      } else {
        sync();
      }
    });
    observer.observe(element);
    element.addEventListener('transitionrun', onTransitionRun);
    element.addEventListener('transitionend', onTransitionDone);
    element.addEventListener('transitioncancel', onTransitionDone);
    element.addEventListener('animationstart', onAnimationStart);
    element.addEventListener('animationend', onAnimationDone);
    element.addEventListener('animationcancel', onAnimationDone);
    window.addEventListener('resize', sync);
    sync();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      element.removeEventListener('transitionrun', onTransitionRun);
      element.removeEventListener('transitionend', onTransitionDone);
      element.removeEventListener('transitioncancel', onTransitionDone);
      element.removeEventListener('animationstart', onAnimationStart);
      element.removeEventListener('animationend', onAnimationDone);
      element.removeEventListener('animationcancel', onAnimationDone);
      window.removeEventListener('resize', sync);
      root.style.removeProperty('--sidebar-visible-width');
      send?.(0);
    };
  }, [ref]);
}
