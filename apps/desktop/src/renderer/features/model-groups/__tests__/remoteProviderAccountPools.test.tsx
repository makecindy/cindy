// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => ({}), isDataOwnerGenerationCurrent: () => true }));

import { remoteAccountPoolKey, resetSharedQuotaReadsForTest, useRemoteProviderAccountPools } from '../providerAccountPools';

const TARGET = { deviceId: 'mini', providerId: 'anthropic' };
const pool = (identity: string) => ({ providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [{ id: 'default', identity }] });

beforeEach(() => { vi.useFakeTimers(); resetSharedQuotaReadsForTest(); });
afterEach(() => { vi.useRealTimers(); });

it('reads another computer once, folds a burst of changes into one later read, reads again when it comes back online, and stops when unmounted', async () => {
  let push: (event: { deviceId: string; channel: string; payload: unknown }, stamp: unknown) => void = () => {};
  let presence: (snapshot: { deviceId: string; online: boolean }) => void = () => {};
  const offPush = vi.fn();
  const invoke = vi.fn(async () => pool('first@example.com') as unknown);
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke,
    onRemotePush: (listener: typeof push) => { push = listener; return offPush; },
    onPresenceChanged: (listener: typeof presence) => { presence = listener; return () => {}; },
  } } });
  const changed = () => push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);

  const view = renderHook(() => useRemoteProviderAccountPools([TARGET, { ...TARGET }]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('mini', 'maker:subscription-accounts', [{ action: 'read', providerId: 'anthropic' }], { background: true });
  expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  invoke.mockResolvedValue(pool('second@example.com'));
  await act(async () => {
    changed(); changed(); changed();
    push({ deviceId: 'other', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'openai' } }, null);
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('second@example.com');

  await act(async () => { presence({ deviceId: 'mini', online: true }); await vi.advanceTimersByTimeAsync(20_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  invoke.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { changed(); await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(view.result.current.size).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(invoke).toHaveBeenCalledTimes(3);
  await act(async () => { presence({ deviceId: 'mini', online: true }); await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(view.result.current.size).toBe(1);

  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); changed(); await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { presence({ deviceId: 'mini', online: false }); });
  expect(view.result.current.size).toBe(0);
  await act(async () => { finish(pool('stale@example.com')); });
  expect(view.result.current.size).toBe(0);

  view.unmount();
  expect(offPush).toHaveBeenCalledTimes(1);
  await act(async () => { changed(); await vi.advanceTimersByTimeAsync(60_000); });
  expect(invoke).toHaveBeenCalledTimes(5);
});

it('lets several surfaces looking at the same computer share one call, and never hands a stale read to a later surface after a change', async () => {
  type Push = (event: { deviceId: string; channel: string; payload: unknown }, stamp: unknown) => void;
  const listeners = new Set<Push>();
  const push: Push = (event, stamp) => { for (const listener of listeners) listener(event, stamp); };
  const invoke = vi.fn(async () => pool('first@example.com') as unknown);
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke,
    onRemotePush: (listener: Push) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onPresenceChanged: () => () => {},
  } } });

  const map = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  const picker = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(picker.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  const chip = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(chip.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('first@example.com');

  invoke.mockResolvedValue(pool('second@example.com'));
  await act(async () => {
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    await vi.advanceTimersByTimeAsync(0);
  });
  const late = renderHook(() => useRemoteProviderAccountPools([TARGET]));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(late.result.current.size).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const view of [map, picker, chip, late]) {
    expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('second@example.com');
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  invoke.mockResolvedValue(pool('third@example.com'));
  await act(async () => {
    push({ deviceId: 'mini', channel: 'subscription-accounts:changed', payload: { providerId: 'anthropic' } }, null);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  for (const view of [map, picker, chip, late]) {
    expect(view.result.current.get(remoteAccountPoolKey(TARGET))?.accounts[0]?.identity).toBe('third@example.com');
  }
  for (const view of [map, picker, chip, late]) view.unmount();
});
