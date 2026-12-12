// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

import { useKeepAwakeSetting } from '../useKeepAwakeSetting';

describe('useKeepAwakeSetting', () => {
  const getState = vi.fn(async () => ({ keepAwake: false }));
  const setKeepAwakeApi = vi.fn(async (keepAwake: boolean) => ({ keepAwake }));
  const onKeepAwakeChanged = vi.fn(() => () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        deviceLink: {
          getState,
          setKeepAwake: setKeepAwakeApi,
          onKeepAwakeChanged,
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true when saving keepAwake succeeds', async () => {
    const { result } = renderHook(() => useKeepAwakeSetting());
    let saved = false;
    await act(async () => {
      saved = await result.current.setKeepAwake(true, { announce: false });
    });
    expect(saved).toBe(true);
    expect(result.current.keepAwake).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('returns false, reverts state, and notifies when saving keepAwake fails', async () => {
    setKeepAwakeApi.mockRejectedValueOnce(new Error('save failed'));
    const { result } = renderHook(() => useKeepAwakeSetting());
    let saved = true;
    await act(async () => {
      saved = await result.current.setKeepAwake(true, { announce: false });
    });
    expect(saved).toBe(false);
    expect(result.current.keepAwake).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('settings.devices.toast.keepAwakeToggleFailed');
  });
});
