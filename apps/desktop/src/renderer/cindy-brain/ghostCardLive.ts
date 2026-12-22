import { alignFrameWithGate, HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';

const LIVE_SELECTOR = '[data-ghost-live]';
const PULSE_MS = 1800;

export function startGhostCardLiveIndicators(
  doc: Document,
  frame: HTMLIFrameElement,
  reducedMotion: () => boolean = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
): () => void {
  const targets = Array.from(doc.querySelectorAll<HTMLElement>(LIVE_SELECTOR));
  if (!targets.length || reducedMotion()) return () => {};
  const animations = targets.map((el) =>
    el.animate(
      [
        { transform: 'scale(1)', opacity: 0.55 },
        { transform: 'scale(2.6)', opacity: 0 },
      ],
      { duration: PULSE_MS, iterations: Infinity, easing: 'cubic-bezier(0, 0, 0.2, 1)' },
    ),
  );
  const hostDoc = frame.ownerDocument;
  if (hostDoc?.defaultView) alignFrameWithGate(doc, hostDoc, hostDoc.defaultView);
  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      for (const animation of animations) {
        const hidden = hostDoc?.documentElement?.hasAttribute(HIDDEN_ANIMATION_ATTR) === true;
        if (visible && !hidden && animation.playState === 'paused') animation.play();
        else if (!visible && animation.playState === 'running') animation.pause();
      }
    });
    observer.observe(frame);
  }
  return () => {
    observer?.disconnect();
    for (const animation of animations) animation.cancel();
  };
}
