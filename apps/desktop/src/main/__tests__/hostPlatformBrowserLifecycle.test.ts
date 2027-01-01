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
  unlock: {
    currentIdentity: () => ({ realm: 'global', membership: 'owner', authDevice: 'computer' }),
    configure: vi.fn(async () => 'descriptor'),
    request: vi.fn(async () => ({ ciphertext: 'answer' })),
    close: vi.fn(async () => {}), closeAll: vi.fn(async () => {}), dispose: vi.fn(),
  },
}));
vi.mock('../remote-desktop/credentialHost.js', () => ({ remoteCredentialHost: f.unlock }));
vi.mock('electron', () => ({ app: { on() {}, once() {}, removeListener() {} }, webContents: { getAllWebContents: () => [] } }));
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
  const value = { call: vi.fn(async () => ({ generation: f.backends.length })), probeControl: vi.fn(), clearSessionMarks: vi.fn(), canReleaseClient: () => true, dispose: vi.fn(async () => {}) };
  f.backends.push(value); return value;
} }));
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
      await expect(f.execute({ method: 'browser.clearSessionMarks', sessionId: 'sess-1' }, signal)).resolves.toBe(true);
      expect(first.clearSessionMarks).toHaveBeenCalledWith('sess-1');
      await expect(f.execute({ method: 'browser.clearSessionMarks', sessionId: '' }, signal)).rejects.toThrow('PLATFORM_OPERATION_INVALID');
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

describe('remote unlock through the window', () => {
  it('hands the encrypted message to the signed helper, and ends every unlock when Host is gone', async () => {
    f.unlock.closeAll.mockClear();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const socket = f.sockets.at(-1);
    try {
      const signal = new AbortController().signal;
      const message = { op: 'credential', version: 1, kind: 'exchange', handle: '0'.repeat(36), ciphertext: 'secret' };
      const operation = { method: 'remoteDesktop.unlock', action: 'request', peer: 'phone', identity: f.unlock.currentIdentity(), message };
      await expect(f.execute(operation, signal)).rejects.toThrow('PLATFORM_IDENTITY_REQUIRED');
      await expect(f.execute({ method: 'identity', ownerId: 'owner' }, signal)).resolves.toMatchObject({ remoteUnlock: true });
      await expect(f.execute(operation, signal)).resolves.toEqual({ ciphertext: 'answer' });
      expect(f.unlock.request).toHaveBeenCalledExactlyOnceWith('phone', message, expect.any(Function));
      expect(f.unlock.closeAll).not.toHaveBeenCalled();
      socket.emit('close');
      await vi.waitFor(() => expect(f.unlock.closeAll).toHaveBeenCalledOnce());
    } finally { await client.close(); }
  });

  it('ends every unlock as soon as the window closes its connection, before the socket reports it', async () => {
    f.unlock.closeAll.mockClear();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const socket = f.sockets.at(-1);
    const report = vi.spyOn(socket, 'terminate').mockImplementation(() => {});
    const closing = client.close();
    await vi.waitFor(() => expect(f.unlock.closeAll).toHaveBeenCalledOnce());
    expect(report).toHaveBeenCalledOnce();
    socket.emit('close');
    await closing;
  });
});
