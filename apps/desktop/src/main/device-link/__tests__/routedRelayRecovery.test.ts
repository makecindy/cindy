import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  COMPANION_LIVE_CHANNEL,
  COMPANION_LIVE_VERSION,
  RoutedDeviceLinkClient,
  createDirectRuntimeBridge,
  createDirectRuntimeHost,
  PROTOCOL_VERSION,
  type DeviceLinkClientOptions,
  type DirectRuntime,
  type DirectRuntimeEvents,
  type InvokePayload,
  type InvokeResultPayload,
} from '@cindy/device-link';
import { AgentNetSessionLinks, routeSessionPeers, type PeerLinks } from '@cindy/agent-net';
import { createRelayFixture } from '../../../../../../scripts/device-link/relayFixture';
import { resolveControllerPresence } from '../controllerPresenceDirectory';
import { desktopCompanionReceiver } from '../../maker-ipc/companionLiveDeviceCore';
import { createCompanionLiveReadCore } from '../../maker-ipc/companionLiveReadCore';
import * as dispatchA from '../dispatch.desktop';
import * as registryA from '../invoke-registry';
import * as currentA from '../../localDb/client/current.js';

const settings = vi.hoisted(() => ({
  value: {
    remoteControlEnabled: true,
    revokedControllers: [] as string[],
    remoteControlRevocationVersion: 0,
  },
}));
const ownerScopeKey = vi.hoisted(() => ({ value: undefined as string | undefined }));
const projectOwner = vi.hoisted(() => ({ current: undefined as { dataOwnerId: string; ownerGeneration: number } | undefined }));
const log = vi.hoisted(() => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
}));
vi.mock('../../logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../logger')>(),
  createLogger: () => log,
}));
vi.mock('../../appSessionState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState')>();
  return {
    ...actual,
    activeOwnerScopeKey: () => ownerScopeKey.value ?? actual.activeOwnerScopeKey(),
    getActiveDataOwnerPushStamp: () => projectOwner.current ?? actual.getActiveDataOwnerPushStamp(),
  };
});
vi.mock('../settings-store.desktop', () => ({
  readDeviceLinkSettings: () => settings.value,
}));
vi.mock('../../remote-desktop', () => ({
  cancelPendingRemoteDesktopStart: vi.fn(),
  remoteDesktop: { stop: vi.fn(), signalingLost: vi.fn() },
  requestRemoteDesktop: vi.fn(),
}));
vi.mock('../sharedTaskDispatch.js', async (original) => ({
  ...await original<typeof import('../sharedTaskDispatch.js')>(),
  refreshSharedTaskPeer: vi.fn(),
  captureSharedTaskPeer: vi.fn(),
}));

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const openPayload = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };

class MemoryDirectRuntime {
  private readonly sessions = new Map<string, Array<{ events: DirectRuntimeEvents; closed: boolean }>>();
  createRuntime(): DirectRuntime {
    const native: DirectRuntime = {
      create: (id, events) => {
        const row = { events, closed: false };
        const pair = this.sessions.get(id) ?? [];
        this.sessions.set(id, pair);
        pair.push(row);
        return {
          offer: async () => id,
          accept: async () => id,
          answer: async () => { queueMicrotask(() => pair.forEach(p => { if (!p.closed) p.events.open(); })); },
          send: (text) => {
            if (row.closed) throw new Error('closed');
            const other = pair.find(p => p !== row);
            if (other && !other.closed) setTimeout(() => other.events.message(text), 0);
          },
          bufferedAmount: 0,
          close: () => pair.forEach(p => { if (!p.closed) { p.closed = true; p.events.closed(); } }),
        };
      },
    };
    const bridge = createDirectRuntimeBridge();
    const host = createDirectRuntimeHost(native, event => bridge.receive(event));
    const detach = bridge.attach(command => { void host.command(command); });
    return { ...bridge.runtime, suspend: () => { detach(); host.dispose(); } };
  }
}

