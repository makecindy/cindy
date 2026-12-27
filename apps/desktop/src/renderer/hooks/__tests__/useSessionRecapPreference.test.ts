// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  _resetSessionRecapPreferenceForTests,
  useSessionRecapPreference,
} from '../useSessionRecapPreference';

const KEY = 'chat.sessionRecap.enabled';

describe('useSessionRecapPreference', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetSessionRecapPreferenceForTests();
  });

  it('defaults to enabled with no stored override', () => {
    const { result } = renderHook(() => useSessionRecapPreference());
    expect(result.current.enabled).toBe(true);
    expect(result.current.isCustomized).toBe(false);
  });

  it('reads a stored disabled override', () => {
    localStorage.setItem(KEY, 'false');
    const { result } = renderHook(() => useSessionRecapPreference());
    expect(result.current.enabled).toBe(false);
    expect(result.current.isCustomized).toBe(true);
  });

  it('keeps a stored enabled value as a user override', () => {
    localStorage.setItem(KEY, 'true');
    const { result } = renderHook(() => useSessionRecapPreference());
    expect(result.current.enabled).toBe(true);
    expect(result.current.isCustomized).toBe(true);
  });

  it('falls back to default on garbage stored value', () => {
    localStorage.setItem(KEY, 'whatever');
    const { result } = renderHook(() => useSessionRecapPreference());
    expect(result.current.enabled).toBe(true);
    expect(result.current.isCustomized).toBe(false);
  });

  it('disabling persists override; enabling removes the key', () => {
    const { result } = renderHook(() => useSessionRecapPreference());
    act(() => result.current.setEnabled(false));
    expect(localStorage.getItem(KEY)).toBe('false');

    act(() => result.current.setEnabled(true));
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(result.current.isCustomized).toBe(false);
  });
});
