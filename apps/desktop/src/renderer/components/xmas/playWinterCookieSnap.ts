import './winter-cookie-snap.css';
import { holdWinterFeedback } from './winterDetachedFeedback';

export const COOKIE_SNAP_MS = 1400;

const active = new WeakMap<Document, () => void>();

export function finishCookieSnapIfComposerReplaced(button: HTMLButtonElement, fromHover: boolean) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  if (!win || doc.hidden) return;
  const art = button.querySelector<HTMLElement>(':scope > [data-winter-glyph="cookie"]');
  if (!art) return;
  const rect = button.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  win.requestAnimationFrame(() => {
    if (button.isConnected || doc.hidden) return;
    if (doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest('.composer-send')) return;

    active.get(doc)?.();

    const burst = doc.createElement('span');
    burst.className = 'winter-send-art ws-snap-feedback';
    burst.setAttribute('aria-hidden', 'true');
    const leftHalf = doc.createElement('i');
    leftHalf.className = 'ws-snap-half ws-snap-left';
    const rightHalf = doc.createElement('i');
    rightHalf.className = 'ws-snap-half ws-snap-right';
    burst.append(leftHalf, rightHalf);
    Object.assign(burst.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    doc.body.append(burst);

    const events = new AbortController();
    const { signal } = events;
    const cleanup = () => {
      if (signal.aborted) return;
      events.abort();
      burst.remove();
      release();
      if (active.get(doc) === cleanup) active.delete(doc);
    };
    const release = holdWinterFeedback(cleanup);
    if (!fromHover) {
      const timer = win.setTimeout(cleanup, COOKIE_SNAP_MS);
      signal.addEventListener('abort', () => win.clearTimeout(timer), { once: true });
    }
    active.set(doc, cleanup);
    doc.addEventListener('pointermove', (event) => {
      if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) {
        cleanup();
      }
    }, { passive: true, signal });
    doc.documentElement.addEventListener('pointerleave', cleanup, { signal });
    doc.addEventListener('visibilitychange', cleanup, { signal });
    win.addEventListener('blur', cleanup, { signal });
  });
}
