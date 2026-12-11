import { groupMentionRevealDelta } from '@cindy/maker-shared/botGroupMentions';

const FLASH_MS = 2000;
const PADDING = 4;

const activeFlashes = new WeakMap<HTMLElement, () => void>();

export function groupMessageBounds(row: HTMLElement): { top: number; bottom: number } {
  const parts = [...row.querySelectorAll<HTMLElement>('[data-group-locate-part]')]
    .filter(part => part.getClientRects().length > 0 && getComputedStyle(part).visibility === 'visible')
    .map(part => part.getBoundingClientRect())
    .filter(rect => rect.height > 0 && rect.width > 0);
  const bounds = row.getBoundingClientRect();
  return parts.length
    ? { top: Math.min(...parts.map(part => part.top)), bottom: Math.max(...parts.map(part => part.bottom)) }
    : { top: bounds.top, bottom: bounds.bottom };
}

function revealDelta(scroller: HTMLElement, bounds: { top: number; bottom: number }) {
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return groupMentionRevealDelta(bounds, { top, bottom: top + scroller.clientHeight });
}

export function locateGroupMessage(scroller: HTMLElement, target: HTMLElement): boolean {
  const row = target.closest<HTMLElement>('[data-bot-group-message-id]');
  let overlay = row?.querySelector<HTMLElement>('[data-group-locate-highlight]');
  if (!row || !overlay || !scroller.contains(row)) return false;
  const bounds = groupMessageBounds(row);
  const delta = revealDelta(scroller, bounds);
  if (delta === null) return false;
  activeFlashes.get(scroller)?.();
  const paint = (current: HTMLElement, measured: { top: number; bottom: number }) => {
    if (!overlay) return;
    overlay.style.top = `${measured.top - current.getBoundingClientRect().top - PADDING}px`;
    overlay.style.height = `${measured.bottom - measured.top + PADDING * 2}px`;
    overlay.hidden = false;
  };
  const reveal = (distance: number) => {
    const offset = Math.max(0, Math.min(scroller.scrollTop + distance, scroller.scrollHeight - scroller.clientHeight));
    if (distance !== 0 && Math.abs(offset - scroller.scrollTop) > 0.5) scroller.scrollTop = offset;
  };
  paint(row, bounds);
  reveal(delta);
  let frame = 0;
  let passes = 0;
  let mayScroll = delta !== 0;
  const stopCorrection = () => { mayScroll = false; };
  const correct = () => {
    const current = [...scroller.querySelectorAll<HTMLElement>('[data-bot-group-message-id]')]
      .find(element => element.dataset.botGroupMessageId === row.dataset.botGroupMessageId);
    const currentOverlay = current?.querySelector<HTMLElement>('[data-group-locate-highlight]');
    if (current && currentOverlay) {
      if (currentOverlay !== overlay) { if (overlay) overlay.hidden = true; overlay = currentOverlay; }
      const measured = groupMessageBounds(current);
      paint(current, measured);
      const correction = mayScroll ? revealDelta(scroller, measured) : null;
      if (correction !== null) reveal(correction);
    }
    if (++passes < 8) frame = requestAnimationFrame(correct);
  };
  frame = requestAnimationFrame(correct);
  scroller.addEventListener('pointerdown', stopCorrection, { once: true });
  scroller.addEventListener('wheel', stopCorrection, { once: true });
  let timer: ReturnType<typeof setTimeout>;
  const release = () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    scroller.removeEventListener('pointerdown', stopCorrection);
    scroller.removeEventListener('wheel', stopCorrection);
    if (overlay) overlay.hidden = true;
    if (activeFlashes.get(scroller) === release) activeFlashes.delete(scroller);
  };
  activeFlashes.set(scroller, release);
  timer = setTimeout(release, FLASH_MS);
  return true;
}
