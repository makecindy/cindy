import { ROW_SELECTED_ANIMATION_PREFIX, THEME_DECOR_GLIDER, THEME_DECOR_GLIDING } from './decorations';

const PANE = '[data-theme-decor-pane]';
const ROW = '[data-theme-decor="row"]';
const STATE = 'data-theme-decor-state';
const SELECTED = `${ROW}[${STATE}="selected"]`;
const ORIGIN_TTL_MS = 1000;
const ENTRY_OFFSET_PX = 14;
const TRAVEL = 2 / 3;
const OVERSHOOT_PX = 5;
const BOW_PX = 4;
const STRETCH_PX = 3;
const STEPS = 24;
const SIMILAR_SIZE = 1.25;
const LANDING_GRACE_MS = 60;
const NAVIGATION_KEYS = new Set(['Enter', ' ', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export interface GlideBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function borderBox(element: Element): GlideBox {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { left, top, width, height };
}

function paddingBox(element: Element): GlideBox {
  const box = borderBox(element);
  if (!(element instanceof HTMLElement) || !element.clientWidth) return box;
  return { left: box.left + element.clientLeft, top: box.top + element.clientTop, width: element.clientWidth, height: element.clientHeight };
}

const px = (value: number) => `${(Math.abs(value) < 0.005 ? 0 : value).toFixed(2)}px`;
const similar = (a: number, b: number) => a <= b * SIMILAR_SIZE && b <= a * SIMILAR_SIZE;

export function glideKeyframes(from: GlideBox, to: GlideBox): Keyframe[] {
  const fromWidth = similar(from.width, to.width) ? from.width : to.width;
  const fromHeight = similar(from.height, to.height) ? from.height : to.height;
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const distance = Math.hypot(dx, dy);
  const ux = distance ? dx / distance : 0;
  const uy = distance ? dy / distance : 0;
  const overshoot = Math.min(OVERSHOOT_PX, distance * 0.1);
  const bow = Math.min(BOW_PX, distance * 0.08);
  const give = Math.min(1, distance / 32) * STRETCH_PX;
  const frames: Keyframe[] = [];
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS;
    const travel = Math.min(t / TRAVEL, 1);
    const approach = 1 - (1 - travel) ** 3;
    const settle = Math.max(0, (t - TRAVEL) / (1 - TRAVEL));
    const past = approach - settle * settle * (3 - 2 * settle);
    const arc = Math.sin(Math.PI * approach);
    const along = give * arc;
    const width = fromWidth + (to.width - fromWidth) * approach + along * (Math.abs(ux) - Math.abs(uy) / 2);
    const height = fromHeight + (to.height - fromHeight) * approach + along * (Math.abs(uy) - Math.abs(ux) / 2);
    const cx = -dx * (1 - approach) + ux * overshoot * past - uy * bow * arc;
    const cy = -dy * (1 - approach) + uy * overshoot * past + ux * bow * arc;
    const tx = cx + (to.width - width) / 2;
    const ty = cy + (to.height - height) / 2;
    frames.push({
      // On a longer jump soften the moving stroke and restore it before landing.
      ...(distance > 96 ? { filter: `blur(${(arc * .65).toFixed(2)}px)` } : {}),
      transform: `translate(${px(tx)},${px(ty)}) scale(${(width / to.width).toFixed(4)},${(height / to.height).toFixed(4)})`,
    });
  }
  return frames;
}

export function glideDuration(glideMs: number, distance: number): number {
  return Math.round(Math.min(glideMs, glideMs * 0.75 + distance * 0.25));
}

function motionAllowed(): boolean {
  if (document.hidden || document.documentElement.hasAttribute('data-app-hidden')) return false;
  if (document.documentElement.getAttribute('data-cindy-reduced-motion') === 'true') return false;
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
}

function visibleSpan(row: Element): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = row.parentElement; node && node !== document.body; node = node.parentElement) {
    if (getComputedStyle(node).overflowY === 'visible') continue;
    const inner = node.getBoundingClientRect().top + node.clientTop;
    top = Math.max(top, inner);
    bottom = Math.min(bottom, inner + node.clientHeight);
  }
  return { top, bottom };
}

