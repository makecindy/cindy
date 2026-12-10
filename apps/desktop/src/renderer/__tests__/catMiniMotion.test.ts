import { describe, expect, it } from 'vitest';
import { MINI_EDGE, MINI_LAYOUT, layoutCatMini } from '../../shared/catMini';
import { Spring, islandTarget, type IslandMode } from '../cat-mini-motion';

const modes: IslandMode[] = ['hidden', 'rest', 'bar', 'todos', 'write', 'record', 'home'];
const SHADOW_REACH = 12 + 32 - 10;

describe('desktop cat surface geometry', () => {
  it('keeps every state a true rounded shape (radius never above half the short side)', () => {
    for (const mode of modes)
      for (const rows of [0, 1, 3, 9]) {
        const s = islandTarget(mode, rows);
        expect(s.r).toBeLessThanOrEqual(Math.min(s.w, s.h) / 2);
        if (mode !== 'todos') expect(s.r).toBe(Math.min(s.w, s.h) / 2);
      }
  });
  it('leaves room for the whole shadow inside the fixed window in every state', () => {
    for (const mode of modes) {
      for (const rowH of [30, 68]) {
        const s = islandTarget(mode, 50, rowH);
        expect(s.y + s.h + SHADOW_REACH).toBeLessThanOrEqual(MINI_LAYOUT.height);
        expect(s.w + 2 * MINI_EDGE).toBeLessThanOrEqual(MINI_LAYOUT.width);
      }
    }
    expect(MINI_EDGE).toBeGreaterThanOrEqual(32 - 10);
  });
  it('grows the list out of the bar rather than as a second surface', () => {
    const bar = islandTarget('bar', 3);
    const list = islandTarget('todos', 3);
    expect(list.y).toBe(bar.y);
    expect(list.h).toBeGreaterThan(bar.h);
  });
});

describe('spring', () => {
  it('settles exactly on target and keeps velocity when retargeted', () => {
    const s = new Spring(0, 420, 0.74);
    s.set(100);
    s.resume(0);
    let t = 0;
    while (t < 64) s.step((t += 16));
    const midVelocity = s.v;
    expect(midVelocity).not.toBe(0);
    s.set(20);
    s.step((t += 16));
    expect(Math.sign(s.v)).toBe(Math.sign(midVelocity));
    let done = false;
    while (!done && t < 5000) done = s.step((t += 16));
    expect(done).toBe(true);
    expect(s.x).toBe(20);
  });
  it('does not explode on a long frame gap', () => {
    const s = new Spring(0, 520, 0.8);
    s.set(40);
    s.resume(0);
    s.step(5000);
    expect(Number.isFinite(s.x)).toBe(true);
    expect(Math.abs(s.x)).toBeLessThan(200);
  });
});

describe('window layout', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  it('keeps the saved anchor meaning and a fixed window size', () => {
    const l = layoutCatMini({ x: 900, y: 500 }, area);
    expect(l.bounds.width).toBe(MINI_LAYOUT.width);
    expect(l.bounds.height).toBe(MINI_LAYOUT.height);
    expect(l.bounds.x + l.petX).toBe(900 + 61);
  });
  it('moves the cat inside the window instead of leaving the screen at an edge', () => {
    const l = layoutCatMini({ x: 1900, y: 2000 }, area);
    expect(l.bounds.x + l.bounds.width).toBeLessThanOrEqual(1920);
    expect(l.bounds.y + l.bounds.height).toBeLessThanOrEqual(1040);
    expect(l.bounds.x + l.petX).toBe(l.anchor.x + 61);
  });
});
