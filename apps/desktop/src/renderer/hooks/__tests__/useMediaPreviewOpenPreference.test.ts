// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  _resetMediaPreviewOpenPreferenceForTests,
  consumeMediaPreviewSidebarTip,
  getMediaPreviewOpenPreference,
  MEDIA_PREVIEW_OPEN_SETTINGS_HASH,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
  MEDIA_PREVIEW_SIDEBAR_TIP_STORAGE_KEY,
  openMediaPreviewOpenSettings,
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

  it('consumes the one-time sidebar setting tip once and skips it once customized', () => {
    expect(consumeMediaPreviewSidebarTip()).toBe(true);
    expect(localStorage.getItem(MEDIA_PREVIEW_SIDEBAR_TIP_STORAGE_KEY)).toBe('1');
    expect(consumeMediaPreviewSidebarTip()).toBe(false);

    _resetMediaPreviewOpenPreferenceForTests();
    expect(consumeMediaPreviewSidebarTip()).toBe(false);

    localStorage.clear();
    _resetMediaPreviewOpenPreferenceForTests();
    const { result } = renderHook(() => useMediaPreviewOpenPreference());
    act(() => result.current.setPreference('sidebar'));
    expect(consumeMediaPreviewSidebarTip()).toBe(false);
    act(() => result.current.setPreference('modal'));
    expect(consumeMediaPreviewSidebarTip()).toBe(false);

    openMediaPreviewOpenSettings();
    expect(window.location.hash).toBe(MEDIA_PREVIEW_OPEN_SETTINGS_HASH);
  });
});
