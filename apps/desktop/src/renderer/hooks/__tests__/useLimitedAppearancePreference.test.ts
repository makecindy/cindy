// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetLimitedAppearancePreferenceForTests,
  getLimitedAppearanceMascot,
  getLimitedAppearancePreference,
  resolveSeasonalLimitedAppearance,
  useActiveLimitedAppearance,
  useLimitedAppearanceMascot,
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

  it('defaults to christmas without writing a storage override', () => {
    const { result } = renderHook(() => useLimitedAppearancePreference());
    expect(result.current.preference).toBe('christmas');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('persists off override and removes it when christmas is chosen again', () => {
    const { result } = renderHook(() => useLimitedAppearancePreference());
    act(() => result.current.setPreference('off'));
    expect(result.current.preference).toBe('off');
    expect(localStorage.getItem(KEY)).toBe('off');
    expect(getLimitedAppearancePreference()).toBe('off');

    act(() => result.current.setPreference('christmas'));
    expect(result.current.preference).toBe('christmas');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('restores both defaults after another window clears local storage', () => {
    localStorage.setItem(KEY, 'off');
    localStorage.setItem('appearance.limitedAppearanceMascot', 'off');
    _resetLimitedAppearancePreferenceForTests();

    const preference = renderHook(() => useLimitedAppearancePreference());
    const mascot = renderHook(() => useLimitedAppearanceMascot());
    expect(preference.result.current.preference).toBe('off');
    expect(mascot.result.current.shown).toBe(false);

    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null }));
    });

    expect(preference.result.current.preference).toBe('christmas');
    expect(mascot.result.current.shown).toBe(true);
  });

  it('rereads both preferences when the last subscriber returns', () => {
    const first = renderHook(() => ({
      preference: useLimitedAppearancePreference(),
      mascot: useLimitedAppearanceMascot(),
    }));
    expect(first.result.current.preference.preference).toBe('christmas');
    expect(first.result.current.mascot.shown).toBe(true);
    first.unmount();

    localStorage.setItem(KEY, 'off');
    localStorage.setItem('appearance.limitedAppearanceMascot', 'off');

    const second = renderHook(() => ({
      preference: useLimitedAppearancePreference(),
      mascot: useLimitedAppearanceMascot(),
    }));
    expect(second.result.current.preference.preference).toBe('off');
    expect(second.result.current.mascot.shown).toBe(false);
    expect(getLimitedAppearancePreference()).toBe('off');
    expect(getLimitedAppearanceMascot()).toBe(false);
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

    act(() => pref.result.current.setPreference('christmas'));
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
