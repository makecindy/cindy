// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetLimitedAppearancePreferenceForTests,
  getLimitedAppearancePreference,
  resolveSeasonalLimitedAppearance,
  useActiveLimitedAppearance,
  useLimitedAppearancePreference,
} from '../useLimitedAppearancePreference';

const KEY = 'appearance.limitedAppearancePreference';

describe('useLimitedAppearancePreference', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetLimitedAppearancePreferenceForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults to on without writing a storage override', () => {
    const { result } = renderHook(() => useLimitedAppearancePreference());
    expect(result.current.preference).toBe('on');
    expect(result.current.enabled).toBe(true);
    expect(result.current.isCustomized).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('persists off override and removes it when toggled back to on', () => {
    const { result } = renderHook(() => useLimitedAppearancePreference());
    act(() => result.current.setPreference('off'));
    expect(result.current.preference).toBe('off');
    expect(result.current.enabled).toBe(false);
    expect(result.current.isCustomized).toBe(true);
    expect(localStorage.getItem(KEY)).toBe('off');
    expect(getLimitedAppearancePreference()).toBe('off');

    act(() => result.current.setPreference('on'));
    expect(result.current.preference).toBe('on');
    expect(result.current.enabled).toBe(true);
    expect(result.current.isCustomized).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('resolves seasonal theme by date and respects the user toggle', () => {
    expect(resolveSeasonalLimitedAppearance(new Date(2026, 11, 3))).toBe('christmas');
    expect(resolveSeasonalLimitedAppearance(new Date(2026, 11, 25))).toBe('christmas');
    expect(resolveSeasonalLimitedAppearance(new Date(2026, 0, 15))).toBeNull();

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0, 0));

    const pref = renderHook(() => useLimitedAppearancePreference());
    const active = renderHook(() => useActiveLimitedAppearance());
    expect(active.result.current).toBe('christmas');

    act(() => pref.result.current.setPreference('off'));
    expect(active.result.current).toBeNull();

    act(() => pref.result.current.setPreference('on'));
    expect(active.result.current).toBe('christmas');
  });

  it('automatically transitions at local midnight when a seasonal window ends', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 55));

    const active = renderHook(() => useActiveLimitedAppearance());
    expect(active.result.current).toBe('christmas');

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(active.result.current).toBeNull();
  });
});
