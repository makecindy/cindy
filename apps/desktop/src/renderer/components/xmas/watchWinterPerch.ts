const GROUP_GAP = 12;
export function watchWinterPerch(el: HTMLElement, waitingLabel: string, lookAt: (point: { x: number; y: number } | null, showingStatus: boolean, labelText: string) => void) {
  const anchor = el.parentElement;
  const strip = el.closest('.wallpaper-composer-zone')?.firstElementChild;
  if (!anchor || !strip) return () => {};
  const pen = document.createElement('canvas').getContext('2d');
  if (pen) pen.font = `500 13px ${getComputedStyle(strip).fontFamily}`;
  const home = 8 + 14 + 6 + (pen?.measureText(waitingLabel).width ?? 110) + GROUP_GAP;
  let restingLeft = home;
  let queued = false, disposed = false;
  function sync() {
    if (!anchor || !strip) return;
    const a = anchor.getBoundingClientRect(), m = el.getBoundingClientRect();
    if (!a.width || !m.width) return;
    const row = strip.querySelector('[data-composer-status-row]');
    const label = row?.querySelector('[data-running-status-label][aria-hidden="false"]');
    const text = label?.querySelector('span.truncate');
    const obstacles = Array.from(strip.querySelectorAll('button, [role="button"], [data-running-status-meta], [data-header-control]:not(:empty), [data-running-status-label] > *'))
      .filter(node => node !== text && !node.closest('[aria-hidden="true"]') && getComputedStyle(node).visibility === 'visible')
      .map(node => node.getBoundingClientRect())
      .filter(r => r.width && r.height && r.bottom > m.top && r.top < m.bottom)
      .sort((one, two) => one.left - two.left);
    const box = text?.getBoundingClientRect();
    let left = a.left + Math.max(0, Math.min(restingLeft, a.width - m.width - 4));
    if (text && box?.width && box.height) {
      const range = document.createRange();
      range.selectNodeContents(text);
      const end = Math.min(box.right, range.getBoundingClientRect().right);
      left = end + Math.max(GROUP_GAP, (parseFloat(getComputedStyle(label!).columnGap) || 0) + 6);
      if (text.textContent === waitingLabel && left + m.width <= a.right) restingLeft = left - a.left;
    } else {
      for (const r of obstacles) if (left + m.width > r.left - 4 && left < r.right + 4) left = r.right + 4;
    }
    el.toggleAttribute('data-no-room', left + m.width > a.right || obstacles.some(r => r.left < left + m.width + 2 && r.right > left - 2));
    el.style.setProperty('--winter-perch-left', `${left - a.left}px`);
    lookAt(box?.width && box.height && text?.textContent === waitingLabel
      ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null, Boolean(box?.width && box.height), text?.textContent?.trim() ?? '');
  }
  function schedule() {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!disposed) sync(); });
  }
  const mutations = new MutationObserver(schedule);
  mutations.observe(strip, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['aria-hidden', 'class', 'style'] });
  const resize = new ResizeObserver(schedule);
  resize.observe(strip); resize.observe(anchor);
  sync();
  return () => { disposed = true; mutations.disconnect(); resize.disconnect(); };
}
