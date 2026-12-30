import { Component, useLayoutEffect, useRef, type RefObject } from 'react';

import { isSortableSettling } from '@/components/sidebar/SortableList';
import {
  COLLAPSE_TRANSITION_PROPERTY,
  INTERACTION_ANCHOR_MS,
  SORT_SETTLE_MS,
  TRANSITION_ANCHOR_MAX_MS,
  USER_SCROLL_SETTLE_MS,
  captureSidebarScrollSnapshot,
  focusedSidebarAnchor,
  hasSidebarLayoutMutation,
  isScrolledToTop,
  sidebarInteractionAnchor,
  sidebarProgrammaticScrollAt,
  sidebarProgrammaticScrollSeq,
  sidebarScrollCorrection,
  type SidebarScrollSnapshot,
} from '../lib/sidebarScrollAnchor';

export interface SidebarScrollAnchorTracker {
  listRef: RefObject<HTMLElement | null>;
  disabled: boolean;
  knownAtTop: boolean;
  seenProgrammaticScrollSeq: number;
  pointerClientY: number | null;
  lastUserScrollAt: number;
  interaction: { element: Element; at: number } | null;
  correctedScrollTop: number | null;
  capturing: boolean;
  snapshot: SidebarScrollSnapshot | null;
  mutationObserver: MutationObserver | null;
}

function anchoringSuspended(tracker: SidebarScrollAnchorTracker, now: number): boolean {
  return (
    tracker.disabled ||
    now - tracker.lastUserScrollAt < USER_SCROLL_SETTLE_MS ||
    now - sidebarProgrammaticScrollAt() < USER_SCROLL_SETTLE_MS ||
    isSortableSettling(now, SORT_SETTLE_MS)
  );
}

function captureAnchor(tracker: SidebarScrollAnchorTracker, list: HTMLElement, now: number): SidebarScrollSnapshot | null {
  const programmaticSeq = sidebarProgrammaticScrollSeq();
  if (programmaticSeq !== tracker.seenProgrammaticScrollSeq) {
    tracker.seenProgrammaticScrollSeq = programmaticSeq;
    tracker.knownAtTop = false;
  }
  if (anchoringSuspended(tracker, now)) return null;
  if (tracker.knownAtTop) return null;
  if (isScrolledToTop(list.scrollTop)) {
    tracker.knownAtTop = true;
    return null;
  }
  const interaction = tracker.interaction;
  const interacted =
    interaction && now - interaction.at <= INTERACTION_ANCHOR_MS && interaction.element.isConnected
      ? interaction.element
      : null;
  return captureSidebarScrollSnapshot(list, {
    pointerClientY: tracker.pointerClientY,
    preferredElement: interacted ?? focusedSidebarAnchor(list),
  });
}

function applyAnchor(tracker: SidebarScrollAnchorTracker, list: HTMLElement, snapshot: SidebarScrollSnapshot): void {
  const next = sidebarScrollCorrection(list, snapshot);
  if (next === null) return;
  tracker.correctedScrollTop = next;
  list.scrollTop = next;
}

function beginSidebarCommit(tracker: SidebarScrollAnchorTracker): void {
  if (tracker.capturing) return;
  tracker.capturing = true;
  tracker.snapshot = null;
  queueMicrotask(() => {
    tracker.capturing = false;
    tracker.snapshot = null;
  });
  tracker.mutationObserver?.takeRecords();
  const list = tracker.listRef.current;
  if (list) tracker.snapshot = captureAnchor(tracker, list, performance.now());
}

function finishSidebarCommit(tracker: SidebarScrollAnchorTracker): void {
  if (!tracker.capturing) return;
  tracker.capturing = false;
  const snapshot = tracker.snapshot;
  tracker.snapshot = null;
  const list = tracker.listRef.current;
  if (!snapshot || !list) return;
  if (tracker.mutationObserver && !hasSidebarLayoutMutation(tracker.mutationObserver.takeRecords())) {
    return;
  }
  applyAnchor(tracker, list, snapshot);
}

class SidebarScrollAnchorCommitProbe extends Component<{ tracker: SidebarScrollAnchorTracker }> {
  getSnapshotBeforeUpdate(): null {
    beginSidebarCommit(this.props.tracker);
    return null;
  }

  componentDidUpdate(): void {
    finishSidebarCommit(this.props.tracker);
  }

  render() {
    return null;
  }
}

export function SidebarScrollAnchorProbe({ tracker }: { tracker: SidebarScrollAnchorTracker | undefined }) {
  return tracker ? <SidebarScrollAnchorCommitProbe tracker={tracker} /> : null;
}

const USER_SCROLL_INPUTS = ['wheel', 'touchmove'] as const;

function isCollapseTransition(event: Event): boolean {
  return (event as TransitionEvent).propertyName === COLLAPSE_TRANSITION_PROPERTY;
}