function inView(box: GlideBox, span: { top: number; bottom: number }): boolean {
  return span.bottom > span.top && box.top < span.bottom && box.top + box.height > span.top;
}

function settledColor(row: Element): string {
  if (typeof row.getAnimations === 'function' && typeof CSSTransition !== 'undefined') {
    for (const animation of row.getAnimations()) {
      if (!(animation instanceof CSSTransition) || animation.transitionProperty !== 'color') continue;
      const end = (animation.effect as KeyframeEffect | null)?.getKeyframes().at(-1)?.color;
      if (typeof end === 'string') return end;
    }
  }
  return getComputedStyle(row).color;
}

function settleRowOrnament(row: Element): void {
  if (typeof row.getAnimations !== 'function' || typeof CSSAnimation === 'undefined') return;
  for (const animation of row.getAnimations({ subtree: true })) {
    if (animation instanceof CSSAnimation && animation.animationName.startsWith(ROW_SELECTED_ANIMATION_PREFIX)) animation.finish();
  }
}

function pickRow(rows: Element[], intent: Element | null): Element | undefined {
  const focused = document.activeElement;
  return rows.find(row => intent && (row === intent || row.contains(intent) || intent.contains(row)))
    ?? rows.find(row => focused && row.contains(focused))
    ?? rows[0];
}

interface Flight {
  pane: Element;
  row: Element;
  clip: HTMLElement;
  glider: HTMLElement;
  animation: Animation;
  timer: number | undefined;
}

