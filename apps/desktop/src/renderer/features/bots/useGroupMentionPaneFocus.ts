import { useLayoutEffect, useState, type RefObject } from 'react';
import { hasOpenLightboxLayer, subscribeLightboxLayerPresence } from '@/lib/lightboxLayer';

const PANE_READING_EVENT = 'cindy:group-mention-pane-reading';
const pendingLayoutClaims = new WeakMap<Document, { target: HTMLElement; focused: Element | null }>();
let readingIntentClock = 0;
let lastReadingPause = 0;

export function captureGroupMentionReadingIntent(): number {
  readingIntentClock = Math.max(readingIntentClock + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000));
  return readingIntentClock;
}

export function invalidateGroupMentionReadingIntent(): void {
  lastReadingPause = captureGroupMentionReadingIntent();
}

export function canResumeGroupMentionReading(intent: number | undefined): boolean {
  return !hasOpenLightboxLayer() && (intent === undefined || intent > lastReadingPause);
}

export function useGroupMentionReadingPreviewGuard(): void {
  useLayoutEffect(() => subscribeLightboxLayerPresence(() => {
    if (hasOpenLightboxLayer()) invalidateGroupMentionReadingIntent();
  }), []);
}

export function claimGroupMentionPaneReading(target: HTMLElement) {
  const doc = target.ownerDocument;
  const claim = { target, focused: doc.activeElement };
  pendingLayoutClaims.set(doc, claim);
  queueMicrotask(() => {
    if (pendingLayoutClaims.get(doc) === claim) pendingLayoutClaims.delete(doc);
  });
  target.dispatchEvent(new Event(PANE_READING_EVENT, { bubbles: true }));
}

export function useGroupMentionPaneFocus(anchor: RefObject<HTMLElement | null>, pane: 'main' | 'aside', panelKey: string | null) {
  const [active, setActive] = useState(pane === 'aside');
  useLayoutEffect(() => {
    if (!panelKey) return;
    const doc = anchor.current?.ownerDocument ?? document;
    const contains = (target: EventTarget | null) => target instanceof Node && !!anchor.current?.closest(pane)?.contains(target);
    const focused = doc.activeElement;
    const claim = pendingLayoutClaims.get(doc);
    const target = claim?.target.isConnected && claim.focused === focused ? claim.target : focused;
    setActive(target && target !== doc.body ? contains(target) : pane === 'aside');
    const track = (event: Event) => {
      if (event.type !== PANE_READING_EVENT) pendingLayoutClaims.delete(doc);
      setActive(contains(event.target));
    };
    doc.addEventListener('focusin', track, true);
    doc.addEventListener('pointerdown', track, true);
    doc.addEventListener('wheel', track, { capture: true, passive: true });
    doc.addEventListener(PANE_READING_EVENT, track, true);
    return () => {
      doc.removeEventListener('focusin', track, true);
      doc.removeEventListener('pointerdown', track, true);
      doc.removeEventListener('wheel', track, true);
      doc.removeEventListener(PANE_READING_EVENT, track, true);
    };
  }, [anchor, pane, panelKey]);
  return !panelKey || active;
}
