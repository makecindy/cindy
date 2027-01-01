import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { connectReadyTimeoutMs, ensureOnlineForRequest } from '@/device-link/connectReady';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { CONNECT_READY_TIMEOUT_MS, DISCONNECTED_NETWORK_GRACE_MS } from '@/device-link/networkWaitBudgets';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';

const directory = vi.hoisted(() => new Set<() => void>());
vi.mock('@/device-link/agentNetRuntime', () => ({
  subscribeMobileAgentNetDirectory(listener: () => void) {
    directory.add(listener);
    return () => directory.delete(listener);
  },
}));

function publishDirectory() {
  for (const listener of directory) listener();
}

type Status = 'stopped' | 'connecting' | 'online';

function fakeConnection(initial: Status = 'connecting', directPath = false) {
  let status: Status = initial;
  const waiters = new Set<{ resolve: () => void; reject: (error: unknown) => void }>();
  const waitUntilOnline = vi.fn((timeoutMs?: number, signal?: AbortSignal) => {
    if (status === 'online') return Promise.resolve();
    if (status === 'stopped') return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'client stopped'));
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); waiters.delete(waiter); resolve(); },
        reject: (error: unknown) => { clearTimeout(timer); waiters.delete(waiter); reject(error); },
      };
      const timer = setTimeout(() => waiter.reject(new DeviceLinkError('NOT_CONNECTED', `not online within ${timeoutMs}ms`)), timeoutMs);
      signal?.addEventListener('abort', () => waiter.reject(signal.reason), { once: true });
      waiters.add(waiter);
    });
  });
  const pathListeners = new Set<(change: { deviceId: string }) => void>();
  const connection = {
    getStatus: () => status,
    hasOfflineDirectPath: () => directPath,
    onPeerPathChanged: (listener: (change: { deviceId: string }) => void) => {
      pathListeners.add(listener);
      return () => { pathListeners.delete(listener); };
    },
    waitUntilOnline,
  };
  const client = { ...connection, connectionFor: vi.fn(() => connection) } as unknown as PeerLinks;
  const goOnline = () => { status = 'online'; for (const waiter of [...waiters]) waiter.resolve(); };
  const stop = () => {
    status = 'stopped';
    for (const waiter of [...waiters]) waiter.reject(new DeviceLinkError('NOT_CONNECTED', 'client stopped'));
  };
  const changePath = (deviceId: string, usable: boolean) => {
    directPath = usable;
    for (const listener of [...pathListeners]) listener({ deviceId });
  };
  return { client, waitUntilOnline, goOnline, stop, changePath, pathListeners, waiters };
}

function routedWait(options?: Parameters<typeof ensureOnlineForRequest>[2]) {
  const legacy = fakeConnection();
  const primary = fakeConnection();
  let selected = legacy;
  const client = { ...primary.client, connectionFor: () => selected.client };
  const state = settledState(ensureOnlineForRequest(client, 'desktop', options));
  const switchRoute = () => { selected = primary; publishDirectory(); };
  return { legacy, primary, state, switchRoute };
}

function settledState(promise: Promise<void>) {
  const state: { done: boolean; error?: unknown } = { done: false };
  promise.then(() => { state.done = true; }, (error: unknown) => { state.done = true; state.error = error; });
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
  localNetworkStore.update();
});

afterEach(() => {
  directory.clear();
  revokedDevicesStore.clearAll();
  setMobileAuthOwner(null);
  localNetworkStore.update();
  vi.useRealTimers();
});

