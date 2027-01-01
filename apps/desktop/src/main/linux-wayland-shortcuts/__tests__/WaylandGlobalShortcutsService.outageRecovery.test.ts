import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/app/Cindy' },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import { WaylandGlobalShortcutsService } from '../WaylandGlobalShortcutsService.js';

const OBSERVATION_WINDOW_MS = 10 * 60_000;

function createFakeDesktop(initialUnavailableReason: string | null = null) {
  let unavailableReason = initialUnavailableReason;
  let liveHelper: { send: (message: object) => void; exit: () => void } | null = null;
  const spawnTimes: number[] = [];
  const exitTimes: number[] = [];

  const spawnProcess = (): ChildProcessWithoutNullStreams => {
    spawnTimes.push(Date.now());
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      kill: () => {
        helper.exit();
        return true;
      },
    });
    const helper = {
      send: (message: object) => {
        child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
      },
      exit: () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        if (liveHelper === helper) liveHelper = null;
        exitTimes.push(Date.now());
        child.emit('exit', 0, null);
      },
    };
    queueMicrotask(() => {
      if (unavailableReason === null) {
        liveHelper = helper;
        helper.send({
          type: 'ready',
          available: true,
          version: 2,
          shortcuts: [{ id: 'voice-input', triggerDescription: 'Ctrl+Alt+Space' }],
        });
        return;
      }
      helper.send({ type: 'status', available: false, reason: unavailableReason });
      helper.exit();
    });
    return child as unknown as ChildProcessWithoutNullStreams;
  };

  return {
    spawnProcess,
    spawnCount: () => spawnTimes.length,
    reconnectDelays: () => spawnTimes.slice(1).map((spawnedAt, index) => spawnedAt - exitTimes[index]!),
    disconnectPortal: (reasonOnReconnect = 'portal-unavailable') => {
      unavailableReason = reasonOnReconnect;
      const helper = liveHelper;
      helper?.send({ type: 'status', available: false, reason: 'portal-disconnected' });
      helper?.exit();
    },
    restorePortal: () => {
      unavailableReason = null;
    },
    pressShortcut: () => {
      liveHelper?.send({ type: 'activated', id: 'voice-input', timestamp: 1 });
      liveHelper?.send({ type: 'deactivated', id: 'voice-input', timestamp: 2 });
    },
  };
}

describe('Wayland global shortcut recovery after a portal outage', () => {
  let service: WaylandGlobalShortcutsService | null = null;

  function createService(desktop: ReturnType<typeof createFakeDesktop>) {
    service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
      resolveHelperScriptPath: () => '/opt/portal.py',
      resolveAppId: () => 'cindy',
      resolveStateFilePath: () => null,
      spawnProcess: desktop.spawnProcess,
    });
    return service;
  }

  async function startConnected(desktop: ReturnType<typeof createFakeDesktop>) {
    const connected = createService(desktop);
    void connected.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connected.getStatus().portalAvailable).toBe(true);
    return connected;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    service?.stop();
    service = null;
    vi.useRealTimers();
  });

  it.each([
    { label: 'shorter than', outageMs: 2_000 },
    { label: 'longer than', outageMs: 10_000 },
    { label: 'far longer than', outageMs: 30 * 60_000 },
  ])('makes the voice shortcut work again after an outage $label the initial reconnect attempts', async ({ outageMs }) => {
    const desktop = createFakeDesktop();
    const connected = await startConnected(desktop);
    const onActivated = vi.fn();
    connected.registerShortcutHandler('voice-input', { onActivated });

    desktop.disconnectPortal();
    await vi.advanceTimersByTimeAsync(outageMs);
    expect(connected.getStatus().portalAvailable).toBe(false);
    desktop.pressShortcut();
    expect(onActivated).not.toHaveBeenCalled();

    desktop.restorePortal();
    await vi.advanceTimersByTimeAsync(61_000);
    desktop.pressShortcut();
    expect(connected.getStatus()).toMatchObject({
      portalAvailable: true,
      boundShortcuts: { 'voice-input': true },
    });
    expect(onActivated).toHaveBeenCalledTimes(1);
  });

  it('keeps the first three delays at 1.5s, doubles up to 60s, and starts over after a recovery', async () => {
    const desktop = createFakeDesktop();
    await startConnected(desktop);

    desktop.disconnectPortal();
    await vi.advanceTimersByTimeAsync(OBSERVATION_WINDOW_MS);
    expect(desktop.reconnectDelays().slice(0, 11)).toEqual([
      1_500, 1_500, 1_500, 3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000,
    ]);

    desktop.restorePortal();
    await vi.advanceTimersByTimeAsync(61_000);
    const delaysBeforeSecondOutage = desktop.reconnectDelays().length;
    desktop.disconnectPortal();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(desktop.reconnectDelays().slice(delaysBeforeSecondOutage)).toEqual([1_500, 1_500, 1_500, 3_000]);
  });

  it('launches the helper only once on a desktop where the portal was never available', async () => {
    const desktop = createFakeDesktop('portal-unavailable');
    const unavailable = createService(desktop);
    await Promise.all([
      expect(unavailable.start()).resolves.toBe(false),
      vi.advanceTimersByTimeAsync(OBSERVATION_WINDOW_MS),
    ]);
    expect(desktop.spawnCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { helperReason: 'app-id-required', unavailableReason: 'app-id-required' },
    { helperReason: 'gi-unavailable', unavailableReason: 'helper-dependency-missing' },
  ])('stops reconnecting once the helper reports $unavailableReason', async ({ helperReason, unavailableReason }) => {
    const desktop = createFakeDesktop();
    const connected = await startConnected(desktop);

    desktop.disconnectPortal(helperReason);
    await vi.advanceTimersByTimeAsync(OBSERVATION_WINDOW_MS);
    expect(desktop.spawnCount()).toBe(2);
    expect(connected.getStatus()).toMatchObject({ portalAvailable: false, unavailableReason });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { phase: 'initial', outageMs: 500 },
    { phase: 'backed-off', outageMs: 120_000 },
  ])('clears the $phase reconnect timer on stop and never reconnects', async ({ outageMs }) => {
    const desktop = createFakeDesktop();
    const connected = await startConnected(desktop);

    desktop.disconnectPortal();
    await vi.advanceTimersByTimeAsync(outageMs);
    expect(vi.getTimerCount()).toBe(1);
    const spawnCountAtStop = desktop.spawnCount();

    connected.stop();
    expect(vi.getTimerCount()).toBe(0);
    desktop.restorePortal();
    await vi.advanceTimersByTimeAsync(OBSERVATION_WINDOW_MS);
    expect(desktop.spawnCount()).toBe(spawnCountAtStop);
  });
});
