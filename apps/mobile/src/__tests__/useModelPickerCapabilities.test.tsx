// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { REMOTE_CATALOG_REFRESH_WAIT_MS } from '@cindy/device-link';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  commitAgentCapabilities,
  evictAgentCapabilitiesForDevice,
  fetchAgentCapabilities,
  getAgentCapabilitiesGeneration,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
  subscribeAgentCapabilities,
  buildAgentCapabilitiesCacheKey,
  isAgentCapabilitiesFresh,
} from '@/session/agentCapabilitiesCache';
import { useModelPickerCapabilities } from '@/session/useModelPickerCapabilities';

afterEach(() => {
  cleanup();
  resetAgentCapabilitiesCache();
  vi.useRealTimers();
});

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { resolve, promise };
}

function seed(deviceId: string, raw: object, agent = 'codex') {
  const value = normalizeMobileAgentCapabilities(raw)!;
  commitAgentCapabilities(deviceId, agent, getAgentCapabilitiesGeneration(deviceId), value, raw);
}

it('reuses a fresh host prefetch for a share without a new request or draft notification', async () => {
  seed('host', { hasFastMode: true, providerContinuity: { stale: false, remainingMs: 10000 } });
  const listener = vi.fn();
  const stop = subscribeAgentCapabilities('host', 'codex', listener);
  const read = vi.fn(async () => ({ hasFastMode: false }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  try {
    expect(await result.current('codex', 'share:one')).toMatchObject({ hasFastMode: true });
    expect(await result.current('codex', null)).toMatchObject({ hasFastMode: true });
    expect(read).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('keeps host, worker and other agent capabilities separate during a refresh', async () => {
  seed('host', { hasFastMode: true });
  seed('worker', { hasFastMode: false });
  const refresh = deferred();
  const loading = fetchAgentCapabilities('host', 'codex', () => refresh.promise);
  const read = vi.fn(async (_agent: string, _device: string | null) => ({ hasFastMode: false }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  expect(await result.current('codex', 'worker')).toMatchObject({ hasFastMode: false });
  expect(await result.current('codex', 'share:one')).toMatchObject({ hasFastMode: true });
  expect(read).not.toHaveBeenCalled();
  await result.current('codex', 'other');
  await result.current('pi', null);
  expect(read.mock.calls).toEqual([['codex', 'other'], ['pi', null]]);
  refresh.resolve({});
  await loading;
});

it('lets a retry reuse a slow remote read without applying the timed-out selection', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, REMOTE_CATALOG_REFRESH_WAIT_MS + 500));
    return { hasFastMode: true };
  });
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const apply = vi.fn();
  const select = () => result.current('codex', 'other').then(apply);
  const failed = expect(select()).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_REFRESH_WAIT_MS + 1000);
  await failed;
  expect(apply).not.toHaveBeenCalled();
  const retry = select();
  expect(read).toHaveBeenCalledExactlyOnceWith('codex', 'other');
  await retry;
  expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hasFastMode: true }));
});

it.each(['close', 'invalidate'])('discards a slow remote response after %s', async action => {
  vi.useFakeTimers();
  const late = deferred();
  const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: false })).mockReturnValueOnce(late.promise);
  const { result, rerender } = renderHook(visible => useModelPickerCapabilities(visible, 'host', read), { initialProps: true });
  const failed = expect(result.current('codex', 'other')).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_REFRESH_WAIT_MS);
  await failed;
  if (action === 'close') {
    rerender(false);
    rerender(true);
  } else markAgentCapabilitiesStaleForDevice('other');
  late.resolve({ hasFastMode: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(await result.current('codex', 'other')).toMatchObject({ hasFastMode: false });
  expect(read).toHaveBeenCalledTimes(2);
});

it('invalidates the matching prefetch on access denial without discarding unrelated agents', async () => {
  const read = vi.fn(async () => ({ hasFastMode: true }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  await result.current('codex', null);
  seed('host', { hasFastMode: true }, 'pi');
  const denied = Object.assign(new Error('revoked'), { code: 'REVOKED' });
  await expect(fetchAgentCapabilities('host', 'codex', async () => { throw denied; })).rejects.toBe(denied);
  read.mockRejectedValueOnce(denied);
  await expect(result.current('codex', 'share:one')).rejects.toBe(denied);
  expect(await result.current('pi', null)).toMatchObject({ hasFastMode: true });
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([{ stale: true, remainingMs: 5000 }, { stale: false, remainingMs: 0 }])(
  'rejects an unusable cold response with stamp %j and allows a fresh retry', async providerContinuity => {
    const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: true }))
      .mockResolvedValueOnce({ hasFastMode: false, providerContinuity });
    const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
    await expect(result.current('codex', 'other')).rejects.toThrow();
    expect(await result.current('codex', 'other')).toMatchObject({ hasFastMode: true });
  },
);

it('counts transport time against the lifetime of a cold response', async () => {
  vi.useFakeTimers();
  const read = () => fetchAgentCapabilities('other', 'pi', async () => {
    await new Promise(resolve => setTimeout(resolve, 200));
    return { providerContinuity: { stale: false, remainingMs: 100 } };
  });
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const failed = expect(result.current('pi', 'other')).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(200);
  await failed;
});

it.each(['close', 'switch', 'unmount'])('releases the pending read on %s and ignores its eventual result', async action => {
  vi.useFakeTimers();
  const pending = deferred();
  const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: true })).mockReturnValueOnce(pending.promise);
  const { result, rerender, unmount } = renderHook(({ visible, host }) =>
    useModelPickerCapabilities(visible, host, read), { initialProps: { visible: true, host: 'host' } });
  const waiting = result.current('codex', 'share:one');
  if (action === 'unmount') unmount();
  else rerender({ visible: action !== 'close', host: action === 'switch' ? 'other' : 'host' });
  await expect(waiting).resolves.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  pending.resolve({ hasFastMode: false });
  if (action !== 'unmount') {
    rerender({ visible: true, host: 'host' });
    expect(await result.current('codex', null)).toMatchObject({ hasFastMode: true });
  }
});

it('drops untrusted and expired data, including after the device generation changes', async () => {
  vi.useFakeTimers();
  seed('host', { hasFastMode: true, providerContinuity: { stale: true, remainingMs: 5000 } });
  const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: false }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  expect(await result.current('codex', null)).toMatchObject({ hasFastMode: false });
  expect(isAgentCapabilitiesFresh(buildAgentCapabilitiesCacheKey('host', 'codex'))).toBe(false);
  markAgentCapabilitiesStaleForDevice('host');
  read.mockResolvedValueOnce({ hasFastMode: true, providerContinuity: { stale: false, remainingMs: 100 } });
  expect(await result.current('codex', null)).toMatchObject({ hasFastMode: true });
  await vi.advanceTimersByTimeAsync(101);
  expect(await result.current('codex', null)).toMatchObject({ hasFastMode: false });
  seed('host', { hasFastMode: true });
  markAgentCapabilitiesStaleForDevice('host');
  expect(await result.current('codex', null)).toMatchObject({ hasFastMode: false });
  markAgentCapabilitiesStaleForDevice('host');
  const delayed = deferred();
  read.mockReturnValueOnce(delayed.promise);
  const pending = result.current('codex', null);
  evictAgentCapabilitiesForDevice('host');
  delayed.resolve({ hasFastMode: true });
  await expect(pending).resolves.toBeNull();
});
