// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ThemeRowStateDecoration } from '../../../shared/themeDecorations';
import { defaultLight } from '../builtin/default-light';
import '../colors';
import { themeService } from '../theme-service';
import type { Theme } from '../types';

/**
 * Selection glide (`row.selected.glideMs`) through the real theme entry: the
 * theme opts in, a selection moves inside a pane, and one overlay animates its
 * transform from the old row to the new one, then hands over to the row.
 * New capability, no earlier coverage. Unit, jsdom: layout boxes and
 * `Element.animate` are stubbed, so this checks the measured path, target
 * choice, landing and the motion gates, not the rendered motion (verified in
 * the app).
 */

const frame: ThemeRowStateDecoration = { placement: 'frame', viewBox: [0, 0, 48, 34], paths: ['M9 2 L39 2 L46 9 L46 25 L39 32 L9 32 L2 25 L2 9 Z'], slice: 9 };
const gliding: Theme = { ...defaultLight, id: 'glide-local', decorations: { row: { selected: { ...frame, glideMs: 230 } } } };
const STATE = 'data-theme-decor-state';
const GLIDER = '[data-theme-decor-glider]';

interface Flight { target: HTMLElement; frames: Keyframe[]; options: KeyframeAnimationOptions; animation: { onfinish: (() => void) | null } }
const flights: Flight[] = [];
/** Resolves when the stubbed animation shows its first frame. */
let ready: Promise<void> = Promise.resolve();

function place(element: Element, top: number, height = 36, left = 8, width = 244) {
  element.getBoundingClientRect = () => ({ left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) });
}

function row(parent: Element, top: number, height?: number, selected = false) {
  const element = document.createElement('button');
  element.setAttribute('data-theme-decor', 'row');
  if (selected) element.setAttribute(STATE, 'selected');
  place(element, top, height);
  parent.append(element);
  return element;
}

/** A sidebar-like pane; with `list`, rows sit in a scroller that clips them. */
function renderPane(list?: { top: number; height: number }) {
  const pane = document.createElement('aside');
  pane.setAttribute('data-theme-decor-pane', '');
  place(pane, 0, 600, 0, 260);
  let rows: HTMLElement = pane;
  if (list) {
    rows = document.createElement('div');
    rows.style.overflowY = 'auto';
    place(rows, list.top, list.height, 0, 260);
    Object.defineProperty(rows, 'clientHeight', { value: list.height });
    pane.append(rows);
  }
  document.body.append(pane);
  return { pane, rows };
}

const flush = async () => { for (let i = 0; i < 3; i++) await Promise.resolve(); };

/** What a click on `to` does: input lands first, then React moves the state. */
async function select(from: HTMLElement, to: HTMLElement) {
  to.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  from.removeAttribute(STATE);
  to.setAttribute(STATE, 'selected');
  await flush();
}

const transform = (keyframe: Keyframe) => String(keyframe.transform);
const translateY = (keyframe: Keyframe) => Number(/translate\([^,]+,(-?[\d.]+)px\)/.exec(transform(keyframe))![1]);

