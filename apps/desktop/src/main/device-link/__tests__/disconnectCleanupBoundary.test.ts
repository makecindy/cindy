import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, type Envelope, type PresenceSnapshot } from '@cindy/device-link';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';

const world = vi.hoisted(() => ({
  authenticated: true,
  owner: 'owner-a:1',
  daemonLive: true,
  bridgeRef: {
    currentConnectionEpoch: 1,
    supportsOutboundPreSendCheck: false,
    currentInboundLinks: [] as unknown[],
    currentPresenceSnapshots: [] as unknown[],
    getInboundLinkGeneration: () => 0,
  },
  broadcasts: [] as Array<{ channel: string; payload: unknown }>,
  quitHandlers: [] as Array<() => void>,
  stopFilePeers: vi.fn(),
  onTransportDisconnected: vi.fn(),
  openOutboundViaDaemon: vi.fn(),
  subscriptions: new Map<string, string[]>(),
  authListeners: new Set<(state: { isAuthenticated: boolean }) => void>(),
  routed: {
    status: 'online' as 'online' | 'connecting' | 'stopped',
    legacyStatus: 'online' as 'online' | 'connecting' | 'stopped',
    legacyPeers: new Set<string>(),
    statusListeners: new Set<(status: string) => void>(),
    scopedStatusListeners: new Set<(conn: unknown, status: string) => void>(),
    frameListeners: new Set<(env: Envelope) => void>(),
    presenceListeners: new Set<(snap: PresenceSnapshot) => void>(),
    openLink: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    primaryRef: null as unknown,
    legacyRef: null as unknown,
  },
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/cindy-disconnect-cleanup-test/app',
    getPath: () => '/tmp/cindy-disconnect-cleanup-test',
    getVersion: () => '1.0.0-test',
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  net: { fetch: vi.fn() },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  session: { defaultSession: { resolveProxy: vi.fn(async () => 'DIRECT') } },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() }),
}));

vi.mock('../../lifecycle', () => ({
  onQuit: (_name: string, fn: () => void, kind?: string) => {
    if (kind !== 'async') world.quitHandlers.push(fn);
  },
}));

vi.mock('../../authManager', () => ({
  getAuthState: () => ({ isAuthenticated: world.authenticated }),
  getAccessToken: () => 'test-token',
  getActiveAuthRealm: () => 'official',
  getCurrentUserId: () => 'user-1',
  getDeviceId: () => 'self-device',
  onAuthStateChange: (cb: (state: { isAuthenticated: boolean }) => void) => {
    world.authListeners.add(cb);
    return () => { world.authListeners.delete(cb); };
  },
  onAccessTokenRefreshed: () => () => {},
  refresh: vi.fn(async () => true),
}));

vi.mock('../../appSessionState.js', async (original) => ({
  ...(await original<typeof import('../../appSessionState.js')>()),
  activeOwnerScopeKey: () => world.owner,
  getActiveAppSession: () => ({ dataOwnerId: world.owner }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionStable: () => () => {},
}));

vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://fixture.invalid',
}));

vi.mock('../../host-client-mode.js', () => ({
  isHostClientMode: () => false,
}));

vi.mock('../filePeer', () => ({
  tryPeerInvoke: vi.fn(),
  stopFilePeers: world.stopFilePeers,
  stopFilePeerStreams: vi.fn(),
  setFilePeerStreamTransport: vi.fn(),
}));

vi.mock('../windowBroadcast.js', () => ({
  broadcast: (channel: string, payload: unknown) => {
    world.broadcasts.push({ channel, payload });
  },
}));

vi.mock('../remotePluginCallService.js', async (original) => {
  const actual = await original<typeof import('../remotePluginCallService.js')>();
  return {
    ...actual,
    createRemotePluginCallService: (deps: Parameters<typeof actual.createRemotePluginCallService>[0]) => {
      const svc = actual.createRemotePluginCallService(deps);
      return {
        ...svc,
        onTransportDisconnected: () => {
          world.onTransportDisconnected();
          svc.onTransportDisconnected();
        },
      };
    },
  };
});

