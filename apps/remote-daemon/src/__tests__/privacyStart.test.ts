import { RemoteDesktopService } from '../remoteDesktopService.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { RemoteDaemonBridgeClient } from '../bridgeClient.js';
import { createStandbyRemoteDesktopRouter } from '../../../desktop/src/main/remote-desktop/standbyRouting.js';

it('keeps the isolated daemon and standby bridge unpublished until the same cover confirms', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'privacy-start-'));
  let confirm!: () => void;
  let lose!: () => void;
  const startInput = vi.fn(async () => {});
  const server = new RemoteDaemonServer({
    rootDir,
    initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
    adapter: {
      platform: 'win32',
      listDisplays: async () => [{ id: '1', name: 'Test', width: 1280, height: 720 }],
      canControl: async () => true,
      startInput,
      injectInput: vi.fn(),
      privacy: {
        available: async () => true,
        set: async (_enabled, _current, end) => {
          lose = () => end(false);
          await new Promise<void>(resolve => { confirm = resolve; });
        },
        stop: async () => {},
      },
    },
  });
  const bridge = new RemoteDaemonBridgeClient({
    rootDir, kind: 'desktop', appVersion: '0.1.0', desktopStandby: true,
    onInvoke: async () => { throw new Error('unexpected invoke'); },
  });
  const router = createStandbyRemoteDesktopRouter({
    platform: () => 'win32', isAuthorized: () => true, getStandbyService: () => bridge,
    hasEmbeddedState: () => false, embeddedPeer: () => null, hasEmbeddedLease: () => false,
    requestEmbedded: async () => { throw new Error('unexpected fallback'); },
    stopEmbeddedForCancel: vi.fn(), stopEmbeddedForTakeover: vi.fn(),
    preflightScreen: vi.fn(), preflightHandoff: vi.fn(), onOverlaySync: vi.fn(),
  });
  try {
    await server.start();
    await bridge.connect();
    const request = (body: unknown) => router.route('viewer', body);
    const caps = await request({ op: 'capabilities' });
    expect(caps).toMatchObject({ privacyScreen: true, privacyScreenOnStart: true });
    const result = request({ op: 'start', control: true, displayId: '1', privacyScreenOnStart: true });
    await vi.waitFor(() => expect(confirm).toBeTypeOf('function'));
    expect((await bridge.fetchStatus()).activeRemoteDesktop).toBeFalsy();
    expect(startInput).not.toHaveBeenCalled();
    confirm();
    await expect(result).resolves.toMatchObject({ privacyActive: true, controlling: true });
    expect(startInput).toHaveBeenCalledOnce();
    expect((await bridge.fetchStatus()).activeRemoteDesktop).toMatchObject({
      privacyActive: true, controlling: true,
    });
    lose();
    expect((await bridge.fetchStatus()).activeRemoteDesktop).toBeFalsy();
  } finally {
    bridge.disconnect();
    await server.close();
    await rm(rootDir, { recursive: true, force: true });
  }
});

it('gates direct media and ignores a lost cover from the previous daemon generation', async () => {
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] as string[] };
  const onActivityChanged = vi.fn();
  const readFrame = vi.fn(async () => 'synthetic');
  const injectInput = vi.fn();
  const startInput = vi.fn(async () => {});
  const losses: (() => void)[] = [];
  let confirm!: () => void;
  let capture = false;
  const service = new RemoteDesktopService({
    getSettings: () => settings,
    onActivityChanged,
    adapter: {
      platform: 'win32',
      listDisplays: async () => [{ id: '1', name: 'Test', width: 1280, height: 720 }],
      canControl: async () => true,
      canCapture: async () => capture,
      startInput, injectInput, readFrame,
      privacy: {
        available: async () => true,
        set: async (_enabled, _current, end) => {
          losses.push(() => end(false));
          await new Promise<void>(resolve => { confirm = resolve; });
        },
        stop: async () => {},
      },
    },
  });
  const request = (raw: unknown) => service.handleRequest('viewer', raw);
  const start = { op: 'start', control: true, displayId: '1', privacyScreenOnStart: true };
  try {
    expect(await request({ op: 'capabilities' })).not.toHaveProperty('privacyScreenOnStart', true);
    await expect(request(start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    capture = true;
    const pending = request(start);
    await vi.waitFor(() => expect(losses).toHaveLength(1));
    expect(service.getActiveSummary()).toBeNull();
    expect(onActivityChanged).not.toHaveBeenCalled();
    for (const op of ['control', 'frame', 'offer', 'input']) {
      await expect(service.handleRequest('viewer', {
        op, enabled: true, lease: 'pending', sdp: 'v=0\r\n', sequence: 1, events: [{ kind: 'release' }],
      }, 'media')).rejects.toThrow();
    }
    expect(injectInput).not.toHaveBeenCalled();
    expect(readFrame).not.toHaveBeenCalled();
    expect(startInput).not.toHaveBeenCalled();
    settings.revokedControllers.push('viewer');
    confirm();
    await expect(pending).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    settings.revokedControllers.length = 0;
    const next = request(start);
    await vi.waitFor(() => expect(losses).toHaveLength(2));
    confirm();
    await expect(next).resolves.toMatchObject({ privacyActive: true, controlling: true });
    losses[0]();
    expect(service.getActiveSummary()?.controlling).toBe(true);
    losses[1]();
    expect(service.getActiveSummary()).toBeNull();
  } finally {
    service.dispose();
  }
});
