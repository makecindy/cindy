// @vitest-environment jsdom
/**
 * Test value: useModelRouteDevices must work in global fork-recovery dialogs,
 * outside AuthProvider, while retaining the current device's catalog rules.
 * Existing fork hook tests replace the picker; UI recovery now keeps auth real.
 * Minimal input: a controlled task using this computer as its Agent location.
 * A hook-level unit test isolates the device-id subscription lifecycle from the
 * existing pure location tests and UI fixture; no network or timers are needed.
 * Standalone run: 2.18s total, 19ms test execution.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useModelRouteDevices } from '../useModelRouteDevices';

vi.mock('../useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [], loaded: true }),
}));
vi.mock('../useControlledModelLocations', () => ({
  useControlledModelLocations: () => undefined,
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({ devices: [], isReceived: () => false }),
}));

afterEach(() => {
  cleanup();
  setCurrentAuthDeviceId(null);
});

it('reads and follows the real device id outside AuthProvider instead of treating this computer as remote', () => {
  setCurrentAuthDeviceId('this-computer');
  const { result } = renderHook(() => useModelRouteDevices({
    controlledDeviceId: 'task-computer',
    leadAgentDeviceId: 'this-computer',
  }));
  expect(result.current).toEqual({ leadAgentDeviceId: null, devices: undefined });

  act(() => setCurrentAuthDeviceId('another-computer'));
  expect(result.current).toEqual({ leadAgentDeviceId: 'this-computer', devices: [] });
});
