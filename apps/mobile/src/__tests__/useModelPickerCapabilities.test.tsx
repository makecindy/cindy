// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { REMOTE_CATALOG_REFRESH_WAIT_MS } from '@cindy/device-link';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  commitAgentCapabilities,
  evictAgentCapabilitiesForDevice,
  fetchAgentCapabilities,
  getCachedAgentCapabilities,
  getAgentCapabilitiesGeneration,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
  subscribeAgentCapabilities,
  buildAgentCapabilitiesCacheKey,
  isAgentCapabilitiesFresh,
} from '@/session/agentCapabilitiesCache';
import {
  MODEL_SELECTION_RETRY_DELAY_MS,
  MODEL_SELECTION_WAIT_MS,
  ModelComputerUnresponsiveError,
} from '@/session/modelSelectionCapabilities';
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

it('waits out a slow first read instead of failing the selection', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, REMOTE_CATALOG_REFRESH_WAIT_MS + 500));
    return { hasFastMode: true };
  });
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const selection = result.current('codex', 'other');
  await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_REFRESH_WAIT_MS + 500);
  expect(await selection).toMatchObject({ hasFastMode: true });
  expect(read).toHaveBeenCalledExactlyOnceWith('codex', 'other');
  expect(vi.getTimerCount()).toBe(0);
});

it('uses the last known capabilities when the computer is slow and keeps the late answer for next time', async () => {
  vi.useFakeTimers();
  seed('other', { hasFastMode: true });
  markAgentCapabilitiesStaleForDevice('other');
  const late = deferred();
  const read = vi.fn(() => late.promise);
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const selection = result.current('codex', 'other');
  await vi.advanceTimersByTimeAsync(REMOTE_CATALOG_REFRESH_WAIT_MS);
  expect(await selection).toMatchObject({ hasFastMode: true });
  late.resolve({ hasFastMode: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(await result.current('codex', 'other')).toMatchObject({ hasFastMode: false });
  expect(read).toHaveBeenCalledOnce();
});

it('names the silent computer after the full wait and never applies the late answer to that selection', async () => {
  vi.useFakeTimers();
  const late = deferred();
  const read = vi.fn(() => late.promise);
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const apply = vi.fn();
  const failed = result.current('codex', 'other').then(apply).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_WAIT_MS);
  const error = await failed;
  expect(error).toBeInstanceOf(ModelComputerUnresponsiveError);
  expect(error).toMatchObject({ deviceId: 'other' });
  late.resolve({ hasFastMode: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(apply).not.toHaveBeenCalled();
  expect(await result.current('codex', 'other')).toMatchObject({ hasFastMode: true });
  expect(read).toHaveBeenCalledOnce();
});

it.each([
  ['recovers', async () => ({ hasFastMode: true })],
  ['stays offline', async () => { throw new Error('DEVICE_OFFLINE'); }],
])('retries a dropped read once when the computer %s', async (outcome, second) => {
  vi.useFakeTimers();
  const read = vi.fn<() => Promise<unknown>>(second).mockRejectedValueOnce(new Error('NOT_CONNECTED'));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const selection = result.current('codex', 'share:one').catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_RETRY_DELAY_MS);
  if (outcome === 'recovers') expect(await selection).toMatchObject({ hasFastMode: true });
  else expect(await selection).toMatchObject({ constructor: ModelComputerUnresponsiveError, deviceId: 'host' });
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(['close', 'invalidate'])('discards a slow remote response after %s', async action => {
  vi.useFakeTimers();
  const late = deferred();
  const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: false })).mockReturnValueOnce(late.promise);
  const { result, rerender } = renderHook(visible => useModelPickerCapabilities(visible, 'host', read), { initialProps: true });
  const failed = expect(result.current('codex', 'other')).rejects.toBeInstanceOf(ModelComputerUnresponsiveError);
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_WAIT_MS);
  await failed;
  if (action === 'close') {
    rerender(false);
    rerender(true);
  } else markAgentCapabilitiesStaleForDevice('other');
  late.resolve({ hasFastMode: true });
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_RETRY_DELAY_MS);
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
  'replaces an unusable cold response with stamp %j by reading again', async providerContinuity => {
    const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: true }))
      .mockResolvedValueOnce({ hasFastMode: false, providerContinuity });
    const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
    expect(await result.current('codex', 'other')).toMatchObject({ hasFastMode: true });
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it('never keeps a stale response, even when its retry is stale too', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async (): Promise<unknown> => ({
    hasFastMode: true, providerContinuity: { stale: true, remainingMs: 5000 },
  }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const failed = expect(result.current('codex', 'other')).rejects.toBeInstanceOf(ModelComputerUnresponsiveError);
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_RETRY_DELAY_MS + 10);
  await failed;
  expect(read).toHaveBeenCalledTimes(2);
  expect(getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey('other', 'codex'))).toBeNull();
});

it('counts transport time against the lifetime of a cold response', async () => {
  vi.useFakeTimers();
  const read = () => fetchAgentCapabilities('other', 'pi', async () => {
    await new Promise(resolve => setTimeout(resolve, 200));
    return { providerContinuity: { stale: false, remainingMs: 100 } };
  });
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  const failed = expect(result.current('pi', 'other')).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(400 + MODEL_SELECTION_RETRY_DELAY_MS);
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
  expect(isAgentCapabilitiesFresh(buildAgentCapabilitiesCacheKey('host', 'codex'))).toBe(false);
  const read = vi.fn(async (): Promise<unknown> => ({ hasFastMode: false }));
  const { result } = renderHook(() => useModelPickerCapabilities(true, 'host', read));
  expect(await result.current('codex', null)).toMatchObject({ hasFastMode: false });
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
  await vi.advanceTimersByTimeAsync(MODEL_SELECTION_RETRY_DELAY_MS);
  expect(await pending).toMatchObject({ hasFastMode: false });
});
