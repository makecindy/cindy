import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getToastSnapshot, toast } from '../lib/toast';

const EXIT_MS = 300 + 50;

function isVisible(id: string): boolean {
  return getToastSnapshot().some((t) => t.id === id);
}

describe('toast hover pause/resume', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    toast.dismissAll();
    vi.advanceTimersByTime(EXIT_MS);
    vi.useRealTimers();
  });

  it('暂停期间 toast 不会自动退出', () => {
    const id = toast.error('boom', { duration: 8000 });
    vi.advanceTimersByTime(5000);
    toast.pauseAutoDismiss(id);

    vi.advanceTimersByTime(60_000);
    expect(isVisible(id)).toBe(true);
  });

  it('恢复后按剩余时长继续计时并退出', () => {
    const id = toast.error('boom', { duration: 8000 });
    vi.advanceTimersByTime(5000);
    toast.pauseAutoDismiss(id);
    vi.advanceTimersByTime(10_000);
    toast.resumeAutoDismiss(id);

    vi.advanceTimersByTime(2900);
    expect(isVisible(id)).toBe(true);

    vi.advanceTimersByTime(200 + EXIT_MS);
    expect(isVisible(id)).toBe(false);
  });

  it('临近到期时暂停，恢复后至少再停留 1s 下限', () => {
    const id = toast.error('boom', { duration: 8000 });
    vi.advanceTimersByTime(7950);
    toast.pauseAutoDismiss(id);
    toast.resumeAutoDismiss(id);

    vi.advanceTimersByTime(900);
    expect(isVisible(id)).toBe(true);

    vi.advanceTimersByTime(200 + EXIT_MS);
    expect(isVisible(id)).toBe(false);
  });

  it.each(['error', 'warning'] as const)('悬停时重复 %s 保持暂停，移开后重新获得完整时长', variant => {
    const id = toast[variant]('repeat', { duration: 8000 });
    vi.advanceTimersByTime(7000);
    toast.pauseAutoDismiss(id);
    expect(toast[variant]('repeat')).toBe(id);
    vi.advanceTimersByTime(60_000);
    expect(isVisible(id)).toBe(true);
    toast.resumeAutoDismiss(id);
    vi.advanceTimersByTime(7999);
    expect(getToastSnapshot().find(item => item.id === id)?.exiting).toBe(false);
    vi.advanceTimersByTime(1 + EXIT_MS);
    expect(isVisible(id)).toBe(false);
  });

  it('永久显示（duration=0）的条目 pause/resume 为 no-op', () => {
    const id = toast.error('sticky', { duration: 0 });
    toast.pauseAutoDismiss(id);
    toast.resumeAutoDismiss(id);

    vi.advanceTimersByTime(600_000);
    expect(isVisible(id)).toBe(true);
  });
});
