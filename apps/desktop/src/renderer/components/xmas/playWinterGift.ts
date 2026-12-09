import { holdWinterFeedback } from './winterDetachedFeedback';
import { winterReducedMotion } from './winterReducedMotion';

export function finishGiftIfComposerReplaced(button: HTMLButtonElement, fromHover: boolean) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  if (!win || winterReducedMotion(win).matches) return;
  const art = button.querySelector<HTMLElement>(':scope > [data-winter-glyph="gift"]');
  if (!art) return;
  const rect = button.getBoundingClientRect();
  const hoverBurst = fromHover && button.matches(':hover');
  win.requestAnimationFrame(() => {
    if (button.isConnected || doc.hidden || !rect.width || !rect.height) return;
    if (doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest('.composer-send')) return;
    const burst = art.cloneNode(true) as HTMLElement;
    burst.classList.add('ws-gift-feedback');
    Object.assign(burst.style, {
      left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    });
    if (hoverBurst) burst.dataset.hoverBurst = '';
    doc.body.append(burst);
    const events = new AbortController();
    const { signal } = events;
    const cleanup = () => {
      if (signal.aborted) return;
      events.abort();
      burst.remove();
      release();
    };
    const release = holdWinterFeedback(cleanup);
    if (!hoverBurst) {
      const timer = win.setTimeout(cleanup, 1800);
      signal.addEventListener('abort', () => win.clearTimeout(timer), { once: true });
    }
    doc.addEventListener('pointermove', event => {
      if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) cleanup();
    }, { passive: true, signal });
    doc.documentElement.addEventListener('pointerleave', cleanup, { signal });
    doc.addEventListener('visibilitychange', cleanup, { signal });
    win.addEventListener('blur', cleanup, { signal });
    win.addEventListener('resize', cleanup, { signal });
    win.addEventListener('scroll', cleanup, { capture: true, passive: true, signal });
    winterReducedMotion(win).addEventListener('change', cleanup, { signal });
  });
}
