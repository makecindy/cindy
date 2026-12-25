import { describe, expect, it, vi } from 'vitest';
import {
  RemoteDesktopViewerSession,
  type RemoteDesktopCapabilities,
} from '@cindy/device-link';
import { RemoteDesktopController } from '../controller';
import {
  createStandbyRemoteDesktopRouter,
  mergeStandbyCapabilities,
  type StandbyRemoteDesktopService,
} from '../standbyRouting';

function createDaemonCaps(
  overrides: Partial<RemoteDesktopCapabilities> = {},
): RemoteDesktopCapabilities {
  return {
    version: 1,
    enabled: true,
    canControl: true,
    platform: 'darwin',
    displays: [{ id: '1', name: 'Display 1', width: 1920, height: 1080 }],
    automaticReconnect: true,
    connectionTakeover: true,
    autoControl: true,
    ...overrides,
  };
}

function createEmbeddedHarness(options: {
  platform?: NodeJS.Platform;
  screenPermission?: 'granted' | 'missing';
  liveScreenState?: 'running' | 'off';
  handoffAlive?: boolean;
} = {}) {
  const platform = options.platform ?? 'darwin';
  const screenPermission = options.screenPermission ?? 'granted';
  const liveScreenState = options.liveScreenState ?? 'running';
  const handoffAlive = options.handoffAlive ?? true;
  const lockScreen = vi.fn(async () => {});
  const liveClose = vi.fn();
  const handoffEnded = vi.fn();
  const openDeferred: { resolve?: () => void; entered?: () => void } = {};
  let holdLiveOpen = false;
  const listedScreen = {
    plugin: 'sim',
    pluginName: 'Simulator',
    id: 'UDID-1',
    name: 'iPhone 16',
    platform: 'ios' as const,
    state: liveScreenState,
    taskIds: [] as string[],
  };
  const controller = new RemoteDesktopController({
    authorized: () => true,
    capabilities: async () => ({
      version: 1,
      enabled: true,
      canControl: true,
      platform,
      displays: [{ id: '1', name: 'Display 1', width: 1920, height: 1080 }],
      permissions: { screenRecording: screenPermission, accessibility: 'granted' },
    }),
    permissions: async () => ({
      screenRecording: screenPermission,
      accessibility: 'granted',
    }),
    ...(platform === 'darwin'
      ? {
          handoffWindow: async (requestId: string) =>
            handoffAlive
              ? {
                  requestId,
                  windowId: 42,
                  pid: 100,
                  app: 'Safari',
                  title: 'Sign in',
                  displayId: '1',
                  width: 800,
                  height: 600,
                }
              : null,
          handoffEnded,
        }
      : {}),
    liveScreens: {
      list: async () => [listedScreen],
      open: async (plugin, id) => {
        if (holdLiveOpen) {
          openDeferred.entered?.();
          await new Promise<void>((resolve) => {
            openDeferred.resolve = resolve;
          });
        }
        return {
          screen: {
            plugin,
            id,
            name: listedScreen.name,
            platform: 'ios' as const,
            cornerRadius: 0,
            maxTouches: 5,
            keyboard: true,
            buttons: [],
          },
          width: 390,
          height: 844,
          shape: () => ({ width: 390, height: 844 }),
          watchShape: () => () => {},
        };
      },
      close: liveClose,
    },
    frame: async () => null,
    startInput: async () => {},
    input: () => {},
    stopInput: () => {},
    offer: async () => 'answer',
    ice: async () => ({ attemptId: 'a1', candidates: [], complete: true, next: 0 }),
    stopVideo: () => {},
    lockScreen,
    changed: () => {},
  });
  return {
    controller,
    lockScreen,
    liveClose,
    handoffEnded,
    listedScreen,
    holdNextLiveOpen() {
      holdLiveOpen = true;
      return new Promise<void>((resolve) => {
        openDeferred.entered = resolve;
      });
    },
    releaseLiveOpen() {
      holdLiveOpen = false;
      openDeferred.resolve?.();
    },
  };
}

