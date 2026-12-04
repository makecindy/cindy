import { ROW_SELECTED_ANIMATION_PREFIX, THEME_DECOR_GLIDER, THEME_DECOR_GLIDING } from './decorations';

/**
 * Selection glide for theme decorations, opted into by `row.selected.glideMs`.
 *
 * When the selected row changes inside one pane (the sidebar or the settings
 * navigation), a row-sized overlay carrying the selected ornament slides from
 * the previous row to the new one, runs slightly past it and settles. Only the
 * overlay's `transform` animates; it is clipped to the list's visible area and
 * removed on landing, while the landing row's own ornament stays hidden until
 * then. A previous row scrolled out of view makes the overlay enter from that
 * edge. If the list scrolls (for example to reveal the new row) the overlay
 * follows; it lands at once if the row leaves view, the window resizes or the
 * window is hidden.
 *
 * Nothing is installed unless the active theme opts in, and each glide checks
 * both the system and the theme reduced-motion switches first. With a theme
 * that opts in: one observer of the selected-state attribute, one row
 * measurement on pointer or navigation-key input inside a pane, and a few
 * measurements per selection change.
 */

const PANE = '[data-theme-decor-pane]';
const ROW = '[data-theme-decor="row"]';
const STATE = 'data-theme-decor-state';
const SELECTED = `${ROW}[${STATE}="selected"]`;
/** A remembered starting row older than this belongs to an earlier interaction. */
const ORIGIN_TTL_MS = 1000;
/** A new row selected this long after the old one cleared just appears; no ornament was visible meanwhile. */
const LATE_COMMIT_MS = 200;
/** A row scrolled out of view starts flush with that list edge, and at least this far from its target. */
const ENTRY_OFFSET_PX = 14;
/** Fraction of the glide spent travelling; the rest settles back from the overshoot. */
const TRAVEL = 2 / 3;
const OVERSHOOT_PX = 5;
const BOW_PX = 4;
const STRETCH_PX = 3;
const STEPS = 24;
/** Sizes within this ratio morph; otherwise the overlay keeps the target size so 9-slice corners never stretch. */
const SIMILAR_SIZE = 1.25;
/** Lands the overlay even if the animation never reports finishing. */
const LANDING_GRACE_MS = 60;
/** Keys that can move a selection; typing elsewhere in a pane never measures. */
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

/** A row's ornament is positioned in its padding box; inline boxes report no client size. */
function paddingBox(element: Element): GlideBox {
  const box = borderBox(element);
  if (!(element instanceof HTMLElement) || !element.clientWidth) return box;
  return { left: box.left + element.clientLeft, top: box.top + element.clientTop, width: element.clientWidth, height: element.clientHeight };
}

/** Rounds float noise (such as sin(π)) to a clean zero so transforms never read `-0.00px`. */
const px = (value: number) => `${(Math.abs(value) < 0.005 ? 0 : value).toFixed(2)}px`;
const similar = (a: number, b: number) => a <= b * SIMILAR_SIZE && b <= a * SIMILAR_SIZE;

/**
 * Transform keyframes that carry a box positioned at `to` from `from`'s center:
 * an ease-out approach that runs past the target along the travel direction, a
 * slight sideways bow, and a small stretch along the motion, then a settle.
 * Similar sizes morph; very different rows (a pinned card and a list row) fly
 * at the target size. Sampled once per glide so the compositor only interpolates
 * transforms.
 */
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
  // Short hops stay rigid; anything past a row height gets the full give.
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
    // The box scales about its top-left corner; shift so the center follows the path.
    const tx = cx + (to.width - width) / 2;
    const ty = cy + (to.height - height) / 2;
    frames.push({
      transform: `translate(${px(tx)},${px(ty)}) scale(${(width / to.width).toFixed(4)},${(height / to.height).toFixed(4)})`,
    });
  }
  return frames;
}

/** Short hops take a little less than the theme's duration; long jumps take all of it. */
export function glideDuration(glideMs: number, distance: number): number {
  return Math.round(Math.min(glideMs, glideMs * 0.75 + distance * 0.25));
}

