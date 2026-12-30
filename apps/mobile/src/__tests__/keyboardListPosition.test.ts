import { describe, expect, it } from 'vitest';
import { keyboardListLift, liftAfterKeyboardLeaves } from '@/session/keyboardListPosition';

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
  const lift = (input: Partial<Parameters<typeof liftAfterKeyboardLeaves>[0]>) => liftAfterKeyboardLeaves({
    offset: 0, content: 2000, viewport: 800, gap: 0, lift: 0, bottomAligned: true, ...input });

  it('makes up for the scroll range the taller list no longer has', () => {
    expect([1500, 1400, 1200, 500].map(offset => lift({ offset }))).toEqual([300, 200, 0, 0]);
  });

  it('makes up for a short conversation dropping to the bottom', () => {
    expect(lift({ content: 600, offset: 100 })).toBe(300);
    expect(lift({ content: 500 })).toBe(300);
  });

  it('keeps a thread that starts at the top where it is', () => {
    expect(lift({ content: 600, offset: 100, bottomAligned: false })).toBe(100);
    expect(lift({ content: 500, bottomAligned: false })).toBe(0);
  });

  it('keeps the lift that was not handed to the list yet', () => {
    expect(lift({ offset: 1200, lift: 300 })).toBe(300);
  });
});