function createStandbyHarness(options: {
  platform?: NodeJS.Platform;
  screenPermission?: 'granted' | 'missing';
  liveScreenState?: 'running' | 'off';
  handoffAlive?: boolean;
  daemonActive?: { lease: string; peer: string } | null;
  daemonCaps?: RemoteDesktopCapabilities;
  daemonPermissions?: {
    capture: boolean;
    control: boolean;
    lockState?: 'locked' | 'unlocked' | 'unavailable';
    lockScreenServiceReady?: boolean;
  };
  lockState?: 'locked' | 'unlocked' | 'unavailable';
  standbyConnected?: boolean;
} = {}) {
  const platform = options.platform ?? 'darwin';
  const embedded = createEmbeddedHarness(options);
  let daemonActive = options.daemonActive ?? null;
  let daemonLiveStatus: { lease: string; peer: string } | null = options.daemonActive ?? null;
  let standbyConnected = options.standbyConnected ?? true;
  let daemonStartSeq = 0;
  let clock = 10_000;
  const revokedPeers = new Set<string>();
  const overlaySync = vi.fn();
  const preflightDeferred: { resolve?: () => void; entered?: () => void } = {};
  let holdScreenPreflight = false;
  const daemonStartDeferred: { resolve?: () => void; entered?: () => void } = {};
  let daemonStartEnteredPromise: Promise<void> | null = null;
  let holdDaemonStart = false;
  const daemonCapabilitiesDeferred: { resolve?: () => void; entered?: () => void } = {};
  let daemonCapabilitiesEnteredPromise: Promise<void> | null = null;
  let holdDaemonCapabilities = false;
  const desktopPermissions = vi.fn(async () => options.daemonPermissions ?? { capture: true, control: true });
  const fetchStatus = vi.fn(async () => ({ activeRemoteDesktop: daemonLiveStatus }));
  const daemonCaps = options.daemonCaps ?? createDaemonCaps({ platform });
  const requestDesktop = vi.fn(async (peer: string, req: unknown): Promise<unknown> => {
    const body = req as { op?: string; lease?: string };
    if (body.op === 'capabilities') {
      if (holdDaemonCapabilities) {
        daemonCapabilitiesDeferred.entered?.();
        await new Promise<void>((resolve) => {
          daemonCapabilitiesDeferred.resolve = resolve;
        });
      }
      return daemonCaps;
    }
    if (body.op === 'start') {
      if (holdDaemonStart) {
        daemonStartDeferred.entered?.();
        await new Promise<void>((resolve) => {
          daemonStartDeferred.resolve = resolve;
        });
      }
      daemonStartSeq += 1;
      const lease = `daemon-lease-${daemonStartSeq}`;
      daemonLiveStatus = { lease, peer };
      return {
        lease,
        display: daemonCaps.displays[0] ?? { id: '1', name: 'Display 1', width: 1920, height: 1080 },
        controlling: false,
      };
    }
    if (body.op === 'stop') {
      if (daemonActive?.lease === body.lease) daemonActive = null;
      if (daemonLiveStatus?.lease === body.lease) daemonLiveStatus = null;
      return { ok: true };
    }
    return { ok: true, peer };
  });
  const service: StandbyRemoteDesktopService = {
    get isDesktopStandby() {
      return standbyConnected;
    },
    get currentRemoteDesktop() {
      return daemonActive;
    },
    desktopPermissions,
    requestDesktop,
    fetchStatus,
  };
  const requestEmbedded = vi.fn((peer: string, value: unknown, source: 'relay' | 'media') =>
    embedded.controller.request(peer, value, source),
  );
  const router = createStandbyRemoteDesktopRouter({
    platform: () => platform,
    ...(options.lockState ? { readLockState: async () => options.lockState! } : {}),
    isAuthorized: (peer) => !revokedPeers.has(peer),
    getStandbyService: () => service,
    hasEmbeddedState: () => Boolean(embedded.controller.state),
    embeddedPeer: () => embedded.controller.state?.peer ?? null,
    embeddedLeases: () => embedded.controller.activeLeases.map(({ lease, peer }) => ({ lease, peer })),
    hasEmbeddedLease: (lease) => embedded.controller.hasLease(lease),
    requestEmbedded,
    stopEmbeddedForTakeover: async () => {
      await embedded.controller.stop(undefined, false, 'takeover');
    },
    stopEmbeddedForCancel: async (peer) => {
      await embedded.controller.stop(peer, false, 'peer-closed');
    },
    preflightHandoff: async (requestId) => {
      if (platform !== 'darwin') throw new Error('DESKTOP_HANDOFF_UNAVAILABLE');
      if (!options.handoffAlive && options.handoffAlive !== undefined) {
        throw new Error('DESKTOP_HANDOFF_ENDED');
      }
      if (!requestId) throw new Error('DESKTOP_HANDOFF_ENDED');
      if ((options.screenPermission ?? 'granted') !== 'granted') {
        throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
      }
    },
    preflightScreen: async (target) => {
      if (holdScreenPreflight) {
        preflightDeferred.entered?.();
        await new Promise<void>((resolve) => {
          preflightDeferred.resolve = resolve;
        });
      }
      if (target.plugin !== embedded.listedScreen.plugin || target.id !== embedded.listedScreen.id) {
        throw new Error('DESKTOP_SCREEN_NOT_FOUND');
      }
      if (embedded.listedScreen.state !== 'running') {
        throw new Error('DESKTOP_SCREEN_NOT_RUNNING');
      }
    },
    onOverlaySync: overlaySync,
    now: () => clock,
  });
  return {
    embedded,
    service,
    route: router.route,
    cancel: router.cancel,
    desktopPermissions,
    requestDesktop,
    requestEmbedded,
    fetchStatus,
    overlaySync,
    revokePeer(peer: string) {
      revokedPeers.add(peer);
    },
    setStandbyConnected(next: boolean) {
      standbyConnected = next;
    },
    setDaemonActive(next: { lease: string; peer: string } | null) {
      daemonActive = next;
      daemonLiveStatus = next;
    },
    setDaemonLiveStatus(next: { lease: string; peer: string } | null) {
      daemonLiveStatus = next;
    },
    holdNextScreenPreflight() {
      holdScreenPreflight = true;
      return new Promise<void>((resolve) => {
        preflightDeferred.entered = resolve;
      });
    },
    releaseScreenPreflight() {
      holdScreenPreflight = false;
      preflightDeferred.resolve?.();
    },
    holdNextDaemonStart() {
      holdDaemonStart = true;
      daemonStartEnteredPromise = new Promise<void>((resolve) => {
        daemonStartDeferred.entered = resolve;
      });
      return daemonStartEnteredPromise;
    },
    releaseDaemonStart() {
      holdDaemonStart = false;
      daemonStartDeferred.resolve?.();
    },
    holdNextDaemonCapabilities() {
      holdDaemonCapabilities = true;
      daemonCapabilitiesEnteredPromise = new Promise<void>((resolve) => {
        daemonCapabilitiesDeferred.entered = resolve;
      });
      return daemonCapabilitiesEnteredPromise;
    },
    releaseDaemonCapabilities() {
      holdDaemonCapabilities = false;
      daemonCapabilitiesDeferred.resolve?.();
    },
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

describe('standby remote desktop routing', () => {
  it('routes a locked Windows desktop to the embedded controller instead of standby', async () => {
    const h = createStandbyHarness({ platform: 'win32', lockState: 'locked' });
    await h.route('phone', { op: 'capabilities' }, 'relay');
    expect(h.requestDesktop).not.toHaveBeenCalled();
    const lease = (await h.route('phone', { op: 'start', displayId: '1' }, 'relay')) as {
      lease: string;
    };
    expect(h.embedded.controller.hasLease(lease.lease)).toBe(true);
    expect(h.requestDesktop).not.toHaveBeenCalled();

    const unlocked = createStandbyHarness({ platform: 'win32', lockState: 'unlocked' });
    await expect(
      unlocked.route('phone', { op: 'start', displayId: '1' }, 'relay'),
    ).resolves.toMatchObject({ lease: 'daemon-lease-1' });
    expect(unlocked.embedded.controller.state).toBeNull();
  });

  it('routes a locked Windows desktop to embedded when standby permissions report locked', async () => {
    const h = createStandbyHarness({
      platform: 'win32',
      daemonPermissions: { capture: true, control: true, lockState: 'locked' },
    });
    const lease = (await h.route('phone', { op: 'start', displayId: '1' }, 'relay')) as {
      lease: string;
    };
    expect(h.embedded.controller.hasLease(lease.lease)).toBe(true);
    expect(h.requestDesktop).not.toHaveBeenCalled();
  });

  it('merges handoffWindow and liveScreens only on enabled v1 capabilities', () => {
    expect(mergeStandbyCapabilities(createDaemonCaps({ platform: 'darwin' }), 'darwin')).toMatchObject({
      handoffWindow: true,
      liveScreens: true,
    });
    const linuxCaps = mergeStandbyCapabilities(createDaemonCaps({ platform: 'linux' }), 'linux') as RemoteDesktopCapabilities;
    expect(linuxCaps.liveScreens).toBe(true);
    expect(linuxCaps.handoffWindow).toBeUndefined();
    const disabledCaps = mergeStandbyCapabilities(
      createDaemonCaps({ enabled: false }),
      'darwin',
    ) as RemoteDesktopCapabilities;
    expect(disabledCaps.handoffWindow).toBeUndefined();
    expect(disabledCaps.liveScreens).toBeUndefined();
  });

  it('connects Input Handoff end-to-end through RemoteDesktopViewerSession while standby daemon is ready', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const viewer = new RemoteDesktopViewerSession(
      <T,>(req: unknown) => h.route('phone', req, 'relay') as Promise<T>,
    );
    const connected = await viewer.connect({
      handoff: 'handoff-1',
      isCurrent: () => true,
    });
    expect(connected.caps.handoffWindow).toBe(true);
    expect(connected.lease.window).toEqual({ app: 'Safari', title: 'Sign in' });
    expect(h.requestDesktop).toHaveBeenCalledTimes(1);
    expect(h.requestDesktop).toHaveBeenCalledWith('phone', { op: 'capabilities' });
    expect(h.embedded.controller.state?.peer).toBe('phone');
  });

  it('connects plugin Live Screens end-to-end even when main app lacks macOS screen recording permission', async () => {
    const h = createStandbyHarness({ platform: 'darwin', screenPermission: 'missing' });
    await expect(h.route('phone', { op: 'screens' }, 'relay')).resolves.toEqual({
      screens: [h.embedded.listedScreen],
    });
    expect(h.requestDesktop).not.toHaveBeenCalled();

    const viewer = new RemoteDesktopViewerSession(
      <T,>(req: unknown) => h.route('phone', req, 'relay') as Promise<T>,
    );
    const connected = await viewer.connect({
      screen: { plugin: 'sim', id: 'UDID-1' },
      isCurrent: () => true,
    });
    expect(connected.caps.liveScreens).toBe(true);
    expect(connected.lease.screen).toMatchObject({ plugin: 'sim', id: 'UDID-1', name: 'iPhone 16' });
    expect(h.requestDesktop).toHaveBeenCalledTimes(1);
    expect(h.requestDesktop).toHaveBeenCalledWith('phone', { op: 'capabilities' });

    const capsWhileLive = (await h.route('tablet', { op: 'capabilities' }, 'relay')) as RemoteDesktopCapabilities;
    expect(capsWhileLive.liveScreens).toBe(true);
    expect(capsWhileLive.handoffWindow).toBe(true);
    expect(h.requestDesktop).toHaveBeenCalledTimes(2);
  });

  it('keeps permissions and non-darwin handoff rejection on embedded controller', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    await expect(h.route('phone', { op: 'permissions', action: 'check' }, 'relay')).resolves.toEqual({
      screenRecording: 'granted',
      accessibility: 'granted',
    });
    await expect(
      h.route('phone', { op: 'start', displayId: '1', handoff: 'req-1' }, 'relay'),
    ).rejects.toThrow('DESKTOP_HANDOFF_UNAVAILABLE');
    expect(h.requestDesktop).not.toHaveBeenCalled();
  });

  it('rejects malformed start and permissions payloads before probing daemon permissions', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const invalidCases: Array<[unknown, string]> = [
      [{ op: 'start', displayId: '1', handoff: '' }, 'INVALID_REQUEST'],
      [{ op: 'start', displayId: '1', handoff: 'bad space' }, 'INVALID_REQUEST'],
      [{ op: 'start', displayId: '1', screen: null }, 'INVALID_REQUEST'],
      [{ op: 'start', displayId: '1', screen: {} }, 'INVALID_REQUEST'],
      [{ op: 'start', displayId: '1', handoff: 'h1', screen: { plugin: 'sim', id: 'UDID-1' } }, 'INVALID_REQUEST'],
      [{ op: 'start', handoff: 'h1' }, 'INVALID_LEASE'],
      [{ op: 'permissions', action: 'read' }, 'INVALID_LEASE'],
    ];
    for (const [payload, expectedError] of invalidCases) {
      await expect(h.route('phone', payload, 'relay')).rejects.toThrow(expectedError);
    }
    expect(h.desktopPermissions).not.toHaveBeenCalled();
    expect(h.requestDesktop).not.toHaveBeenCalled();
  });

  it('enforces mutual exclusion, takeover without locking, and blocks auto-resume of displaced daemon peer', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-active-1', peer: 'viewer-a' },
    });
    await expect(h.route('viewer-b', { op: 'screens' }, 'relay')).resolves.toEqual({
      screens: [h.embedded.listedScreen],
    });
    await expect(
      h.route('viewer-b', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_BUSY');
    expect(h.requestDesktop).not.toHaveBeenCalled();

    const started = (await h.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    )) as { lease: string };
    expect(started.lease).toBeTruthy();
    expect(h.requestDesktop).toHaveBeenCalledWith('viewer-a', { op: 'stop', lease: 'daemon-active-1' });
    expect(h.overlaySync).toHaveBeenCalled();
    await expect(
      h.route('viewer-a', { op: 'heartbeat', lease: 'daemon-active-1' }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');

    await h.route('viewer-b', { op: 'stop', lease: started.lease }, 'relay');
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay'),
    ).resolves.toMatchObject({ lease: 'daemon-lease-1' });
  });

  it('prefers newly issued daemon lease over stale bridge snapshot during takeover', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-old', peer: 'viewer-a' },
    });
    const replaced = (await h.route(
      'viewer-b',
      { op: 'start', displayId: '1', takeover: true },
      'relay',
    )) as { lease: string };
    expect(replaced.lease).toBe('daemon-lease-1');

    h.requestDesktop.mockClear();
    await h.route(
      'viewer-c',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    expect(h.requestDesktop).toHaveBeenCalledWith('viewer-b', { op: 'stop', lease: 'daemon-lease-1' });
    expect(h.requestDesktop).not.toHaveBeenCalledWith('viewer-a', { op: 'stop', lease: 'daemon-old' });
  });

  it('cancels pending takeover if requesting peer disconnects during preflight without evicting daemon', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-active-1', peer: 'viewer-a' },
    });
    const entered = h.holdNextScreenPreflight();
    const pending = h.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    await entered;
    h.cancel('viewer-b');
    h.releaseScreenPreflight();
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.requestDesktop).not.toHaveBeenCalled();
    expect(h.service.currentRemoteDesktop).toEqual({ lease: 'daemon-active-1', peer: 'viewer-a' });
    expect(h.embedded.controller.state).toBeNull();
  });

  it('keeps active daemon session alive when takeover preflight fails', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-active-1', peer: 'viewer-a' },
      screenPermission: 'missing',
      liveScreenState: 'off',
    });
    await expect(
      h.route('viewer-b', { op: 'start', displayId: '1', takeover: true, handoff: 'req-1' }, 'relay'),
    ).rejects.toThrow('DESKTOP_SCREEN_PERMISSION_REQUIRED');
    await expect(
      h.route('viewer-b', { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_SCREEN_NOT_RUNNING');
    expect(h.requestDesktop).not.toHaveBeenCalled();
    expect(h.service.currentRemoteDesktop).toEqual({ lease: 'daemon-active-1', peer: 'viewer-a' });
  });

  it('hands normal desktop takeover from embedded live screen back to standby daemon and blocks evicted auto-resume', async () => {
    const h = createStandbyHarness({ platform: 'darwin', screenPermission: 'missing' });
    const liveLease = (await h.route(
      'viewer-a',
      { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    )) as { lease: string };

    await expect(
      h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay'),
    ).rejects.toThrow('DESKTOP_BUSY');

    await expect(
      h.route('viewer-b', { op: 'start', displayId: 'missing-display', takeover: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    expect(h.embedded.controller.hasLease(liveLease.lease)).toBe(true);

    const daemonLease = (await h.route(
      'viewer-b',
      { op: 'start', displayId: '1', takeover: true },
      'relay',
    )) as { lease: string };
    expect(daemonLease.lease).toBe('daemon-lease-1');
    expect(h.embedded.controller.state).toBeNull();
    expect(h.embedded.lockScreen).not.toHaveBeenCalled();
    expect(h.embedded.liveClose).toHaveBeenCalledOnce();

    await expect(
      h.route('viewer-a', { op: 'heartbeat', lease: liveLease.lease }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
    expect(h.requestDesktop).not.toHaveBeenCalledWith('viewer-a', { op: 'heartbeat', lease: liveLease.lease });

    await h.route('viewer-b', { op: 'stop', lease: daemonLease.lease }, 'relay');
    await expect(
      h.route('viewer-a', { op: 'start', displayId: 'live-screen', resume: true, screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });

  it('keeps takeover of an active normal embedded desktop session on embedded controller consistent with advertised capabilities', async () => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    const first = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
    expect(h.embedded.controller.hasLease(first.lease)).toBe(true);

    h.setStandbyConnected(true);
    await h.route('viewer-b', { op: 'capabilities' }, 'relay');
    expect(h.requestDesktop).not.toHaveBeenCalled();

    const second = (await h.route(
      'viewer-b',
      { op: 'start', displayId: '1', takeover: true },
      'relay',
    )) as { lease: string };
    expect(h.embedded.controller.hasLease(second.lease)).toBe(true);
    expect(h.requestDesktop).not.toHaveBeenCalled();
  });

  it('serializes concurrent starts while embedded open is in flight and guards WS lag after daemon start', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const entered = h.embedded.holdNextLiveOpen();
    const first = h.route(
      'viewer-a',
      { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    await entered;
    const second = h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay');
    expect(h.requestDesktop).not.toHaveBeenCalled();
    h.embedded.releaseLiveOpen();
    await expect(first).resolves.toMatchObject({ screen: { plugin: 'sim', id: 'UDID-1' } });
    await expect(second).rejects.toThrow('DESKTOP_BUSY');

    const firstLease = (await first) as { lease: string };
    await h.route('viewer-a', { op: 'stop', lease: firstLease.lease }, 'relay');

    await expect(
      h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay'),
    ).resolves.toMatchObject({ lease: 'daemon-lease-1' });
    await expect(
      h.route('viewer-c', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_BUSY');

    await h.route('viewer-b', { op: 'stop', lease: 'daemon-lease-1' }, 'relay');
    await expect(
      h.route('viewer-c', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).resolves.toMatchObject({ screen: { plugin: 'sim', id: 'UDID-1' } });
  });

  it('releases a newly issued daemon lease if requesting peer cancels while daemon start is in flight', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const entered = h.holdNextDaemonStart();
    const pending = h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    await entered;
    h.cancel('viewer-a');
    h.releaseDaemonStart();
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.requestDesktop).toHaveBeenCalledWith('viewer-a', { op: 'stop', lease: 'daemon-lease-1' });
  });

  it('keeps cancelled daemon lease tracked for reconciliation if stop cleanup fails', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const entered = h.holdNextDaemonStart();
    const pending = h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    await entered;
    h.requestDesktop.mockImplementationOnce(async () => {
      throw new Error('REMOTE_DAEMON_UNAVAILABLE');
    });
    h.cancel('viewer-a');
    h.releaseDaemonStart();
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await expect(
      h.route('viewer-b', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_BUSY');
  });

  it('reconciles expired pending daemon lease and stale previous bridge snapshot via fetchStatus before embedded start', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-old', peer: 'viewer-old' },
    });
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1', takeover: true }, 'relay'),
    ).resolves.toMatchObject({
      lease: 'daemon-lease-1',
    });
    h.advanceClock(3_000);
    await expect(
      h.route('viewer-b', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).rejects.toThrow('DESKTOP_BUSY');
    expect(h.fetchStatus).toHaveBeenCalledTimes(1);

    h.requestDesktop.mockClear();
    await h.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    expect(h.requestDesktop).toHaveBeenCalledWith('viewer-a', { op: 'stop', lease: 'daemon-lease-1' });
    expect(h.requestDesktop).not.toHaveBeenCalledWith('viewer-old', { op: 'stop', lease: 'daemon-old' });

    const embeddedLease = h.embedded.controller.state ? 'active' : 'none';
    expect(embeddedLease).toBe('active');
    await h.embedded.controller.stop(undefined, false, 'user-stop');
    h.setDaemonActive(null);
    await h.route('viewer-c', { op: 'start', displayId: '1' }, 'relay');
    h.setDaemonLiveStatus(null);
    h.advanceClock(3_000);
    await expect(
      h.route('viewer-d', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).resolves.toMatchObject({ screen: { plugin: 'sim', id: 'UDID-1' } });
  });

  it('tracks multi-hop daemon takeovers behind a stale bridge snapshot and immediately clears stopped daemon leases', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-a', peer: 'viewer-a' },
    });
    const b = (await h.route('viewer-b', { op: 'start', displayId: '1', takeover: true }, 'relay')) as { lease: string };
    const c = (await h.route('viewer-c', { op: 'start', displayId: '1', takeover: true }, 'relay')) as { lease: string };
    expect(b.lease).toBe('daemon-lease-1');
    expect(c.lease).toBe('daemon-lease-2');

    h.requestDesktop.mockClear();
    await h.route(
      'viewer-d',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    expect(h.requestDesktop).toHaveBeenCalledWith('viewer-c', { op: 'stop', lease: 'daemon-lease-2' });
    expect(h.requestDesktop).not.toHaveBeenCalledWith('viewer-a', { op: 'stop', lease: 'daemon-a' });

    await h.embedded.controller.stop(undefined, false, 'user-stop');
    const fresh = (await h.route('viewer-e', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
    h.setDaemonActive({ lease: fresh.lease, peer: 'viewer-e' });
    const origImpl = h.requestDesktop.getMockImplementation();
    h.requestDesktop.mockImplementationOnce(async () => ({ ok: true }));
    await h.route('viewer-e', { op: 'stop', lease: fresh.lease }, 'relay');
    if (origImpl) h.requestDesktop.mockImplementation(origImpl);
    expect(h.service.currentRemoteDesktop).toEqual({ lease: fresh.lease, peer: 'viewer-e' });
    await expect(
      h.route('viewer-f', { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } }, 'relay'),
    ).resolves.toMatchObject({ screen: { plugin: 'sim', id: 'UDID-1' } });
  });

  it('bounds stalled fetchStatus reconciliation so the start gate never wedges', async () => {
    vi.useFakeTimers();
    try {
      const h = createStandbyHarness({ platform: 'darwin' });
      await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
      h.advanceClock(3_000);
      h.fetchStatus.mockImplementationOnce(() => new Promise(() => {}));
      const blocked = h.route(
        'viewer-b',
        { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } },
        'relay',
      );
      const rejection = expect(blocked).rejects.toThrow('DESKTOP_BUSY');
      await vi.advanceTimersByTimeAsync(2_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('never falls back to embedded for an ordinary start while an unresolved daemon lease remains pending', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    h.advanceClock(3_000);
    h.fetchStatus.mockRejectedValueOnce(new Error('REMOTE_DAEMON_UNAVAILABLE'));
    h.desktopPermissions.mockRejectedValueOnce(new Error('REMOTE_DAEMON_UNAVAILABLE'));
    h.requestDesktop.mockRejectedValueOnce(new Error('DESKTOP_BUSY'));
    await expect(h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay')).rejects.toThrow('DESKTOP_BUSY');
    expect(h.embedded.controller.state).toBeNull();
  });

  it('refuses embedded takeover when stopping a stale daemon lease returns DESKTOP_LEASE_EXPIRED while another daemon lease is active', async () => {
    const h = createStandbyHarness({
      platform: 'darwin',
      daemonActive: { lease: 'daemon-stale', peer: 'viewer-a' },
    });
    h.setDaemonLiveStatus({ lease: 'daemon-real', peer: 'viewer-real' });
    h.requestDesktop.mockRejectedValueOnce(new Error('DESKTOP_LEASE_EXPIRED'));
    await expect(
      h.route(
        'viewer-b',
        { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
        'relay',
      ),
    ).rejects.toThrow('DESKTOP_BUSY');
    expect(h.embedded.controller.state).toBeNull();
    expect(h.fetchStatus).toHaveBeenCalledTimes(1);
  });
});

describe('protected standby startup', () => {
  const start = { op: 'start', displayId: '1', control: true, privacyScreenOnStart: true };
  const caps = createDaemonCaps({ platform: 'win32', privacyScreen: true, privacyScreenOnStart: true });

  it.each([{ privacyScreenOnStart: undefined }, { canControl: false }, { platform: 'linux' },
    { privacyScreen: false }, { enabled: false }])('rejects a stale or unsupported bridge %o', async invalid => {
    const h = createStandbyHarness({ platform: 'win32', daemonCaps: { ...caps, ...invalid } });
    expect(await h.route('phone', { op: 'capabilities' })).not.toHaveProperty('privacyScreenOnStart', true);
    await expect(h.route('phone', start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(h.requestDesktop.mock.calls.every(([, req]) => (req as { op: string }).op === 'capabilities')).toBe(true);
  });

  it('ends an unconfirmed daemon lease instead of delivering a view-only session', async () => {
    const h = createStandbyHarness({ platform: 'win32', daemonCaps: caps });
    await expect(h.route('phone', start)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(h.requestDesktop).toHaveBeenLastCalledWith('phone', { op: 'stop', lease: 'daemon-lease-1' });
  });
});

describe('multi-display standby routing', () => {
  it('preserves coexisting same-peer daemon leases and stops every lease on takeover', async () => {
    const h = createStandbyHarness({ platform: 'win32' });
    const first = (await h.route('viewer-a', { op: 'start', displayId: '1', multiDisplay: true }, 'relay')) as { lease: string };
    const second = (await h.route('viewer-a', { op: 'start', displayId: '2', multiDisplay: true }, 'relay')) as { lease: string };
    expect(first.lease).not.toBe(second.lease);
    h.setDaemonActive({ lease: first.lease, peer: 'viewer-a', leases: [first.lease, second.lease] } as never);

    await h.route('viewer-a', { op: 'heartbeat', lease: first.lease }, 'relay');
    await h.route('viewer-a', { op: 'heartbeat', lease: second.lease }, 'relay');

    await h.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    const stoppedLeases = h.requestDesktop.mock.calls
      .filter(([, req]) => (req as { op?: string }).op === 'stop')
      .map(([, req]) => (req as { lease: string }).lease);
    expect(stoppedLeases).toEqual(expect.arrayContaining([first.lease, second.lease]));
  });

  it('invalidates queued multi-display starts when cancel is invoked before they run', async () => {
    const h = createStandbyHarness({ platform: 'win32' });
    const entered = h.holdNextDaemonStart();
    const first = h.route(
      'viewer-a',
      { op: 'start', displayId: '1', multiDisplay: true },
      'relay',
    );
    await entered;
    const queued = h.route(
      'viewer-a',
      { op: 'start', displayId: '2', multiDisplay: true },
      'relay',
    );

    h.cancel();
    h.releaseDaemonStart();

    await expect(first).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await expect(queued).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    const startedDisplays = h.requestDesktop.mock.calls
      .filter(([, req]) => (req as { op?: string }).op === 'start')
      .map(([, req]) => (req as { displayId?: string }).displayId);
    expect(startedDisplays).toEqual(['1']);
  });

  it('reconciles via fetchStatus when a pending same-peer lease is missing from the stale bridge summary', async () => {
    const h = createStandbyHarness({ platform: 'win32' });
    const first = (await h.route(
      'viewer-a',
      { op: 'start', displayId: '1', multiDisplay: true },
      'relay',
    )) as { lease: string };
    h.setDaemonActive({ lease: first.lease, peer: 'viewer-a', leases: [first.lease] } as never);

    const second = (await h.route(
      'viewer-a',
      { op: 'start', displayId: '2', multiDisplay: true },
      'relay',
    )) as { lease: string };
    expect(second.lease).not.toBe(first.lease);
    h.setDaemonLiveStatus({ lease: second.lease, peer: 'viewer-a', leases: [second.lease] } as never);

    h.requestDesktop.mockClear();
    h.fetchStatus.mockClear();

    await h.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    expect(h.fetchStatus).toHaveBeenCalledTimes(1);
    const stoppedLeases = h.requestDesktop.mock.calls
      .filter(([, req]) => (req as { op?: string }).op === 'stop')
      .map(([, req]) => (req as { lease: string }).lease);
    expect(stoppedLeases).toEqual([second.lease]);
  });

  it('rejects non-queued or cross-peer starts in the queue handoff gap without failing queued multi-display starts', async () => {
    const h = createStandbyHarness({ platform: 'win32' });
    const entered = h.holdNextDaemonStart();
    const first = h.route(
      'viewer-a',
      { op: 'start', displayId: '1', multiDisplay: true },
      'relay',
    ) as Promise<{ lease: string }>;
    await entered;
    const queued = h.route(
      'viewer-a',
      { op: 'start', displayId: '2', multiDisplay: true },
      'relay',
    ) as Promise<{ lease: string }>;

    let gapNonQueued!: Promise<unknown>;
    let gapCrossPeer!: Promise<unknown>;
    const observedGap = first.then(() => {
      gapNonQueued = h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
      gapCrossPeer = h.route(
        'viewer-b',
        { op: 'start', displayId: '1', multiDisplay: true },
        'relay',
      );
    });

    h.releaseDaemonStart();
    const firstLease = await first;
    await observedGap;
    await expect(gapNonQueued).rejects.toThrow('DESKTOP_BUSY');
    await expect(gapCrossPeer).rejects.toThrow('DESKTOP_BUSY');
    const secondLease = await queued;
    expect(firstLease.lease).toBe('daemon-lease-1');
    expect(secondLease.lease).toBe('daemon-lease-2');
  });

  it('merges sessions across embedded and standby daemon, force-stops both, and routes standalone lockScreen with embedded fallback', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    await h.embedded.controller.request('viewer-embed', {
      op: 'start',
      displayId: 'live-screen',
      screen: { plugin: 'sim', id: 'UDID-1' },
    });

    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const op = (req as { op?: string }).op;
      if (op === 'sessions') {
        return {
          sessions: [
            {
              peerDeviceId: 'viewer-a',
              displayIds: ['1'],
              controlling: true,
              kind: 'desktop' as const,
            },
          ],
        };
      }
      if (op === 'forceStop') return { stopped: 1, locked: true };
      if (op === 'lockScreen') throw new Error('INVALID_LEASE');
      return { ok: true };
    });

    expect(await h.route('admin', { op: 'sessions' }, 'relay')).toEqual({
      sessions: [
        {
          peerDeviceId: 'viewer-embed',
          displayIds: ['live-screen:UDID-1'],
          controlling: false,
          kind: 'screen',
        },
        { peerDeviceId: 'viewer-a', displayIds: ['1'], controlling: true, kind: 'desktop' },
      ],
    });

    expect(await h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay')).toEqual({
      stopped: 2,
      locked: true,
    });
    expect(h.embedded.controller.activeLeases).toEqual([]);
    expect(h.embedded.lockScreen).toHaveBeenCalledTimes(1);
    h.embedded.lockScreen.mockClear();
    expect(await h.route('admin', { op: 'lockScreen' }, 'relay')).toEqual({ locked: true });
    expect(h.embedded.lockScreen).toHaveBeenCalledTimes(1);
  });

  it('locks an embedded privacy session before forceStop and preserves it when locking is unavailable', async () => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    await h.route('viewer-embed', {
      op: 'start',
      displayId: 'live-screen',
      screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    const order: string[] = [];
    const originalRequest = h.requestEmbedded.getMockImplementation()!;
    h.requestEmbedded.mockImplementation(async (peer, value, source) => {
      order.push((value as { op: string }).op);
      return originalRequest(peer, value, source);
    });
    h.embedded.lockScreen.mockImplementation(async () => {
      order.push(`lock-with-${h.embedded.controller.activeLeases.length}-leases`);
    });

    await expect(h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay')).resolves.toEqual({
      stopped: 1,
      locked: true,
    });
    expect(order).toEqual(['forceStop', 'lock-with-1-leases']);
    expect(h.embedded.controller.activeLeases).toEqual([]);

    await h.route('viewer-embed', {
      op: 'start',
      displayId: 'live-screen',
      screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    await expect(h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay')).rejects.toThrow(
      'DESKTOP_LOCK_UNAVAILABLE',
    );
    expect(h.embedded.controller.state).toMatchObject({ peer: 'viewer-embed' });
  });

  it('shares one lock result across two real controllers and keeps a replacement controllable', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    await h.embedded.controller.request('embedded-peer', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    });
    let releaseMute!: () => void;
    let muteCalls = 0;
    const embeddedDeps = (h.embedded.controller as unknown as {
      deps: { hostMute?: (enabled: boolean) => Promise<void>; stopHostMute?: () => Promise<void> };
    }).deps;
    embeddedDeps.hostMute = vi.fn(async () => {});
    embeddedDeps.stopHostMute = vi.fn(() => {
      muteCalls += 1;
      if (muteCalls === 1) return new Promise<void>((resolve) => { releaseMute = resolve; });
      return Promise.resolve();
    });
    const embeddedLease = h.embedded.controller.activeLeases[0]!.lease;
    await h.embedded.controller.request('embedded-peer', {
      op: 'hostMute', lease: embeddedLease, enabled: true,
    });
    const daemonLease = await daemon.controller.request('daemon-peer', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'daemon-peer' });
    h.requestDesktop.mockImplementation((peer, request) => daemon.controller.request(peer, request));

    let entered!: () => void;
    let releaseLock!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    let lockCalls = 0;
    h.embedded.lockScreen.mockImplementation(async () => {
      lockCalls += 1;
      if (lockCalls === 1) {
        entered();
        return new Promise<void>((resolve) => { releaseLock = resolve; });
      }
    });
    const first = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await enteredPromise;
    const second = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    releaseLock();
    await vi.waitFor(() => expect(h.embedded.controller.activeLeases).toEqual([]));
    const replacementPromise = h.embedded.controller.request('new-peer', {
      op: 'start', displayId: '1', control: true,
    }) as Promise<{ lease: string }>;
    await vi.waitFor(() => expect(releaseMute).toBeDefined());
    releaseMute();

    await expect(first).resolves.toMatchObject({ locked: true });
    await expect(second).resolves.toMatchObject({ locked: true });
    expect(h.embedded.lockScreen).toHaveBeenCalledOnce();
    expect(daemon.lockScreen).not.toHaveBeenCalled();
    expect(daemon.controller.activeLeases).toEqual([]);

    const replacement = await replacementPromise;
    await expect(h.embedded.controller.request('new-peer', {
      op: 'heartbeat', lease: replacement.lease,
    })).resolves.toMatchObject({ controlling: true });
  });

  it.each([
    { name: 'new peer', peer: 'new-peer' },
    { name: 'same peer reconnect', peer: 'daemon-peer' },
    { name: 'live screen', peer: 'screen-peer', screen: { plugin: 'sim', id: 'UDID-1' } },
  ])('does not stop an embedded $name created after daemon lock starts', async ({ peer, screen }) => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    const daemonLease = await daemon.controller.request('daemon-peer', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'daemon-peer' });

    let entered!: () => void;
    let releaseLock!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    daemon.lockScreen.mockImplementationOnce(async () => {
      entered();
      return new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    h.requestDesktop.mockImplementation((requestPeer, request) => daemon.controller.request(requestPeer, request));

    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await enteredPromise;
    const replacement = h.embedded.controller.request(peer, {
      op: 'start', displayId: '1', control: true, ...(screen ? { screen } : {}),
    }) as Promise<{ lease: string }>;
    releaseLock();

    await expect(forceStop).resolves.toEqual({ stopped: 1, locked: true });
    const lease = await replacement;
    await expect(h.embedded.controller.request(peer, {
      op: 'heartbeat', lease: lease.lease,
    })).resolves.toMatchObject({ controlling: true });
    expect(daemon.lockScreen).toHaveBeenCalledOnce();
    expect(h.embedded.lockScreen).not.toHaveBeenCalled();
  });

  it('clears a live screen start that was already in flight when daemon lock began', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    const daemonLease = await daemon.controller.request('daemon-peer', {
      op: 'start', displayId: '1', control: true, lockOnExit: true,
    }) as { lease: string };

    const entered = h.embedded.holdNextLiveOpen();
    const starting = h.route('screen-peer', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'daemon-peer' });

    let enteredLock!: () => void;
    let releaseLock!: () => void;
    const lockEntered = new Promise<void>((resolve) => { enteredLock = resolve; });
    daemon.lockScreen.mockImplementationOnce(async () => {
      enteredLock();
      return new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    h.requestDesktop.mockImplementation((requestPeer, request) => daemon.controller.request(requestPeer, request));
    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await lockEntered;

    h.embedded.releaseLiveOpen();
    const started = await starting;
    expect(started).toMatchObject({ screen: { plugin: 'sim', id: 'UDID-1' } });
    expect(h.embedded.controller.activeLeases).toHaveLength(1);

    releaseLock();
    await expect(forceStop).resolves.toEqual({ stopped: 2, locked: true });
    expect(h.embedded.controller.activeLeases).toEqual([]);
    await expect(h.route('screen-peer', {
      op: 'start', displayId: 'live-screen', resume: true, screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay')).rejects.toThrow('DESKTOP_STOPPED');
  });

  it.each([
    { name: 'global', request: { op: 'forceStop' } },
    { name: 'targeted', request: { op: 'forceStop', peerDeviceId: 'screen-peer' } },
  ])('cancels an in-flight live screen before an unlocked forceStop status wait ($name)', async ({ request }) => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const entered = h.embedded.holdNextLiveOpen();
    const starting = h.route('screen-peer', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;

    let releaseStatus!: (status: { activeRemoteDesktop: { lease: string; peer: string } | null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', request, 'relay');
    await statusEntered;

    h.embedded.releaseLiveOpen();
    await expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0 });
    expect(h.embedded.controller.activeLeases).toEqual([]);
  });

  it('does not stop a daemon lease created after a confirmed idle snapshot', async () => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    h.requestDesktop.mockImplementation((requestPeer, request) => daemon.controller.request(requestPeer, request));

    let enteredLock!: () => void;
    let releaseLock!: () => void;
    const lockEntered = new Promise<void>((resolve) => { enteredLock = resolve; });
    h.embedded.lockScreen.mockImplementationOnce(async () => {
      enteredLock();
      return new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    const existing = await h.route('embedded-peer', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    expect(existing).toMatchObject({ lease: expect.any(String) });
    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await lockEntered;

    const replacementPromise = h.route('daemon-peer', {
      op: 'start', displayId: '1', takeover: true, control: true,
    }, 'relay');
    releaseLock();
    await expect(forceStop).resolves.toMatchObject({ locked: true });
    const replacement = await replacementPromise;
    expect(replacement).toMatchObject({ lease: expect.any(String) });
    await expect(h.route('daemon-peer', { op: 'heartbeat', lease: (replacement as { lease: string }).lease }, 'relay'))
      .resolves.toMatchObject({ controlling: true });
  });

  it('does not stop an embedded live screen created after a confirmed empty targeted snapshot', async () => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', {
      op: 'forceStop', peerDeviceId: 'phone', lockScreen: true,
    }, 'relay');
    await statusEntered;

    const entered = h.embedded.holdNextLiveOpen();
    const starting = h.route('phone', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;
    h.embedded.releaseLiveOpen();
    const started = await starting as { lease: string };
    expect(h.embedded.controller.activeLeases).toHaveLength(1);
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
    await expect(h.route('phone', { op: 'heartbeat', lease: started.lease }, 'relay'))
      .resolves.toMatchObject({ controlling: false });
  });

  it('does not stop a daemon desktop created after a confirmed empty global snapshot', async () => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    h.requestDesktop.mockImplementation((requestPeer, request) =>
      daemon.controller.request(requestPeer, request));

    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await statusEntered;

    const started = await daemon.controller.request('phone', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
    await expect(daemon.controller.request('phone', {
      op: 'heartbeat', lease: started.lease,
    })).resolves.toMatchObject({ controlling: true });
  });

  it.each([
    { name: 'global unlocked', request: { op: 'forceStop' } },
    { name: 'global locked', request: { op: 'forceStop', lockScreen: true } },
    { name: 'targeted unlocked', request: { op: 'forceStop', peerDeviceId: 'new-peer' } },
    { name: 'targeted locked', request: { op: 'forceStop', peerDeviceId: 'new-peer', lockScreen: true } },
  ])('protects a daemon start whose capabilities were pending at forceStop entry ($name)', async ({ request }) => {
    const h = createStandbyHarness({
      platform: 'win32',
      daemonActive: null,
      daemonCaps: createDaemonCaps({
        platform: 'win32',
        privacyScreen: true,
        privacyScreenOnStart: true,
      }),
    });
    const baseRequestDesktop = h.requestDesktop.getMockImplementation()!;
    let resolveStarted!: () => void;
    const startedReady = new Promise<void>((resolve) => { resolveStarted = resolve; });
    h.requestDesktop.mockImplementation(async (requestPeer, value) => {
      const body = value as { op?: string; lockScreen?: boolean };
      if (body.op === 'forceStop') {
        await startedReady;
        return body.lockScreen ? { stopped: 1, locked: true } : { stopped: 1 };
      }
      if (body.op === 'lockScreen') return { locked: true };
      const result = await baseRequestDesktop(requestPeer, value);
      return body.op === 'start'
        ? { ...(result as object), controlling: true, privacyActive: true }
        : result;
    });
    let rejectStatus!: (error: Error) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((_resolveStatus, reject) => {
        rejectStatus = reject;
        resolve();
      }));
    });
    const forceStop = h.route('admin', request, 'relay');
    await statusEntered;

    const capabilitiesEntered = h.holdNextDaemonCapabilities();
    const starting = h.route('new-peer', {
      op: 'start', displayId: '1', control: true, privacyScreenOnStart: true,
    }, 'relay');
    await capabilitiesEntered;
    rejectStatus(new Error('503'));

    h.releaseDaemonCapabilities();
    const started = await starting as { lease: string };
    resolveStarted();

    await expect(forceStop).resolves.toMatchObject({
      stopped: 0,
      ...(request.lockScreen ? { locked: true } : {}),
    });
    expect(h.requestDesktop.mock.calls.map(([, value]) => value)).not.toContainEqual(
      expect.objectContaining({ op: 'stop' }),
    );
    await expect(h.route('new-peer', { op: 'heartbeat', lease: started.lease }, 'relay'))
      .resolves.toMatchObject({ ok: true });
  });

  it.each([
    { name: 'locked', lockScreen: true, expectedStopped: 1 },
    { name: 'unlocked', lockScreen: false, expectedStopped: 0 },
  ])('does not stop a daemon lease created during an in-flight embedded start ($name)', async ({
    lockScreen,
    expectedStopped,
  }) => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    h.requestDesktop.mockImplementation(async (requestPeer, request) => {
      const body = request as { op?: string };
      if (body.op === 'lockScreen') return { locked: true };
      return daemon.controller.request(requestPeer, request);
    });

    const entered = h.embedded.holdNextLiveOpen();
    const liveStart = h.route('screen-peer', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;

    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', {
      op: 'forceStop', ...(lockScreen ? { lockScreen: true } : {}),
    }, 'relay');
    await statusEntered;

    h.embedded.releaseLiveOpen();
    if (lockScreen) {
      await expect(liveStart).resolves.toMatchObject({ lease: expect.any(String) });
    } else {
      await expect(liveStart).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    }
    const daemonLease = await daemon.controller.request('daemon-peer', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({
      stopped: expectedStopped,
      ...(lockScreen ? { locked: true } : {}),
    });
    await expect(daemon.controller.request('daemon-peer', {
      op: 'heartbeat', lease: daemonLease.lease,
    })).resolves.toMatchObject({ controlling: true });
  });

  it.each([
    { name: 'global', request: { op: 'forceStop', lockScreen: true } },
    { name: 'targeted', request: { op: 'forceStop', peerDeviceId: 'daemon-peer', lockScreen: true } },
  ])('does not count an already-ended in-flight daemon lease twice ($name)', async ({ request }) => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    let releaseStart!: () => void;
    let endStops = false;
    h.requestDesktop.mockImplementation(async (requestPeer, value) => {
      const body = value as { op?: string };
      if (body.op === 'start') {
        await new Promise<void>((resolve) => { releaseStart = resolve; });
      }
      if (body.op === 'stop' && endStops) throw new Error('DESKTOP_LEASE_EXPIRED');
      return daemon.controller.request(requestPeer, value);
    });

    const starting = h.route('daemon-peer', { op: 'start', displayId: '1' }, 'relay');
    await vi.waitFor(() => expect(releaseStart).toBeDefined());
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', request, 'relay');
    await statusEntered;

    releaseStart();
    const started = await starting as { lease: string };
    await daemon.controller.request('daemon-peer', { op: 'stop', lease: started.lease });
    endStops = true;
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
  });

  it('does not count an already-ended in-flight embedded lease twice', async () => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    h.requestDesktop.mockImplementation(async (requestPeer, request) => {
      if ((request as { op?: string }).op === 'lockScreen') return { locked: true };
      return daemon.controller.request(requestPeer, request);
    });
    const entered = h.embedded.holdNextLiveOpen();
    const starting = h.route('screen-peer', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await statusEntered;
    h.embedded.releaseLiveOpen();
    await expect(starting).resolves.toMatchObject({ lease: expect.any(String) });
    h.requestEmbedded.mockImplementation(async (requestPeer, request) => {
      if ((request as { op?: string }).op === 'stop') throw new Error('DESKTOP_LEASE_EXPIRED');
      return h.embedded.controller.request(requestPeer, request, 'relay');
    });
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
  });

  it.each([
    { name: 'global unlocked 503', lockScreen: false, peerDeviceId: undefined, status: 'error' },
    { name: 'global locked 503', lockScreen: true, peerDeviceId: undefined, status: 'error' },
    { name: 'targeted unlocked 503', lockScreen: false, peerDeviceId: 'new-peer', status: 'error' },
    { name: 'targeted locked 503', lockScreen: true, peerDeviceId: 'new-peer', status: 'error' },
    { name: 'global unlocked new lease', lockScreen: false, peerDeviceId: undefined, status: 'new' },
    { name: 'global locked new lease', lockScreen: true, peerDeviceId: undefined, status: 'new' },
    { name: 'targeted unlocked new lease', lockScreen: false, peerDeviceId: 'new-peer', status: 'new' },
    { name: 'targeted locked new lease', lockScreen: true, peerDeviceId: 'new-peer', status: 'new' },
  ])('does not stop a daemon lease started after forceStop began when status changes ($name)', async ({
    lockScreen,
    peerDeviceId,
    status,
  }) => {
    const h = createStandbyHarness({ platform: 'linux', daemonActive: null });
    let resolveStatus!: (status: { activeRemoteDesktop: { lease: string; peer: string } }) => void;
    let rejectStatus!: (error: Error) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatusResult, reject) => {
        resolveStatus = resolveStatusResult;
        rejectStatus = reject;
        resolve();
      }));
    });
    const forceStop = h.route('admin', {
      op: 'forceStop',
      ...(peerDeviceId ? { peerDeviceId } : {}),
      ...(lockScreen ? { lockScreen: true } : {}),
    }, 'relay');
    await statusEntered;

    const started = await h.route('new-peer', { op: 'start', displayId: '1', control: true }, 'relay') as {
      lease: string;
    };
    if (status === 'error') {
      rejectStatus(new Error('503'));
    } else {
      resolveStatus({ activeRemoteDesktop: { lease: started.lease, peer: 'new-peer' } });
    }

    await expect(forceStop).resolves.toEqual({
      stopped: 0,
      ...(lockScreen ? { locked: true } : {}),
    });
    await expect(h.route('new-peer', {
      op: 'heartbeat', lease: started.lease,
    }, 'relay')).resolves.toMatchObject({ ok: true });
  });

  it('does not cancel an in-flight embedded Live Screen from an empty targeted snapshot', async () => {
    const h = createStandbyHarness({ platform: 'darwin', daemonActive: null });
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    const statusEntered = new Promise<void>((resolve) => {
      h.fetchStatus.mockImplementationOnce(() => new Promise((resolveStatus) => {
        releaseStatus = resolveStatus;
        resolve();
      }));
    });
    const forceStop = h.route('admin', {
      op: 'forceStop', peerDeviceId: 'phone', lockScreen: true,
    }, 'relay');
    await statusEntered;

    const entered = h.embedded.holdNextLiveOpen();
    const liveStart = h.route('phone', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    }, 'relay');
    await entered;
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
    h.embedded.releaseLiveOpen();
    const started = await liveStart as { lease: string };
    await expect(h.route('phone', {
      op: 'heartbeat', lease: started.lease,
    }, 'relay')).resolves.toMatchObject({ controlling: false });
  });

  it('propagates daemon auth/disabled errors on sessions and forceStop instead of falling back as victim peer', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    const seenPeers: string[] = [];
    h.requestDesktop.mockImplementation(async (peer: string, req: unknown) => {
      seenPeers.push(`${peer}:${(req as { op?: string }).op}`);
      throw new Error('DESKTOP_AUTHENTICATION_REQUIRED');
    });

    await expect(h.route('unauthed', { op: 'sessions' }, 'relay')).rejects.toThrow(
      'DESKTOP_AUTHENTICATION_REQUIRED',
    );
    await expect(
      h.route('unauthed', { op: 'forceStop', lockScreen: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_AUTHENTICATION_REQUIRED');
    expect(seenPeers).toEqual(['unauthed:sessions', 'unauthed:forceStop']);
  });

  it('retries daemon forceStop without lockScreen on DESKTOP_LOCK_UNAVAILABLE and still marks displaced peers even if daemon clears session early', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    const ops: Array<{ op?: string; lockScreen?: boolean }> = [];
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const payload = req as { op?: string; lockScreen?: boolean };
      ops.push(payload);
      if (payload.op === 'forceStop' && payload.lockScreen === true) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      if (payload.op === 'forceStop') {
        h.setDaemonActive(null);
        return { stopped: 1 };
      }
      return { ok: true };
    });

    await expect(
      h.route('admin', { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true }, 'relay'),
    ).resolves.toEqual({ stopped: 1, locked: true });
    expect(ops).toEqual([
      { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true },
      { op: 'forceStop', peerDeviceId: 'viewer-a' },
    ]);
    expect(h.embedded.lockScreen).toHaveBeenCalledTimes(1);
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });

  it('uses daemon locking as the fallback when an embedded forceStop cannot lock, then stops embedded without a second lock', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const daemonLease = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'viewer-a' });
    await h.embedded.controller.request('viewer-embed', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    });
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const payload = req as { op?: string; lockScreen?: boolean };
      if (payload.op === 'forceStop' && payload.lockScreen === true) {
        h.setDaemonActive(null);
        return { stopped: 1, locked: true };
      }
      return { stopped: 0 };
    });

    await expect(h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay')).resolves.toEqual({
      stopped: 2, locked: true,
    });
    expect(h.embedded.controller.state).toBeNull();
    expect(h.embedded.lockScreen).toHaveBeenCalledTimes(1);
    expect(h.requestEmbedded.mock.calls.map(([, request]) => request)).toEqual([
      { op: 'forceStop', lockScreen: true },
      { op: 'forceStop' },
    ]);
  });

  it('does not lock-stop a new embedded device created during a global forceStop status wait', async () => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    const old = await h.route('old-peer', { op: 'start', displayId: '1', control: true }, 'relay') as { lease: string };
    h.setStandbyConnected(true);
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    h.fetchStatus.mockImplementationOnce(() => new Promise((resolve) => {
      releaseStatus = resolve;
    }));

    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await vi.waitFor(() => expect(releaseStatus).toBeDefined());
    await h.embedded.controller.request('old-peer', { op: 'stop', lease: old.lease }, 'relay');
    const replacement = await h.embedded.controller.request('new-peer', {
      op: 'start', displayId: '1', control: true,
    }, 'relay') as { lease: string };
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
    await expect(h.embedded.controller.request('new-peer', {
      op: 'heartbeat', lease: replacement.lease,
    }, 'relay')).resolves.toMatchObject({ controlling: true });
    expect(h.embedded.lockScreen).toHaveBeenCalledOnce();
  });

  it('does not lock-stop a same-peer reconnect created during a targeted forceStop status wait', async () => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    const old = await h.route('same-peer', { op: 'start', displayId: '1', control: true }, 'relay') as { lease: string };
    h.setStandbyConnected(true);
    let releaseStatus!: (status: { activeRemoteDesktop: null }) => void;
    h.fetchStatus.mockImplementationOnce(() => new Promise((resolve) => {
      releaseStatus = resolve;
    }));

    const forceStop = h.route('admin', {
      op: 'forceStop', peerDeviceId: 'same-peer', lockScreen: true,
    }, 'relay');
    await vi.waitFor(() => expect(releaseStatus).toBeDefined());
    await h.embedded.controller.request('same-peer', { op: 'stop', lease: old.lease }, 'relay');
    const replacement = await h.embedded.controller.request('same-peer', {
      op: 'start', displayId: '1', control: true,
    }, 'relay') as { lease: string };
    releaseStatus({ activeRemoteDesktop: null });

    await expect(forceStop).resolves.toEqual({ stopped: 0, locked: true });
    await expect(h.embedded.controller.request('same-peer', {
      op: 'heartbeat', lease: replacement.lease,
    }, 'relay')).resolves.toMatchObject({ controlling: true });
    expect(h.embedded.lockScreen).toHaveBeenCalledOnce();
  });

  it('borrows a daemon lock when its target is replaced while the embedded lock is pending', async () => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    await h.route('embedded-peer', { op: 'start', displayId: '1', control: true }, 'relay');
    h.setStandbyConnected(true);
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    const oldDaemon = await daemon.controller.request('daemon-peer', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: oldDaemon.lease, peer: 'daemon-peer' });
    h.requestDesktop.mockImplementation((requestPeer, request) =>
      daemon.controller.request(requestPeer, request));

    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    h.embedded.lockScreen.mockImplementationOnce(async () => {
      entered();
      await releasePromise;
      throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    });

    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await enteredPromise;
    await daemon.controller.request('daemon-peer', { op: 'stop', lease: oldDaemon.lease }, 'relay');
    const replacement = await daemon.controller.request('new-daemon-peer', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: replacement.lease, peer: 'new-daemon-peer' });
    release();

    await expect(forceStop).resolves.toEqual({ stopped: 1, locked: true });
    await expect(daemon.controller.request('new-daemon-peer', {
      op: 'heartbeat', lease: replacement.lease,
    })).resolves.toMatchObject({ controlling: true });
    expect(daemon.lockScreen).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'daemon idle', daemonPeer: null as string | null },
    { name: 'daemon serving another device', daemonPeer: 'other-peer' },
  ])('borrows an independent daemon lock for an embedded target when $name', async ({ daemonPeer }) => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    await h.route('phone', { op: 'start', displayId: '1', control: true }, 'relay');
    h.setStandbyConnected(true);
    let daemonLease: { lease: string } | null = null;
    if (daemonPeer) {
      daemonLease = await daemon.controller.request(daemonPeer, {
        op: 'start', displayId: '1', control: true,
      }) as { lease: string };
      h.setDaemonActive({ lease: daemonLease.lease, peer: daemonPeer });
    }
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    h.requestDesktop.mockImplementation((requestPeer, request) =>
      daemon.controller.request(requestPeer, request));

    await expect(h.route('admin', {
      op: 'forceStop', peerDeviceId: 'phone', lockScreen: true,
    }, 'relay')).resolves.toEqual({ stopped: 1, locked: true });
    expect(h.embedded.controller.activeLeases).toEqual([]);
    expect(daemon.lockScreen).toHaveBeenCalledOnce();
    expect(h.requestDesktop.mock.calls.map(([, request]) => request)).toEqual([
      { op: 'lockScreen' },
    ]);
    if (daemonLease) {
      expect(daemon.controller.hasLease(daemonLease.lease)).toBe(true);
      await expect(daemon.controller.request(daemonPeer!, {
        op: 'heartbeat', lease: daemonLease.lease,
      })).resolves.toMatchObject({ controlling: true });
    }
  });

  it.each(['DESKTOP_LOCK_UNAVAILABLE', 'INVALID_REQUEST'])
  ('preserves both sessions when an embedded target and the independent daemon lock returns %s', async (lockError) => {
    const h = createStandbyHarness({ platform: 'darwin', standbyConnected: false });
    const daemon = createEmbeddedHarness({ platform: 'darwin' });
    await h.route('phone', { op: 'start', displayId: '1', control: true }, 'relay');
    h.setStandbyConnected(true);
    const daemonLease = await daemon.controller.request('other-peer', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'other-peer' });
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    daemon.lockScreen.mockRejectedValue(new Error(lockError));
    h.requestDesktop.mockImplementation((requestPeer, request) =>
      daemon.controller.request(requestPeer, request));

    await expect(h.route('admin', {
      op: 'forceStop', peerDeviceId: 'phone', lockScreen: true,
    }, 'relay')).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.embedded.controller.state).toMatchObject({ peer: 'phone' });
    expect(daemon.controller.hasLease(daemonLease.lease)).toBe(true);
  });

  it('keeps both sessions intact when daemon and embedded lock capability are unavailable', async () => {
    const h = createStandbyHarness({ platform: 'darwin' });
    const daemonLease = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
    h.setDaemonActive({ lease: daemonLease.lease, peer: 'viewer-a' });
    await h.embedded.controller.request('viewer-embed', {
      op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' },
    });
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    h.requestDesktop.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));

    await expect(h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay'))
      .rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    expect(h.embedded.controller.state).toMatchObject({ peer: 'viewer-embed' });
    expect(h.service.currentRemoteDesktop).toMatchObject({ peer: 'viewer-a' });
    expect(h.requestEmbedded.mock.calls.map(([, request]) => request)).toEqual([
      { op: 'forceStop', lockScreen: true },
    ]);
  });

  it('does not cancel a pending daemon start when both lock fallbacks fail', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const entered = h.holdNextDaemonStart();
    const starting = h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay');
    await entered;
    h.embedded.lockScreen.mockRejectedValue(new Error('DESKTOP_LOCK_UNAVAILABLE'));
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const payload = req as { op?: string; lockScreen?: boolean };
      if (payload.op === 'forceStop' && payload.lockScreen === true) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      return { ok: true };
    });

    await expect(
      h.route('admin', { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
    h.releaseDaemonStart();
    await expect(starting).resolves.toMatchObject({ lease: 'daemon-lease-1' });
  });

  it('cancels only starts present when forceStop begins and preserves a replacement start', async () => {
      const h = createStandbyHarness({ platform: 'linux' });
      const firstEntered = h.holdNextDaemonStart();
      const firstStart = h.route('old-peer', { op: 'start', displayId: '1' }, 'relay');
      await firstEntered;

      let releaseLock!: () => void;
      h.embedded.lockScreen.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      });
      const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
      await vi.waitFor(() => expect(releaseLock).toBeDefined());

      h.releaseDaemonStart();
      await expect(firstStart).resolves.toMatchObject({ lease: 'daemon-lease-1' });
      const secondEntered = h.holdNextDaemonStart();
      const replacementStart = h.route('new-peer', { op: 'start', displayId: '1' }, 'relay');
      await secondEntered;

      releaseLock();
      await expect(forceStop).resolves.toMatchObject({ locked: true });
      h.releaseDaemonStart();
      await expect(replacementStart).resolves.toMatchObject({ lease: 'daemon-lease-2' });
    });

  it('still sends a target-filtered lock forceStop when the daemon bridge cache is stale', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const lease = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
    h.setDaemonActive(null);
    h.setDaemonLiveStatus({ lease: lease.lease, peer: 'viewer-a' });
    h.advanceClock(3_000);
    const ops: unknown[] = [];
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      ops.push(req);
      if ((req as { op?: string }).op === 'forceStop') {
        h.setDaemonLiveStatus(null);
        return { stopped: 1, locked: true };
      }
      return { ok: true };
    });

    await expect(
      h.route('admin', { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true }, 'relay'),
    ).resolves.toEqual({ stopped: 1, locked: true });
    expect(ops).toEqual([{ op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true }]);
    await expect(
      h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
    ).rejects.toThrow('DESKTOP_STOPPED');
  });

  it.each([true, false])(
    'uses the live daemon peer when the bridge cache points at another peer (lock=%s)',
    async (lockScreen) => {
      const h = createStandbyHarness({ platform: 'linux' });
      const leaseA = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
      h.setDaemonActive({ lease: leaseA.lease, peer: 'viewer-a' });
      h.setDaemonLiveStatus({ lease: 'daemon-b', peer: 'viewer-b' });
      const ops: unknown[] = [];
      h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
        ops.push(req);
        const payload = req as { op?: string; lockScreen?: boolean };
        if (payload.op === 'forceStop') {
          h.setDaemonActive(null);
          h.setDaemonLiveStatus(null);
          return payload.lockScreen ? { stopped: 1, locked: true } : { stopped: 1 };
        }
        if (payload.op === 'start') {
          return { lease: 'daemon-b-new', display: { id: '1', name: 'Display 1', width: 1920, height: 1080 }, controlling: false };
        }
        return { ok: true };
      });

      const request = { op: 'forceStop', peerDeviceId: 'viewer-b', ...(lockScreen ? { lockScreen: true } : {}) };
      await expect(h.route('admin', request, 'relay')).resolves.toMatchObject({ stopped: 1, ...(lockScreen ? { locked: true } : {}) });
      expect(ops).toContainEqual(request);
      await expect(
        h.route('viewer-b', { op: 'start', displayId: '1', resume: true }, 'relay'),
      ).rejects.toThrow('DESKTOP_STOPPED');
      await expect(
        h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
      ).resolves.toMatchObject({ lease: 'daemon-b-new' });
    },
  );

  it.each([true, false])(
    'keeps a target forceStop eligible when the initial daemon status query fails (lock=%s)',
    async (lockScreen) => {
      const h = createStandbyHarness({ platform: 'linux' });
      const daemon = createEmbeddedHarness({ platform: 'linux' });
      const leaseB = await daemon.controller.request('viewer-b', {
        op: 'start', displayId: '1', control: true,
      }) as { lease: string };
      h.setDaemonActive({ lease: 'stale-a', peer: 'viewer-a' });
      h.setDaemonLiveStatus({ lease: leaseB.lease, peer: 'viewer-b' });
      h.fetchStatus.mockRejectedValue(new Error('503'));
      h.requestDesktop.mockImplementation((requestPeer, request) =>
        daemon.controller.request(requestPeer, request));

      const request = {
        op: 'forceStop', peerDeviceId: 'viewer-b', ...(lockScreen ? { lockScreen: true } : {}),
      };
      await expect(h.route('admin', request, 'relay')).resolves.toMatchObject({
        stopped: 1,
        ...(lockScreen ? { locked: true } : {}),
      });
      await expect(daemon.controller.request('viewer-b', {
        op: 'heartbeat', lease: leaseB.lease,
      })).rejects.toThrow('DESKTOP_STOPPED');
    },
  );

  it('stops the exact daemon lease when the second status query fails', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const daemon = createEmbeddedHarness({ platform: 'linux' });
    const leaseB = await daemon.controller.request('viewer-b', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    h.setDaemonActive({ lease: 'stale-a', peer: 'viewer-a' });
    h.setDaemonLiveStatus({ lease: leaseB.lease, peer: 'viewer-b' });
    h.fetchStatus
      .mockResolvedValueOnce({ activeRemoteDesktop: { lease: leaseB.lease, peer: 'viewer-b' } })
      .mockRejectedValueOnce(new Error('503'));
    const ops: unknown[] = [];
    h.requestDesktop.mockImplementation(async (requestPeer, request) => {
      ops.push(request);
      return daemon.controller.request(requestPeer, request);
    });

    await expect(h.route('admin', {
      op: 'forceStop', peerDeviceId: 'viewer-b',
    }, 'relay')).resolves.toEqual({ stopped: 1 });
    expect(ops).toContainEqual({ op: 'stop', lease: leaseB.lease });
    expect(ops).not.toContainEqual({ op: 'stop', lease: 'stale-a' });
    await expect(h.route('viewer-b', {
      op: 'heartbeat', lease: leaseB.lease,
    })).rejects.toThrow('DESKTOP_STOPPED');
    const replacement = await daemon.controller.request('viewer-b', {
      op: 'start', displayId: '1', control: true,
    }) as { lease: string };
    await expect(daemon.controller.request('viewer-b', {
      op: 'heartbeat', lease: replacement.lease,
    })).resolves.toMatchObject({ controlling: true });
  });

  it('stops the known daemon lease when status stays unavailable after an embedded stop', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    h.setStandbyConnected(false);
    await h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay');
    h.setStandbyConnected(true);
    h.setDaemonActive({ lease: 'B1', peer: 'viewer-b' });
    h.fetchStatus.mockRejectedValue(new Error('503'));
    const ops: unknown[] = [];
    h.requestDesktop.mockImplementation(async (_peer: string, request: unknown) => {
      ops.push(request);
      return { ok: true };
    });
    h.requestEmbedded.mockImplementation(async (requestPeer, request, source) => {
      if ((request as { op?: string }).op === 'forceStop') {
        h.setDaemonActive({ lease: 'B2', peer: 'viewer-b' });
      }
      return h.embedded.controller.request(requestPeer, request, source);
    });

    await expect(h.route('admin', {
      op: 'forceStop', peerDeviceId: 'viewer-b',
    }, 'relay')).resolves.toEqual({ stopped: 2 });
    expect(ops).toContainEqual({ op: 'stop', lease: 'B1' });
    expect(ops).not.toContainEqual({ op: 'stop', lease: 'B2' });
  });

  it('uses embedded lock and exact cleanup when daemon status stays unavailable', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const started = await h.route('viewer-b', { op: 'start', displayId: '1' }, 'relay') as {
      lease: string;
    };
    h.setDaemonActive({ lease: 'B2', peer: 'viewer-b' });
    let fetchCalls = 0;
    h.fetchStatus.mockImplementation(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return { activeRemoteDesktop: { lease: started.lease, peer: 'viewer-b' } };
      }
      throw new Error('503');
    });
    const ops: unknown[] = [];
    h.requestDesktop.mockImplementation(async (_peer: string, request: unknown) => {
      ops.push(request);
      if ((request as { op?: string }).op === 'lockScreen' ||
        ((request as { op?: string; lockScreen?: boolean }).op === 'forceStop' &&
          (request as { lockScreen?: boolean }).lockScreen === true)) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      return { ok: true };
    });

    await expect(h.route('admin', {
      op: 'forceStop', peerDeviceId: 'viewer-b', lockScreen: true,
    }, 'relay')).resolves.toEqual({ stopped: 1, locked: true });
    expect(ops).toContainEqual({ op: 'stop', lease: started.lease });
    expect(ops).not.toContainEqual({ op: 'stop', lease: 'B2' });
  });

  it.each([true, false])(
    'uses the live daemon peer for old daemon takeover when the bridge cache is stale (lock=%s)',
    async (lockScreen) => {
      const h = createStandbyHarness({ platform: 'linux' });
      const leaseA = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as { lease: string };
      h.setDaemonActive({ lease: leaseA.lease, peer: 'viewer-a' });
      h.setDaemonLiveStatus({ lease: 'daemon-b', peer: 'viewer-b' });
      const ops: unknown[] = [];
      h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
        ops.push(req);
        const payload = req as { op?: string; lockScreen?: boolean; lease?: string };
        if (payload.op === 'forceStop') throw new Error('INVALID_REQUEST');
        if (payload.op === 'stop') {
          h.setDaemonActive(null);
          h.setDaemonLiveStatus(null);
          return { ok: true };
        }
        if (payload.op === 'start') {
          return { lease: 'daemon-a-new', display: { id: '1', name: 'Display 1', width: 1920, height: 1080 }, controlling: false };
        }
        return { ok: true };
      });

      const request = { op: 'forceStop', peerDeviceId: 'viewer-b', ...(lockScreen ? { lockScreen: true } : {}) };
      await expect(h.route('admin', request, 'relay')).resolves.toMatchObject({ stopped: 1, ...(lockScreen ? { locked: true } : {}) });
      expect(ops).toContainEqual(request);
      expect(ops).toContainEqual({ op: 'stop', lease: 'daemon-b' });
      expect(ops).not.toContainEqual({ op: 'stop', lease: leaseA.lease });
      await expect(
        h.route('viewer-b', { op: 'start', displayId: '1', resume: true }, 'relay'),
      ).rejects.toThrow('DESKTOP_STOPPED');
      await expect(
        h.route('viewer-a', { op: 'start', displayId: '1', resume: true }, 'relay'),
      ).resolves.toMatchObject({ lease: 'daemon-a-new' });
    },
  );

  it('filters a post-force daemon lease before the old-daemon lock fallback re-queries status', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    h.setDaemonActive({ lease: 'old-lease', peer: 'old-peer' });
    h.setDaemonLiveStatus({ lease: 'old-lease', peer: 'old-peer' });
    const baseRequestDesktop = h.requestDesktop.getMockImplementation()!;
    let releaseLockProbe!: () => void;
    const lockProbeEntered = new Promise<void>((resolve) => {
      h.requestDesktop.mockImplementation(async (requestPeer, value) => {
        const body = value as { op?: string; lockScreen?: boolean };
        if (body.op === 'forceStop' && body.lockScreen === true) {
          resolve();
          await new Promise<void>((release) => { releaseLockProbe = release; });
          throw new Error('INVALID_REQUEST');
        }
        return baseRequestDesktop(requestPeer, value);
      });
    });

    const forceStop = h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay');
    await lockProbeEntered;
    h.setDaemonActive(null);
    h.setDaemonLiveStatus(null);
    const replacement = await h.route('new-peer', { op: 'start', displayId: '1', control: true }, 'relay') as {
      lease: string;
    };
    releaseLockProbe();

    await expect(forceStop).resolves.toEqual({ stopped: 1, locked: true });
    expect(h.requestDesktop.mock.calls.map(([, value]) => value)).toContainEqual({
      op: 'stop', lease: 'old-lease',
    });
    expect(h.requestDesktop.mock.calls.map(([, value]) => value)).not.toContainEqual({
      op: 'stop', lease: replacement.lease,
    });
    await expect(h.route('new-peer', { op: 'heartbeat', lease: replacement.lease }, 'relay'))
      .resolves.toMatchObject({ ok: true });
  });

  it('keeps the daemon session when its lock capability is unavailable', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const lease = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as {
      lease: string;
    };
    h.setDaemonActive({ lease: lease.lease, peer: 'viewer-a' });
    const ops: Array<{ op?: string; lockScreen?: boolean }> = [];
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const payload = req as { op?: string; lockScreen?: boolean };
      ops.push(payload);
      if (payload.op === 'forceStop' && payload.lockScreen === true) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      if (payload.op === 'forceStop') {
        h.setDaemonActive(null);
        return { stopped: 1 };
      }
      return { ok: true };
    });

    await expect(
      h.route('admin', { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true }, 'relay'),
    ).resolves.toEqual({ stopped: 1, locked: true });
    expect(ops).toEqual([
      { op: 'forceStop', peerDeviceId: 'viewer-a', lockScreen: true },
      { op: 'forceStop', peerDeviceId: 'viewer-a' },
    ]);
    expect(h.service.currentRemoteDesktop).toBeNull();
  });

  it('downgrades an old daemon after lock probing without treating it as lock unavailable', async () => {
    const h = createStandbyHarness({ platform: 'linux' });
    const lease = (await h.route('viewer-a', { op: 'start', displayId: '1' }, 'relay')) as {
      lease: string;
    };
    h.setDaemonActive({ lease: lease.lease, peer: 'viewer-a' });
    h.requestDesktop.mockClear();
    h.requestDesktop.mockImplementation(async (_peer: string, req: unknown) => {
      const op = (req as { op?: string }).op;
      if (op === 'lockScreen' || op === 'forceStop') throw new Error('INVALID_REQUEST');
      return { ok: true };
    });

    await expect(h.route('admin', { op: 'forceStop', lockScreen: true }, 'relay')).resolves.toEqual({
      stopped: 1,
      locked: true,
    });
    expect(h.requestDesktop.mock.calls.map(([, request]) => request)).toEqual([
      { op: 'forceStop', lockScreen: true },
      { op: 'stop', lease: lease.lease },
    ]);
  });

  it('tracks all consecutive multiDisplay daemon leases in pendingDaemonSession before bridge updates for takeover and partial stop', async () => {
    const h1 = createStandbyHarness({ platform: 'win32' });
    const first = (await h1.route(
      'viewer-a',
      { op: 'start', displayId: '1', multiDisplay: true },
      'relay',
    )) as { lease: string };
    const second = (await h1.route(
      'viewer-a',
      { op: 'start', displayId: '2', multiDisplay: true },
      'relay',
    )) as { lease: string };
    expect(h1.service.currentRemoteDesktop).toBeNull();

    h1.requestDesktop.mockClear();
    await h1.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    const stoppedOnTakeover = h1.requestDesktop.mock.calls
      .filter(([, req]) => (req as { op?: string }).op === 'stop')
      .map(([, req]) => (req as { lease: string }).lease);
    expect(stoppedOnTakeover).toEqual(expect.arrayContaining([first.lease, second.lease]));

    const h2 = createStandbyHarness({ platform: 'win32' });
    const leaseA = (await h2.route(
      'viewer-a',
      { op: 'start', displayId: '1', multiDisplay: true },
      'relay',
    )) as { lease: string };
    const leaseB = (await h2.route(
      'viewer-a',
      { op: 'start', displayId: '2', multiDisplay: true },
      'relay',
    )) as { lease: string };
    expect(h2.service.currentRemoteDesktop).toBeNull();

    await h2.route('viewer-a', { op: 'stop', lease: leaseB.lease }, 'relay');
    await expect(
      h2.route(
        'viewer-b',
        { op: 'start', displayId: 'live-screen', screen: { plugin: 'sim', id: 'UDID-1' } },
        'relay',
      ),
    ).rejects.toThrow('DESKTOP_BUSY');
    expect(h2.embedded.controller.state).toBeNull();

    h2.requestDesktop.mockClear();
    await h2.route(
      'viewer-b',
      { op: 'start', displayId: 'live-screen', takeover: true, screen: { plugin: 'sim', id: 'UDID-1' } },
      'relay',
    );
    const stoppedAfterPartial = h2.requestDesktop.mock.calls
      .filter(([, req]) => (req as { op?: string }).op === 'stop')
      .map(([, req]) => (req as { lease: string }).lease);
    expect(stoppedAfterPartial).toEqual([leaseA.lease]);
  });
});
