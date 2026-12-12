import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getToastSnapshot, toast } from '../lib/toast';

const EXIT_MS = 300 + 50;

function item(id: string) {
  return getToastSnapshot().find((t) => t.id === id);
}

function isVisible(id: string): boolean {
  return getToastSnapshot().some((t) => t.id === id);
}

describe('toast default duration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    toast.dismissAll();
    vi.advanceTimersByTime(EXIT_MS);
    vi.useRealTimers();
  });

  it('info / success 默认 1200ms', () => {
    const infoId = toast.info('i');
    const successId = toast.success('s');
    expect(item(infoId)?.duration).toBe(1200);
    expect(item(successId)?.duration).toBe(1200);
  });

  it('warning / error 默认 8000ms', () => {
    const warningId = toast.warning('w');
    const errorId = toast.error('e');
    expect(item(warningId)?.duration).toBe(8000);
    expect(item(errorId)?.duration).toBe(8000);
  });

  it('warning 在 1200ms 后仍可见，8000ms 后退出', () => {
    const id = toast.warning('switch provider');
    vi.advanceTimersByTime(1200);
    expect(isVisible(id)).toBe(true);
    expect(item(id)?.exiting).toBe(false);

    vi.advanceTimersByTime(6800);
    expect(item(id)?.exiting).toBe(true);

    vi.advanceTimersByTime(EXIT_MS);
    expect(isVisible(id)).toBe(false);
  });

  it('显式 duration 覆盖 warning 默认', () => {
    const id = toast.warning('custom', { duration: 4000 });
    expect(item(id)?.duration).toBe(4000);

    vi.advanceTimersByTime(4000);
    expect(item(id)?.exiting).toBe(true);
  });

  it('update 带 duration 作用于退出动画中的条目时不遗留定时器', () => {
    const id = toast.info('starring', { duration: 0 });
    toast.dismiss(id);
    expect(item(id)?.exiting).toBe(true);

    toast.update(id, 'thanks', { duration: 5000 });

    vi.advanceTimersByTime(EXIT_MS);
    expect(isVisible(id)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
