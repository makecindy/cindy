import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleAfterNextPaint } from '../afterNextPaint';

describe('scheduleAfterNextPaint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('runs once when requestAnimationFrame fires and cancels the fallback timer', () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      callbacks.delete(id);
    }));

    const task = vi.fn();
    scheduleAfterNextPaint(task, 32);
    expect(task).not.toHaveBeenCalled();

    const frame = callbacks.get(1)!;
    frame(16);
    expect(task).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('falls back to timer execution when requestAnimationFrame is throttled or paused in a background window', () => {
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 7));
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);

    const task = vi.fn();
    scheduleAfterNextPaint(task, 32);
    vi.advanceTimersByTime(31);
    expect(task).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(task).toHaveBeenCalledTimes(1);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(7);
  });

  it('cancels both requestAnimationFrame and fallback timer on cleanup', () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    const cancelAnimationFrame = vi.fn((id: number) => {
      callbacks.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      callbacks.set(1, cb);
      return 1;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);

    const task = vi.fn();
    const cancel = scheduleAfterNextPaint(task, 32);
    cancel();

    expect(cancelAnimationFrame).toHaveBeenCalledWith(1);
    vi.advanceTimersByTime(100);
    expect(task).not.toHaveBeenCalled();
  });
});
