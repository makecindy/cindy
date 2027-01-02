import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../../../shared/ipc-errors';
import { getToastSnapshot, toast } from '@/lib/toast';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => `translated:${key}` } }));

import {
  settleBackgroundSidebarOpen,
  settleUserSidebarOpen,
  sidebarTabLimitMessageKey,
} from '../sidebarTabLimit';

const tooManyTabs = () =>
  createIpcError('RIGHT_SIDEBAR_TOO_MANY_TABS', 'session s1 already has 20 tabs (limit reached)');

afterEach(() => {
  toast.dismissAll();
  vi.restoreAllMocks();
});

describe('sidebarTabLimitMessageKey', () => {
  it('maps only the tab count limit to its existing message, including errors rebuilt from IPC text', () => {
    expect(sidebarTabLimitMessageKey(tooManyTabs())).toBe('ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
    expect(sidebarTabLimitMessageKey(new Error('[RIGHT_SIDEBAR_TOO_MANY_TABS] session s1 already has 20 tabs')))
      .toBe('ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
    expect(sidebarTabLimitMessageKey(createIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', 'tab state JSON too large'))).toBeNull();
    expect(sidebarTabLimitMessageKey(createIpcError('INVALID_PARAMS', 'bad'))).toBeNull();
    expect(sidebarTabLimitMessageKey(new Error('boom'))).toBeNull();
  });
});

describe('settleUserSidebarOpen', () => {
  it('passes through the opened result', async () => {
    await expect(settleUserSidebarOpen(Promise.resolve('tab-1'))).resolves.toBe('tab-1');
    expect(getToastSnapshot()).toHaveLength(0);
  });

  it('shows the existing limit message once even when the user keeps clicking', async () => {
    const error = vi.spyOn(toast, 'error');
    for (let click = 0; click < 6; click += 1) {
      await expect(settleUserSidebarOpen(Promise.reject(tooManyTabs()))).resolves.toBeUndefined();
    }
    expect(error).toHaveBeenCalledTimes(6);
    expect(error).toHaveBeenCalledWith('translated:ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
    const visible = getToastSnapshot().filter((item) => !item.exiting);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ variant: 'error', message: 'translated:ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS' });
  });

  it('rethrows unrelated failures, including oversized tab state, unchanged without a limit message', async () => {
    const error = vi.spyOn(toast, 'error');
    const failure = new Error('ipc unavailable');
    await expect(settleUserSidebarOpen(Promise.reject(failure))).rejects.toBe(failure);
    const oversized = createIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', 'tab state JSON too large');
    await expect(settleUserSidebarOpen(Promise.reject(oversized))).rejects.toBe(oversized);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('settleBackgroundSidebarOpen', () => {
  it('skips a background open at the limit silently and still rethrows unrelated failures', async () => {
    const error = vi.spyOn(toast, 'error');
    await expect(settleBackgroundSidebarOpen(Promise.reject(tooManyTabs()))).resolves.toBeUndefined();
    const failure = new Error('ipc unavailable');
    await expect(settleBackgroundSidebarOpen(Promise.reject(failure))).rejects.toBe(failure);
    const oversized = createIpcError('RIGHT_SIDEBAR_STATE_TOO_LARGE', 'tab state JSON too large');
    await expect(settleBackgroundSidebarOpen(Promise.reject(oversized))).rejects.toBe(oversized);
    await expect(settleBackgroundSidebarOpen(Promise.resolve('tab-2'))).resolves.toBe('tab-2');
    expect(error).not.toHaveBeenCalled();
  });
});
