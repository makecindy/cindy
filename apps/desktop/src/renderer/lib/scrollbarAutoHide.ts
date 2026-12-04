/**
 * Scrollbar auto-hide
 * ---------------------------------------------------------------------------
 * 全局给所有可滚动容器添加 `is-scrolling` 类:
 *   - 滚动事件:无条件触发
 *   - 鼠标移动:只在鼠标位于"滚动条区域"(容器右侧约 16px gutter)时触发
 *   - 最近一次触发后 2 秒移除
 *
 * 配合 globals.css 里的 `.is-scrolling::-webkit-scrollbar-thumb` 规则,
 * 实现"滚动 / hover 滚动条时显形,停手 2 秒后淡出"的体验。
 *
 * 关键约束:
 * - scroll 事件不冒泡,必须 capture 阶段在 document 上拦截。
 * - mousemove 不能在容器内任意位置 activate,否则 2s 计时器会被持续重置,
 *   永远看不到 fade-out;只有进入滚动条横向带才算。
 * - 用 WeakMap 按元素维护 timer,避免多容器共享同一计时器互相清除。
 */

const FADE_DELAY = 2000;
const ACTIVE_CLASS = 'is-scrolling';
const MOUSE_THROTTLE = 100;
/**
 * 祖先元素的可滚动状态与右边界缓存时长（ms）：避免正常移动鼠标时每 80ms 沿
 * 整条 DOM 链触发 getComputedStyle + scrollHeight + getBoundingClientRect 强制回流。
 * 窗口 resize 会整体失效，容器 scroll 会立即刷新该容器缓存。
 */
const PROBE_CACHE_TTL_MS = 300;
/** 滚动条横向占位宽度,与 globals.css 里的 `::-webkit-scrollbar { width }` 保持一致。 */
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

/**
 * 主动「闪一下」滚动条 —— 仅当元素真的可纵向滚动时,加上 is-scrolling 类(2s 后自动淡出,
 * 与 scroll/hover 触发同一套淡出逻辑)。用于面板打开时提示用户「这里可以滚动」。
 * 不可滚动则 no-op。
 */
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

/** 元素自身在 Y 方向真的可以滚（overflow-y 是 auto/scroll 且 scrollHeight 超出 clientHeight）。 */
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
  // 鼠标横坐标距容器右边的距离;只有 ≤ SCROLLBAR_ZONE_PX 的时候才算"在滚动条上"
  const distFromRight = found.right - latestMouseClientX;
  if (distFromRight < 0 || distFromRight > SCROLLBAR_ZONE_PX) return;
  activate(found.container);
}

function handleMouseMove(e: MouseEvent): void {
  // 按键拖拽（划选文本、拖分栏等）期间不做滚动条 hover 探测。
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
