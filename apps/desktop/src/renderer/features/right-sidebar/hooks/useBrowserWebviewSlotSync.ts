import { useLayoutEffect, type RefObject } from 'react';

import {
  browserWebviewPool,
  type BrowserWebviewSlotGeometry,
} from '../lib/browserWebviewPool';

const CLIPPING_OVERFLOW = new Set(['hidden', 'clip', 'scroll', 'auto']);
const TRANSITION_TRACKING_MAX_MS = 600;
const NON_LAYOUT_TRANSITION_PROPERTIES = new Set([
  'color',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'fill',
  'stroke',
  'opacity',
  'box-shadow',
  'text-decoration-color',
]);

function measureSlotGeometry(slot: HTMLElement): BrowserWebviewSlotGeometry | null {
  if (!slot.isConnected) return null;
  const rect = slot.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;

  let visibleLeft = rect.left;
  let visibleTop = rect.top;
  let visibleRight = rect.right;
  let visibleBottom = rect.bottom;

  if (window.innerWidth > 0 && window.innerHeight > 0) {
    visibleLeft = Math.max(visibleLeft, 0);
    visibleTop = Math.max(visibleTop, 0);
    visibleRight = Math.min(visibleRight, window.innerWidth);
    visibleBottom = Math.min(visibleBottom, window.innerHeight);
  }

  let ancestor = slot.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const computed = getComputedStyle(ancestor);
    if (computed.display === 'none' || computed.visibility === 'hidden') return null;
    const clipsX =
      CLIPPING_OVERFLOW.has(computed.overflowX) || CLIPPING_OVERFLOW.has(computed.overflow);
    const clipsY =
      CLIPPING_OVERFLOW.has(computed.overflowY) || CLIPPING_OVERFLOW.has(computed.overflow);
    if (clipsX || clipsY) {
      const ancestorRect = ancestor.getBoundingClientRect();
      if (clipsX) {
        visibleLeft = Math.max(visibleLeft, ancestorRect.left);
        visibleRight = Math.min(visibleRight, ancestorRect.right);
      }
      if (clipsY) {
        visibleTop = Math.max(visibleTop, ancestorRect.top);
        visibleBottom = Math.min(visibleBottom, ancestorRect.bottom);
      }
    }
    ancestor = ancestor.parentElement;
  }

  if (visibleRight - visibleLeft < 1 || visibleBottom - visibleTop < 1) return null;

  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    clipInset: {
      top: Math.max(0, visibleTop - rect.top),
      right: Math.max(0, rect.right - visibleRight),
      bottom: Math.max(0, rect.bottom - visibleBottom),
      left: Math.max(0, visibleLeft - rect.left),
    },
  };
}

export function useBrowserWebviewSlotSync(
  tabId: string,
  wrapper: HTMLDivElement | null,
  slotRef: RefObject<HTMLDivElement | null>,
  visible: boolean,
): void {
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!wrapper) return;
    if (!visible || !slot) {
      browserWebviewPool.park(tabId, slot);
      return;
    }

    let disposed = false;
    let rafId = 0;
    const activeTransitions = new Map<EventTarget, Map<string, number>>();

    const syncNow = () => {
      if (disposed) return;
      if (browserWebviewPool.peek(tabId)?.wrapper !== wrapper) return;
      const geometry = measureSlotGeometry(slot);
      if (!geometry) {
        browserWebviewPool.park(tabId, slot);
        return;
      }
      browserWebviewPool.projectToSlot(tabId, slot, geometry);
    };

    const pruneExpiredTransitions = (now: number): boolean => {
      for (const [target, props] of activeTransitions) {
        for (const [prop, deadline] of props) {
          if (deadline <= now) props.delete(prop);
        }
        if (props.size === 0) activeTransitions.delete(target);
      }
      return activeTransitions.size > 0;
    };

    const tick = () => {
      rafId = 0;
      if (disposed) return;
      syncNow();
      if (pruneExpiredTransitions(performance.now())) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const scheduleSync = () => {
      if (disposed || rafId !== 0) return;
      rafId = requestAnimationFrame(tick);
    };

    const startTransitionTracking = (event: Event) => {
      const target = event.target;
      if (!target) return;
      const propertyName = (event as TransitionEvent).propertyName || '*';
      if (NON_LAYOUT_TRANSITION_PROPERTIES.has(propertyName)) return;
      let props = activeTransitions.get(target);
      if (!props) {
        props = new Map();
        activeTransitions.set(target, props);
      }
      props.set(propertyName, performance.now() + TRANSITION_TRACKING_MAX_MS);
      scheduleSync();
    };

    const stopTransitionTracking = (event: Event) => {
      const target = event.target;
      if (!target) return;
      const propertyName = (event as TransitionEvent).propertyName || '*';
      const props = activeTransitions.get(target);
      if (props) {
        props.delete(propertyName);
        if (props.size === 0) activeTransitions.delete(target);
      }
      if (!NON_LAYOUT_TRANSITION_PROPERTIES.has(propertyName)) {
        syncNow();
      }
    };

    syncNow();

    const resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncNow) : null;
    if (resizeObserver) {
      let node: HTMLElement | null = slot;
      while (node && node !== document.body && node !== document.documentElement) {
        resizeObserver.observe(node);
        node = node.parentElement;
      }
    }

    const intersectionObserver =
      typeof IntersectionObserver === 'function' ? new IntersectionObserver(syncNow) : null;
    intersectionObserver?.observe(slot);

    // Swapping equal-sized panes can move a fully visible slot without resizing it
    // or crossing an intersection threshold. Watch only direct pane reordering.
    const layoutRoot = slot.closest('[data-layout-root]');
    const paneObserver = layoutRoot ? new MutationObserver(syncNow) : null;
    if (layoutRoot) paneObserver?.observe(layoutRoot, { childList: true });

    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        target !== window &&
        target !== document &&
        (!(target instanceof Node) || !target.contains(slot))
      ) {
        return;
      }
      syncNow();
    };

    window.addEventListener('resize', syncNow);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('transitionrun', startTransitionTracking, true);
    document.addEventListener('transitionend', stopTransitionTracking, true);
    document.addEventListener('transitioncancel', stopTransitionTracking, true);

    return () => {
      disposed = true;
      activeTransitions.clear();
      if (rafId !== 0) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      paneObserver?.disconnect();
      window.removeEventListener('resize', syncNow);
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('transitionrun', startTransitionTracking, true);
      document.removeEventListener('transitionend', stopTransitionTracking, true);
      document.removeEventListener('transitioncancel', stopTransitionTracking, true);
      browserWebviewPool.park(tabId, slot);
    };
  }, [slotRef, tabId, visible, wrapper]);
}
