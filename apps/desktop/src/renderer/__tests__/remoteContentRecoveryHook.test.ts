// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRemoteSessionSync } from '../features/cc-agent/hooks/useRemoteSessionSync';
import { RemoteSessionBanner } from '../features/cc-agent/RemoteSessionBanner';
import { appNotRunningDevicesStore } from '../features/device-link/appNotRunningDevicesStore';
import { refreshRemoteDeviceSessions } from '../features/device-link/refreshRemoteSessions';
import { revokedDevicesStore } from '../features/device-link/revokedDevicesStore';
import { getRemoteResourcePeerEpoch, invalidateRemoteResourcePeer } from '../features/device-link/remoteResourceCollectionCooldown';
import { sharedTaskHostPeer } from '@cindy/device-link';

const mocks = vi.hoisted(() => {
  const deviceListeners = new Set<() => void>();
  return {
    reconcile: vi.fn(async () => true),
    running: false,
    lastEventAt: null as number | null,
    devices: ['host', 'neighbor'],
    deviceListeners,
    setDevices(next: string[]) {
      this.devices = next;
      deviceListeners.forEach((cb) => cb());
    },
    query: vi.fn(async () => true),
    finalize: vi.fn(),
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    reconcileRemoteMessages: mocks.reconcile,
    refreshRemoteQueue: vi.fn(),
    finalizeStuckRemoteTurn: mocks.finalize,
    getSnapshot: () => ({ agentStatus: { isRunning: mocks.running } }),
    subscribe: () => () => {},
    getLastInboundEventAt: () => mocks.lastEventAt ?? Date.now(),
  },
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/lib/makerTransport', () => ({ getSessionTurnActiveOn: mocks.query }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    getDeviceIds: () => mocks.devices,
    getDeviceName: () => 'host',
    subscribe: (cb: () => void) => {
      mocks.deviceListeners.add(cb);
      return () => { mocks.deviceListeners.delete(cb); };
    },
  },
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));
afterEach(() => {
  cleanup();
  revokedDevicesStore.clearAll();
  appNotRunningDevicesStore.clearAll();
  mocks.deviceListeners.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function recoveryEvents() {
  function event<T>() {
    const listeners = new Set<(payload: T) => void>();
    return {
      on: (cb: (payload: T) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      emit: (payload: T) => listeners.forEach((cb) => cb(payload)),
    };
  }
  const control = event<{ deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }>();
  const reset = event<{ deviceId: string }>();
  const reopened = event<{ deviceId: string }>();
  const untrusted = event<{ deviceId: string; untrusted: boolean }>();
  const status = event<{ status: string }>();
  const presence = event<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }>();
  const responsiveness = event<{ deviceId: string; unresponsive: boolean; recovered: boolean }>();
  const subscribe = vi.fn(async () => {});
  vi.stubGlobal('electronAPI', { deviceLink: {
    subscribe, unsubscribe: async () => {},
    onControlTargetChanged: control.on,
    onPeerLinkReset: reset.on,
    onPeerLinkReopened: reopened.on,
    onUntrustedTransportChanged: untrusted.on,
    onStatusChanged: status.on,
    onPresenceChanged: presence.on,
    onResponsivenessChanged: responsiveness.on,
  } });
  mocks.running = false;
  mocks.lastEventAt = null;
  mocks.devices = ['host', 'neighbor'];
  mocks.reconcile.mockResolvedValue(true);
  return { control, reset, reopened, untrusted, status, presence, responsiveness, subscribe };
}

it.each(['startup', 'denied', 'push'])('pauses mounted remote content on local disable (%s) until explicit enable', async (reason) => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  if (reason === 'startup') Object.assign(window.electronAPI.deviceLink, {
    getState: async () => ({ disabledControlDeviceIds: ['host'] }),
  });
  if (reason === 'denied') events.subscribe.mockRejectedValueOnce(new Error(
    "Error invoking remote method 'device-link:subscribe': Error: [DEVICE_LINK_CONTROL_DISABLED] disabled",
  ));
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  if (reason === 'push') act(() => events.control.emit({ deviceId: 'host', enabled: false, disabledControlDeviceIds: ['host'] }));
  mocks.reconcile.mockClear();
  await act(async () => {
    events.status.emit({ status: 'online' });
    events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    events.reset.emit({ deviceId: 'host' });
    events.responsiveness.emit({ deviceId: 'host', unresponsive: false, recovered: true });
    window.dispatchEvent(new Event('focus'));
    view.result.current.resync();
    await vi.advanceTimersByTimeAsync(120_000);
  });
  const initial = reason === 'startup' ? 0 : 1;
  expect(events.subscribe).toHaveBeenCalledTimes(initial);
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(view.result.current.contentState).toBe('syncing');
  act(() => events.control.emit({ deviceId: 'host', enabled: true, disabledControlDeviceIds: [] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(events.subscribe).toHaveBeenCalledTimes(initial + 1);
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  expect(view.result.current.contentState).toBe('ready');
});

it('ignores an old denial after the same device has been enabled again', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const old = Promise.withResolvers<void>();
  events.subscribe.mockReturnValueOnce(old.promise);
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  act(() => events.control.emit({ deviceId: 'host', enabled: false, disabledControlDeviceIds: ['host'] }));
  act(() => events.control.emit({ deviceId: 'host', enabled: true, disabledControlDeviceIds: [] }));
  await act(async () => {
    old.reject(new Error('[DEVICE_LINK_CONTROL_DISABLED] stale'));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(2);
  expect(view.result.current.contentState).toBe('ready');
});

it('keeps shared content readable through primary outages while same-account content pauses', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const peer = sharedTaskHostPeer('shared-task', 'shared-host');
  mocks.devices = ['host', peer];
  const shared = renderHook(() => useRemoteSessionSync('shared-session', peer));
  const ordinary = renderHook(() => useRemoteSessionSync('ordinary-session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(shared.result.current.contentState).toBe('ready');
  await act(async () => {
    events.status.emit({ status: 'connecting' });
    events.status.emit({ status: 'stopped' });
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(shared.result.current.contentState).toBe('ready');
  expect(ordinary.result.current.contentState).toBe('syncing');
  mocks.reconcile.mockClear();
  await act(async () => {
    shared.result.current.resync();
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(shared.result.current.contentState).toBe('ready');
  expect(mocks.reconcile).toHaveBeenCalledWith('shared-session');
});

it.each(['focus', 'manual', 'presence', 'relay', 'response'])('allows %s recovery after a terminal reply clears the breaker', async (trigger) => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  const neighbor = renderHook(() => useRemoteSessionSync('neighbor-session', 'neighbor'));
  await act(async () => {
    events.status.emit({ status: 'online' });
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  const callsBeforeClear = events.subscribe.mock.calls.length;
  await act(async () => {
    events.responsiveness.emit({ deviceId: 'host', unresponsive: true, recovered: false });
    events.responsiveness.emit({ deviceId: 'host', unresponsive: false, recovered: false });
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(hook.result.current.contentState).toBe('syncing');
  expect(neighbor.result.current.contentState).toBe('ready');
  expect(events.subscribe).toHaveBeenCalledTimes(callsBeforeClear);
  await act(async () => {
    if (trigger === 'focus') window.dispatchEvent(new Event('focus'));
    else if (trigger === 'manual') hook.result.current.resync();
    else if (trigger === 'presence') events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    else if (trigger === 'relay') events.status.emit({ status: 'online' });
    else events.responsiveness.emit({ deviceId: 'host', unresponsive: false, recovered: true });
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(neighbor.result.current.contentState).toBe('ready');
  hook.unmount();
  neighbor.unmount();
});

it.each(['relay', 'peer', 'disabled', 'unresponsive'])('does not resume cleared history while %s is unavailable', async (reason) => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  const callsBeforeClear = events.subscribe.mock.calls.length;
  await act(async () => {
    events.responsiveness.emit({ deviceId: 'host', unresponsive: true, recovered: false });
    events.responsiveness.emit({ deviceId: 'host', unresponsive: false, recovered: false });
    if (reason === 'relay') events.status.emit({ status: 'offline' });
    else if (reason === 'unresponsive') events.responsiveness.emit({ deviceId: 'host', unresponsive: true, recovered: false });
    else events.presence.emit({ deviceId: 'host', online: reason !== 'peer', remoteControlEnabled: reason !== 'disabled' });
    hook.result.current.resync();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(callsBeforeClear);
  expect(hook.result.current.contentState).toBe('syncing');
  await act(async () => {
    if (reason === 'relay') events.status.emit({ status: 'online' });
    else if (reason === 'unresponsive') events.responsiveness.emit({ deviceId: 'host', unresponsive: false, recovered: true });
    else events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  hook.unmount();
});

it('requires a fresh ACK and snapshot after peer-only resets without invalidating neighbors', async () => {
  vi.useFakeTimers();
  const resets = new Set<(payload: { deviceId: string }) => void>();
  const subscribe = vi.fn(async () => {});
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      subscribe,
      unsubscribe: async () => {},
      onStatusChanged: () => () => {},
      onPresenceChanged: () => () => {},
      onResponsivenessChanged: () => () => {},
      onPeerLinkReset: (cb: (payload: { deviceId: string }) => void) => {
        resets.add(cb);
        return () => resets.delete(cb);
      },
    },
  });
  mocks.running = false;
  mocks.reconcile.mockResolvedValue(true);
  const affected = renderHook(() => useRemoteSessionSync('session', 'host'));
  const neighbor = renderHook(() => useRemoteSessionSync('neighbor-session', 'neighbor'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(affected.result.current.contentState).toBe('ready');
  expect(mocks.reconcile).toHaveBeenCalledWith('session', { freshHistory: true });
  expect(neighbor.result.current.contentState).toBe('ready');

  let ack!: () => void;
  let oldSnapshot!: (value: boolean) => void;
  let newSnapshot!: (value: boolean) => void;
  subscribe.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        ack = resolve;
      }),
  );
  mocks.reconcile
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          oldSnapshot = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          newSnapshot = resolve;
        }),
    );
  const callsBeforeReset = mocks.reconcile.mock.calls.length;
  await act(async () => {
    resets.forEach((cb) => cb({ deviceId: 'host' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(affected.result.current.contentState).toBe('syncing');
  expect(neighbor.result.current.contentState).toBe('ready');
  expect(mocks.reconcile).toHaveBeenCalledTimes(callsBeforeReset);
  await act(async () => {
    ack();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(affected.result.current.contentState).toBe('syncing');
  await act(async () => {
    resets.forEach((cb) => cb({ deviceId: 'host' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    oldSnapshot(true);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(affected.result.current.contentState).toBe('syncing');
  expect(neighbor.result.current.contentState).toBe('ready');
  await act(async () => {
    newSnapshot(true);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(affected.result.current.contentState).toBe('ready');
  affected.unmount();
  neighbor.unmount();
  expect(resets.size).toBe(0);
});

it('does not reset a recovered mounted task on its first busy presence update', async () => {
  vi.useFakeTimers();
  let presence!: (snapshot: {
    deviceId: string;
    online: boolean;
    remoteControlEnabled: boolean;
    busy: boolean;
  }) => void;
  vi.stubGlobal('electronAPI', undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        subscribe: async () => {},
        unsubscribe: async () => {},
        onStatusChanged: () => () => {},
        onPresenceChanged: (cb: typeof presence) => {
          presence = cb;
          return () => {};
        },
        onResponsivenessChanged: () => () => {},
      },
    },
  });
  mocks.running = false;
  mocks.reconcile.mockResolvedValue(true);
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('ready');
  mocks.running = true;
  mocks.reconcile.mockResolvedValue(false);
  act(() => presence({ deviceId: 'host', online: true, remoteControlEnabled: true, busy: true }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  act(() => presence({ deviceId: 'host', online: false, remoteControlEnabled: true, busy: true }));
  expect(hook.result.current.contentState).toBe('syncing');
  act(() => presence({ deviceId: 'host', online: true, remoteControlEnabled: true, busy: true }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('syncing');
  hook.unmount();
});

it.each(['relay', 'peer', 'disabled', 'unresponsive'])('releases the local topic on offline unmount (%s)', async (reason) => {
  vi.useFakeTimers();
  const unsubscribe = vi.fn(async () => {});
  let status!: (value: { status: string }) => void;
  let presence!: (value: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void;
  let responsiveness!: (value: { deviceId: string; unresponsive: boolean }) => void;
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      subscribe: vi.fn(async () => {}), unsubscribe,
      onStatusChanged: (cb: typeof status) => { status = cb; return () => {}; },
      onPresenceChanged: (cb: typeof presence) => { presence = cb; return () => {}; },
      onResponsivenessChanged: (cb: typeof responsiveness) => { responsiveness = cb; return () => {}; },
    },
  });
  mocks.running = false;
  mocks.reconcile.mockResolvedValue(true);
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  act(() => {
    if (reason === 'relay') status({ status: 'offline' });
    else if (reason === 'unresponsive') responsiveness({ deviceId: 'host', unresponsive: true });
    else presence({ deviceId: 'host', online: reason !== 'peer', remoteControlEnabled: reason !== 'disabled' });
  });
  hook.unmount();
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('host', ['session:session']);
});

it('settles a completed remote turn after peer-reset history recovery', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.running = true;
  mocks.query.mockResolvedValue(true);
  mocks.finalize.mockImplementation(() => { mocks.running = false; });
  const { result } = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(mocks.running).toBe(true);
  expect(result.current.contentState).toBe('ready');
  mocks.query.mockClear();
  mocks.query.mockResolvedValue(false);
  await act(async () => {
    events.reset.emit({ deviceId: 'host' });
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(mocks.query).toHaveBeenCalledExactlyOnceWith('session', 'host');
  expect(mocks.running).toBe(false);
  expect(mocks.reconcile).toHaveBeenCalledWith('session', { force: true });
});

it('blocks subscribe and presence recovery while peer is revoked and skips busy-only presence when ready', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(hook.result.current.contentState).toBe('ready');
  const callsAfterReady = events.subscribe.mock.calls.length;

  await act(async () => {
    events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(callsAfterReady);

  await act(async () => {
    revokedDevicesStore.markRevoked('host');
    events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    events.status.emit({ status: 'online' });
    hook.result.current.resync();
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(hook.result.current.contentState).toBe('syncing');
  expect(events.subscribe).toHaveBeenCalledTimes(callsAfterReady);

  await act(async () => {
    revokedDevicesStore.clearRevoked('host');
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(callsAfterReady + 1);
  expect(hook.result.current.contentState).toBe('ready');
  hook.unmount();
});

it('keeps halted state when mount queryTurnRunning hits terminal error before in-flight subscribe or reconcile resolves and silences watchdog', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const pendingReconcile = Promise.withResolvers<boolean>();
  mocks.running = true;
  mocks.reconcile.mockClear();
  mocks.query.mockClear();
  mocks.reconcile.mockReturnValueOnce(pendingReconcile.promise);
  mocks.query.mockRejectedValueOnce(new Error('[NOT_FOUND] Session does not exist'));
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(hook.result.current.suspectStall).toBe(false);

  await act(async () => {
    pendingReconcile.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('syncing');

  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(300_000);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(1);
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(hook.result.current.suspectStall).toBe(false);
  hook.unmount();
});

it.each(['subscribe', 'reconcile', 'reconcileForce', 'queryTurnRunning'] as const)(
  'ignores stale generation %s terminal rejection arriving after peer reset recovered a newer generation',
  async (source) => {
    vi.useFakeTimers();
    const events = recoveryEvents();
    mocks.reconcile.mockClear();
    mocks.query.mockClear();
    mocks.running = source === 'reconcileForce' || source === 'queryTurnRunning';
    mocks.query.mockResolvedValue(true);
    const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(hook.result.current.contentState).toBe('ready');

    const staleSubscribe = Promise.withResolvers<void>();
    const staleReconcile = Promise.withResolvers<boolean>();
    const staleQuery = Promise.withResolvers<boolean>();
    if (source === 'subscribe') {
      events.subscribe.mockReturnValueOnce(staleSubscribe.promise).mockResolvedValue(undefined);
      await act(async () => {
        hook.result.current.resync();
        await vi.advanceTimersByTimeAsync(0);
      });
    } else if (source === 'reconcile') {
      mocks.reconcile.mockReturnValueOnce(staleReconcile.promise).mockResolvedValue(true);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(250);
      });
    } else if (source === 'reconcileForce') {
      mocks.query.mockResolvedValueOnce(false);
      mocks.reconcile.mockReturnValueOnce(staleReconcile.promise).mockResolvedValue(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    } else {
      mocks.query.mockReturnValueOnce(staleQuery.promise).mockResolvedValue(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    }

    await act(async () => {
      events.reset.emit({ deviceId: 'host' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.contentState).toBe('ready');

    await act(async () => {
      if (source === 'subscribe') staleSubscribe.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'));
      else if (source === 'queryTurnRunning') staleQuery.reject(new Error('[NOT_FOUND] Session does not exist'));
      else staleReconcile.reject(new Error('[NOT_FOUND] Session does not exist'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(hook.result.current.contentState).toBe('ready');

    mocks.reconcile.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    hook.unmount();
  },
);

it.each([
  ['METHOD_NOT_FOUND', new Error('[METHOD_NOT_FOUND] unknown method')],
  ['UNSUPPORTED_CAPABILITY', new Error('[UNSUPPORTED_CAPABILITY] unsupported')],
  ['IPC_ERROR missing handler', { code: 'IPC_ERROR', message: "[NOT_FOUND] no local IPC handler for channel 'maker:session-in-turn'" }],
  ['channel not allowed', new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:session-in-turn' not allowed")],
  ['channel not allowed remotely', new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:session-in-turn' not allowed remotely")],
])('does not halt session sync when optional maker:session-in-turn fails with %s', async (_label, err) => {
  vi.useFakeTimers();
  recoveryEvents();
  mocks.running = true;
  mocks.reconcile.mockClear();
  mocks.query.mockClear();
  mocks.query.mockRejectedValueOnce(err);
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(hook.result.current.contentState).toBe('ready');
  mocks.reconcile.mockClear();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  hook.unmount();
});

it.each(['reopened', 'trusted', 'manual'] as const)('recovers from halted state via %s while keeping offline manual resync gated', async (trigger) => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  mocks.reconcile
    .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode'))
    .mockResolvedValue(true);
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  expect(hook.result.current.contentState).toBe('syncing');

  if (trigger === 'manual') {
    await act(async () => {
      events.status.emit({ status: 'offline' });
      hook.result.current.resync();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    mocks.reconcile
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode'))
      .mockResolvedValue(true);
    await act(async () => {
      events.status.emit({ status: 'online' });
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(hook.result.current.contentState).toBe('syncing');
  }

  await act(async () => {
    if (trigger === 'reopened') events.reopened.emit({ deviceId: 'host' });
    else if (trigger === 'trusted') events.untrusted.emit({ deviceId: 'host', untrusted: false });
    else hook.result.current.resync();
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);
  hook.unmount();
});

it('recovers automatically after remote access revocation and restore when device reappears in store without PEER_LINK_REOPENED', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);

  act(() => {
    mocks.setDevices(['neighbor']);
  });
  expect(hook.result.current.contentState).toBe('syncing');

  events.subscribe.mockRejectedValueOnce(new Error('[DEVICE_LINK_ACCESS_REVOKED] Access revoked'));
  await act(async () => {
    events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('syncing');
  expect(hook.result.current.syncHalted).toBe(true);
  expect(hook.result.current.suspectStall).toBe(false);
  act(() => revokedDevicesStore.markRevoked('host'));

  await act(async () => {
    revokedDevicesStore.clearRevoked('host');
    mocks.setDevices(['host', 'neighbor']);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);
  hook.unmount();
});

it('fences an in-flight pre-restore revocation rejection on store reappearance and also recovers on revokedDevicesStore clear', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current.contentState).toBe('ready');

  act(() => {
    mocks.setDevices(['neighbor']);
  });
  const preRestoreSubscribe = Promise.withResolvers<void>();
  events.subscribe.mockReturnValueOnce(preRestoreSubscribe.promise).mockResolvedValue(undefined);
  await act(async () => {
    events.presence.emit({ deviceId: 'host', online: true, remoteControlEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
  });

  act(() => revokedDevicesStore.markRevoked('host'));
  await act(async () => {
    revokedDevicesStore.clearRevoked('host');
    mocks.setDevices(['host', 'neighbor']);
    await vi.advanceTimersByTimeAsync(0);
  });

  await act(async () => {
    preRestoreSubscribe.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] stale pre-restore'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);

  events.subscribe.mockRejectedValueOnce(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked again'));
  await act(async () => {
    hook.result.current.resync();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.syncHalted).toBe(true);
  act(() => revokedDevicesStore.markRevoked('host'));
  expect(hook.result.current.syncHalted).toBe(true);

  await act(async () => {
    revokedDevicesStore.clearRevoked('host');
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);
  hook.unmount();
});

it('does not permanently freeze a ready session after a transient focus NOT_FOUND and allows cooldown re-probe on focus', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  const hook = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);

  mocks.reconcile.mockRejectedValueOnce(new Error('[NOT_FOUND] Session does not exist')).mockResolvedValue(true);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(true);

  mocks.reconcile.mockClear();
  events.subscribe.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(events.subscribe).not.toHaveBeenCalled();
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(hook.result.current.syncHalted).toBe(true);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(events.subscribe).toHaveBeenCalledTimes(1);
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  expect(hook.result.current.contentState).toBe('ready');
  expect(hook.result.current.syncHalted).toBe(false);
  hook.unmount();
});

it('exposes a clickable RemoteSessionBanner resync action when halted and recovers on user click', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.reconcile.mockClear();
  mocks.reconcile
    .mockRejectedValueOnce(new Error('[NOT_FOUND] Session does not exist'))
    .mockResolvedValue(true);

  function Harness() {
    const sync = useRemoteSessionSync('session', 'host');
    return React.createElement(
      'div',
      null,
      React.createElement('span', { 'data-testid': 'state' }, sync.contentState),
      sync.syncHalted
        ? React.createElement(RemoteSessionBanner, { status: 'sync-halted', onResync: sync.resync })
        : null,
    );
  }

  const view = render(React.createElement(Harness));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.getByTestId('state').textContent).toBe('syncing');
  expect(view.getByText('ccAgent.remoteSession.syncHalted')).toBeTruthy();

  const resyncButton = view.getByRole('button', { name: 'ccAgent.remoteSession.resync' });
  await act(async () => {
    fireEvent.click(resyncButton);
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(view.getByTestId('state').textContent).toBe('ready');
  expect(view.queryByText('ccAgent.remoteSession.syncHalted')).toBeNull();
  expect(events.subscribe).toHaveBeenCalledTimes(2);
  expect(
    (mocks.reconcile.mock.calls as unknown[][]).filter(
      (call) => (call[1] as { freshHistory?: boolean } | undefined)?.freshHistory,
    ),
  ).toHaveLength(2);
});

it('does not let a late read of the previous session change which line the current one was read on', async () => {
  vi.useFakeTimers();
  recoveryEvents();
  const hook = renderHook(({ session }) => useRemoteSessionSync(session, 'host'), { initialProps: { session: 'earlier' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const late = Promise.withResolvers<boolean>();
  mocks.reconcile.mockReturnValueOnce(late.promise);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(250);
  });
  invalidateRemoteResourcePeer('host');
  hook.rerender({ session: 'current' });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current.contentConnection).toBe(getRemoteResourcePeerEpoch('host'));
  await act(async () => { late.resolve(true); });
  expect(hook.result.current.contentConnection).toBe(getRemoteResourcePeerEpoch('host'));
});

const APP_NOT_RUNNING = () => new Error("Error invoking remote method 'device-link:subscribe': Error: CINDY_UPSTREAM_DISCONNECTED");

it('reports a computer whose app is not running and clears it once a read succeeds', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  events.subscribe.mockRejectedValue(APP_NOT_RUNNING());
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.result.current).toMatchObject({ appNotRunning: true, syncHalted: false, contentState: 'syncing' });
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(view.result.current.appNotRunning).toBe(true);
  events.subscribe.mockResolvedValue(undefined);
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect(view.result.current).toMatchObject({ appNotRunning: false, contentState: 'ready' });
});

it('takes the closed-app mark off the device list as soon as an opened task loads, without extra requests', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  const marked = () => [...appNotRunningDevicesStore.getSnapshot()];
  mocks.reconcile.mockClear();
  vi.mocked(refreshRemoteDeviceSessions).mockClear();
  appNotRunningDevicesStore.apply('host', true);
  appNotRunningDevicesStore.apply('neighbor', true);
  events.subscribe.mockRejectedValueOnce(APP_NOT_RUNNING());
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(marked()).toEqual(['host', 'neighbor']);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(view.result.current.contentState).toBe('ready');
  expect(marked()).toEqual(['neighbor']);
  expect(events.subscribe).toHaveBeenCalledTimes(2);
  expect(mocks.reconcile).toHaveBeenCalledOnce();
  expect(refreshRemoteDeviceSessions).not.toHaveBeenCalled();
});

it.each(['CINDY_APP_UPGRADING', '[DEVICE_LINK_DEVICE_OFFLINE] offline', '[DEVICE_LINK_TIMEOUT] timed out'])(
  'does not report a closed app for %s', async (message) => {
    vi.useFakeTimers();
    const events = recoveryEvents();
    events.subscribe.mockRejectedValue(new Error(message));
    const view = renderHook(() => useRemoteSessionSync('session', 'host'));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(view.result.current.appNotRunning).toBe(false);
  },
);

it('notices the app closing under a synced task and recovers without user action', async () => {
  vi.useFakeTimers();
  recoveryEvents();
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.result.current).toMatchObject({ appNotRunning: false, contentState: 'ready' });
  mocks.reconcile.mockRejectedValue(APP_NOT_RUNNING());
  await act(async () => { view.result.current.resync(); await vi.advanceTimersByTimeAsync(1_000); });
  expect(view.result.current.appNotRunning).toBe(true);
  mocks.reconcile.mockResolvedValue(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(view.result.current).toMatchObject({ appNotRunning: false, contentState: 'ready' });
});

it('shows the closed app in the remote task banner and keeps the ways out of a stuck run', () => {
  const onResync = vi.fn();
  const onFinalize = vi.fn();
  const view = render(React.createElement(RemoteSessionBanner, { status: 'app-not-running', onResync, onFinalize }));
  expect(view.getByText('ccAgent.remoteSession.appNotRunning')).toBeTruthy();
  fireEvent.click(view.getByText('ccAgent.remoteSession.finalizeStuck'));
  fireEvent.click(view.getByText('ccAgent.remoteSession.resync'));
  expect(onFinalize).toHaveBeenCalledOnce();
  expect(onResync).toHaveBeenCalledOnce();
});

it('notices on its own that the app closed while a task was running, without restarting the backoff for each failure', async () => {
  vi.useFakeTimers();
  const events = recoveryEvents();
  mocks.running = true;
  mocks.lastEventAt = Date.now();
  mocks.query.mockResolvedValue(true);
  const view = renderHook(() => useRemoteSessionSync('session', 'host'));
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(view.result.current).toMatchObject({ appNotRunning: false, contentState: 'ready' });
  events.subscribe.mockRejectedValue(APP_NOT_RUNNING());
  mocks.query.mockRejectedValue(APP_NOT_RUNNING());
  mocks.reconcile.mockRejectedValue(APP_NOT_RUNNING());
  events.subscribe.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
  expect(view.result.current).toMatchObject({ appNotRunning: true, suspectStall: true, contentState: 'syncing' });
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(view.result.current.appNotRunning).toBe(true);
  expect(events.subscribe.mock.calls.length).toBeLessThan(16);
  events.subscribe.mockResolvedValue(undefined);
  mocks.query.mockResolvedValue(true);
  mocks.reconcile.mockResolvedValue(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(view.result.current).toMatchObject({ appNotRunning: false, suspectStall: false, contentState: 'ready' });
});
