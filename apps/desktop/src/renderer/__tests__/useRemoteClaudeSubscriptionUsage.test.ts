// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import {
  reduceRemoteClaudeSubscriptionPush,
  resetRemoteClaudeSubscriptionUsageCacheForTest,
  useRemoteClaudeSubscriptionUsage,
} from '../hooks/useRemoteClaudeSubscriptionUsage';

type PushListener = (
  push: { deviceId: string; channel: string; payload: unknown },
  localOwnerStamp?: unknown,
) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(deviceId: string, channel: string, args: unknown[]) => Promise<unknown>>(),
  pushListeners: [] as PushListener[],
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_788_300_000_000);
  setDataOwnerGeneration('owner-a');
  resetRemoteClaudeSubscriptionUsageCacheForTest();
  mocks.invoke.mockReset();
  mocks.pushListeners.length = 0;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        invoke: mocks.invoke,
        onRemotePush: (cb: PushListener) => {
          mocks.pushListeners.push(cb);
          return () => {
            const i = mocks.pushListeners.indexOf(cb);
            if (i >= 0) mocks.pushListeners.splice(i, 1);
          };
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('reduceRemoteClaudeSubscriptionPush', () => {
  const current = { fiveHour: { utilization: 10 } };

  it('clears on null broadcasts (controlled device logged out / switched account)', () => {
    expect(reduceRemoteClaudeSubscriptionPush(current, null)).toBeNull();
  });

  it('replaces with pushed snapshots', () => {
    const next = { fiveHour: { utilization: 20 } };
    expect(reduceRemoteClaudeSubscriptionPush(current, next)).toBe(next);
  });

  it('keeps current value on malformed tunnel payloads', () => {
    expect(reduceRemoteClaudeSubscriptionPush(current, undefined)).toBe(current);
    expect(reduceRemoteClaudeSubscriptionPush(current, 'nope')).toBe(current);
    expect(reduceRemoteClaudeSubscriptionPush(current, [1, 2])).toBe(current);
  });
});

describe('owner fence on async backfill', () => {
  it('discards an in-flight invoke result that resolves after an owner switch', async () => {
    const read = deferred<unknown>();
    mocks.invoke.mockReturnValue(read.promise);

    const { result, unmount } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-1'));
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    setDataOwnerGeneration('owner-b');
    read.resolve({ fiveHour: { utilization: 34 } });
    await flushMicrotasks();

    expect(result.current).toBeNull();
    unmount();
    const { result: remounted } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-1'));
    expect(remounted.current).toBeNull();
  });

  it('drops cached snapshots from a previous owner before seeding a new mount', async () => {
    mocks.invoke.mockResolvedValue({ fiveHour: { utilization: 12 } });
    const { result, unmount } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-1'));
    await flushMicrotasks();
    expect(result.current).toMatchObject({ fiveHour: { utilization: 12 } });
    unmount();

    setDataOwnerGeneration('owner-b');
    mocks.invoke.mockReturnValue(deferred<unknown>().promise);
    const { result: next } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-1'));
    expect(next.current).toBeNull();
  });
});

describe('CHANNEL_NOT_ALLOWED negative cache', () => {
  const notAllowed = () =>
    Promise.reject(new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely"));

  it('skips re-probing within the TTL and re-probes after it expires', async () => {
    mocks.invoke.mockImplementation(notAllowed);

    const first = renderHook(() => useRemoteClaudeSubscriptionUsage('device-old'));
    await flushMicrotasks();
    first.unmount();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    const second = renderHook(() => useRemoteClaudeSubscriptionUsage('device-old'));
    await flushMicrotasks();
    second.unmount();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_788_300_000_000 + 16 * 60_000);
    const third = renderHook(() => useRemoteClaudeSubscriptionUsage('device-old'));
    await flushMicrotasks();
    third.unmount();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it('clears the negative cache when a subscription push arrives from that device', async () => {
    mocks.invoke.mockImplementation(notAllowed);
    const { result, unmount } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-old'));
    await flushMicrotasks();

    act(() => {
      for (const cb of [...mocks.pushListeners]) {
        cb({
          deviceId: 'device-old',
          channel: 'usage:claude-subscription-changed',
          payload: { fiveHour: { utilization: 8 } },
        });
      }
    });
    expect(result.current).toMatchObject({ fiveHour: { utilization: 8 } });
    unmount();

    mocks.invoke.mockResolvedValue({ fiveHour: { utilization: 9 } });
    const { result: remounted } = renderHook(() => useRemoteClaudeSubscriptionUsage('device-old'));
    await flushMicrotasks();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(remounted.current).toMatchObject({ fiveHour: { utilization: 9 } });
  });
});
