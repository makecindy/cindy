// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  _resetMediaPreviewOpenPreferenceForTests,
  getMediaPreviewOpenPreference,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
  useMediaPreviewOpenPreference,
} from '../useMediaPreviewOpenPreference';

describe('useMediaPreviewOpenPreference', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetMediaPreviewOpenPreferenceForTests();
  });

  it('defaults to modal with no stored override', () => {
    expect(getMediaPreviewOpenPreference()).toBe('modal');
    const { result } = renderHook(() => useMediaPreviewOpenPreference());
    expect(result.current.preference).toBe('modal');
    expect(result.current.isCustomized).toBe(false);
  });

  it('persists sidebar override and clears storage when restored to modal', () => {
    const { result } = renderHook(() => useMediaPreviewOpenPreference());
    act(() => result.current.setPreference('sidebar'));
    expect(localStorage.getItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY)).toBe('sidebar');
    expect(getMediaPreviewOpenPreference()).toBe('sidebar');
    expect(result.current.isCustomized).toBe(true);

    act(() => result.current.setPreference('modal'));
    expect(localStorage.getItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY)).toBeNull();
    expect(getMediaPreviewOpenPreference()).toBe('modal');
    expect(result.current.isCustomized).toBe(false);
  });

  it('falls back to modal on invalid stored values and syncs across hooks', () => {
    localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'unknown');
    expect(getMediaPreviewOpenPreference()).toBe('modal');

    const first = renderHook(() => useMediaPreviewOpenPreference());
    const second = renderHook(() => useMediaPreviewOpenPreference());
    act(() => first.result.current.setPreference('sidebar'));
    expect(second.result.current.preference).toBe('sidebar');

    localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'modal');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: MEDIA_PREVIEW_OPEN_STORAGE_KEY }));
    });
    expect(second.result.current.preference).toBe('modal');
  });
});