export function useSidebarScrollAnchor(
  listRef: RefObject<HTMLElement | null>,
  { disabled }: { disabled: boolean },
): SidebarScrollAnchorTracker {
  const trackerRef = useRef<SidebarScrollAnchorTracker | null>(null);
  trackerRef.current ??= {
    listRef,
    disabled,
    knownAtTop: false,
    seenProgrammaticScrollSeq: sidebarProgrammaticScrollSeq(),
    pointerClientY: null,
    lastUserScrollAt: Number.NEGATIVE_INFINITY,
    interaction: null,
    correctedScrollTop: null,
    capturing: false,
    snapshot: null,
    mutationObserver: null,
  };
  const tracker = trackerRef.current;
  if (tracker.disabled && !disabled) {
    tracker.knownAtTop = false;
  }
  tracker.disabled = disabled;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const mutationObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(() => undefined) : null;
    mutationObserver?.observe(list, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'class',
        'style',
        'hidden',
        'aria-hidden',
        'aria-expanded',
        'open',
        'data-scroll-key',
        'data-state',
        'data-sidebar-section-collapsed',
      ],
      attributeOldValue: true,
    });
    tracker.mutationObserver = mutationObserver;
    let lastScrollTop = list.scrollTop;
    tracker.knownAtTop = isScrolledToTop(lastScrollTop);
    tracker.seenProgrammaticScrollSeq = sidebarProgrammaticScrollSeq();
    const transitioning = new Set<EventTarget>();
    let transitionDeadline = Number.NEGATIVE_INFINITY;
    let frameSnapshot: SidebarScrollSnapshot | null = null;
    let frame = 0;
    const onPointerMove = (event: PointerEvent) => {
      tracker.pointerClientY = event.pointerType === 'touch' ? null : event.clientY;
    };
    const onPointerLeave = () => {
      tracker.pointerClientY = null;
    };
    const markUserScroll = () => {
      tracker.lastUserScrollAt = performance.now();
      tracker.knownAtTop = false;
    };
    const onScroll = () => {
      const currentScrollTop = list.scrollTop;
      const corrected = tracker.correctedScrollTop;
      tracker.correctedScrollTop = null;
      const ownCorrection = corrected !== null && Math.abs(currentScrollTop - corrected) < 1;
      if (!ownCorrection && Math.abs(currentScrollTop - lastScrollTop) >= 1) markUserScroll();
      lastScrollTop = currentScrollTop;
      tracker.knownAtTop = isScrolledToTop(currentScrollTop);
    };
    const markInteraction = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const element = sidebarInteractionAnchor(list, event.target);
      tracker.interaction = element ? { element, at: performance.now() } : null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') markInteraction(event);
    };
    const followTransition = () => {
      frame = 0;
      const now = performance.now();
      if (
        frameSnapshot &&
        !anchoringSuspended(tracker, now) &&
        !isScrolledToTop(list.scrollTop) &&
        Math.abs(list.scrollTop - frameSnapshot.scrollTop) < 1
      ) {
        applyAnchor(tracker, list, frameSnapshot);
      }
      for (const target of transitioning) {
        if (!(target instanceof Node) || !target.isConnected) transitioning.delete(target);
      }
      if (transitioning.size === 0 || now > transitionDeadline) {
        transitioning.clear();
        frameSnapshot = null;
        return;
      }
      frameSnapshot = captureAnchor(tracker, list, now);
      frame = requestAnimationFrame(followTransition);
    };
    const onTransitionRun = (event: Event) => {
      if (!isCollapseTransition(event) || !event.target) return;
      transitioning.add(event.target);
      const now = performance.now();
      transitionDeadline = now + TRANSITION_ANCHOR_MAX_MS;
      if (frame !== 0) return;
      frameSnapshot = captureAnchor(tracker, list, now);
      frame = requestAnimationFrame(followTransition);
    };
    const onTransitionEnd = (event: Event) => {
      if (isCollapseTransition(event) && event.target) transitioning.delete(event.target);
    };
    list.addEventListener('pointermove', onPointerMove, { passive: true });
    list.addEventListener('pointerleave', onPointerLeave, { passive: true });
    list.addEventListener('scroll', onScroll, { passive: true });
    list.addEventListener('click', markInteraction, { capture: true });
    list.addEventListener('keydown', onKeyDown, { capture: true });
    list.addEventListener('transitionrun', onTransitionRun);
    list.addEventListener('transitionend', onTransitionEnd);
    list.addEventListener('transitioncancel', onTransitionEnd);
    for (const type of USER_SCROLL_INPUTS) list.addEventListener(type, markUserScroll, { passive: true });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      mutationObserver?.disconnect();
      if (tracker.mutationObserver === mutationObserver) tracker.mutationObserver = null;
      list.removeEventListener('pointermove', onPointerMove);
      list.removeEventListener('pointerleave', onPointerLeave);
      list.removeEventListener('scroll', onScroll);
      list.removeEventListener('click', markInteraction, { capture: true });
      list.removeEventListener('keydown', onKeyDown, { capture: true });
      list.removeEventListener('transitionrun', onTransitionRun);
      list.removeEventListener('transitionend', onTransitionEnd);
      list.removeEventListener('transitioncancel', onTransitionEnd);
      for (const type of USER_SCROLL_INPUTS) list.removeEventListener(type, markUserScroll);
    };
  }, [listRef, tracker]);

  return tracker;
}
