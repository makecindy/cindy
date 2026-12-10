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

export function locateGroupMessage(scroller: HTMLElement, target: HTMLElement): boolean {
  const row = target.closest<HTMLElement>('[data-bot-group-message-id]');
  let overlay = row?.querySelector<HTMLElement>('[data-group-locate-highlight]');
  if (!row || !overlay || !scroller.contains(row)) return false;
  activeFlashes.get(scroller)?.();
  const bounds = groupMessageBounds(row);
  overlay.style.top = `${bounds.top - row.getBoundingClientRect().top - PADDING}px`;
  overlay.style.height = `${bounds.bottom - bounds.top + PADDING * 2}px`;
  overlay.hidden = false;
  const view = scroller.getBoundingClientRect();
  const center = scroller.scrollTop + (bounds.top + bounds.bottom) / 2
    - view.top - scroller.clientTop - scroller.clientHeight / 2;
  const spacer = document.createElement('div');
  spacer.setAttribute('aria-hidden', 'true');
  spacer.setAttribute('data-group-locate-space', '');
  const leading = Math.max(0, -center);
  const maxScroll = scroller.scrollHeight - scroller.clientHeight;
  const end = scroller.lastElementChild?.getBoundingClientRect().bottom ?? view.top;
  const actualEnd = end + scroller.scrollTop - view.top - scroller.clientTop + (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
  const trailing = center > maxScroll ? Math.max(center - maxScroll, center + scroller.clientHeight - actualEnd) : 0;
  if (leading > 0) {
    spacer.style.height = `${Math.ceil(leading)}px`;
    scroller.prepend(spacer);
  } else if (trailing > 0) {
    spacer.style.height = `${Math.ceil(trailing)}px`;
    scroller.append(spacer);
  }
  scroller.scrollTop = Math.max(0, center + leading);
  let frame = 0;
  let passes = 0;
  const stopCorrection = () => { cancelAnimationFrame(frame); frame = 0; };
  const correct = () => {
    const current = [...scroller.querySelectorAll<HTMLElement>('[data-bot-group-message-id]')]
      .find(element => element.dataset.botGroupMessageId === row.dataset.botGroupMessageId);
    const currentOverlay = current?.querySelector<HTMLElement>('[data-group-locate-highlight]');
    if (!current || !currentOverlay || !overlay) {
      if (++passes < 8) frame = requestAnimationFrame(correct);
      return;
    }
    if (currentOverlay !== overlay) { overlay.hidden = true; overlay = currentOverlay; }
    const measured = groupMessageBounds(current);
    overlay.style.top = `${measured.top - current.getBoundingClientRect().top - PADDING}px`;
    overlay.style.height = `${measured.bottom - measured.top + PADDING * 2}px`;
    overlay.hidden = false;
    const offset = () => {
      const actual = groupMessageBounds(current);
      const viewport = scroller.getBoundingClientRect();
      return scroller.scrollTop + (actual.top + actual.bottom) / 2
        - viewport.top - scroller.clientTop - scroller.clientHeight / 2;
    };
    let wanted = offset();
    if (wanted < -0.5) {
      const extra = -wanted;
      const oldHeight = spacer.parentElement === scroller && spacer === scroller.firstElementChild ? spacer.offsetHeight : 0;
      spacer.style.height = `${Math.ceil(oldHeight + extra)}px`;
      scroller.prepend(spacer);
      wanted = offset();
    } else if (wanted > scroller.scrollHeight - scroller.clientHeight + 0.5) {
      const extra = wanted - Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const oldHeight = spacer.parentElement === scroller && spacer === scroller.lastElementChild ? spacer.offsetHeight : 0;
      spacer.style.height = `${Math.ceil(oldHeight + extra)}px`;
      scroller.append(spacer);
      wanted = offset();
    }
    if (Math.abs(wanted - scroller.scrollTop) > 0.5) scroller.scrollTop = Math.max(0, wanted);
    if (++passes < 8) frame = requestAnimationFrame(correct);
  };
  frame = requestAnimationFrame(correct);
  scroller.addEventListener('pointerdown', stopCorrection, { once: true });
  scroller.addEventListener('wheel', stopCorrection, { once: true });
  let timer: ReturnType<typeof setTimeout>;
  const release = () => {
    clearTimeout(timer);
    stopCorrection();
    scroller.removeEventListener('pointerdown', stopCorrection);
    scroller.removeEventListener('wheel', stopCorrection);
    if (overlay) overlay.hidden = true;
    spacer.remove();
    if (activeFlashes.get(scroller) === release) activeFlashes.delete(scroller);
  };
  activeFlashes.set(scroller, release);
  timer = setTimeout(release, FLASH_MS);
  return true;
}
