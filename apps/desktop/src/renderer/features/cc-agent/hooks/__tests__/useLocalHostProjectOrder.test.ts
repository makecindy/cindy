// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SyncedProjectOrderSnapshot } from '@cindy/maker-shared/project-order-sync';
import { toast } from '@/lib/toast';
import { useLocalHostProjectOrder } from '../useRemoteHostProjectOrders';

vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));

const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 1 };
const unread: SyncedProjectOrderSnapshot = { available: true, authoritative: false, manualProjectOrder: [], ownerStamp, projectOrder: 'activity' };
const saved: SyncedProjectOrderSnapshot = { available: true, authoritative: true, manualProjectOrder: ['local:/b', 'local:/a'], ownerStamp, projectOrder: 'custom' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reads the saved order again after a refused first-time copy instead of copying the old order over it', async () => {
  const getProjectOrder = vi.fn().mockResolvedValueOnce(unread).mockResolvedValue(saved);
  const applyProjectOrder = vi.fn().mockRejectedValue(new Error('project order settings were unreadable'));
  vi.stubGlobal('electronAPI', { sidebarSettings: { getProjectOrder, applyProjectOrder, onProjectOrderChanged: () => () => {} } });
  const seed = { custom: true, keys: ['local:/a', 'local:/b'] };
  const { result } = renderHook(() => useLocalHostProjectOrder(seed));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(applyProjectOrder).toHaveBeenCalledOnce();
  expect(result.current.snapshot).toEqual(saved);
});

it('tells the user when a new order could not be saved', async () => {
  vi.stubGlobal('electronAPI', { sidebarSettings: {
    getProjectOrder: vi.fn(async () => saved),
    applyProjectOrder: vi.fn().mockRejectedValue(new Error('project order settings file is unreadable')),
    onProjectOrderChanged: () => () => {},
  } });
  const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
  const { result } = renderHook(() => useLocalHostProjectOrder());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => {
    expect(await result.current.apply({ manualProjectOrder: ['local:/a'], projectOrder: 'custom' })).toEqual({ kind: 'transient' });
  });
  expect(errorToast).toHaveBeenCalledExactlyOnceWith('projectSettings.failed');
  expect(result.current.snapshot).toEqual(saved);
});

it('shows the saved order after a refused change, so trying again does not save the old one over it', async () => {
  vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
  vi.stubGlobal('electronAPI', { sidebarSettings: {
    getProjectOrder: vi.fn().mockResolvedValueOnce(unread).mockResolvedValue(saved),
    applyProjectOrder: vi.fn().mockRejectedValue(new Error('project order settings were unreadable')),
    onProjectOrderChanged: () => () => {},
  } });
  const { result } = renderHook(() => useLocalHostProjectOrder());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(result.current.snapshot).toEqual(unread);
  await act(async () => { await result.current.apply({ manualProjectOrder: ['local:/a'], projectOrder: 'custom' }); });
  expect(result.current.snapshot).toEqual(saved);
});
