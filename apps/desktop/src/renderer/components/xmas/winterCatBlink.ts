import type { WinterMotionQuery } from './winterReducedMotion';

export function winterCatBlink(el: HTMLElement, reduced: WinterMotionQuery): () => void {
  let timer: number | undefined;
  let running = false;
  let closed = false;
  const blocked = () => reduced.matches || el.matches('[data-motion-paused], [data-no-room], [data-napping], [data-greeting="delighted"], [data-greeting="nuzzle"], [data-greeting="cheek"], [data-greeting="knead"]');
  const stop = () => {
    window.clearTimeout(timer);
    timer = undefined;
    closed = false;
    el.removeAttribute('data-blinking');
  };
  const tick = () => {
    if (blocked()) { sync(); return; }
    closed = !closed;
    el.toggleAttribute('data-blinking', closed);
    timer = window.setTimeout(tick, closed ? 141 : 4_559);
  };
  const sync = () => {
    const next = !blocked();
    if (next === running) return;
    running = next;
    stop();
    if (running) timer = window.setTimeout(tick, 4_277);
  };
  const observer = new MutationObserver(sync);
  observer.observe(el, { attributes: true, attributeFilter: ['data-motion-paused', 'data-no-room', 'data-napping', 'data-greeting'] });
  reduced.addEventListener('change', sync);
  sync();
  return () => {
    observer.disconnect();
    reduced.removeEventListener('change', sync);
    running = false;
    stop();
  };
}
