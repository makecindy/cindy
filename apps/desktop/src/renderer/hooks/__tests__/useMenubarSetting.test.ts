// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { useMenubarSetting } from '../useMenubarSetting';

vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('returns to the saved state and says so when the switch cannot be saved', async () => {
  const saved = { available: true, enabled: false };
  const setMenubarEnabled = vi.fn().mockRejectedValue(new Error('menubar settings file is unreadable'));
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    windowBehavior: { getMenubarState: vi.fn(async () => saved), setMenubarEnabled },
  });
  const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
  const { result } = renderHook(() => useMenubarSetting());
  await waitFor(() => expect(result.current.state).toEqual(saved));

  await act(async () => { await result.current.setEnabled(true); });

  expect(setMenubarEnabled).toHaveBeenCalledExactlyOnceWith(true);
  expect(errorToast).toHaveBeenCalledExactlyOnceWith('settings.agentResource.saveFailed');
  expect(result.current).toMatchObject({ busy: false, state: saved });
});
