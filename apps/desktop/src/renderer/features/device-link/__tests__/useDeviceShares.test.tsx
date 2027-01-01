// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceShareView } from '../../../../shared/deviceShare';
import { notifyDeviceSharesChanged, useDeviceShares } from '../useDeviceShares';

const share = (shareId: string): DeviceShareView => ({
  shareId, hostDeviceId: 'remote', deviceName: shareId, online: true,
});
const received = vi.fn<() => Promise<DeviceShareView[]>>();

beforeEach(() => {
  received.mockReset();
  vi.stubGlobal('electronAPI', { deviceShare: { received } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = (initial = { generation: 1, enabled: true }) =>
  renderHook(({ generation, enabled }) => useDeviceShares(generation, enabled), { initialProps: initial });
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });

it('keeps the last list while a refresh fails and clears the failure on the next success', async () => {
  received.mockResolvedValueOnce([share('one')]);
  const { result } = open();
  await waitFor(() => expect(result.current.received).toEqual([share('one')]));
  received.mockRejectedValueOnce(new Error('offline'));
  await focus();
  expect(result.current).toMatchObject({ received: [share('one')], failed: true });
  received.mockResolvedValueOnce([share('one'), share('two')]);
  await focus();
  expect(result.current.received).toEqual([share('one'), share('two')]);
  expect(result.current.failed).toBeUndefined();
  received.mockResolvedValueOnce([share('two')]);
  await focus();
  expect(result.current.received).toEqual([share('two')]);
});

it('reports a failed first read without a list', async () => {
  received.mockRejectedValueOnce(new Error('offline'));
  const { result } = open();
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.received).toBeUndefined();
});

it('never carries a list into another account generation or a signed-out page', async () => {
  received.mockResolvedValueOnce([share('one')]);
  const { result, rerender } = open();
  await waitFor(() => expect(result.current.received).toBeDefined());
  rerender({ generation: 1, enabled: false });
  expect(result.current.received).toBeUndefined();
  received.mockRejectedValue(new Error('offline'));
  rerender({ generation: 2, enabled: true });
  expect(result.current.received).toBeUndefined();
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.received).toBeUndefined();
  await focus();
  expect(result.current.received).toBeUndefined();
});

it.each(['success', 'failure'] as const)('ignores a late %s from an older request', async outcome => {
  received.mockResolvedValueOnce([share('one')]);
  const { result } = open();
  await waitFor(() => expect(result.current.received).toBeDefined());
  const late = Promise.withResolvers<DeviceShareView[]>();
  received.mockReturnValueOnce(late.promise);
  await focus();
  received.mockResolvedValueOnce([share('two')]);
  await focus();
  await act(async () => {
    if (outcome === 'success') late.resolve([share('one')]);
    else late.reject(new Error('offline'));
  });
  expect(result.current.received).toEqual([share('two')]);
  expect(result.current.failed).toBeUndefined();
});

it('drops a list known to be outdated until a read succeeds after a share changed', async () => {
  received.mockResolvedValueOnce([share('one')]);
  const { result } = open();
  await waitFor(() => expect(result.current.received).toBeDefined());
  const pending = Promise.withResolvers<DeviceShareView[]>();
  received.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('offline'));
  await act(async () => { notifyDeviceSharesChanged(); });
  await focus();
  await act(async () => { pending.resolve([share('one')]); });
  expect(result.current.failed).toBe(true);
  expect(result.current.received).toBeUndefined();
  received.mockResolvedValueOnce([share('two')]).mockRejectedValueOnce(new Error('offline'));
  await focus();
  await focus();
  expect(result.current).toMatchObject({ received: [share('two')], failed: true });
});
