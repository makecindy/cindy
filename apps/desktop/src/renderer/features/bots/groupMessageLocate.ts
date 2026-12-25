import { groupMentionRevealDelta } from '@cindy/maker-shared/botGroupMentions';

export const GROUP_LOCATE_FLASH_MS = 2000;
export const GROUP_LOCATE_PADDING_PX = 4;

export type GroupMessageLocateAlign = 'nearest' | 'center';

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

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

function revealDelta(
  scroller: HTMLElement,
  bounds: { top: number; bottom: number },
  align: GroupMessageLocateAlign,
): number | null {
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  if (align === 'nearest') return groupMentionRevealDelta(bounds, { top, bottom });
  if (![bounds.top, bounds.bottom, top, bottom].every(Number.isFinite)
    || bounds.bottom <= bounds.top || bottom <= top) return null;
  const height = bounds.bottom - bounds.top;
  const viewportHeight = bottom - top;
  const raw = height >= viewportHeight
    ? bounds.top - top
    : (bounds.top + bounds.bottom) / 2 - (top + bottom) / 2;
  return Math.abs(raw) <= 0.5 ? 0 : raw;
}

export function locateGroupMessage(
  scroller: HTMLElement,
  target: HTMLElement,
  options?: { align?: GroupMessageLocateAlign; isFollowing?: () => boolean },
): boolean {
  const align = options?.align ?? 'nearest';
  const row = target.closest<HTMLElement>('[data-bot-group-message-id]');
  let overlay = row?.querySelector<HTMLElement>('[data-group-locate-highlight]');
  if (!row || !overlay || !scroller.contains(row)) return false;
  const bounds = groupMessageBounds(row);
  const delta = revealDelta(scroller, bounds, align);
  if (delta === null && align === 'nearest') return false;
  activeFlashes.get(scroller)?.();
  const applyGeometry = (current: HTMLElement, measured: { top: number; bottom: number }) => {
    if (!overlay) return;
    if (measured.bottom > measured.top) {
      overlay.style.top = `${measured.top - current.getBoundingClientRect().top - GROUP_LOCATE_PADDING_PX}px`;
      overlay.style.height = `${measured.bottom - measured.top + GROUP_LOCATE_PADDING_PX * 2}px`;
    } else {
      overlay.style.top = `${-GROUP_LOCATE_PADDING_PX}px`;
      overlay.style.height = `calc(100% + ${GROUP_LOCATE_PADDING_PX * 2}px)`;
    }
  };
  const showOverlay = () => {
    if (!overlay) return;
    overlay.hidden = true;
    void overlay.offsetWidth;
    overlay.hidden = false;
  };
  const reveal = (distance: number) => {
    const offset = Math.max(0, Math.min(scroller.scrollTop + distance, scroller.scrollHeight - scroller.clientHeight));
    if (distance !== 0 && Math.abs(offset - scroller.scrollTop) > 0.5) scroller.scrollTop = offset;
  };
  applyGeometry(row, bounds);
  showOverlay();
  if (delta !== null) {
    reveal(delta);
  } else if (scroller.clientHeight <= 0) {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    target.scrollIntoView?.({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  }
  let frame = 0;
  let passes = 0;
  let mayScroll = delta !== null && (align === 'center' || delta !== 0);
  let observer: ResizeObserver | undefined;
  const stopCorrection = () => {
    mayScroll = false;
    observer?.disconnect();
  };
  const stopOnScrollKey = (event: KeyboardEvent) => {
    if (SCROLL_KEYS.has(event.key) && !(event.target instanceof Element
      && event.target.closest('input, textarea, [contenteditable="true"]'))) stopCorrection();
  };
  const correct = () => {
    const current = [...scroller.querySelectorAll<HTMLElement>('[data-bot-group-message-id]')]
      .find(element => element.dataset.botGroupMessageId === row.dataset.botGroupMessageId);
    const currentOverlay = current?.querySelector<HTMLElement>('[data-group-locate-highlight]');
    if (current && currentOverlay) {
      if (currentOverlay !== overlay) {
        if (overlay) overlay.hidden = true;
        overlay = currentOverlay;
        applyGeometry(current, groupMessageBounds(current));
        overlay.hidden = false;
      } else {
        const measured = groupMessageBounds(current);
        applyGeometry(current, measured);
        const correction = mayScroll ? revealDelta(scroller, measured, align) : null;
        if (correction !== null) reveal(correction);
      }
    }
  };
  const holdPosition = () => {
    if (!mayScroll || typeof ResizeObserver === 'undefined') return;
    const keep = () => {
      if (options?.isFollowing?.()) stopCorrection();
      else correct();
    };
    observer = new ResizeObserver(() => {
      keep();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(keep);
    });
    observer.observe(scroller);
    for (const content of scroller.children) observer.observe(content);
  };
  const correctFrame = () => {
    correct();
    if (++passes < 8) frame = requestAnimationFrame(correctFrame);
    else holdPosition();
  };
  frame = requestAnimationFrame(correctFrame);
  scroller.addEventListener('pointerdown', stopCorrection, { once: true });
  scroller.addEventListener('wheel', stopCorrection, { once: true });
  scroller.ownerDocument.addEventListener('keydown', stopOnScrollKey, true);
  let timer: ReturnType<typeof setTimeout>;
  const release = () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    observer?.disconnect();
    scroller.removeEventListener('pointerdown', stopCorrection);
    scroller.removeEventListener('wheel', stopCorrection);
    scroller.ownerDocument.removeEventListener('keydown', stopOnScrollKey, true);
    if (overlay) overlay.hidden = true;
    if (activeFlashes.get(scroller) === release) activeFlashes.delete(scroller);
  };
  activeFlashes.set(scroller, release);
  timer = setTimeout(release, GROUP_LOCATE_FLASH_MS);
  return true;
}
