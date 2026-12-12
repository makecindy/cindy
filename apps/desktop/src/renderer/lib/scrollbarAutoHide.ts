const FADE_DELAY = 2000;
const ACTIVE_CLASS = 'is-scrolling';
const MOUSE_THROTTLE = 100;
const PROBE_CACHE_TTL_MS = 300;
const SCROLLBAR_ZONE_PX = 12;

interface ScrollProbeEntry {
  scrollable: boolean;
  right: number;
  checkedAt: number;
  epoch: number;
}

const timers = new WeakMap<Element, number>();
const suppressUntil = new WeakMap<Element, number>();
const probeCache = new WeakMap<Element, ScrollProbeEntry>();
let probeCacheEpoch = 0;

function activate(el: Element): void {
  el.classList.add(ACTIVE_CLASS);
  const existing = timers.get(el);
  if (existing !== undefined) clearTimeout(existing);
  const id = window.setTimeout(() => {
    el.classList.remove(ACTIVE_CLASS);
    timers.delete(el);
  }, FADE_DELAY);
  timers.set(el, id);
}

export function flashScrollbar(el: Element): void {
  if (!isVerticallyScrollable(el)) return;
  activate(el);
}

export function suppressScrollbarActivation(el: Element, durationMs = 250): void {
  suppressUntil.set(el, performance.now() + durationMs);
  el.classList.remove(ACTIVE_CLASS);
  const existing = timers.get(el);
  if (existing !== undefined) {
    clearTimeout(existing);
    timers.delete(el);
  }
}

function isVerticallyScrollable(el: Element): boolean {
  const oy = getComputedStyle(el).overflowY;
  if (oy !== 'auto' && oy !== 'scroll') return false;
  return el.scrollHeight > el.clientHeight;
}

function probeElementForHover(el: Element, now: number): ScrollProbeEntry {
  const cached = probeCache.get(el);
  if (cached && cached.epoch === probeCacheEpoch && now - cached.checkedAt < PROBE_CACHE_TTL_MS) {
    return cached;
  }
  const scrollable = isVerticallyScrollable(el);
  const right = scrollable ? el.getBoundingClientRect().right : 0;
  const entry: ScrollProbeEntry = { scrollable, right, checkedAt: now, epoch: probeCacheEpoch };
  probeCache.set(el, entry);
  return entry;
}

function findScrollContainerWithRight(
  target: EventTarget | null,
  now: number,
): { container: Element; right: number } | null {
  let el = target instanceof Element ? target : null;
  while (el && el !== document.body) {
    const entry = probeElementForHover(el, now);
    if (entry.scrollable) return { container: el, right: entry.right };
    el = el.parentElement;
  }
  return null;
}

function handleScroll(e: Event): void {
  if (!(e.target instanceof Element)) return;
  probeCache.delete(e.target);
  const until = suppressUntil.get(e.target);
  if (until !== undefined) {
    if (performance.now() < until) return;
    suppressUntil.delete(e.target);
  }
  activate(e.target);
}

function handleResize(): void {
  probeCacheEpoch += 1;
}

let lastMouseCheckTime = 0;
let pendingMouseRaf: number | null = null;
let latestMouseTarget: EventTarget | null = null;
let latestMouseClientX = 0;

function flushMouseMoveProbe(): void {
  pendingMouseRaf = null;
  const target = latestMouseTarget;
  latestMouseTarget = null;
  const now = performance.now();
  if (now - lastMouseCheckTime < MOUSE_THROTTLE) return;
  lastMouseCheckTime = now;

  if (!(target instanceof Element) || !target.isConnected) return;

  const found = findScrollContainerWithRight(target, now);
  if (!found) return;
  const distFromRight = found.right - latestMouseClientX;
  if (distFromRight < 0 || distFromRight > SCROLLBAR_ZONE_PX) return;
  activate(found.container);
}

function handleMouseMove(e: MouseEvent): void {
  if (e.buttons !== 0) return;
  if (pendingMouseRaf === null && performance.now() - lastMouseCheckTime < MOUSE_THROTTLE) return;
  latestMouseTarget = e.target;
  latestMouseClientX = e.clientX;
  if (pendingMouseRaf !== null) return;
  pendingMouseRaf = window.requestAnimationFrame(flushMouseMoveProbe);
}

let installed = false;

export function installScrollbarAutoHide(): void {
  if (installed) return;
  installed = true;
  document.addEventListener('scroll', handleScroll, { capture: true, passive: true });
  document.addEventListener('mousemove', handleMouseMove, { capture: true, passive: true });
  window.addEventListener('resize', handleResize, { passive: true });
}