describe('ensureOnlineForRequest', () => {
  it('returns at once for an online relay or a usable offline direct path', async () => {
    for (const fake of [fakeConnection('online'), fakeConnection('connecting', true)]) {
      await expect(ensureOnlineForRequest(fake.client, 'desktop')).resolves.toBeUndefined();
      expect(fake.waitUntilOnline).not.toHaveBeenCalled();
    }
  });

  it('keeps waiting through a high-RTT foreground recovery that needs several seconds', async () => {
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    expect(fake.waitUntilOnline).toHaveBeenCalledWith(CONNECT_READY_TIMEOUT_MS, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.done).toBe(false);
    fake.goOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ done: true });
  });

  it('gives up with NOT_CONNECTED once the connect budget runs out', async () => {
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(CONNECT_READY_TIMEOUT_MS - 1);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('never waits longer than a shorter request budget chosen by the caller', async () => {
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop', { requestTimeoutMs: 2_600 }));
    expect(fake.waitUntilOnline).toHaveBeenCalledWith(2_600, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(2_600);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(connectReadyTimeoutMs(30_000)).toBe(CONNECT_READY_TIMEOUT_MS);
    for (const invalid of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(connectReadyTimeoutMs(invalid)).toBe(CONNECT_READY_TIMEOUT_MS);
    }
  });

  it('retains one deadline and removes old listeners even if neither route comes online', async () => {
    const { legacy, primary, state, switchRoute } = routedWait({ requestTimeoutMs: 2_600 });
    await vi.advanceTimersByTimeAsync(2_000);
    switchRoute();
    publishDirectory();
    expect(legacy.pathListeners.size).toBe(0);
    expect(legacy.waiters.size).toBe(0);
    expect(primary.waitUntilOnline).toHaveBeenCalledExactlyOnceWith(600, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(599);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(primary.pathListeners.size).toBe(0);
    expect(directory.size).toBe(0);
  });

  it.each(['online', 'stopped'] as const)('ignores a queued %s result from the previous route', async status => {
    const { legacy, primary, state, switchRoute } = routedWait();
    if (status === 'online') legacy.goOnline();
    else legacy.stop();
    switchRoute();
    legacy.changePath('desktop', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.done).toBe(false);
    primary.changePath('desktop', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ done: true });
    expect(primary.waiters.size).toBe(0);
    expect(directory.size).toBe(0);
  });

  it('does not restart the disconnected-network grace period on a route change', async () => {
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    const { state, switchRoute } = routedWait();
    await vi.advanceTimersByTimeAsync(DISCONNECTED_NETWORK_GRACE_MS - 1);
    switchRoute();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({ message: 'local network disconnected' });
  });

  it('cancels both route and directory waits before the first write', async () => {
    const controller = new AbortController();
    const { primary, state, switchRoute } = routedWait({ cancelBeforeWrite: controller.signal });
    switchRoute();
    controller.abort();
    expect(primary.waiters.size).toBe(0);
    expect(primary.pathListeners.size).toBe(0);
    expect(directory.size).toBe(0);
    primary.goOnline();
    publishDirectory();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ name: 'AbortError' });
  });

  it.each(['owner', 'revocation'])('does not release an old request after a change of %s', async change => {
    const { primary, state, switchRoute } = routedWait();
    if (change === 'owner') setMobileAuthOwner('another-account');
    else {
      revokedDevicesStore.markRevoked('desktop');
      revokedDevicesStore.clearRevoked('desktop');
    }
    primary.goOnline();
    switchRoute();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(directory.size).toBe(0);
  });

  it('fails immediately when the connection is stopped before or during the wait', async () => {
    await expect(ensureOnlineForRequest(fakeConnection('stopped').client, 'desktop'))
      .rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(100);
    fake.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('stops waiting as soon as the caller cancels the unsent request', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const early = fakeConnection();
    await expect(ensureOnlineForRequest(early.client, 'desktop', { cancelBeforeWrite: cancelled.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(early.waitUntilOnline).not.toHaveBeenCalled();

    const fake = fakeConnection();
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop', { cancelBeforeWrite: controller.signal }));
    await vi.advanceTimersByTimeAsync(200);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.error).toMatchObject({ name: 'AbortError' });
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('fails shortly after the phone loses all network, whether before or during the wait', async () => {
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    const early = fakeConnection();
    const earlyState = settledState(ensureOnlineForRequest(early.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(DISCONNECTED_NETWORK_GRACE_MS - 1);
    expect(earlyState.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(earlyState.error).toMatchObject({ code: 'NOT_CONNECTED', message: 'local network disconnected' });

    localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(500);
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    await vi.advanceTimersByTimeAsync(DISCONNECTED_NETWORK_GRACE_MS);
    expect(state.error).toMatchObject({ code: 'NOT_CONNECTED', message: 'local network disconnected' });
  });

  it('rides out a Wi-Fi to cellular handoff or a stale offline state after returning to the foreground', async () => {
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(400);
    localNetworkStore.update({ type: 'CELLULAR', isConnected: true, isInternetReachable: true });
    await vi.advanceTimersByTimeAsync(400);
    localNetworkStore.update({ type: 'NONE', isConnected: false });
    await vi.advanceTimersByTimeAsync(DISCONNECTED_NETWORK_GRACE_MS - 1);
    localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.done).toBe(false);
    fake.goOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ done: true });
  });

  it('keeps waiting on a connected network without internet so a LAN relay can still come online', async () => {
    localNetworkStore.update({ type: 'WIFI', isConnected: true, isInternetReachable: false });
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(DISCONNECTED_NETWORK_GRACE_MS + 500);
    expect(state.done).toBe(false);
    fake.goOnline();
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ done: true });
  });

  it('sends as soon as a direct path to the target device comes up while the relay is still away', async () => {
    const fake = fakeConnection();
    const state = settledState(ensureOnlineForRequest(fake.client, 'desktop'));
    await vi.advanceTimersByTimeAsync(1_000);
    fake.changePath('desktop', false);
    fake.changePath('other-desktop', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.done).toBe(false);
    fake.changePath('desktop', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toEqual({ done: true });
    expect(fake.pathListeners.size).toBe(0);
  });

  it('releases its network subscription once the wait settles', async () => {
    const unsubscribe = vi.fn();
    const subscribe = vi.spyOn(localNetworkStore, 'subscribe').mockReturnValue(unsubscribe);
    try {
      const fake = fakeConnection();
      const waiting = ensureOnlineForRequest(fake.client, 'desktop');
      fake.goOnline();
      await waiting;
      expect(subscribe).toHaveBeenCalledOnce();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      subscribe.mockRestore();
    }
  });
});