function clientOptions(url: string, id: string, extra: Partial<DeviceLinkClientOptions> = {}): DeviceLinkClientOptions {
  return {
    getWsUrl: () => url,
    getToken: async () => 'fixture-' + id,
    getHello: () => ({
      deviceName: id,
      platform: 'darwin',
      appVersion: '1',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }),
    timing: { reconnectBaseMs: 400, reconnectMaxMs: 500, pingIntervalMs: 60_000, pongMissLimit: 4 },
    logger: quiet,
    ...extra,
  };
}

type Dispatch = typeof import('../dispatch.desktop');
type Registry = typeof import('../invoke-registry');
type Current = typeof import('../../localDb/client/current.js');
type CompanionModules = {
  receiver: typeof desktopCompanionReceiver;
  core: typeof createCompanionLiveReadCore;
};

interface Desktop {
  id: string;
  routed: RoutedDeviceLinkClient;
  client: PeerLinks;
  dispatch: Dispatch;
  presenceOnline: Map<string, boolean>;
  presenceAvailable: Map<string, boolean>;
  cleanup: () => void;
}

function createDesktop(
  id: string,
  primaryUrl: string,
  compatUrl: string,
  direct: MemoryDirectRuntime | null,
  dispatch: Dispatch,
  registry: Registry,
  current: Current,
  companion: CompanionModules,
): Desktop {
  const routed = new RoutedDeviceLinkClient(clientOptions(primaryUrl, id), undefined, {
    active: () => true,
    useForPeer: () => true,
    options: clientOptions(compatUrl, id, {
      ...(direct ? { directRuntime: direct.createRuntime() } : {}),
      retainDirectPathsOnRelayLoss: true,
    }),
  });
  const links = new AgentNetSessionLinks({
    session: () => null,
    connectionEpoch: (deviceId) => routed.connectionFor(deviceId).getConnectionEpoch(),
    selfDeviceId: () => id,
    log: quiet,
  });
  const client = routeSessionPeers(routed, links, quiet, {
    legacyForHandoff: () => routed.legacyConnection(),
  });
  const db = {} as Parameters<Current['setCurrentDbClient']>[0];
  current.setCurrentDbClient(db, 'routed-relay-recovery-owner');
  const localView = vi.fn(async (guard: () => void) => {
    guard();
    return {
      companions: [{
        id: `${id}-companion`,
        name: `${id} companion`,
        description: '',
        status: 'idle' as const,
        home: { isSelf: true, online: true, deviceName: null },
        interactions: [],
        lastReplyAt: null,
        activity: { phase: 'idle', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
      }],
      sessions: {},
      conversations: {},
    };
  });
  registry.__testing.register(COMPANION_LIVE_CHANNEL, companion.receiver(companion.core({
    localView,
    async localHistory() { throw new Error('Unexpected history'); },
    async localReply() { throw new Error('Unexpected reply'); },
    invalid() { throw new Error('Unexpected request'); },
  }))!);
  const unwire = dispatch.wireInboundDispatch(client);
  const presenceOnline = new Map<string, boolean>();
  const presenceAvailable = new Map<string, boolean>();
  const handlePresence = (snap: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => {
    const wasAvailable = presenceAvailable.get(snap.deviceId);
    const { online, available } = resolveControllerPresence(
      snap, client.hasOfflineDirectPath(snap.deviceId), wasAvailable,
    );
    presenceAvailable.set(snap.deviceId, available);
    presenceOnline.set(snap.deviceId, online);
    if (!online) dispatch.handleControllerOffline(snap.deviceId);
  };
  client.onPresenceChanged(handlePresence);
  client.onStatusChange((status) => {
    if (status === 'online') return;
    dispatch.deactivateAllControllers('relay-disconnected', 'all',
      peer => client.connectionFor(peer) !== client || client.hasOfflineDirectPath(peer));
    for (const peer of presenceOnline.keys()) {
      if (!client.hasOfflineDirectPath(peer)) presenceOnline.delete(peer);
    }
    for (const peer of presenceAvailable.keys()) {
      if (!client.hasOfflineDirectPath(peer)) presenceAvailable.delete(peer);
    }
  });
  client.onPeerRouteStateChanged((change) => {
    if (change.state !== 'offline') return;
    const connection = client.connectionFor(change.deviceId);
    if (change.connectionEpoch !== connection.getConnectionEpoch()
      || change.linkGeneration < connection.getPeerLinkGeneration(change.deviceId)) return;
    presenceOnline.set(change.deviceId, false);
    presenceAvailable.set(change.deviceId, false);
    dispatch.handleControllerOffline(change.deviceId, change);
  });
  return {
    id, routed, client, dispatch, presenceOnline, presenceAvailable,
    cleanup: () => {
      unwire();
      dispatch.__testing.reset();
      registry.__testing.reset();
      current.clearCurrentDbClient(db);
    },
  };
}

const companionList = [{ version: COMPANION_LIVE_VERSION, kind: 'list' }];

async function readCompanions(reader: Desktop, target: string): Promise<InvokeResultPayload> {
  return reader.client.invoke(target, {
    channel: COMPANION_LIVE_CHANNEL,
    args: companionList,
  }, 2000) as Promise<InvokeResultPayload>;
}

it.each([1012, 1006])(
  'keeps bidirectional companion reads over a retained direct path and recovers a pure relay peer after relay %s',
  async code => {
    vi.useRealTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const primaryRelay = await createRelayFixture();
    const compatRelay = await createRelayFixture();
    const direct = new MemoryDirectRuntime();
    const freshDispatch = async () => {
      // reset-modules: 三台桌面端各自持有独立的 dispatch 与 invoke 注册表状态
      vi.resetModules();
      return {
        dispatch: await import('../dispatch.desktop.js') as Dispatch,
        registry: await import('../invoke-registry.js') as Registry,
        current: await import('../../localDb/client/current.js') as Current,
        companion: {
          receiver: (await import('../../maker-ipc/companionLiveDeviceCore.js')).desktopCompanionReceiver,
          core: (await import('../../maker-ipc/companionLiveReadCore.js')).createCompanionLiveReadCore,
        },
      };
    };
    const staticCompanion: CompanionModules = {
      receiver: desktopCompanionReceiver,
      core: createCompanionLiveReadCore,
    };
    const mac = createDesktop('mac', primaryRelay.url, compatRelay.url, direct,
      dispatchA, registryA, currentA, staticCompanion);
    const winModules = await freshDispatch();
    const win = createDesktop('win', primaryRelay.url, compatRelay.url, direct,
      winModules.dispatch, winModules.registry, winModules.current, winModules.companion);
    const relayOnlyModules = await freshDispatch();
    const relayOnly = createDesktop('relay-only', primaryRelay.url, compatRelay.url, null,
      relayOnlyModules.dispatch, relayOnlyModules.registry, relayOnlyModules.current, relayOnlyModules.companion);
    const desktops = [mac, win, relayOnly];
    try {
      for (const desktop of desktops) desktop.routed.start();
      await vi.waitFor(() => expect(desktops.every(desktop =>
        desktop.routed.getStatus() === 'online' && desktop.routed.legacyConnection()?.getStatus() === 'online')).toBe(true));

      await win.client.openLink('mac', openPayload);
      await mac.client.openLink('win', openPayload);
      await relayOnly.client.openLink('mac', openPayload);
      await mac.client.openLink('relay-only', openPayload);
      await relayOnly.client.openLink('win', openPayload);
      await win.client.openLink('relay-only', openPayload);
      await vi.waitFor(() => {
        expect(mac.routed.connectionFor('win').getPeerPath('win')).toBe('direct');
        expect(win.routed.connectionFor('mac').getPeerPath('mac')).toBe('direct');
      }, { timeout: 5000 });
      expect(mac.routed.connectionFor('win')).toBe(mac.routed.legacyConnection());
      expect(win.routed.connectionFor('mac')).toBe(win.routed.legacyConnection());
      expect(mac.routed.hasOfflineDirectPath('win')).toBe(false);
      await expect(readCompanions(win, 'mac')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'mac-companion' }] },
      });
      await expect(readCompanions(mac, 'win')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'win-companion' }] },
      });
      await expect(readCompanions(relayOnly, 'mac')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'mac-companion' }] },
      });
      await expect(readCompanions(mac, 'relay-only')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'relay-only-companion' }] },
      });
      const macInbound = mac.dispatch.__testing.captureInboundController('win');
      const winInbound = win.dispatch.__testing.captureInboundController('mac');
      const macToken = mac.routed.connectionFor('win').getInboundSessionToken('win');
      const winToken = win.routed.connectionFor('mac').getInboundSessionToken('mac');
      expect(macInbound()).toBe(true);
      expect(winInbound()).toBe(true);

      const disconnected = desktops.map(desktop => new Promise<void>(resolve => {
        const connection = desktop.routed.legacyConnection()!;
        const off = connection.onStatusChange((status) => {
          if (status === 'online') return;
          off();
          resolve();
        });
      }));
      for (const desktop of desktops) {
        if (code === 1012) compatRelay.disconnect(desktop.id, code, 'service restart');
        else compatRelay.disconnect(desktop.id);
      }
      await Promise.all(disconnected);
      expect(desktops.every(desktop => desktop.routed.legacyConnection()?.getStatus() !== 'online')).toBe(true);
      expect(mac.routed.hasOfflineDirectPath('win')).toBe(true);
      expect(mac.client.hasOfflineDirectPath('win')).toBe(true);
      expect(win.client.hasOfflineDirectPath('mac')).toBe(true);
      expect(macInbound()).toBe(true);
      expect(winInbound()).toBe(true);
      expect(mac.presenceOnline.get('win')).toBe(true);
      expect(win.presenceOnline.get('mac')).toBe(true);
      expect(mac.dispatch.__testing.captureInboundController('relay-only')()).toBe(false);
      expect(win.dispatch.__testing.captureInboundController('relay-only')()).toBe(false);

      await vi.waitFor(() => expect(desktops.every(desktop =>
        desktop.routed.legacyConnection()?.getStatus() === 'online')).toBe(true), { timeout: 8000 });
      await vi.waitFor(() => {
        expect(mac.presenceOnline.get('win')).toBe(true);
        expect(win.presenceOnline.get('mac')).toBe(true);
        expect(mac.presenceOnline.get('relay-only')).toBe(true);
        expect(win.presenceOnline.get('relay-only')).toBe(true);
      }, { timeout: 5000 });
      expect(mac.routed.connectionFor('win').getPeerPath('win')).toBe('direct');
      expect(win.routed.connectionFor('mac').getPeerPath('mac')).toBe('direct');
      expect(mac.dispatch.__testing.captureInboundController('win')()).toBe(true);
      expect(win.dispatch.__testing.captureInboundController('mac')()).toBe(true);
      expect(mac.dispatch.__testing.getActiveControllers().map(controller => controller.deviceId)).toContain('win');
      expect(win.dispatch.__testing.getActiveControllers().map(controller => controller.deviceId)).toContain('mac');
      expect(mac.routed.connectionFor('win').getInboundSessionToken('win')).toBe(macToken);
      expect(win.routed.connectionFor('mac').getInboundSessionToken('mac')).toBe(winToken);

      const relayFramesBefore = compatRelay.frames.length;
      await expect(readCompanions(win, 'mac')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'mac-companion' }] },
      });
      await expect(readCompanions(mac, 'win')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'win-companion' }] },
      });
      expect(compatRelay.frames.slice(relayFramesBefore).filter(frame =>
        frame.kind === 'invoke' && (frame.payload as InvokePayload | undefined)?.channel === COMPANION_LIVE_CHANNEL)).toEqual([]);

      await relayOnly.client.openLink('mac', openPayload);
      await mac.client.openLink('relay-only', openPayload);
      await relayOnly.client.openLink('win', openPayload);
      await win.client.openLink('relay-only', openPayload);
      await expect(readCompanions(relayOnly, 'mac')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'mac-companion' }] },
      });
      await expect(readCompanions(mac, 'relay-only')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'relay-only-companion' }] },
      });
      await expect(readCompanions(relayOnly, 'win')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'win-companion' }] },
      });
      await expect(readCompanions(win, 'relay-only')).resolves.toMatchObject({
        ok: true, result: { companions: [{ id: 'relay-only-companion' }] },
      });
    } finally {
      for (const desktop of desktops) {
        desktop.routed.stop();
        desktop.cleanup();
      }
      await Promise.all([compatRelay.close(), primaryRelay.close()]);
      random.mockRestore();
      vi.useRealTimers();
    }
  },
  30000,
);