function motionAllowed(): boolean {
  if (document.documentElement.getAttribute('data-cindy-reduced-motion') === 'true') return false;
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
}

/** The vertical span of `row` not hidden by the window or any clipping ancestor. */
function visibleSpan(row: Element): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = row.parentElement; node && node !== document.body; node = node.parentElement) {
    // A clipped axis forces the other to clip too, so overflow-y alone tells.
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

/** The color the row is heading to; a `transition-colors` row still reports its old color right after the commit. */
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

/** The row's own draw-in or fade ran while hidden; show its final state on landing. */
function settleRowOrnament(row: Element): void {
  if (typeof row.getAnimations !== 'function' || typeof CSSAnimation === 'undefined') return;
  for (const animation of row.getAnimations({ subtree: true })) {
    if (animation instanceof CSSAnimation && animation.animationName.startsWith(ROW_SELECTED_ANIMATION_PREFIX)) animation.finish();
  }
}

/**
 * The row the selection went to. A pinned task selects its card and its list
 * copy; prefer the row the user acted on, then the focused one, then the first.
 */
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
  // `before` lists the rows selected at input time, so a row mounted already selected can be told apart.
  const origins = new WeakMap<Element, { box: GlideBox; at: number; intent: Element | null; before: Element[] | null }>();
  const clearedAt = new WeakMap<Element, number>();
  let flight: Flight | null = null;

  /** Positions the clip over the visible list and the glider at the row, by measurement. */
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

  // Opening a task scrolls its message list in the same frame; only scrolling that moves the
  // pane's rows matters. The overlay follows the row (a list may scroll it into view) and
  // lands if it leaves view.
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
    // Token-less ornaments draw in `currentColor`; use the color the landing row settles on.
    clip.style.color = settledColor(row);
    const glider = document.createElement('div');
    glider.setAttribute(THEME_DECOR_GLIDER, '');
    // A row that clips its ornament (rounded cards) clips the overlay the same way.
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
    // The fallback counts from the first animated frame, so a busy commit cannot cut the glide short.
    Promise.resolve(animation.ready).then(() => {
      if (flight === current) current.timer = window.setTimeout(land, duration + LANDING_GRACE_MS);
    }, () => {});
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', land);
    document.addEventListener('visibilitychange', land);
  };

  // Measure before the input changes the list: a click may re-sort or unmount the old row,
  // and a click during a glide continues from where the overlay is.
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
    for (const [pane, row] of lost) {
      const known = origins.get(pane);
      if (!known || now - known.at > ORIGIN_TTL_MS) origins.set(pane, { box: paddingBox(row), at: now, intent: null, before: null });
    }
    for (const pane of new Set([...lost.keys(), ...gained.keys()])) {
      const origin = origins.get(pane);
      // A row mounted already selected sends no attribute record; only input tells it from rows
      // that were selected before (another nav entry), which must never become the target.
      const before = origin?.before;
      const candidates = gained.get(pane)
        ?? (before ? [...pane.querySelectorAll(SELECTED)].filter(row => !before.includes(row)) : []);
      const row = pickRow(candidates, origin?.intent ?? null);
      if (!row) {
        // The new row arrives in a later commit; remember when the old ornament went away.
        if (lost.has(pane)) clearedAt.set(pane, now);
        continue;
      }
      const cleared = lost.has(pane) ? undefined : clearedAt.get(pane);
      clearedAt.delete(pane);
      origins.delete(pane);
      if (!origin || now - origin.at > ORIGIN_TTL_MS || (cleared !== undefined && now - cleared > LATE_COMMIT_MS)) continue;
      glide(pane, row, origin.box);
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

/** Starts, retunes or stops the glide for the theme being applied. */
export function setThemeRowGlide(glideMs: number | undefined): void {
  if ((active?.glideMs ?? 0) === (glideMs ?? 0)) return;
  active?.stop();
  active = glideMs && typeof MutationObserver !== 'undefined'
    ? { glideMs, stop: startRowGlide(glideMs) }
    : null;
}
