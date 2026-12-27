// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetWinterPerchForTests, readWinterPerch, watchWinterPerch } from '../watchWinterPerch';

function rect(left: number, width: number, top = 0, height = 37): DOMRect {
  return { left, width, top, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

function mountCat() {
  const zone = document.createElement('div');
  zone.className = 'wallpaper-composer-zone';
  const strip = zone.appendChild(document.createElement('div'));
  const button = strip.appendChild(document.createElement('button'));
  const anchor = zone.appendChild(document.createElement('div'));
  const cat = anchor.appendChild(document.createElement('span'));
  document.body.append(zone);
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(rect(100, 442, 200));
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(rect(460, 30, 170, 24));
  Object.defineProperty(cat, 'offsetWidth', { value: 38 });
  Object.defineProperty(cat, 'offsetHeight', { value: 37 });
  return cat;
}

const perchLeft = (cat: HTMLElement) => cat.style.getPropertyValue('--winter-perch-left');

describe('watchWinterPerch', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    localStorage.clear();
    _resetWinterPerchForTests();
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps the cat where it landed across mounts', () => {
    const perch = watchWinterPerch(mountCat(), 'Waiting', () => {});
    expect(perch.land(300)).toBe(200);
    expect(readWinterPerch()).toBeCloseTo(0.5, 3);
    perch.dispose();

    _resetWinterPerchForTests();
    document.body.replaceChildren();
    const next = mountCat();
    watchWinterPerch(next, 'Waiting', () => {}).dispose();
    expect(perchLeft(next)).toBe('200px');
  });

  it('allows the cat to stay over a control after it is dragged there', () => {
    const cat = mountCat();
    const perch = watchWinterPerch(cat, 'Waiting', () => {});
    expect(perch.land(470)).toBe(370);
    expect(readWinterPerch()).toBeCloseTo(0.925, 3);
    expect(cat.hasAttribute('data-no-room')).toBe(false);
    perch.dispose();
  });

  it('keeps the cat visible while it is carried', () => {
    const cat = mountCat();
    const perch = watchWinterPerch(cat, 'Waiting', () => {});
    cat.toggleAttribute('data-no-room', true);
    perch.carry(true);
    expect(cat.hasAttribute('data-no-room')).toBe(false);
    perch.dispose();
  });
});
