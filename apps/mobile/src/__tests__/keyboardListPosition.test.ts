import { describe, expect, it } from 'vitest';
import { keyboardListLift, leaveKeyboardList, seekKeyboardList } from '@/session/keyboardListPosition';

const viewport = 800;
const covered = 300;

describe('list position while the Android keyboard moves', () => {
  it('raises the latest message with the keyboard and leaves older messages alone', () => {
    expect([0, 120, 300].map(height => keyboardListLift(height, Infinity, 0))).toEqual([0, 120, 300]);
    expect([0, 120, 300].map(height => keyboardListLift(height, 0, 0))).toEqual([0, 0, 0]);
  });

  it('uses the empty space below a short thread before raising it', () => {
    expect([100, 250, 300].map(height => keyboardListLift(height, Infinity, 220))).toEqual([0, 30, 80]);
  });

  it('continues from the current lift when the keyboard turns around', () => {
    expect([180, 90, 140].map(height => keyboardListLift(height, Infinity, 0))).toEqual([180, 90, 140]);
    expect([180, 90, 140].map(height => keyboardListLift(height, 100, 0))).toEqual([100, 90, 100]);
  });
});

describe('leaving the keyboard-open list', () => {
  const leave = (input: Partial<Parameters<typeof leaveKeyboardList>[0]>) => leaveKeyboardList({
    offset: 0, content: 2000, viewport, gap: 0, lift: 0, covered, bottomAligned: true, emptyBelow: 0, ...input });

  it('goes down with the keyboard when the latest message is shown', () => {
    expect(leave({ offset: 1200, lift: 300 })).toEqual({ offset: 1200, lift: 300, cap: Infinity });
  });

  it('keeps the read row in place when there is room below it', () => {
    expect(leave({ offset: 500, lift: 300 })).toEqual({ offset: 800, lift: 0, cap: 0 });
    expect(leave({ offset: 1100, lift: 300 })).toEqual({ offset: 1200, lift: 200, cap: 200 });
    expect(leave({ offset: 500 })).toEqual({ offset: 500, lift: 0, cap: 0 });
  });

  it('restores the full lift after a short conversation gave up its own padding', () => {
    expect(leave({ content: 600, lift: 100 })).toEqual({ offset: 0, lift: 300, cap: Infinity });
    expect(leave({ content: 500, lift: 0 })).toEqual({ offset: 0, lift: 300, cap: Infinity });
  });

  it('does not add padding to a thread that starts at the top', () => {
    expect(leave({ content: 600, lift: 100, bottomAligned: false, emptyBelow: 200 }))
      .toEqual({ offset: 0, lift: 100, cap: Infinity });
  });
});

describe('scrolling while the keyboard is open', () => {
  const seek = (target: number, input: Partial<Parameters<typeof seekKeyboardList>[0]> = {}) => seekKeyboardList({
    target, content: 2000, viewport, trimmed: 0, covered, lift: 0, ...input });

  it('reaches the end from an older message', () => {
    expect(seek(Infinity)).toEqual({ offset: 1200, lift: 300 });
    expect(seek(1500)).toEqual({ offset: 1200, lift: 300 });
  });

  it('keeps the lift while following new content', () => {
    expect(seek(1540, { lift: 300 })).toEqual({ offset: 1240, lift: 300 });
  });

  it('reaches the first rows from the latest message', () => {
    expect(seek(100, { lift: 300 })).toEqual({ offset: 0, lift: 100 });
    expect(seek(0, { lift: 300 })).toEqual({ offset: 0, lift: 0 });
  });

  it('scrolls inside a short conversation that already uses the shorter list', () => {
    expect(seek(Infinity, { content: 600, trimmed: 300, lift: 100 })).toEqual({ offset: 0, lift: 100 });
    expect(seek(Infinity, { content: 700, trimmed: 300, lift: 100 })).toEqual({ offset: 100, lift: 100 });
  });
});
