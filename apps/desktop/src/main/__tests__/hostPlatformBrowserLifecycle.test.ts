import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({
  execute: null as any,
  peers: [] as any[],
  sockets: [] as any[],
  backends: [] as any[],
  driverOpsActive: false,
  permissionGuideActive: false,
  inputPauseResult: null as { release: ReturnType<typeof vi.fn> } | null,
  inputPauseError: null as Error | null,
  inputPauseCalls: 0,
  contents: [] as Array<EventEmitter & { isDestroyed(): boolean; getType(): string }>,
}));
vi.mock('electron', () => ({ app: { on() {}, once() {}, removeListener() {} }, webContents: { getAllWebContents: () => f.contents } }));
vi.mock('ws', () => ({ WebSocket: class extends EventEmitter {
  constructor() { super(); f.sockets.push(this); }
  terminate() { this.emit('close'); }
} }));
vi.mock('@cindy/maker-shared/host-platform-rpc', () => ({ createHostPlatformRpc: (_socket: unknown, deps: any) => {
  f.execute = deps.execute;
  const peer = { call: vi.fn(), close: vi.fn(), whenDrained: () => Promise.resolve() };
  f.peers.push(peer); return peer;
} }));
vi.mock('../authManager.js', () => ({ getAuthState: () => ({ user: { id: 'owner' } }) }));
vi.mock('../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'scope', isAppSessionBoundaryPending: () => false }));
vi.mock('../plugin-contributions/host.js', () => ({ contributionTransferStatus: vi.fn() }));
vi.mock('../plugin-publisher/host.js', () => ({ readOwnedPublisherTransfer: vi.fn() }));
vi.mock('../mcp-integrations/computer.desktop.js', () => ({
  getComputerMcpDeps: () => ({}),
  cleanupComputerDriverSession: vi.fn(),
  hasActiveComputerDriverOperations: () => f.driverOpsActive,
}));
vi.mock('../computer-permission-guide/window.js', () => ({
  isComputerPermissionGuideActive: () => f.permissionGuideActive,
}));
vi.mock('../remote-desktop/inputOwnership.js', () => ({
  pauseDesktopInputForClientUpgrade: () => {
    f.inputPauseCalls += 1;
    if (f.inputPauseError) throw f.inputPauseError;
    return f.inputPauseResult;
  },
}));
vi.mock('../mcp-integrations/browser.desktop.js', () => ({ createDesktopEmbeddedBackend: () => {
  const value = { call: vi.fn(async () => ({ generation: f.backends.length })), probeControl: vi.fn(), canReleaseClient: () => true, dispose: vi.fn(async () => {}) };
  f.backends.push(value); return value;
} }));
import { pluginSurfaceRegistry } from '../cindy-brain/pluginSurfaceRegistry.desktop.js';
import { connectHostPlatformClient } from '../host-platform/client.desktop.js';
import {
  beginComputerDriverMaintenance,
  resetComputerDriverMaintenanceLeaseForTests,
} from '../host-platform/computer-maintenance-lease.js';

describe('client embedded browser lifecycle', () => {
  it('preserves the executor across reconnect and replaces it only after explicit disposal', async () => {
    vi.useFakeTimers();
    f.driverOpsActive = false;
    f.permissionGuideActive = false;
    f.inputPauseResult = { release: vi.fn() };
    f.inputPauseCalls = 0;
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    try {
      const signal = new AbortController().signal;
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
      const first = f.backends[0];
      await f.execute({ method: 'browser.call', request: {} }, signal);
      f.sockets[0].emit('close');
      await vi.advanceTimersByTimeAsync(250);
      expect(f.sockets).toHaveLength(2);
      expect(f.backends).toHaveLength(1);
      expect(first.dispose).not.toHaveBeenCalled();
      let release!: () => void;
      first.dispose.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
      const disposing = f.execute({ method: 'browser.dispose' }, signal);
      await Promise.resolve();
      expect(f.backends).toHaveLength(1);
      release(); await disposing;
      expect(first.dispose).toHaveBeenCalledTimes(1);
      expect(f.backends).toHaveLength(2);
      await f.execute({ method: 'browser.call', request: {} }, signal);
      expect(first.call).toHaveBeenCalledTimes(1);
      expect(f.backends[1].call).toHaveBeenCalledTimes(1);
      await client.close();
      expect(f.backends[1].dispose).toHaveBeenCalledTimes(1);
    } finally { await client.close(); vi.useRealTimers(); }
  });

  it('blocks freeze for a live webview, then guards attachments while a native popup exists', async () => {
    let guestDestroyed = false;
    const pluginGuest = Object.assign(new EventEmitter(), {
      isDestroyed: () => guestDestroyed,
      getType: () => 'webview',
    });
    const nativePopup = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getType: () => 'window',
    });
    f.contents = [pluginGuest, nativePopup];
    f.inputPauseResult = { release: vi.fn() };
    f.inputPauseCalls = 0;
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    try {
      const signal = new AbortController().signal;
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(f.inputPauseCalls).toBe(0);

      guestDestroyed = true;
      pluginGuest.emit('destroyed');
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      const preventDefault = vi.fn();
      nativePopup.emit('will-attach-webview', { preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();

      await expect(f.execute({ method: 'resume' }, signal)).resolves.toBe(true);
      nativePopup.emit('will-attach-webview', { preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      f.contents = [];
      f.inputPauseResult = null;
      resetComputerDriverMaintenanceLeaseForTests();
    }
  });

  it('interlocks native plugin lifetime with Host freeze, failed freeze, resume and close', async () => {
    f.inputPauseCalls = 0;
    f.inputPauseResult = { release: vi.fn() };
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const signal = new AbortController().signal;
    const surface = pluginSurfaceRegistry.reserve(vi.fn())!;
    try {
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(surface.markReady()).toBe(true);
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(surface.beginClose()).toBe(true);
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(f.inputPauseCalls).toBe(0);
      surface.finish();

      f.inputPauseError = new Error('input pause failed');
      await expect(f.execute({ method: 'freeze' }, signal)).rejects.toThrow('input pause failed');
      f.inputPauseError = null;
      const probe = pluginSurfaceRegistry.reserve(vi.fn());
      expect(probe).not.toBeNull();
      probe?.finish();

      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      expect(pluginSurfaceRegistry.reserve(vi.fn())).toBeNull();
      await expect(f.execute({ method: 'resume' }, signal)).resolves.toBe(true);
      const resumed = pluginSurfaceRegistry.reserve(vi.fn());
      expect(resumed).not.toBeNull();
      resumed?.finish();

      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      await client.close();
      const closed = pluginSurfaceRegistry.reserve(vi.fn());
      expect(closed).not.toBeNull();
      closed?.finish();
    } finally {
      surface.finish();
      f.inputPauseError = null;
      await client.close();
      resetComputerDriverMaintenanceLeaseForTests();
    }
  });

  it('keeps native creation frozen across a reconnect until the replacement peer resumes', async () => {
    vi.useFakeTimers();
    f.inputPauseResult = { release: vi.fn() };
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    try {
      const signal = new AbortController().signal;
      const socket = f.sockets.at(-1);
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
      expect(await f.execute({ method: 'freeze' }, signal)).toBe(true);
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(250);
      expect(f.sockets.at(-1)).not.toBe(socket);
      expect(await f.execute({ method: 'identity', ownerId: 'owner' }, signal)).toMatchObject({ frozen: true });
      expect(pluginSurfaceRegistry.reserve(vi.fn())).toBeNull();
      expect(await f.execute({ method: 'resume' }, signal)).toBe(true);
      const reservation = pluginSurfaceRegistry.reserve(vi.fn());
      expect(reservation).not.toBeNull();
      reservation?.finish();
    } finally {
      await client.close();
      resetComputerDriverMaintenanceLeaseForTests();
      vi.useRealTimers();
    }
  });

  it('drains the current peer and releases a frozen registry even when transport close throws', async () => {
    f.inputPauseResult = { release: vi.fn() };
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const peer = f.peers.at(-1);
    const socket = f.sockets.at(-1);
    const drain = Promise.withResolvers<void>();
    peer.whenDrained = vi.fn(() => drain.promise);
    peer.close.mockImplementationOnce(() => { throw Error('RPC close failed'); });
    const terminate = vi.spyOn(socket, 'terminate').mockImplementationOnce(() => { throw Error('socket close failed'); });
    const signal = new AbortController().signal;
    await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
    expect(await f.execute({ method: 'freeze' }, signal)).toBe(true);
    const closing = client.close();
    const observed = closing.catch(error => error);
    await Promise.resolve();
    expect(pluginSurfaceRegistry.reserve(vi.fn())).toBeNull();

    drain.resolve();
    const error = await observed;
    expect(error).toBeInstanceOf(AggregateError);
    expect(terminate).toHaveBeenCalledOnce();
    expect(peer.whenDrained).toHaveBeenCalledOnce();
    const reservation = pluginSurfaceRegistry.reserve(vi.fn());
    expect(reservation).not.toBeNull();
    reservation?.finish();
  });

  it('refuses freeze during CuaDriver maintenance or permission guide and blocks new maintenance until resume/close', async () => {
    f.driverOpsActive = false;
    f.permissionGuideActive = false;
    f.inputPauseResult = { release: vi.fn() };
    f.inputPauseCalls = 0;
    resetComputerDriverMaintenanceLeaseForTests();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const signal = new AbortController().signal;
    try {
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);

      f.driverOpsActive = true;
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(f.inputPauseCalls).toBe(0);
      f.driverOpsActive = false;

      f.permissionGuideActive = true;
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(f.inputPauseCalls).toBe(0);
      f.permissionGuideActive = false;

      const releaseOp = beginComputerDriverMaintenance();
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(f.inputPauseCalls).toBe(0);
      releaseOp();

      f.inputPauseResult = null;
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(false);
      expect(() => beginComputerDriverMaintenance()()).not.toThrow();

      f.inputPauseError = new Error('input-pause-boom');
      await expect(f.execute({ method: 'freeze' }, signal)).rejects.toThrow('input-pause-boom');
      f.inputPauseError = null;
      expect(() => beginComputerDriverMaintenance()()).not.toThrow();

      const inputRelease = vi.fn();
      f.inputPauseResult = { release: inputRelease };
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      expect(() => beginComputerDriverMaintenance()).toThrow(/Driver maintenance is paused/);

      await expect(f.execute({ method: 'resume' }, signal)).resolves.toBe(true);
      expect(inputRelease).toHaveBeenCalledTimes(1);
      expect(() => beginComputerDriverMaintenance()()).not.toThrow();

      await expect(f.execute({ method: 'freeze' }, signal)).resolves.toBe(true);
      expect(() => beginComputerDriverMaintenance()).toThrow(/Driver maintenance is paused/);
      await client.close();
      expect(() => beginComputerDriverMaintenance()()).not.toThrow();
    } finally {
      f.inputPauseError = null;
      await client.close();
      resetComputerDriverMaintenanceLeaseForTests();
    }
  });
});
