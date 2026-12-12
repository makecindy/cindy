// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  dismissProviderOnboarding,
  isProviderOnboardingDismissed,
  resetProviderOnboardingDismissal,
  subscribeProviderOnboardingDismissal,
} from '@/state/providerOnboardingDismissal';

const KEY = 'providerOnboarding.dismissedAt';

afterEach(() => {
  localStorage.clear();
});

describe('providerOnboardingDismissal store', () => {
  it('dismiss 写入 ISO 时间戳并通知;reset 清 key 并通知', () => {
    const cb = vi.fn();
    const unsubscribe = subscribeProviderOnboardingDismissal(cb);

    expect(isProviderOnboardingDismissed()).toBe(false);

    dismissProviderOnboarding();
    expect(isProviderOnboardingDismissed()).toBe(true);
    const stored = localStorage.getItem(KEY);
    expect(stored).not.toBeNull();
    expect(Number.isNaN(Date.parse(stored!))).toBe(false);
    expect(cb).toHaveBeenCalledTimes(1);

    resetProviderOnboardingDismissal();
    expect(isProviderOnboardingDismissed()).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(cb).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('key 不存在时 reset 不通知(no-op)', () => {
    const cb = vi.fn();
    const unsubscribe = subscribeProviderOnboardingDismissal(cb);

    resetProviderOnboardingDismissal();
    expect(cb).not.toHaveBeenCalled();

    unsubscribe();
  });

  it('unsubscribe 后不再收到通知', () => {
    const cb = vi.fn();
    const unsubscribe = subscribeProviderOnboardingDismissal(cb);
    unsubscribe();

    dismissProviderOnboarding();
    expect(cb).not.toHaveBeenCalled();
  });
});
