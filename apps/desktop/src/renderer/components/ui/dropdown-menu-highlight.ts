export const MENU_ROW_ATTR = 'data-menu-row';
export const MENU_OWN_HIGHLIGHT_ATTR = 'data-menu-own-highlight';
export const MENU_PANEL_ATTR = 'data-menu-panel';
export const MENU_HIGHLIGHT_LAYER_ATTR = 'data-menu-highlight-layer';
export const MENU_ACTIVE_ROW_ATTR = 'data-menu-active';

const OWN_HIGHLIGHT =
  /(?:^|\s)(?:[\w-]+:)*(?:focus|hover|focus-visible|data-\[highlighted\]|data-\[state=open\]):bg-/;
export function hasOwnHighlight(className: string | undefined): boolean {
  return !!className && OWN_HIGHLIGHT.test(className);
}

export interface MenuHighlightOptions {
  current?: (rows: readonly HTMLElement[]) => HTMLElement | null | undefined;
  currentAttributes?: readonly string[];
  keyboardSource?: EventTarget;
}

export const MENU_CURRENT_ROW_ATTR = 'data-menu-current';
export const currentMarkedRow: NonNullable<MenuHighlightOptions['current']> = (rows) =>
  rows.find((r) => r.hasAttribute(MENU_CURRENT_ROW_ATTR));
export const currentSelectedOption: NonNullable<MenuHighlightOptions['current']> = (rows) =>
  rows.find((r) => r.getAttribute('aria-selected') === 'true');
export const currentFocusedRow: NonNullable<MenuHighlightOptions['current']> = (rows) => {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !focused.matches(':focus-visible')) return null;
  return rows.find((r) => r === focused || r.contains(focused));
};

const MOVE =
  'transform var(--motion-instant) var(--motion-ease-out), opacity var(--motion-instant) var(--motion-ease-out)';
const FADE_IN = 'opacity var(--motion-instant) var(--motion-ease-out)';
const FADE_OUT = 'opacity var(--motion-instant) var(--motion-ease-in)';

