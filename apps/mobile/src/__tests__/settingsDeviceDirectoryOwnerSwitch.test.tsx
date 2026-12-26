// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  value: {
    isAuthenticated: true,
    deviceId: 'self-device',
    accountGeneration: 1,
    apiFetch: vi.fn(async () => ({ devices: [] })),
  },
}));

vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth.value }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ lastPresenceBatch: [], lastPresenceSnapshot: null }),
}));

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { publishSavedSelfDeviceName, selfDeviceNameKey, useSettingsDeviceDirectory } from '@/session/settingsDeviceDirectory';

beforeEach(() => { setMobileAuthOwner('owner-a'); });
afterEach(() => { setMobileAuthOwner(null); });

it('clears a self device name published before the account switches', async () => {
  const view = renderHook(() => useSettingsDeviceDirectory());
  await act(async () => { await Promise.resolve(); });
  act(() => { publishSavedSelfDeviceName(selfDeviceNameKey(1, 'self-device'), 'Old Account Phone'); });
  expect(view.result.current.selfDeviceName).toBe('Old Account Phone');

  await act(async () => { setMobileAuthOwner('owner-b'); });
  expect(view.result.current.selfDeviceName).toBeNull();
});
