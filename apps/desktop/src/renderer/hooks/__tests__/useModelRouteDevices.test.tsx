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
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useModelRouteDevices } from '../useModelRouteDevices';

vi.mock('../useControllableDevices', () => ({
  useSelectableDevices: () => ({ devices: [], loaded: true }),
}));
const host = vi.hoisted(() => vi.fn<() => { agentDeviceId: string; name: string }[] | undefined>());
vi.mock('../useControlledModelLocations', () => ({
  useControlledModelLocations: host,
}));
vi.mock('@/features/provider-share/useProviderShareAgentDevices', () => ({
  useProviderShareAgentDevices: () => ({ devices: [], isReceived: () => false }),
}));

afterEach(() => {
  cleanup();
  host.mockReset();
  setDataOwnerGeneration(null);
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

it('overlays only the local recipient note on the host list and rejects a retired account read', async () => {
  const locations = [{ agentDeviceId: 'share:1', name: 'First' }, { agentDeviceId: 'share:2', name: 'Second' }];
  host.mockReturnValue(locations);
  let late!: (notes: Record<string, string>) => void;
  const read = vi.fn()
    .mockResolvedValueOnce({ '2': 'Office', 'local-only': 'Hidden' })
    .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce({});
  Object.assign(window, { electronAPI: { providerShare: { readReceivedNotes: read } } });
  setDataOwnerGeneration('A');
  const { result } = renderHook(() => useModelRouteDevices({ controlledDeviceId: 'host', leadAgentDeviceId: 'share:2' }));
  await waitFor(() => expect(result.current.devices).toEqual([
    { deviceId: 'share:1', name: 'First' }, { deviceId: 'share:2', name: 'Office' },
  ]));
  expect(result.current.leadAgentDeviceId).toBe('share:2');
  expect(locations[1].name).toBe('Second');
  act(() => setDataOwnerGeneration('B'));
  act(() => setDataOwnerGeneration('C'));
  await act(async () => late({ '2': 'Retired' }));
  expect(result.current.devices?.[1]).toEqual({ deviceId: 'share:2', name: 'Second' });
});

it('coalesces note notifications during a pending read and shows the last committed name', async () => {
  type Stamp = import('../../../shared/dataOwnerPush').DataOwnerPushStamp;
  const owner = { dataOwnerId: 'A', ownerGeneration: 10 };
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  host.mockReturnValue([{ agentDeviceId: 'share:2', name: 'Second' }]);
  let release!: (notes: Record<string, string>) => void;
  let notify!: (owner: Stamp) => void;
  const read = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ '2': 'Latest' });
  Object.assign(window, { electronAPI: { providerShare: {
    readReceivedNotes: read,
    onReceivedNotesChanged: (listener: typeof notify) => { notify = listener; return () => {}; },
  } } });
  const { result } = renderHook(() => useModelRouteDevices({ controlledDeviceId: 'host', leadAgentDeviceId: 'share:2' }));
  act(() => { notify(owner); notify(owner); });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => release({ '2': 'Old' }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(result.current.devices).toEqual([{ deviceId: 'share:2', name: 'Latest' }]);
});