function startRowGlide(glideMs: number): () => void {
  const origins = new WeakMap<Element, { box: GlideBox; at: number; intent: Element | null; before: Element[] }>();
  let flight: Flight | null = null;

  const place = (clip: HTMLElement, glider: HTMLElement, pane: Element, to: GlideBox, span: { top: number; bottom: number }) => {
    const paneBox = borderBox(pane);
    const current = clip.getBoundingClientRect();
    clip.style.left = px(paneBox.left - (current.left - (parseFloat(clip.style.left) || 0)));
    clip.style.top = px(span.top - (current.top - (parseFloat(clip.style.top) || 0)));
    clip.style.width = px(paneBox.width);
    clip.style.height = px(span.bottom - span.top);
    glider.style.left = px(to.left - paneBox.left);
    glider.style.top = px(to.top - span.top);
    glider.style.width = px(to.width);
    glider.style.height = px(to.height);
  };

  const land = () => {
    if (!flight) return;
    const { row, clip, animation, timer } = flight;
    flight = null;
    window.clearTimeout(timer);
    animation.onfinish = null;
    animation.oncancel = null;
    animation.cancel();
    clip.remove();
    row.removeAttribute(THEME_DECOR_GLIDING);
    settleRowOrnament(row);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', land);
    document.removeEventListener('visibilitychange', land);
  };

  function onScroll(event: Event) {
    if (!flight) return;
    const source = event.target;
    const { pane, row, clip, glider } = flight;
    if (source instanceof Node && source !== document && !source.contains(pane) && !pane.contains(source)) return;
    const to = row.isConnected ? paddingBox(row) : null;
    const span = to ? visibleSpan(row) : null;
    if (!to || !span || !inView(to, span)) land();
    else place(clip, glider, pane, to, span);
  }

  const glide = (pane: Element, row: Element, from: GlideBox) => {
    land();
    if (!motionAllowed() || !(row instanceof HTMLElement) || typeof row.animate !== 'function') return;
    const to = paddingBox(row);
    if (!to.width || !to.height) return;
    const span = visibleSpan(row);
    if (!inView(to, span)) return;
    let start = from;
    if (from.top + from.height <= span.top) start = { ...to, top: Math.min(span.top, to.top - ENTRY_OFFSET_PX) };
    else if (from.top >= span.bottom) start = { ...to, top: Math.max(span.bottom - to.height, to.top + ENTRY_OFFSET_PX) };
    const distance = Math.hypot(start.left + start.width / 2 - to.left - to.width / 2, start.top + start.height / 2 - to.top - to.height / 2);
    if (distance < 1 && Math.abs(start.width - to.width) < 1 && Math.abs(start.height - to.height) < 1) return;

    const rowStyle = getComputedStyle(row);
    const clip = document.createElement('div');
    clip.setAttribute('aria-hidden', 'true');
    clip.style.cssText = 'position:absolute;left:0;top:0;overflow:hidden;pointer-events:none;z-index:2';
    clip.style.color = settledColor(row);
    const glider = document.createElement('div');
    glider.setAttribute(THEME_DECOR_GLIDER, '');
    if (row.hasAttribute('data-theme-rail-mark')) glider.setAttribute('data-theme-rail-glider', '');
    if (rowStyle.overflowY !== 'visible') {
      glider.style.overflow = 'hidden';
      glider.style.borderRadius = rowStyle.borderRadius;
    }
    clip.append(glider);
    pane.append(clip);
    place(clip, glider, pane, to, span);
    row.setAttribute(THEME_DECOR_GLIDING, '');

    const duration = glideDuration(glideMs, distance);
    const animation = glider.animate(glideKeyframes(start, to), { duration, easing: 'linear', fill: 'both' });
    const current: Flight = { pane, row, clip, glider, animation, timer: undefined };
    flight = current;
    animation.onfinish = land;
    animation.oncancel = land;
    Promise.resolve(animation.ready).then(() => {
      if (flight === current) current.timer = window.setTimeout(land, duration + LANDING_GRACE_MS);
    }, () => {});
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', land);
    document.addEventListener('visibilitychange', land);
  };

  const remember = (event: Event) => {
    if (event instanceof KeyboardEvent && (event.isComposing || !NAVIGATION_KEYS.has(event.key))) return;
    const target = event.target instanceof Element ? event.target : null;
    const pane = target?.closest(PANE);
    if (!pane) return;
    const intent = target!.closest(ROW);
    const before = [...pane.querySelectorAll(SELECTED)];
    if (flight?.pane === pane) {
      origins.set(pane, { box: borderBox(flight.glider), at: performance.now(), intent, before });
      return;
    }
    const row = pickRow(before, null);
    if (row) origins.set(pane, { box: paddingBox(row), at: performance.now(), intent, before });
  };

  const observer = new MutationObserver(records => {
    const now = performance.now();
    const lost = new Map<Element, Element>();
    const gained = new Map<Element, Element[]>();
    for (const record of records) {
      const row = record.target as Element;
      const pane = row.closest(PANE);
      if (!pane) continue;
      const selected = row.getAttribute(STATE) === 'selected';
      if (record.oldValue === 'selected' && !selected) {
        if (!lost.has(pane)) lost.set(pane, row);
      } else if (record.oldValue !== 'selected' && selected) {
        gained.set(pane, [...(gained.get(pane) ?? []), row]);
      }
    }
    for (const pane of new Set([...lost.keys(), ...gained.keys()])) {
      const remembered = origins.get(pane);
      const origin = remembered && now - remembered.at <= ORIGIN_TTL_MS ? remembered : undefined;
      origins.delete(pane);
      const before = origin?.before;
      const candidates = gained.get(pane)
        ?? (before ? [...pane.querySelectorAll(SELECTED)].filter(row => !before.includes(row)) : []);
      const row = pickRow(candidates, origin?.intent ?? null);
      if (!row) continue;
      const previous = lost.get(pane);
      const from = origin?.box ?? (previous ? paddingBox(previous) : undefined);
      if (from) glide(pane, row, from);
    }
  });

  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: [STATE],
    attributeOldValue: true,
  });
  document.addEventListener('pointerdown', remember, true);
  document.addEventListener('keydown', remember, true);
  return () => {
    observer.disconnect();
    document.removeEventListener('pointerdown', remember, true);
    document.removeEventListener('keydown', remember, true);
    land();
  };
}

let active: { glideMs: number; stop: () => void } | null = null;

export function setThemeRowGlide(glideMs: number | undefined): void {
  if ((active?.glideMs ?? 0) === (glideMs ?? 0)) return;
  active?.stop();
  active = glideMs && typeof MutationObserver !== 'undefined'
    ? { glideMs, stop: startRowGlide(glideMs) }
    : null;
}
