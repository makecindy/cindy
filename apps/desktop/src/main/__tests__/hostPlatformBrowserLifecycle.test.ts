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
  computerCallTool: vi.fn(async () => ({ ok: true })),
  resumeComputerUseForSession: vi.fn(),
}));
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
  getComputerMcpDeps: () => ({ callTool: f.computerCallTool }),
  cleanupComputerDriverSession: vi.fn(),
  hasActiveComputerDriverOperations: () => f.driverOpsActive,
  resumeComputerUseForSession: (sessionId: string) => f.resumeComputerUseForSession(sessionId),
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

  it('resumes an Escape-paused computer session only when userTurnEpoch advances (#14102)', async () => {
    f.computerCallTool.mockClear();
    f.resumeComputerUseForSession.mockClear();
    const client = connectHostPlatformClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'host' });
    const signal = new AbortController().signal;
    try {
      await f.execute({ method: 'identity', ownerId: 'owner' }, signal);
      await f.execute({ method: 'computer.call', name: 'click', args: { pid: 1, x: 1, y: 1 }, context: { sessionId: 'task-1' }, userTurnEpoch: 0 }, signal);
      await f.execute({ method: 'computer.call', name: 'click', args: { pid: 1, x: 2, y: 2 }, context: { sessionId: 'task-1' }, userTurnEpoch: 0 }, signal);
      expect(f.resumeComputerUseForSession).not.toHaveBeenCalled();

      await f.execute({ method: 'computer.call', name: 'click', args: { pid: 1, x: 3, y: 3 }, context: { sessionId: 'task-1' }, userTurnEpoch: 1 }, signal);
      expect(f.resumeComputerUseForSession).toHaveBeenCalledExactlyOnceWith('task-1');

      await f.execute({ method: 'computer.call', name: 'click', args: { pid: 1, x: 4, y: 4 }, context: { sessionId: 'task-1' }, userTurnEpoch: 1 }, signal);
      expect(f.resumeComputerUseForSession).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });
});
