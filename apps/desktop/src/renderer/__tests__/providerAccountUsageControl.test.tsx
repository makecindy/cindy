// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskGuestPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderAccountUsageResult } from '../../shared/providerAccountUsage';
import { setDataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import { useProviderAccountUsage } from '../hooks/useProviderAccountUsage';
import { resetRemoteDataOwnerPushFence } from '../lib/remoteDataOwnerPushFence';

const EVENTS = [
  'onPresenceChanged',
  'onStatusChanged',
  'onPeerLinkReset',
  'onPeerLinkReopened',
  'onControlTargetChanged',
  'onRemotePush',
] as const;

type Listener = (...args: unknown[]) => void;
type Request = {
  id: string;
  channel: string;
  args: unknown;
  scheduling?: unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
type Reply = (id: string, channel: string, args: unknown) => unknown;

const PEER = 'peer';
const opencodeGoProvider = {
  id: 'test-opencode-go',
  name: 'Test OpenCode Go',
  source: 'user',
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  connected: true,
  agents: ['claude-code'],
  routing: {
    'claude-code': { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' },
  },
  models: {},
} as unknown as ProviderView;
const kimiProvider = {
  ...opencodeGoProvider,
  id: 'test-kimi',
  name: 'Test Kimi',
  routing: {
    'claude-code': { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' },
  },
} as unknown as ProviderView;

const providers: Array<{
  name: string;
  provider: ProviderView;
  channel: string;
  ready: (usedPercent: number, fetchedAt?: number) => ProviderAccountUsageResult;
}> = [
  {
    name: 'opencode-go',
    provider: opencodeGoProvider,
    channel: 'maker:usage:opencode-go',
    ready: (usedPercent: number, fetchedAt = Date.now()) => ({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'opencode-go-quota',
        fetchedAt,
        windows: [{ id: 'weekly', usedPercent, limited: false, resetsAt: null }],
      },
    }),
  },
  {
    name: 'kimi',
    provider: kimiProvider,
    channel: 'maker:usage:kimi-coding',
    ready: (usedPercent: number, fetchedAt = Date.now()) => ({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'kimi-coding-quota',
        fetchedAt,
        windows: [{ id: 'limit_7d', usedPercent, resetsAt: null }],
      },
    }),
  },
];

let listeners: Record<string, Set<Listener>>;
let disabled: Set<string>;
let requests: Request[];
let reply: Reply | null;
let localFetch: ReturnType<typeof vi.fn>;
let getState: () => Promise<unknown>;
let getStateCalls: number;
let serial = 0;

const controlDisabledError = () => new Error(
  "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally",
);
const nextOwner = () => setDataOwnerGeneration(`owner-usage-control-${++serial}`, serial);
const emit = (name: string, ...args: unknown[]) => {
  for (const listener of [...listeners[name]!]) listener(...args);
};
const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const settle = (run: () => void) => act(async () => { run(); });
const setEnabled = (id: string, enabled: boolean) => {
  if (enabled) disabled.delete(id); else disabled.add(id);
  emit('onControlTargetChanged', { deviceId: id, enabled, disabledControlDeviceIds: [...disabled] });
};
const usageRequests = () => requests.filter(request => request.channel.startsWith('maker:usage:'));
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  !!value && typeof value === 'object' && typeof (value as PromiseLike<unknown>).then === 'function';

beforeEach(() => {
  vi.useFakeTimers();
  listeners = Object.fromEntries(EVENTS.map(name => [name, new Set<Listener>()]));
  disabled = new Set();
  requests = [];
  reply = null;
  localFetch = vi.fn();
  getStateCalls = 0;
  getState = async () => {
    getStateCalls++;
    return { linkStatus: 'online', disabledControlDeviceIds: [...disabled] };
  };
  nextOwner();
  resetRemoteDataOwnerPushFence();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        fetchProviderAccountUsage: localFetch,
        onProvidersChanged: () => () => {},
      },
      deviceLink: {
        ...Object.fromEntries(EVENTS.map(name => [name, (listener: Listener) => {
          listeners[name]!.add(listener);
          return () => { listeners[name]!.delete(listener); };
        }])),
        getState: () => {
          getStateCalls++;
          return getState();
        },
        invoke: (id: string, channel: string, args: unknown, scheduling?: unknown) => new Promise((resolve, reject) => {
          requests.push({ id, channel, args, scheduling, resolve, reject });
          if (disabled.has(id)) { reject(controlDisabledError()); return; }
          if (!reply) return;
          try {
            const value = reply(id, channel, args);
            if (value instanceof Error) reject(value);
            else if (isThenable(value)) value.then(resolve, reject);
            else resolve(value);
          } catch (error) {
            reject(error);
          }
        }),
      },
    },
  });
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  resetRemoteDataOwnerPushFence();
  vi.useRealTimers();
});

