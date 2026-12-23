// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { winterCatBlink } from '../winterCatBlink';
import type { WinterMotionQuery } from '../winterReducedMotion';

let el: HTMLSpanElement;
let dispose: () => void;
let changed: () => void;
let reduced: WinterMotionQuery;

beforeEach(() => {
  vi.useFakeTimers();
  el = document.createElement('span');
  document.body.append(el);
  changed = () => {};
  reduced = {
    matches: false,
    addEventListener: (_type, listener) => { changed = listener; },
    removeEventListener: vi.fn(),
  };
  dispose = winterCatBlink(el, reduced);
});

afterEach(() => {
  dispose();
  el.remove();
  vi.useRealTimers();
});

describe('winterCatBlink', () => {
  it('only changes the eyes at the original 91% and 94% points of each 4.7s cycle', () => {
    const mutations = vi.spyOn(el, 'toggleAttribute');
    vi.advanceTimersByTime(4_276);
    expect(mutations).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(el.hasAttribute('data-blinking')).toBe(true);
    vi.advanceTimersByTime(140);
    expect(el.hasAttribute('data-blinking')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(el.hasAttribute('data-blinking')).toBe(false);
    vi.advanceTimersByTime(4_558);
    expect(mutations).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(el.hasAttribute('data-blinking')).toBe(true);
    expect(mutations).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(['data-napping', 'data-motion-paused', 'data-no-room'])('stops while %s and restarts a full cycle on return', async attribute => {
    vi.advanceTimersByTime(4_277);
    el.setAttribute(attribute, '');
    await Promise.resolve();
    expect(el.hasAttribute('data-blinking')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(20_000);
    el.removeAttribute(attribute);
    await Promise.resolve();
    vi.advanceTimersByTime(4_276);
    expect(el.hasAttribute('data-blinking')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(el.hasAttribute('data-blinking')).toBe(true);
  });

  it.each(['delighted', 'nuzzle', 'cheek', 'knead'])('leaves the %s greeting in control of the eyes', async greeting => {
    vi.advanceTimersByTime(4_277);
    el.dataset.greeting = greeting;
    await Promise.resolve();
    expect(el.hasAttribute('data-blinking')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    delete el.dataset.greeting;
    await Promise.resolve();
    vi.advanceTimersByTime(4_277);
    expect(el.hasAttribute('data-blinking')).toBe(true);
  });

  it('keeps the blink phase through greetings that do not replace the eye expression', async () => {
    vi.advanceTimersByTime(4_000);
    el.dataset.greeting = 'sniff';
    await Promise.resolve();
    vi.advanceTimersByTime(277);
    expect(el.hasAttribute('data-blinking')).toBe(true);
  });

  it('opens the eyes and stops all scheduled work when motion is reduced or disposed', () => {
    vi.advanceTimersByTime(4_277);
    Object.assign(reduced, { matches: true });
    changed();
    expect(el.hasAttribute('data-blinking')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    Object.assign(reduced, { matches: false });
    changed();
    vi.advanceTimersByTime(4_277);
    expect(el.hasAttribute('data-blinking')).toBe(true);
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(el.hasAttribute('data-blinking')).toBe(false);
    expect(reduced.removeEventListener).toHaveBeenCalledWith('change', changed);
    el.toggleAttribute('data-napping');
    vi.advanceTimersByTime(20_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