vi.mock('../subscriptionRefcount', () => ({
  snapshotSubscriptions: (deviceId?: string) => {
    if (deviceId) {
      const topics = world.subscriptions.get(deviceId);
      return topics?.length ? [{ deviceId, topics }] : [];
    }
    return [...world.subscriptions.entries()]
      .filter(([, topics]) => topics.length > 0)
      .map(([id, topics]) => ({ deviceId: id, topics }));
  },
  resetAll: () => { world.subscriptions.clear(); },
  addSubscriptionRef: vi.fn(),
  removeSubscriptionRef: vi.fn(),
  releaseSenderSubscriptionRefs: vi.fn(),
}));

vi.mock('../settings-store.desktop', () => ({
  activateRemoteControlAccount: vi.fn(async () => {}),
  forgetLastKnownDeviceName: vi.fn(),
  normalizeCachedDeviceName: (v: string) => v,
  onDeviceLinkSettingChanged: () => () => {},
  readDeviceLinkSettings: () => ({
    remoteControlEnabled: true,
    remoteDesktopEnabled: false,
    remotePowerControlEnabled: false,
    remoteTerminalEnabled: false,
    disabledControlDeviceIds: [],
    revokedControllers: [],
    lastKnownDeviceNames: {},
    keepAwake: false,
    keepAwakeOnBattery: false,
  }),
  readLastKnownDeviceNames: () => ({}),
  rememberLastKnownDeviceName: vi.fn(),
  updateDeviceLinkSetting: vi.fn(),
  writeDeviceLinkSetting: vi.fn(),
}));

vi.mock('../keepAwakePowerMonitor', () => ({
  getKeepAwakeState: () => ({ keepAwake: false, keepAwakeOnBattery: false, hasBattery: false }),
  watchKeepAwakePowerSource: () => () => {},
}));

vi.mock('../ownership', () => ({
  createSqliteExclusiveFileLock: () => ({
    tryAcquire: () => true,
    release: () => {},
    isHeld: () => true,
  }),
  DeviceLinkOwnershipArbiter: class {
    private owner = false;
    constructor(private readonly opts: { onAcquire(): void; onDemote(): void }) {}
    isOwner() { return this.owner; }
    isStandby() { return false; }
    start() {
      if (this.owner) return;
      this.owner = true;
      this.opts.onAcquire();
    }
    stop() {
      if (this.owner) {
        this.owner = false;
        this.opts.onDemote();
      }
      return Promise.resolve();
    }
    captureForRetirement() {
      return {
        pending: new Set(),
        holdsWriter: () => this.owner,
        retire: async () => {},
        assertReleased: () => {},
      };
    }
  },
}));

vi.mock('../../remote-daemon-bridge/index.desktop.js', () => ({
  isRemoteDesktopDelegatedToDaemon: () => world.daemonLive,
  getActiveRemoteDaemonBridge: () => (world.daemonLive ? world.bridgeRef : null),
  openOutboundLinkViaRemoteDaemon: world.openOutboundViaDaemon,
  invokeOutboundViaRemoteDaemon: vi.fn(async () => ({ ok: true, result: null })),
  closeOutboundLinkViaRemoteDaemon: vi.fn(),
  sendPushViaRemoteDaemon: vi.fn(() => true),
  sendNotifyViaRemoteDaemon: vi.fn(() => true),
  syncSettingsToRemoteDaemon: vi.fn(),
  syncEdgeConfigToRemoteDaemon: vi.fn(),
  revokeRemoteDaemonEdge: vi.fn(async () => {}),
  notifyRemoteDaemonNetworkChanged: vi.fn(),
}));

