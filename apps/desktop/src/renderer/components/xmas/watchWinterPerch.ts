const GROUP_GAP = 12;
const EDGE = 4;
const PERCH_KEY = 'appearance.limitedAppearanceCatPerch';
const PERCH_EVENT = 'winter-perch';
let saved: number | null | undefined;

export function readWinterPerch(): number | null {
  if (saved === undefined) {
    try {
      const raw = localStorage.getItem(PERCH_KEY);
      const value = raw === null ? NaN : Number(raw);
      saved = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
    } catch {
      saved = null;
    }
  }
  return saved;
}

function persistWinterPerch(value: number): boolean {
  try {
    localStorage.setItem(PERCH_KEY, String(Number(value.toFixed(4))));
    return true;
  } catch {
    return false;
  }
}

export function saveWinterPerch(next: number): void {
  saved = Math.max(0, Math.min(1, next));
  persistWinterPerch(saved);
  window.dispatchEvent(new Event(PERCH_EVENT));
}

export function _resetWinterPerchForTests(): void {
  saved = undefined;
}

export interface WinterPerch {
  carry(on: boolean): void;
  land(clientLeft: number): number;
  dispose(): void;
}

export function watchWinterPerch(el: HTMLElement, waitingLabel: string, lookAt: (point: { x: number; y: number } | null, showingStatus: boolean, labelText: string) => void): WinterPerch {
  const anchor = el.parentElement;
  if (!anchor) return { carry() {}, land: () => 0, dispose() {} };
  const strip = el.closest('.wallpaper-composer-zone')?.firstElementChild ?? null;
  const pen = document.createElement('canvas').getContext('2d');
  if (pen) pen.font = `500 13px ${getComputedStyle(strip ?? anchor).fontFamily}`;
  const home = 8 + 14 + 6 + (pen?.measureText(waitingLabel).width ?? 110) + GROUP_GAP;
  let queued = false, disposed = false, carried = false;
  const roomIn = (a: DOMRect) => Math.max(0, a.width - el.offsetWidth - EDGE);
  function status() {
    const row = strip?.querySelector('[data-composer-status-row]');
    const label = row?.querySelector('[data-running-status-label][aria-hidden="false"]');
    const text = label?.querySelector('span.truncate') ?? null;
    const box = text?.getBoundingClientRect() ?? null;
    const showing = Boolean(text && box?.width && box.height);
    return { text, box, showing };
  }
  function outside(a: DOMRect, left: number) {
    return left + el.offsetWidth > a.right;
  }
  function sync() {
    const a = anchor!.getBoundingClientRect();
    if (!a.width || !el.offsetWidth) return;
    const room = roomIn(a), perch = readWinterPerch();
    const left = a.left + Math.max(0, Math.min(perch === null ? home : perch * room, room));
    const { text, box, showing } = status();
    el.toggleAttribute('data-no-room', !carried && outside(a, left));
    el.style.setProperty('--winter-perch-left', `${left - a.left}px`);
    lookAt(showing && box && text?.textContent === waitingLabel
      ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null, showing, text?.textContent?.trim() ?? '');
  }
  function schedule() {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!disposed) sync(); });
  }
  const mutations = new MutationObserver(schedule);
  if (strip) mutations.observe(strip, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['aria-hidden', 'class', 'style'] });
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  if (strip) resize?.observe(strip);
  resize?.observe(anchor);
  window.addEventListener(PERCH_EVENT, schedule);
  sync();
  return {
    carry(on) {
      carried = on;
      if (on) el.removeAttribute('data-no-room');
      else schedule();
    },
    land(clientLeft) {
      const a = anchor.getBoundingClientRect(), room = roomIn(a);
      const want = Math.max(0, Math.min(clientLeft - a.left, room));
      if (room > 0) saveWinterPerch(want / room);
      sync();
      return parseFloat(el.style.getPropertyValue('--winter-perch-left')) || 0;
    },
    dispose() {
      disposed = true; mutations.disconnect(); resize?.disconnect();
      window.removeEventListener(PERCH_EVENT, schedule);
    },
  };
}
