// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetLimitedAppearancePreferenceForTests,
  getLimitedAppearanceMascot,
  getLimitedAppearancePreference,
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

  it('stays off by default, including December, and ignores unknown values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 24));
    const active = renderHook(() => useActiveLimitedAppearance());
    expect(active.result.current).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: 'unknown' })));
    expect(active.result.current).toBeNull();
  });

  it('retains an explicit choice across New Year and remounts until switched off', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 55));
    const pref = renderHook(() => useLimitedAppearancePreference());
    const active = renderHook(() => useActiveLimitedAppearance());
    act(() => pref.result.current.setPreference('christmas'));
    expect(active.result.current).toBe('christmas');
    expect(localStorage.getItem(KEY)).toBe('christmas');
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(active.result.current).toBe('christmas');
    pref.unmount();
    active.unmount();
    vi.setSystemTime(new Date(2027, 6, 1));
    const restored = renderHook(() => useLimitedAppearancePreference());
    expect(restored.result.current.preference).toBe('christmas');
    act(() => restored.result.current.setPreference('off'));
    expect(getLimitedAppearancePreference()).toBe('off');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('restores both defaults after another window clears local storage', () => {
    localStorage.setItem(KEY, 'christmas');
    localStorage.setItem('appearance.limitedAppearanceMascot', 'off');
    _resetLimitedAppearancePreferenceForTests();

    const preference = renderHook(() => useLimitedAppearancePreference());
    const mascot = renderHook(() => useLimitedAppearanceMascot());
    expect(preference.result.current.preference).toBe('christmas');
    expect(mascot.result.current.shown).toBe(false);

    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null }));
    });

    expect(preference.result.current.preference).toBe('off');
    expect(mascot.result.current.shown).toBe(true);
  });

  it('rereads both preferences when the last subscriber returns', () => {
    const first = renderHook(() => ({
      preference: useLimitedAppearancePreference(),
      mascot: useLimitedAppearanceMascot(),
    }));
    expect(first.result.current.preference.preference).toBe('off');
    expect(first.result.current.mascot.shown).toBe(true);
    first.unmount();

    localStorage.setItem(KEY, 'christmas');
    localStorage.setItem('appearance.limitedAppearanceMascot', 'off');

    const second = renderHook(() => ({
      preference: useLimitedAppearancePreference(),
      mascot: useLimitedAppearanceMascot(),
    }));
    expect(second.result.current.preference.preference).toBe('christmas');
    expect(second.result.current.mascot.shown).toBe(false);
    expect(getLimitedAppearancePreference()).toBe('christmas');
    expect(getLimitedAppearanceMascot()).toBe(false);
  });
});
