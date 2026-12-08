/**
 * companionSidebarVisibility — tracks whether a given companion's avatar is currently
 * visible inside the left sidebar (accounting for sidebar collapse, rail mode, search
 * hiding, section collapse, +N overflow, and scroll position inside the sidebar list).
 *
 * Used by `BotSessionContentHeader` so a live black-cat companion is rendered ONCE on
 * screen at any time: in the sidebar while visible there, and smoothly revealed beside
 * the conversation title when the sidebar is collapsed or scrolled past that companion.
 */
import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';

export function companionPresenceKey(botId: string, deviceId?: string | null): string {
  return deviceId ? `${deviceId}::${botId}` : botId;
}

const instanceVisibility = new Map<string, Map<number, boolean>>();
const listeners = new Set<() => void>();
let nextInstanceId = 1;

function notify(): void {
  listeners.forEach((listener) => listener());
}

function isKeyVisible(key: string): boolean {
  const entries = instanceVisibility.get(key);
  if (!entries) return false;
  for (const visible of entries.values()) {
    if (visible) return true;
  }
  return false;
}

function setInstanceVisible(key: string, instanceId: number, visible: boolean): void {
  const prevVisible = isKeyVisible(key);
  let entries = instanceVisibility.get(key);
  if (!entries) {
    entries = new Map();
    instanceVisibility.set(key, entries);
  }
  entries.set(instanceId, visible);
  if (isKeyVisible(key) !== prevVisible) notify();
}

function removeInstance(key: string, instanceId: number): void {
  const entries = instanceVisibility.get(key);
  if (!entries) return;
  const prevVisible = isKeyVisible(key);
  entries.delete(instanceId);
  if (entries.size === 0) instanceVisibility.delete(key);
  if (isKeyVisible(key) !== prevVisible) notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const CLIPPING_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip', 'overlay']);

function findScrollAncestor(el: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    const style = window.getComputedStyle(cur);
    const overflowY = style.overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function isElementVisibleInSidebar(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.closest('[hidden]')) return false;
  const rect = el.getBoundingClientRect();
  // Hidden / display:none / collapsed-to-zero / unmeasured JSDOM rects
  if (rect.width < 8 || rect.height < 8) return false;

  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (vw > 0 && vh > 0) {
    if (rect.right <= 4 || rect.left >= vw - 4 || rect.bottom <= 4 || rect.top >= vh - 4) {
      return false;
    }
  }

  const ownStyle = window.getComputedStyle(el);
  if (ownStyle.display === 'none' || ownStyle.visibility === 'hidden' || Number(ownStyle.opacity) < 0.05) {
    return false;
  }

  // Walk EVERY ancestor up to and including the sidebar container so nested scroll areas,
  // collapsed SectionCollapse (overflow:hidden; height:0), and collapsed sidebar frames
  // all immediately mark the companion invisible.
  const sidebarEl = el.closest<HTMLElement>('[data-plugin-ui-element="sidebar"]');
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (cur.hidden || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) {
      return false;
    }
    const isClip =
      cur === sidebarEl ||
      CLIPPING_OVERFLOW.has(style.overflowY) ||
      CLIPPING_OVERFLOW.has(style.overflowX);
    if (isClip) {
      const cr = cur.getBoundingClientRect();
      if (cr.width < 8 || cr.height < 8) return false;
      const visLeft = Math.max(rect.left, cr.left);
      const visRight = Math.min(rect.right, cr.right);
      const visTop = Math.max(rect.top, cr.top);
      const visBottom = Math.min(rect.bottom, cr.bottom);
      const visW = visRight - visLeft;
      const visH = visBottom - visTop;
      if (visW < rect.width * 0.35 || visH < rect.height * 0.35) {
        return false;
      }
    }
    if (cur === sidebarEl) break;
    cur = cur.parentElement;
  }

  return true;
}

/**
 * Registers a sidebar companion avatar element and tracks whether it is currently
 * visible within the sidebar viewport (handles scroll, collapse, rail, search hide).
 */
export function useReportSidebarCompanionVisibility(
  presenceKey: string | undefined,
  elementRef: RefObject<HTMLElement | null>,
): boolean {
  const [instanceId] = useState(() => nextInstanceId++);
  const [visible, setVisible] = useState(false);

  useLayoutEffect(() => {
    if (!presenceKey) return;
    const el = elementRef.current;
    if (!el || typeof window === 'undefined') return;

    const scrollRoot = findScrollAncestor(el);
    const sidebarEl = el.closest<HTMLElement>('[data-plugin-ui-element="sidebar"]');

    const evaluate = () => {
      const next = isElementVisibleInSidebar(el);
      setVisible(next);
      setInstanceVisible(presenceKey, instanceId, next);
    };

    evaluate();

    const observers: Array<{ disconnect: () => void }> = [];
    if (typeof IntersectionObserver !== 'undefined') {
      const ioViewport = new IntersectionObserver(evaluate, { threshold: [0, 0.35, 0.8] });
      ioViewport.observe(el);
      observers.push(ioViewport);
      if (scrollRoot) {
        const ioScroll = new IntersectionObserver(evaluate, {
          root: scrollRoot,
          threshold: [0, 0.35, 0.8],
        });
        ioScroll.observe(el);
        observers.push(ioScroll);
      }
    }

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(evaluate);
      ro.observe(el);
      if (scrollRoot) ro.observe(scrollRoot);
      if (sidebarEl && sidebarEl !== scrollRoot) ro.observe(sidebarEl);
      observers.push(ro);
    }

    if (typeof MutationObserver !== 'undefined' && sidebarEl) {
      const mo = new MutationObserver(evaluate);
      mo.observe(sidebarEl, {
        attributes: true,
        attributeFilter: ['hidden', 'class', 'style', 'aria-hidden'],
        subtree: true,
      });
      observers.push(mo);
    }

    // Capture-phase scroll listener catches EVERY scrollable ancestor in the sidebar hierarchy.
    window.addEventListener('scroll', evaluate, { capture: true, passive: true });
    scrollRoot?.addEventListener('scroll', evaluate, { passive: true });
    sidebarEl?.addEventListener('transitionend', evaluate);
    window.addEventListener('resize', evaluate, { passive: true });

    return () => {
      for (const obs of observers) obs.disconnect();
      window.removeEventListener('scroll', evaluate, { capture: true });
      scrollRoot?.removeEventListener('scroll', evaluate);
      sidebarEl?.removeEventListener('transitionend', evaluate);
      window.removeEventListener('resize', evaluate);
      removeInstance(presenceKey, instanceId);
    };
  }, [presenceKey, elementRef, instanceId]);
  return !presenceKey || visible;
}

export function useIsCompanionVisibleInSidebar(presenceKey: string | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => Boolean(presenceKey && isKeyVisible(presenceKey)),
    () => false,
  );
}

/** Test-only helpers to simulate sidebar visibility transitions deterministically in JSDOM. */
const TEST_INSTANCE_ID = -1;
export function setSidebarCompanionVisibleForTest(presenceKey: string, visible: boolean): void {
  setInstanceVisible(presenceKey, TEST_INSTANCE_ID, visible);
}
export function resetSidebarCompanionVisibilityForTest(): void {
  instanceVisibility.clear();
  notify();
}
