import { describe, expect, it } from 'vitest';
import {
  correctedScrollTop,
  isScrolledToTop,
  scrollAnchorShift,
  type ScrollAnchorInput,
  type ScrollAnchorRow,
} from '../sidebarScrollAnchor';

const row = (key: string, top: number, height = 48): ScrollAnchorRow => ({ key, top, bottom: top + height });

const shift = (overrides: Partial<ScrollAnchorInput> & Pick<ScrollAnchorInput, 'visibleRows' | 'topsAfter'>) =>
  scrollAnchorShift({ viewportHeight: 217, pointerOffset: null, preferredKey: null, ...overrides });

describe('scrollAnchorShift', () => {
  const visibleRows = [row('t:shots', 21), row('t:keys', 70), row('t:ws', 119, 57), row('g:docs', 176, 30), row('t:nightly', 206)];

  it('follows rows pushed down by a project promoted from below the viewport', () => {
    const topsAfter = new Map([['t:shots', 108], ['t:keys', 157], ['t:ws', 206], ['g:docs', 263], ['t:nightly', 293]]);
    expect(shift({ visibleRows, topsAfter })).toBe(87);
  });

  it('keeps the rows that stayed when a visible project is promoted out of view', () => {
    const topsAfter = new Map([['t:shots', 428], ['t:keys', 477], ['t:ws', 526], ['g:docs', -95], ['t:nightly', -65]]);
    expect(shift({ visibleRows, topsAfter })).toBe(407);
  });

  it('does not follow the hovered row when it is the one promoted', () => {
    const topsAfter = new Map([['t:shots', 21], ['t:keys', 70], ['t:ws', 119], ['g:docs', 176], ['t:nightly', -300]]);
    expect(shift({ visibleRows, topsAfter, pointerOffset: 210 })).toBe(0);
  });

  it('weights rows by how much of them is visible, not by how many there are', () => {
    const rows = [row('g:small', 0, 30), row('t:a', 30, 150), row('g:big', 180, 30), row('t:b', 210, 48), row('t:c', 258, 48)];
    const topsAfter = new Map([['g:small', 200], ['t:a', 230], ['g:big', 0], ['t:b', 30], ['t:c', 78]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 300 })).toBe(200);
  });

  it('breaks ties with the row under the pointer', () => {
    const rows = [row('t:a', 0), row('t:b', 48)];
    const topsAfter = new Map([['t:a', 10], ['t:b', 98]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 96, pointerOffset: 60 })).toBe(50);
  });

  it('breaks ties with the first fully visible row', () => {
    const rows = [row('g:top', -20, 40), row('t:a', 20, 20), row('t:b', 40, 20)];
    const topsAfter = new Map([['g:top', -20], ['t:a', 50], ['t:b', 100]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 60 })).toBe(30);
  });

  it('weighs only the exposed pixels of a clipped row without moving its measurement origin', () => {
    const rows = [{ ...row('t:clipped', -25, 115), clip: { top: 0, bottom: 10 } }, row('t:visible', 10, 30)];
    const topsAfter = new Map([['t:clipped', -20], ['t:visible', 20]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 40 })).toBe(10);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 40, preferredKey: 't:clipped' })).toBe(5);
  });

  it('does not give pointer priority to the clipped portion of a row', () => {
    const rows = [{ ...row('t:clipped', 0, 40), clip: { top: 0, bottom: 20 } }, row('t:visible', 20, 20)];
    const topsAfter = new Map([['t:clipped', 5], ['t:visible', 34]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 40, pointerOffset: 30 })).toBe(14);
  });

  it('pins the header the user toggled even when most rows move', () => {
    const rows = [row('g:docs', 0, 30), row('g:design', 30, 30), row('t:audit', 60, 48)];
    const topsAfter = new Map([['g:docs', 0], ['g:design', 120], ['t:audit', 150]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 108, preferredKey: 'g:docs' })).toBe(0);
  });

  it('falls back to the visible majority when the preferred row is gone', () => {
    const rows = [row('g:docs', 0, 30), row('t:a', 30), row('t:b', 78)];
    const topsAfter = new Map([['t:a', 60], ['t:b', 108]]);
    expect(shift({ visibleRows: rows, topsAfter, viewportHeight: 126, preferredKey: 'g:docs' })).toBe(30);
  });

  it('ignores rows that are gone after the update', () => {
    const topsAfter = new Map([['t:keys', 70], ['t:ws', 119]]);
    expect(shift({ visibleRows, topsAfter })).toBe(0);
  });

  it('returns null when no visible row survives', () => {
    expect(shift({ visibleRows, topsAfter: new Map() })).toBeNull();
  });
});

describe('correctedScrollTop', () => {
  it('moves by the anchor shift', () => {
    expect(correctedScrollTop({ scrollTop: 480, shift: 87, maxScrollTop: 900 })).toBe(567);
    expect(correctedScrollTop({ scrollTop: 345, shift: -49, maxScrollTop: 900 })).toBe(296);
  });

  it('clamps to the scrollable range', () => {
    expect(correctedScrollTop({ scrollTop: 700, shift: 200, maxScrollTop: 746 })).toBe(746);
    expect(correctedScrollTop({ scrollTop: 20, shift: -100, maxScrollTop: 746 })).toBe(0);
    expect(correctedScrollTop({ scrollTop: 0, shift: 40, maxScrollTop: -10 })).toBe(0);
  });
});

describe('isScrolledToTop', () => {
  it('treats sub-pixel offsets at the top as the top of the list', () => {
    expect(isScrolledToTop(0)).toBe(true);
    expect(isScrolledToTop(1)).toBe(true);
    expect(isScrolledToTop(1.5)).toBe(false);
  });
});