vi.mock('@cindy/device-link', async (original) => {
  const actual = await original<typeof import('@cindy/device-link')>();
  class FakeRoutedDeviceLinkClient {
    private readonly legacyConn = {
      getStatus: () => world.routed.legacyStatus,
      getConnectionEpoch: () => 1,
      getSelfDeviceId: () => 'self-device',
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      hasOfflineDirectPath: () => false,
      openLink: world.routed.openLink,
      closeLink: vi.fn(),
      waitUntilOnline: vi.fn(async () => {}),
      getPeerLinkSnapshots: () => [],
      confirmRelayForPeerTimeout: () => false,
      onStatusChange: (cb: (s: string) => void) => {
        const wrapped = (conn: unknown, s: string) => { if (conn === this.legacyConn) cb(s); };
        world.routed.scopedStatusListeners.add(wrapped);
        return () => { world.routed.scopedStatusListeners.delete(wrapped); };
      },
    };
    constructor() {
      world.routed.primaryRef = this;
      world.routed.legacyRef = this.legacyConn;
    }
    getStatus() { return world.routed.status; }
    getConnectionEpoch() { return 1; }
    getSelfDeviceId() { return 'self-device'; }
    getConnectionIssue() { return null; }
    getRelayRttMs() { return null; }
    getPeerLinkSnapshots() { return []; }
    legacyConnection() { return this.legacyConn; }
    connectionFor(peer: string) {
      return world.routed.legacyPeers.has(peer) ? this.legacyConn : this;
    }
    crossAccountConnection() { return this; }
    hasOfflineDirectPath() { return false; }
    isLinkReady() { return false; }
    needsLinkRecovery() { return false; }
    isOutboundExplicitlyClosed() { return false; }
    hasPendingRequestsTo() { return false; }
    canCancelInvokeBeforeWrite() { return false; }
    confirmRelayForPeerTimeout() { return false; }
    scrubUnauthorizedPending() {}
    getReliableSendQueueDepth() { return 0; }
    hasReliableSendProgress() { return true; }
    canSendPush() { return false; }
    getPeerLinkGeneration() { return 0; }
    start() { world.routed.start(); }
    stop() { world.routed.stop(); }
    connectNow() {}
    connectAllNow() {}
    restartConnection() {}
    restartConnections() {}
    suspendConnectionsForSystemSleep() {}
    notifyNetworkChanged() {}
    sendPresence() {}
    sendPush() {}
    sendNotify() { return false; }
    closeLink() {}
    waitUntilOnline() { return Promise.resolve(); }
    openLink(...args: unknown[]) { return world.routed.openLink(...args); }
    invoke() { return Promise.resolve({ ok: true, result: null }); }
    setDuplicateIdentityCooldown() {}
    preferPrimaryScopedConnection() { return () => {}; }
    registerScopedConnection() { return () => {}; }
    onStatusChange(cb: (status: string) => void) {
      world.routed.statusListeners.add(cb);
      return () => { world.routed.statusListeners.delete(cb); };
    }
    onScopedConnectionStatus(cb: (conn: unknown, status: string) => void) {
      world.routed.scopedStatusListeners.add(cb);
      return () => { world.routed.scopedStatusListeners.delete(cb); };
    }
    onSeparateCrossAccountStatus() { return () => {}; }
    onSeparateCrossAccountIssue() { return () => {}; }
    onConnectionIssue() { return () => {}; }
    onLegacyConnectionIssue() { return () => {}; }
    onPresenceChanged(cb: (snap: PresenceSnapshot) => void) {
      world.routed.presenceListeners.add(cb);
      return () => { world.routed.presenceListeners.delete(cb); };
    }
    onFrame(cb: (env: Envelope) => void) {
      world.routed.frameListeners.add(cb);
      return () => { world.routed.frameListeners.delete(cb); };
    }
    onReplaced() { return () => {}; }
    onPeerPathChanged() { return () => {}; }
    onPeerRouteStateChanged() { return () => {}; }
    onPeerTransportReset() { return () => {}; }
    onTransportAttestationRejected() { return () => {}; }
    onReliableFrameBeforeLink() { return () => {}; }
    onPeerStreamAccepted() { return () => {}; }
    onInboundPeerReleased() { return () => {}; }
    onPeerSendProgress() { return () => {}; }
    onPeerAckAdvanced() { return () => {}; }
  }
  return {
    ...actual,
    RoutedDeviceLinkClient: FakeRoutedDeviceLinkClient,
  };
});

import {
  getDeviceLinkStatus,
  getPeerControlState,
  handleDaemonPeerPresence,
  handleDaemonRemoteLinkClose,
  initDeviceLinkService,
  isDeviceLinkPeerOnline,
  setDeviceLinkDelegatedToDaemon,
  updateRemoteDaemonEdgeState,
} from '../index.js';