export function attachMenuHighlight(
  panel: HTMLElement,
  layer: HTMLElement,
  options: MenuHighlightOptions = {},
): () => void {
  let pointer: { x: number; y: number } | null = null;
  let input: 'pointer' | 'keyboard' = 'keyboard';
  let active: HTMLElement | null = null;
  const reduced = () =>
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let rowCache: HTMLElement[] | null = null;
  let clipCache = new WeakMap<HTMLElement, HTMLElement[]>();
  const rows = () =>
    (rowCache ??= Array.from(panel.querySelectorAll<HTMLElement>(`[${MENU_ROW_ATTR}]`)).filter(
      (el) => el.closest(`[${MENU_PANEL_ATTR}]`) === panel,
    ));
  const clipAncestors = (el: HTMLElement) => {
    let list = clipCache.get(el);
    if (!list) {
      list = [];
      for (let a = el.parentElement; a && a !== panel; a = a.parentElement) {
        const o = getComputedStyle(a);
        if (o.overflowX !== 'visible' || o.overflowY !== 'visible') list.push(a);
      }
      clipCache.set(el, list);
    }
    return list;
  };
  const eligible = (el: HTMLElement | null | undefined): el is HTMLElement =>
    !!el &&
    el.isConnected &&
    !el.hasAttribute(MENU_OWN_HIGHLIGHT_ATTR) &&
    !el.hasAttribute('data-disabled');

  const visibleBox = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    let { top, bottom, left, right } = r;
    for (const a of clipAncestors(el)) {
      const c = a.getBoundingClientRect();
      top = Math.max(top, c.top);
      bottom = Math.min(bottom, c.bottom);
      left = Math.max(left, c.left);
      right = Math.min(right, c.right);
    }
    return {
      top,
      bottom,
      left,
      right,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  };

  let lastPlacement: readonly number[] | null = null;
  const place = (el: HTMLElement, snap = false) => {
    const p = panel.getBoundingClientRect();
    const r = visibleBox(el);
    const sx = panel.offsetWidth > 0 && p.width > 0 ? p.width / panel.offsetWidth : 1;
    const sy = panel.offsetHeight > 0 && p.height > 0 ? p.height / panel.offsetHeight : 1;
    const box = [
      (r.left - p.left) / sx - panel.clientLeft + panel.scrollLeft,
      (r.top - p.top) / sy - panel.clientTop + panel.scrollTop,
      r.width / sx,
      r.height / sy,
    ];
    if (snap && lastPlacement?.every((value, index) => value === box[index])) return;
    if (snap) layer.style.transition = 'none';
    layer.style.width = `${box[2]}px`;
    layer.style.height = `${box[3]}px`;
    layer.style.transform = `translate(${box[0]}px, ${box[1]}px)`;
    lastPlacement = box;
  };

  const show = (target: HTMLElement | null) => {
    if (target === active) return;
    active?.removeAttribute(MENU_ACTIVE_ROW_ATTR);
    target?.setAttribute(MENU_ACTIVE_ROW_ATTR, '');
    if (!target) {
      layer.style.transition = FADE_OUT;
      layer.style.opacity = '0';
      if (active && !panel.contains(active)) {
        layer.style.transform = '';
        layer.style.height = '0px';
        lastPlacement = null;
      }
      delete layer.dataset.row;
      delete layer.dataset.visible;
      active = null;
      return;
    }
    if (!active) {
      const checked = rows().find((r) => r.getAttribute('data-state') === 'checked' && eligible(r));
      layer.style.transition = 'none';
      place(reduced() ? target : (checked ?? target));
      layer.style.opacity = '0';
      void layer.offsetWidth;
    }
    layer.style.transition = reduced() ? FADE_IN : MOVE;
    place(target);
    layer.style.opacity = '1';
    layer.dataset.row = String(rows().indexOf(target));
    layer.dataset.visible = 'true';
    active = target;
  };

  const nearest = (x: number, y: number): HTMLElement | null => {
    const p = panel.getBoundingClientRect();
    if (x < p.left || x > p.right || y < p.top || y > p.bottom) return null;
    // Hit testing can round fractional row edges differently from layout rectangles.
    // Only use distance for gaps and separators when no row was hit.
    const hit = panel.ownerDocument.elementFromPoint?.(x, y)?.closest<HTMLElement>(`[${MENU_ROW_ATTR}]`);
    if (hit && rows().includes(hit)) return hit;
    let best: HTMLElement | null = null;
    let dist = Infinity;
    for (const row of rows()) {
      const r = visibleBox(row);
      if (r.height <= 0 || r.width <= 0) continue;
      const dx = Math.max(r.left - x, 0, x - r.right);
      const dy = Math.max(r.top - y, 0, y - r.bottom);
      const d = dx * dx + dy * dy;
      if (d < dist) {
        dist = d;
        best = row;
      }
    }
    return best;
  };

  const update = () => {
    let target: HTMLElement | null;
    if (input === 'pointer' && pointer) target = nearest(pointer.x, pointer.y);
    else {
      const all = rows();
      target = options.current
        ? (options.current(all) ?? null)
        : (all.find((r) => r.hasAttribute('data-highlighted')) ??
          all.find((r) => r.getAttribute('data-state') === 'open') ??
          null);
    }
    show(eligible(target) ? target : null);
  };

  let frame = 0;
  let replace = false;
  let layoutTargetsDirty = true;
  const flush = () => {
    frame = 0;
    if (layoutTargetsDirty) {
      syncResizeTargets();
      layoutTargetsDirty = false;
    }
    if (replace && eligible(active)) place(active, true);
    replace = false;
    update();
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const onLayout = () => {
    replace = true;
    schedule();
  };
  const onMove = (e: PointerEvent) => {
    input = 'pointer';
    pointer = { x: e.clientX, y: e.clientY };
    schedule();
  };
  const onLeave = () => {
    pointer = null;
    input = 'keyboard';
    update();
  };
  const onKey = () => {
    input = 'keyboard';
    schedule();
  };
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(onLayout) : null;
  let resizeTargets = new Set<Element>();
  const syncResizeTargets = () => {
    if (!resizeObserver) return;
    const next = new Set<Element>([panel, ...panel.children]);
    next.delete(layer);
    for (const row of rows()) {
      for (let el: HTMLElement | null = row; el && el !== panel; el = el.parentElement) next.add(el);
    }
    for (const el of resizeTargets) if (!next.has(el)) resizeObserver.unobserve(el);
    for (const el of next) if (!resizeTargets.has(el)) resizeObserver.observe(el, { box: 'border-box' });
    resizeTargets = next;
  };
  const observer = new MutationObserver((records) => {
    if (records.some((r) => r.type === 'childList')) {
      if (!active || !panel.contains(active)) {
        layer.style.transform = '';
        layer.style.height = '0px';
        lastPlacement = null;
      }
      rowCache = null;
      clipCache = new WeakMap();
      layoutTargetsDirty = true;
      onLayout();
    }
    if (input === 'keyboard' || !pointer || (active && !active.isConnected)) update();
  });
  observer.observe(panel, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-highlighted', 'data-state', 'data-disabled', ...(options.currentAttributes ?? [])],
  });
  panel.addEventListener('pointermove', onMove);
  panel.addEventListener('pointerleave', onLeave);
  panel.addEventListener('keydown', onKey, true);
  options.keyboardSource?.addEventListener('keydown', onKey, true);
  panel.addEventListener('focusin', schedule);
  panel.addEventListener('scroll', onLayout, true);
  syncResizeTargets();
  layoutTargetsDirty = false;
  if (options.current) schedule();
  return () => {
    active?.removeAttribute(MENU_ACTIVE_ROW_ATTR);
    cancelAnimationFrame(frame);
    observer.disconnect();
    resizeObserver?.disconnect();
    panel.removeEventListener('pointermove', onMove);
    panel.removeEventListener('pointerleave', onLeave);
    panel.removeEventListener('keydown', onKey, true);
    options.keyboardSource?.removeEventListener('keydown', onKey, true);
    panel.removeEventListener('focusin', schedule);
    panel.removeEventListener('scroll', onLayout, true);
  };
}

export function lockMenuWidth(panel: HTMLElement): () => void {
  if (panel.style.width) return () => {};
  let locked = false;
  const measure = () => {
    if (locked) panel.style.width = '';
    const width = getComputedStyle(panel).width;
    locked = /^\d/.test(width);
    if (locked) panel.style.width = width;
  };
  measure();
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measure);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(panel, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class'],
  });
  window.addEventListener('resize', schedule);
  panel.addEventListener('load', schedule, true);
  void document.fonts?.ready.then(schedule);
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener('resize', schedule);
    panel.removeEventListener('load', schedule, true);
    if (locked) panel.style.width = '';
  };
}
