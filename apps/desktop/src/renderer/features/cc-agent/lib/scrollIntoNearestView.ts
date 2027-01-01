import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { noteSidebarProgrammaticScroll } from './sidebarScrollAnchor';

export function scrollIntoNearestView(el: Element | null | undefined): void {
  if (!el) return;
  noteSidebarProgrammaticScroll();
  el.scrollIntoView({
    block: 'nearest',
    behavior: scrollBehavior(),
  });
}

function scrollBehavior(): ScrollBehavior {
  const reduceMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  return reduceMotion ? 'auto' : 'smooth';
}

export const SIDEBAR_TOP_FADE_PX = 24;

export function scrollSidebarRowToCenter(container: HTMLElement, row: HTMLElement): void {
  const view = container.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  const padding = Number.parseFloat(container.style.scrollPaddingTop) || 0;
  const top = view.top + padding + SIDEBAR_TOP_FADE_PX;
  const delta = (rect.top + rect.bottom - top - view.bottom) / 2;
  noteSidebarProgrammaticScroll();
  container.scrollTo({ top: container.scrollTop + delta, behavior: scrollBehavior() });
}

export function scrollProjectGroupIntoView(
  container: HTMLElement | null | undefined,
  group: Element | null | undefined,
): void {
  if (!container || !group) return;
  const view = container.getBoundingClientRect();
  const scrollPadding = Number.parseFloat(container.style.scrollPaddingTop) || 0;
  const top = view.top + scrollPadding + SIDEBAR_TOP_FADE_PX;
  const groupRect = group.getBoundingClientRect();
  const headerRect = (group.querySelector('[data-project-header]') ?? group).getBoundingClientRect();
  let delta = 0;
  if (groupRect.height <= view.bottom - top) {
    if (groupRect.top < top) delta = groupRect.top - top;
    else if (groupRect.bottom > view.bottom) delta = groupRect.bottom - view.bottom;
  } else if (headerRect.top < top || headerRect.bottom > view.bottom) {
    delta = headerRect.top - top;
  }
  if (delta === 0) return;
  noteSidebarProgrammaticScroll();
  container.scrollTo({ top: container.scrollTop + delta, behavior: scrollBehavior() });
}

let activeTaskUnpinnedInCommit: string | null = null;

export function useMarkActiveTaskUnpinned(sessionId: string | undefined, pinned: boolean): void {
  const previous = useRef({ sessionId, pinned });
  useLayoutEffect(() => {
    const was = previous.current;
    previous.current = { sessionId, pinned };
    if (sessionId && was.sessionId === sessionId && was.pinned && !pinned) {
      activeTaskUnpinnedInCommit = sessionId;
    }
  }, [sessionId, pinned]);
  useEffect(() => {
    activeTaskUnpinnedInCommit = null;
  }, [sessionId, pinned]);
}

export function useScrollActiveRowIntoView(
  ref: RefObject<Element | null>,
  isActive: boolean,
  { navigationOnly, inboxMode }: { navigationOnly: boolean; inboxMode: boolean },
): void {
  const mounted = useRef(false);
  useEffect(() => {
    const mounting = !mounted.current;
    mounted.current = true;
    const row = ref.current;
    if (!row || !isActive || navigationOnly || (mounting && inboxMode)) return;
    if (row.closest('[data-sidebar-locating]')) return;
    const sessionId = row.getAttribute('data-session-id');
    if (mounting && sessionId != null && sessionId === activeTaskUnpinnedInCommit) return;
    const focusedRow = row.ownerDocument.activeElement?.closest('[data-sidebar-session-row="true"]');
    if (focusedRow && focusedRow !== row &&
        focusedRow.getAttribute('data-session-id') === sessionId) return;
    const frame = requestAnimationFrame(() => {
      if (ref.current === row && row.isConnected) scrollIntoNearestView(row);
    });
    return () => cancelAnimationFrame(frame);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);
}