const daemonEdge = (connected: boolean) => ({
  connected,
  transport: connected ? ('relay-ws' as const) : ('disconnected' as const),
  selfDeviceId: 'self-device',
  mode: 'delegated-relay' as const,
  issue: null,
});

const onlinePresence = (deviceId: string): PresenceSnapshot => ({
  deviceId,
  online: true,
  deviceName: 'Win-Target',
  platform: 'win32',
  appVersion: '1.0.0',
  remoteControlEnabled: true,
  remoteDesktopEnabled: true,
  busy: false,
  lastSeenAt: 1_700_000_000_000,
});

describe('device-link disconnect cleanup boundary', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    world.authenticated = true;
    world.owner = 'owner-a:1';
    world.daemonLive = true;
    world.bridgeRef.currentConnectionEpoch += 1;
    world.broadcasts.length = 0;
    world.quitHandlers.length = 0;
    world.stopFilePeers.mockReset();
    world.onTransportDisconnected.mockReset();
    world.openOutboundViaDaemon.mockReset();
    world.subscriptions.clear();
    world.authListeners.clear();
    world.routed.status = 'online';
    world.routed.legacyStatus = 'online';
    world.routed.legacyPeers.clear();
    world.routed.statusListeners.clear();
    world.routed.scopedStatusListeners.clear();
    world.routed.frameListeners.clear();
    world.routed.presenceListeners.clear();
    world.routed.openLink.mockReset();
    world.routed.stop.mockReset();
    world.routed.start.mockReset();
    initDeviceLinkService();
    await vi.advanceTimersByTimeAsync(300);
  });

  afterEach(() => {
    setDeviceLinkDelegatedToDaemon(false);
    updateRemoteDaemonEdgeState(null);
    for (const fn of world.quitHandlers.splice(0)) {
      fn();
    }
    vi.useRealTimers();
  });

  it('clears daemon peer presence, file peers, and active reopen loops when daemon upstream detaches', async () => {
    world.openOutboundViaDaemon.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'transient'));
    setDeviceLinkDelegatedToDaemon(true);
    await vi.advanceTimersByTimeAsync(0);
    updateRemoteDaemonEdgeState(daemonEdge(true));

    world.subscriptions.set('peer-win', ['session:s1']);
    handleDaemonPeerPresence(onlinePresence('peer-win'));
    expect(isDeviceLinkPeerOnline('peer-win')).toBe(true);
    expect(getPeerControlState('peer-win')).toMatchObject({
      online: true,
      available: true,
      remoteDesktopEnabled: true,
    });

    handleDaemonRemoteLinkClose({ srcDeviceId: 'peer-win', reason: 'transport-timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.openOutboundViaDaemon).toHaveBeenCalledTimes(1);

    world.stopFilePeers.mockClear();
    world.broadcasts.length = 0;
    updateRemoteDaemonEdgeState(null);

    expect(isDeviceLinkPeerOnline('peer-win')).toBe(false);
    expect(getPeerControlState('peer-win')).toEqual({
      online: undefined,
      available: undefined,
      disabled: false,
    });
    expect(world.stopFilePeers).toHaveBeenCalled();

    world.openOutboundViaDaemon.mockResolvedValue({ appVersion: '1.0.0', allowlistHash: '' });
    updateRemoteDaemonEdgeState(daemonEdge(true));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(
      world.broadcasts.filter((entry) => entry.channel === DEVICE_LINK_PUSH.PEER_LINK_REOPENED),
    ).toEqual([]);
  });

  it('disposes active reopen loops and stops file peers when daemon edge drops offline', async () => {
    world.openOutboundViaDaemon.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'transient'));
    setDeviceLinkDelegatedToDaemon(true);
    await vi.advanceTimersByTimeAsync(0);
    updateRemoteDaemonEdgeState(daemonEdge(true));

    world.subscriptions.set('peer-win', ['session:s1']);
    handleDaemonPeerPresence(onlinePresence('peer-win'));
    handleDaemonRemoteLinkClose({ srcDeviceId: 'peer-win', reason: 'transport-timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.openOutboundViaDaemon).toHaveBeenCalledTimes(1);

    world.stopFilePeers.mockClear();
    world.broadcasts.length = 0;
    updateRemoteDaemonEdgeState(daemonEdge(false));

    expect(world.stopFilePeers).toHaveBeenCalled();
    expect(isDeviceLinkPeerOnline('peer-win')).toBe(false);

    world.openOutboundViaDaemon.mockResolvedValue({ appVersion: '1.0.0', allowlistHash: '' });
    updateRemoteDaemonEdgeState(daemonEdge(true));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(
      world.broadcasts.filter((entry) => entry.channel === DEVICE_LINK_PUSH.PEER_LINK_REOPENED),
    ).toEqual([]);
  });

  it('cleans up daemon presence, plugin transport, file peers, reopen timers, and status broadcast when delegation ends', async () => {
    world.openOutboundViaDaemon.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'transient'));
    setDeviceLinkDelegatedToDaemon(true);
    await vi.advanceTimersByTimeAsync(0);
    updateRemoteDaemonEdgeState(daemonEdge(true));

    world.subscriptions.set('peer-win', ['session:s1']);
    handleDaemonPeerPresence(onlinePresence('peer-win'));
    handleDaemonRemoteLinkClose({ srcDeviceId: 'peer-win', reason: 'transport-timeout' });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.openOutboundViaDaemon).toHaveBeenCalledTimes(1);

    world.stopFilePeers.mockClear();
    world.onTransportDisconnected.mockClear();
    world.broadcasts.length = 0;
    world.routed.status = 'stopped';
    world.authenticated = false;
    world.daemonLive = false;

    setDeviceLinkDelegatedToDaemon(false);

    expect(isDeviceLinkPeerOnline('peer-win')).toBe(false);
    expect(getPeerControlState('peer-win')).toEqual({
      online: undefined,
      available: undefined,
      disabled: false,
    });
    expect(getDeviceLinkStatus()).toBe('stopped');
    expect(world.stopFilePeers).toHaveBeenCalled();
    expect(world.onTransportDisconnected).toHaveBeenCalledTimes(1);
    expect(world.broadcasts).toContainEqual({
      channel: DEVICE_LINK_PUSH.STATUS_CHANGED,
      payload: { status: 'stopped', directDataDeviceIds: [] },
    });

    world.daemonLive = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(world.openOutboundViaDaemon).toHaveBeenCalledTimes(1);
  });

  it('disposes transport-timeout reopen loops for same-account peers carried by a disconnected legacy connection', async () => {
    world.daemonLive = false;
    world.routed.openLink.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'transient'));
    await vi.advanceTimersByTimeAsync(0);

    world.routed.legacyPeers.add('legacy-win-peer');
    world.subscriptions.set('legacy-win-peer', ['session:s1']);

    for (const cb of world.routed.frameListeners) {
      cb({
        v: 1,
        kind: 'link-close',
        src: 'legacy-win-peer',
        payload: { reason: 'transport-timeout' },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(world.routed.openLink).toHaveBeenCalledTimes(1);

    world.routed.legacyStatus = 'connecting';
    for (const cb of world.routed.scopedStatusListeners) {
      cb(world.routed.legacyRef, 'connecting');
    }

    world.routed.legacyStatus = 'online';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(world.routed.openLink).toHaveBeenCalledTimes(1);
  });

  it('disposes active reopen loops during teardownActiveLink even if primary status does not emit a transition', async () => {
    world.daemonLive = false;
    world.routed.openLink.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'transient'));
    await vi.advanceTimersByTimeAsync(0);

    world.subscriptions.set('primary-win-peer', ['session:s1']);
    for (const cb of world.routed.frameListeners) {
      cb({
        v: 1,
        kind: 'link-close',
        src: 'primary-win-peer',
        payload: { reason: 'transport-timeout' },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(world.routed.openLink).toHaveBeenCalledTimes(1);

    world.authenticated = false;
    for (const cb of world.authListeners) {
      cb({ isAuthenticated: false });
    }
    await vi.advanceTimersByTimeAsync(0);

    world.authenticated = true;
    for (const cb of world.authListeners) {
      cb({ isAuthenticated: true });
    }
    await vi.advanceTimersByTimeAsync(300);
    world.subscriptions.set('primary-win-peer', ['session:s1']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(world.routed.openLink).toHaveBeenCalledTimes(1);
  });
});