describe('useProviderAccountUsage local control', () => {
  it.each(providers.flatMap(item => [false, true].map(live => ({ ...item, live }))))(
    'stops all reads while disabled and resumes the existing cadence once enabled ($name, live=$live)',
    async ({ provider, channel, ready, live }) => {
      disabled.add(PEER);
      getState = async () => {
        getStateCalls++;
        return { linkStatus: 'online', disabledControlDeviceIds: [...disabled] };
      };
      reply = (id, requestedChannel) => {
        expect(id).toBe(PEER);
        expect(requestedChannel).toBe(channel);
        return ready(40);
      };
      const view = renderHook(() => useProviderAccountUsage(provider, undefined, PEER, { live }));
      await advance();
      await advance(180_000);
      expect(usageRequests()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(view.result.current.result).toBeNull();

      act(() => window.dispatchEvent(new Event('focus')));
      act(() => emit('onRemotePush', { deviceId: PEER, channel: 'maker:provider:changed', payload: null }));
      act(() => view.result.current.refresh());
      await advance(180_000);
      expect(usageRequests()).toHaveLength(0);
      expect(view.result.current.result).toBeNull();

      act(() => setEnabled(PEER, true));
      await advance();
      expect(usageRequests()).toHaveLength(1);
      expect(view.result.current.result).toMatchObject({
        status: 'ready',
        snapshot: { windows: [{ usedPercent: 40 }] },
      });
      const interval = live ? 15_000 : 60_000;
      await advance(interval - 1);
      expect(usageRequests()).toHaveLength(1);
      await advance(1);
      expect(usageRequests()).toHaveLength(2);
      await advance(interval);
      expect(usageRequests()).toHaveLength(3);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps the shown ready usage through disable, focus, push invalidation and refresh', async () => {
    const { provider, channel, ready } = providers[0];
    reply = (_id, requestedChannel) => {
      expect(requestedChannel).toBe(channel);
      return ready(30);
    };
    const view = renderHook(() => useProviderAccountUsage(provider, undefined, PEER));
    await advance();
    const shown = view.result.current.result;
    expect(shown).toMatchObject({ status: 'ready', snapshot: { windows: [{ usedPercent: 30 }] } });
    expect(usageRequests()).toHaveLength(1);

    act(() => setEnabled(PEER, false));
    await advance();
    expect(view.result.current.result).toEqual(shown);
    expect(view.result.current.busy).toBe(false);

    act(() => window.dispatchEvent(new Event('focus')));
    act(() => emit('onRemotePush', { deviceId: PEER, channel: 'maker:provider:changed', payload: null }));
    act(() => view.result.current.refresh());
    await advance(180_000);
    expect(usageRequests()).toHaveLength(1);
    expect(view.result.current.result).toEqual(shown);
  });

  it.each([false, true])('re-enables immediately and drops a pre-disable reply (%s live)', async live => {
    const { provider, channel, ready } = providers[0];
    reply = null;
    const view = renderHook(() => useProviderAccountUsage(provider, undefined, PEER, { live }));
    await advance();
    expect(usageRequests()).toHaveLength(1);
    const oldRequest = requests[0]!;

    act(() => setEnabled(PEER, false));
    await advance();
    act(() => setEnabled(PEER, true));
    await advance();
    expect(usageRequests()).toHaveLength(2);
    const freshRequest = usageRequests()[1]!;
    expect(freshRequest).not.toBe(oldRequest);

    const fresh = ready(70);
    await settle(() => freshRequest.resolve(fresh));
    expect(view.result.current.result).toEqual(fresh);

    await settle(() => oldRequest.resolve(ready(25)));
    expect(view.result.current.result).toEqual(fresh);
    expect(view.result.current.busy).toBe(false);

    view.unmount();
    const hydrated = renderHook(() => useProviderAccountUsage(provider, undefined, PEER));
    expect(hydrated.result.current.result).toEqual(fresh);
    await advance();
    expect(usageRequests()).toHaveLength(3);
    expect(hydrated.result.current.result).toEqual(fresh);
    hydrated.unmount();
  });

  it('records an explicit refusal during the first load and stops further polls', async () => {
    const { provider, channel, ready } = providers[0];
    getState = async () => {
      getStateCalls++;
      throw new Error('settings unavailable');
    };
    reply = (id, requestedChannel) => {
      expect(id).toBe(PEER);
      expect(requestedChannel).toBe(channel);
      return controlDisabledError();
    };
    const view = renderHook(() => useProviderAccountUsage(provider, undefined, PEER));
    await advance();
    expect(usageRequests()).toHaveLength(1);
    expect(view.result.current.result).toEqual({ status: 'unavailable', error: 'unknown' });

    await advance(180_000);
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => emit('onRemotePush', { deviceId: PEER, channel: 'maker:provider:changed', payload: null }));
    act(() => view.result.current.refresh());
    await advance(180_000);
    expect(usageRequests()).toHaveLength(1);

    reply = () => ready(55);
    act(() => setEnabled(PEER, true));
    await advance();
    expect(usageRequests()).toHaveLength(2);
    expect(view.result.current.result).toMatchObject({
      status: 'ready',
      snapshot: { windows: [{ usedPercent: 55 }] },
    });
    await advance(60_000);
    expect(usageRequests()).toHaveLength(3);
  });

  it('keeps the ready result when a later poll is refused and recovers after enabling control', async () => {
    const { provider, channel, ready } = providers[0];
    reply = (_id, requestedChannel) => {
      expect(requestedChannel).toBe(channel);
      return ready(30);
    };
    const view = renderHook(() => useProviderAccountUsage(provider, undefined, PEER));
    await advance();
    const shown = view.result.current.result;
    expect(shown).toMatchObject({ status: 'ready', snapshot: { windows: [{ usedPercent: 30 }] } });
    expect(usageRequests()).toHaveLength(1);

    disabled.add(PEER);
    await advance(60_000);
    expect(usageRequests()).toHaveLength(2);
    await advance(180_000);
    act(() => window.dispatchEvent(new Event('focus')));
    act(() => view.result.current.refresh());
    await advance(60_000);
    expect(usageRequests()).toHaveLength(2);
    expect(view.result.current.result).toEqual(shown);
    expect(view.result.current.busy).toBe(false);

    reply = () => ready(60);
    act(() => setEnabled(PEER, true));
    await advance();
    expect(usageRequests()).toHaveLength(3);
    expect(view.result.current.result).toMatchObject({
      status: 'ready',
      snapshot: { windows: [{ usedPercent: 60 }] },
    });
    await advance(60_000);
    expect(usageRequests()).toHaveLength(4);
  });

  it('leaves local reads, explicit readers and shared task guests unchanged', async () => {
    const { provider, ready } = providers[0];
    const local = renderHook(({ deviceId }) => useProviderAccountUsage(provider, undefined, deviceId), {
      initialProps: { deviceId: null as string | null },
    });
    localFetch.mockResolvedValue(ready(18));
    await advance();
    expect(localFetch).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(localFetch).toHaveBeenCalledTimes(3);
    expect(getStateCalls).toBe(0);
    local.unmount();

    disabled.add(PEER);
    const reader = vi.fn(async () => ready(22));
    const explicit = renderHook(() => useProviderAccountUsage(provider, undefined, PEER, {}, reader));
    await advance();
    expect(reader).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(usageRequests()).toHaveLength(0);
    expect(explicit.result.current.result).toMatchObject({
      status: 'ready',
      snapshot: { windows: [{ usedPercent: 22 }] },
    });
    explicit.unmount();

    const guestId = sharedTaskGuestPeer('task-1', 'member-1', 'host-device');
    const guest = renderHook(() => useProviderAccountUsage(provider, undefined, guestId));
    await advance();
    await advance(120_000);
    expect(usageRequests()).toHaveLength(0);
    expect(guest.result.current.result).toEqual({ status: 'unavailable', error: 'unknown' });
  });
});