describe('theme decoration selection glide', () => {
  beforeEach(() => {
    flights.length = 0;
    ready = Promise.resolve();
    window.matchMedia = vi.fn((query: string) => ({ matches: query.includes('no-preference') })) as unknown as typeof window.matchMedia;
    HTMLElement.prototype.animate = function (frames, options) {
      const animation = { onfinish: null, oncancel: null, cancel: vi.fn(), ready };
      flights.push({ target: this, frames: frames as Keyframe[], options: options as KeyframeAnimationOptions, animation });
      return animation as unknown as Animation;
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    themeService.applyTheme(defaultLight);
    document.body.replaceChildren();
    document.documentElement.removeAttribute('data-cindy-reduced-motion');
    document.getElementById('theme-vars')?.remove();
    document.getElementById('theme-decorations')?.remove();
    delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  });

  it('slides one overlay from the old row past the new one, then hands over to the row', async () => {
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    const [a, b] = [row(pane, 100, 36, true), row(pane, 300)];
    await select(a, b);

    expect(flights).toHaveLength(1);
    const [{ target, frames, options, animation }] = flights;
    expect(target.matches(GLIDER)).toBe(true);
    expect(pane.contains(target)).toBe(true);
    // 200px apart: three quarters of the theme's 230ms plus a quarter per pixel, capped.
    expect(options).toMatchObject({ duration: 223, easing: 'linear', fill: 'both' });
    expect(transform(frames[0])).toBe('translate(0.00px,-200.00px) scale(1.0000,1.0000)');
    expect(frames.some(keyframe => translateY(keyframe) > 2)).toBe(true);
    expect(transform(frames.at(-1)!)).toBe('translate(0.00px,0.00px) scale(1.0000,1.0000)');
    // Only the landing row's own ornament waits for the overlay.
    expect(b.hasAttribute('data-theme-decor-gliding')).toBe(true);

    animation.onfinish!();
    expect(pane.querySelector(GLIDER)).toBeNull();
    expect(b.hasAttribute('data-theme-decor-gliding')).toBe(false);
  });

  // The fork this follows lost its frame when the old row had scrolled away;
  // here the overlay enters from the list's edge instead of flying in from off-screen.
  it('enters from the list edge when the previous row has scrolled out of view', async () => {
    themeService.applyTheme(gliding);
    const { rows } = renderPane({ top: 50, height: 400 });
    const [a, b] = [row(rows, -100, 36, true), row(rows, 300)];
    await select(a, b);

    expect(flights).toHaveLength(1);
    expect(transform(flights[0].frames[0])).toBe('translate(0.00px,-250.00px) scale(1.0000,1.0000)');
  });

  // Review finding: a pinned task selects both its card and its list copy. The
  // overlay goes to the card that was clicked, at the card's size from the start
  // (an 80px card from a 36px row must not stretch the 9-slice art 2x).
  it('flies to the clicked one of two newly selected rows without stretching between sizes', async () => {
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    const current = row(pane, 400, 36, true);
    const card = row(pane, 60, 80);
    const copy = row(pane, 500);
    card.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    current.removeAttribute(STATE);
    // The list copy commits first, so only the click tells which row was meant.
    copy.setAttribute(STATE, 'selected');
    card.setAttribute(STATE, 'selected');
    await flush();

    expect(flights).toHaveLength(1);
    expect(flights[0].target.style.top).toBe('60px');
    expect(transform(flights[0].frames[0])).toMatch(/scale\(1\.0000,1\.0000\)$/);
    expect(card.hasAttribute('data-theme-decor-gliding')).toBe(true);
    expect(copy.hasAttribute('data-theme-decor-gliding')).toBe(false);
  });

  // Why input is measured: the click may re-sort the list before the state moves.
  it('starts from where the old row was before the click moved it', async () => {
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    const [a, b] = [row(pane, 100, 36, true), row(pane, 300)];
    b.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    place(a, 340);
    a.removeAttribute(STATE);
    b.setAttribute(STATE, 'selected');
    await flush();

    expect(transform(flights[0].frames[0])).toBe('translate(0.00px,-200.00px) scale(1.0000,1.0000)');
  });

  // A row mounted already selected sends no attribute record; the target is found
  // by query, and a nav entry that was selected before must not be taken for it.
  it('finds a row mounted already selected, never one that was selected before', async () => {
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    row(pane, 20, 36, true);
    const old = row(pane, 300, 36, true);
    pane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    old.removeAttribute(STATE);
    const fresh = row(pane, 100, 36, true);
    await flush();

    expect(flights).toHaveLength(1);
    expect(flights[0].target.style.top).toBe('100px');
    expect(fresh.hasAttribute('data-theme-decor-gliding')).toBe(true);
  });

  it('does not bring a cleared ornament back when a selection arrives in a later update', async () => {
    themeService.applyTheme(gliding);
    const { rows } = renderPane();
    const old = row(rows, 100, 36, true);
    const next = row(rows, 300);
    next.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    old.removeAttribute(STATE);
    await flush();
    next.setAttribute(STATE, 'selected');
    await flush();

    expect(flights).toHaveLength(0);
    expect(next.hasAttribute('data-theme-decor-gliding')).toBe(false);
  });

  // Found in the app: opening a task scrolls its message list in the same frame,
  // which cut every glide short. Other areas are ignored; the list's own scroll
  // moves the overlay with the row, and scrolling the row away lands it.
  it('follows the row when its list scrolls and ignores scrolling elsewhere', async () => {
    themeService.applyTheme(gliding);
    const { pane, rows } = renderPane({ top: 50, height: 400 });
    const messages = document.body.appendChild(document.createElement('main'));
    const [a, b] = [row(rows, 100, 36, true), row(rows, 300)];
    await select(a, b);
    const glider = flights[0].target;
    expect(glider.style.top).toBe('250px');

    place(b, 200);
    messages.dispatchEvent(new Event('scroll'));
    expect(glider.style.top).toBe('250px');
    rows.dispatchEvent(new Event('scroll'));
    expect(glider.style.top).toBe('150px');
    place(b, 600);
    rows.dispatchEvent(new Event('scroll'));
    expect(pane.querySelector(GLIDER)).toBeNull();
    expect(b.hasAttribute('data-theme-decor-gliding')).toBe(false);
  });

  // The fallback counts from the first animated frame: a busy commit that delays it
  // must not land the overlay before it has moved.
  it('lands by its timer when no finish arrives, and when the theme switches mid-flight', async () => {
    vi.useFakeTimers();
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    const [a, b] = [row(pane, 100, 36, true), row(pane, 300)];
    let firstFrame!: () => void;
    ready = new Promise(resolve => { firstFrame = resolve; });
    await select(a, b);
    vi.advanceTimersByTime(1000);
    expect(pane.querySelector(GLIDER)).not.toBeNull();
    firstFrame();
    await flush();
    vi.advanceTimersByTime(223 + 59);
    expect(pane.querySelector(GLIDER)).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(pane.querySelector(GLIDER)).toBeNull();

    await select(b, a);
    expect(pane.querySelector(GLIDER)).not.toBeNull();
    themeService.applyTheme(defaultLight);
    expect(pane.querySelector(GLIDER)).toBeNull();
    expect(a.hasAttribute('data-theme-decor-gliding')).toBe(false);
  });

  it('stays still under reduced motion and once the theme stops opting in', async () => {
    themeService.applyTheme(gliding);
    const { pane } = renderPane();
    const [a, b] = [row(pane, 100, 36, true), row(pane, 300)];
    document.documentElement.setAttribute('data-cindy-reduced-motion', 'true');
    await select(a, b);
    expect(flights).toHaveLength(0);

    document.documentElement.removeAttribute('data-cindy-reduced-motion');
    themeService.applyTheme({ ...gliding, decorations: { row: { selected: frame } } });
    await select(b, a);
    expect(flights).toHaveLength(0);
  });
});
