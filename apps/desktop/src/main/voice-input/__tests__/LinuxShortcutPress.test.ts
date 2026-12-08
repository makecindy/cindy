import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LinuxShortcutPress } from '../LinuxShortcutPress.js';

describe('LinuxShortcutPress', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { duration: 320, phase: 'tap' },
    { duration: 480, phase: 'end' },
  ])('classifies release after $duration ms and waits for the original target to lift', async ({ duration, phase }) => {
    const state = { pressed: true, targetDown: true };
    const phases: string[] = [];
    const shortcut = new LinuxShortcutPress(async () => state, (next) => phases.push(next));
    shortcut.trigger('Ctrl+Shift+Space');
    await vi.advanceTimersByTimeAsync(duration);
    state.pressed = false;
    await vi.advanceTimersByTimeAsync(16);
    shortcut.trigger('Ctrl+Shift+Space');
    state.pressed = true;
    await vi.advanceTimersByTimeAsync(32);
    expect(phases).toEqual(['start', phase]);

    state.pressed = false;
    state.targetDown = false;
    await vi.advanceTimersByTimeAsync(16);
    shortcut.trigger('Ctrl+Shift+Space');
    await vi.advanceTimersByTimeAsync(16);
    expect(phases).toEqual(['start', phase, 'start', 'tap']);
  });

  it('ends once when stopped during an outstanding sample', async () => {
    const { promise, resolve } = Promise.withResolvers<{ pressed: boolean; targetDown: boolean }>();
    const phases: string[] = [];
    const shortcut = new LinuxShortcutPress(() => promise, (phase) => phases.push(phase));
    shortcut.trigger('F6');
    shortcut.stop();
    resolve({ pressed: true, targetDown: true });
    await vi.advanceTimersByTimeAsync(600);
    expect(phases).toEqual(['start', 'end']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
