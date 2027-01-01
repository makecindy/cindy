import { stat } from 'node:fs/promises';

import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { listRecentWorkdirs } from '../../localDb/ipc/recentWorkdirsCore.js';
import type { CatalogModel, Provider } from '@cindy/model-providers';
import * as activeCatalog from '../../maker-host/active-catalog.js';
import * as pluginEngines from '../../maker-ipc/pluginEnginesIpc.js';
import * as byokCredentials from '../../model-access/byokCredentials.js';
import { setControllerPlatform } from '../controllerPlatform.js';
import { MOBILE_BOUND_BYOK_PICKER_CAPABILITY, providerShareHostPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { AgentNetSessionLinks, SessionPeer, agentNetSessionLane, routeSessionPeers, type SessionLane } from '@cindy/agent-net';
import { projectScheduleEvent, type NormalizedSchedulerEvent } from '@cindy/maker-shared/schedule-events';
import { LatestStatePushStage } from '../latestStatePushStage';
import { ScheduleEventPushStage } from '../scheduleEventPushStage';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  COMPANION_LIVE_CHANNEL,
  COMPANION_LIVE_VERSION,
  DeviceLinkClient,
  createDirectRuntimeBridge,
  createDirectRuntimeHost,
  SHARED_TASK_CAPABILITY,
  DeviceLinkError,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  PLUGIN_PREVIEW_OPEN_CAPABILITY,
  PLUGIN_PREVIEW_OPEN_CHANNEL,
  PLUGIN_PUBLISH_CONFIRM_CAPABILITY,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  MAKER_EVENT_BATCH_CHANNEL,
  SESSION_SYNC_CHANNEL,
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  DEVICE_SHARE_CHANNEL,
  DEVICE_SHARE_RELAY_CAPABILITY,
  deviceShareGuestPeer,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  MAX_TRANSPORT_PENDING_MESSAGES,
  PROTOCOL_VERSION,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_WORKER_PERMISSION_PREFERENCE,
  PEER_APP_UPDATE_CHANNEL,
  REMOTE_AGENT_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  resolveRemoteInvokeTimeoutMs,
  type Envelope,
  type DirectRuntime,
  type DirectRuntimeEvents,
} from '@cindy/device-link';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, stat: vi.fn(fs.stat) };
});

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/tmp/xdt-maker-test/app',
    getPath: () => '/tmp/xdt-maker-test',
    getVersion: () => '0.0.0-test',
  },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
const deviceLinkSettings = vi.hoisted(() => ({
  value: {
    remoteControlEnabled: true,
    revokedControllers: [] as string[],
    remoteControlRevocationVersion: 0,
  },
}));
const diagnosticLog = vi.hoisted(() => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
}));
const ownerScopeKey = vi.hoisted(() => ({ value: undefined as string | undefined }));
const projectOwner = vi.hoisted(() => ({ current: undefined as { dataOwnerId: string; ownerGeneration: number } | undefined }));
vi.mock('../../appSessionState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../appSessionState')>();
  return {
    ...actual,
    activeOwnerScopeKey: () => ownerScopeKey.value ?? actual.activeOwnerScopeKey(),
    getActiveDataOwnerPushStamp: () => projectOwner.current ?? actual.getActiveDataOwnerPushStamp(),
  };
});
vi.mock('../../logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../logger')>(),
  createLogger: () => diagnosticLog,
}));

vi.mock('../settings-store.desktop', () => ({
  readDeviceLinkSettings: () => deviceLinkSettings.value,
}));
vi.mock('../../remote-desktop', () => ({ cancelPendingRemoteDesktopStart: vi.fn(), remoteDesktop: { stop: vi.fn(), signalingLost: vi.fn() }, requestRemoteDesktop: vi.fn() }));
const sharedTask = vi.hoisted(() => ({ refresh: vi.fn(), capture: vi.fn() }));
vi.mock('../sharedTaskDispatch.js', async (original) => ({
  ...await original<typeof import('../sharedTaskDispatch.js')>(),
  refreshSharedTaskPeer: sharedTask.refresh,
  captureSharedTaskPeer: sharedTask.capture,
}));

import {
  __testing,
  attachDaemonInboundBridge,
  dispatchDaemonBusinessInvoke,
  noteDaemonEdgeOffline,
  noteDaemonInboundLinkAccepted,
  noteDaemonInboundLinkClosed,
  pushToTopicSubscribers,
  setDeviceShareDispatchHost,
  setRemoteDesktopDelegatedCheck,
  setRemoteAgentHandler,
  clearControllerDisplayNames,
  getControllerDisplayName,
  setControllerDisplayName,
  setControllerFallbackDisplayName,
  deactivateAllControllers,
  flushRemoteInvokeResultOutboxOnReconnect,
  handleControllerOffline,
  setControllersChangedListener,
  setPeerAppUpdateRemoteHandler,
  setRemoteInvokeBusyChangedListener,
  setOrdinaryPeerLinkAcceptedListener,
  setDispatchPresenceOfflineCheck,
  setSessionTextSnapshotReader,
  pushSessionActivityToController,
  wireInboundDispatch,
  hasRemoteInvokeWorkForPeer,
} from '../dispatch.desktop';
import { __testing as invokeRegistry } from '../invoke-registry';
import { getDeviceLinkInvokeContext } from '../invoke-context.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { desktopCompanionReceiver } from '../../maker-ipc/companionLiveDeviceCore.js';
import { createCompanionLiveReadCore } from '../../maker-ipc/companionLiveReadCore.js';
import { memberWriter } from '../memberWriteFence.js';
import { bumpDeviceAccessGeneration } from '../remoteControlAccess.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { setRemoteBotSessionLookup } from '../remoteBotSessionBoundary';
import { registerRemoteResourceHandlers } from '../remoteResourcesCore.js';
import { remoteResourceRegistry } from '../remoteResourceRegistry.js';
import { createInboundDispatch } from '../dispatch.js';
import * as subscriptions from '../subscriptions';
import { setBroadcastTapListener, tapWindowBroadcast, tapRemoteModelCatalogChange } from '../broadcast-tap';
import type { DeviceShareHost } from '../deviceShareCore.js';
import { guardViewPackageReply } from '../../mcp-apps/viewPackage.js';
import { createOrcaCatalogAuthority } from '../orcaCatalogAuthority';
import { COMPANION_LINK_NOT_OPEN_MESSAGE, MEMBER_LINK_NOT_OPEN_MESSAGE, recoverCompanionRead, recoverMemberInboundLink } from '../linkRecovery';
import { companionHomes } from '../../companion-cloud/homes.js';
import { createPluginCompanionRemote } from '../../maker-ipc/pluginCompanionRemoteCore.js';
import { beginAppSessionBoundary } from '../../appSessionState';
import { remoteDesktop } from '../../remote-desktop';

function mkClient(
  over: Partial<{
    getConnectionEpoch: ReturnType<typeof vi.fn>;
    getPeerLinkGeneration: ReturnType<typeof vi.fn>;
    getStatus: ReturnType<typeof vi.fn>;
    hasOfflineDirectPath: ReturnType<typeof vi.fn>;
    sendInvokeResult: ReturnType<typeof vi.fn>;
    sendLinkAccept: ReturnType<typeof vi.fn>;
  }> = {},
) {
  return {
    getConnectionEpoch: over.getConnectionEpoch ?? vi.fn(() => 1),
    getPeerLinkGeneration: over.getPeerLinkGeneration ?? vi.fn(() => 1),
    getStatus: over.getStatus ?? vi.fn(() => 'online'),
    hasOfflineDirectPath: over.hasOfflineDirectPath ?? vi.fn(() => false),
    sendInvokeResult: over.sendInvokeResult ?? vi.fn(),
    sendLinkAccept: over.sendLinkAccept ?? vi.fn(),
    closeLink: vi.fn(),
    onFrame: vi.fn(),
    onInboundPeerReleased: vi.fn(() => () => {}),
    sendPush: vi.fn(),
  };
}

const backpressure = () => new DeviceLinkError('BACKPRESSURE', 'websocket send buffer is full');
const notConnected = () => new DeviceLinkError('NOT_CONNECTED', 'not connected to relay');

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type LinkedWsHandler = (...args: never[]) => void;

class DispatchTestWs {
  readonly sent: Envelope[] = [];
  readonly bufferedAmount = 0;
  private readonly handlers = new Map<string, LinkedWsHandler[]>();

  constructor(
    private readonly relay: DispatchTestRelay,
    readonly ownerId: string,
  ) {}

  send(data: string): void {
    const envelope = JSON.parse(data) as Envelope;
    this.sent.push(envelope);
    this.relay.route(this.ownerId, this, envelope);
  }

  close(code = 1000, reason = ''): void {
    this.emit('close', code, reason);
  }

  terminate(): void {
    this.emit('close', 1006, 'terminated');
  }

  on(event: string, cb: LinkedWsHandler): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(cb);
    this.handlers.set(event, handlers);
  }

  push(envelope: Envelope): void {
    const deliver = () => this.emit('message', { toString: () => JSON.stringify(envelope) });
    if (this.relay.asyncDelivery) queueMicrotask(deliver);
    else deliver();
  }

  open(): void {
    this.emit('open');
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...(args as never[]));
  }
}

class DispatchTestRelay {
  private readonly sockets = new Map<string, DispatchTestWs>();
  private holdPredicate: ((senderId: string, envelope: Envelope) => boolean) | null = null;
  private readonly held: Array<{ senderId: string; envelope: Envelope }> = [];
  readonly offline = new Set<string>();
  readonly accounts = new Map<string, string>();

  constructor(readonly asyncDelivery = false) {}

  disconnect(deviceId: string, code = 1006, reason = 'test relay loss'): void {
    this.offline.add(deviceId);
    this.sockets.get(deviceId)?.close(code, reason);
  }

  publishPresence(deviceId: string, peer: string): void {
    this.sockets.get(deviceId)?.push({
      v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: peer, online: true },
    });
  }

  makeWebSocket(deviceId: string): DispatchTestWs {
    const socket = new DispatchTestWs(this, deviceId);
    this.sockets.set(deviceId, socket);
    setTimeout(() => socket.open(), 0);
    return socket;
  }

  holdNext(predicate: (senderId: string, envelope: Envelope) => boolean): void {
    this.holdPredicate = predicate;
  }

  heldCount(): number {
    return this.held.length;
  }

  releaseHeld(): void {
    const held = this.held.splice(0);
    this.holdPredicate = null;
    for (const item of held) this.deliver(item.senderId, item.envelope);
  }

  route(senderId: string, socket: DispatchTestWs, envelope: Envelope): void {
    if (envelope.kind === 'ping') { socket.push({ v: PROTOCOL_VERSION, kind: 'pong' }); return; }
    if (envelope.kind === 'hello') {
      socket.push({
        v: PROTOCOL_VERSION,
        kind: 'hello-ack',
        payload: {
          serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: senderId,
          userId: this.accounts.get(senderId) ?? 'test-user',
        },
      });
      return;
    }
    if (!envelope.dst) return;
    if (this.offline.has(envelope.dst)) {
      socket.push({
        v: PROTOCOL_VERSION,
        kind: 'relay-error',
        payload: {
          code: 'DEVICE_OFFLINE',
          message: 'target device offline',
          dst: envelope.dst,
        },
      });
      return;
    }
    if (this.holdPredicate?.(senderId, envelope)) {
      this.held.push({ senderId, envelope });
      this.holdPredicate = null;
      return;
    }
    this.deliver(senderId, envelope);
  }

  private deliver(senderId: string, envelope: Envelope): void {
    const destination = envelope.dst ? this.sockets.get(envelope.dst) : undefined;
    if (!destination) return;
    const deliver = () => destination.push({ ...envelope, src: senderId });
    if (this.asyncDelivery) queueMicrotask(deliver);
    else deliver();
  }
}

function makeDispatchTestClient(relay: DispatchTestRelay, deviceId: string,
  options: Pick<ConstructorParameters<typeof DeviceLinkClient>[0], 'directRuntime' | 'isPeerBusy' | 'retainDirectPathsOnRelayLoss'> = {}): DeviceLinkClient {
  const continuity = options.retainDirectPathsOnRelayLoss === true;
  return new DeviceLinkClient({
    ...options,
    getWsUrl: () => 'ws://test/api/device-link/ws',
    getToken: async () => 'jwt-token',
    getHello: () => ({
      deviceName: deviceId,
      platform: 'darwin',
      appVersion: '1.0.0',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: () => relay.makeWebSocket(deviceId) as never,
    timing: {
      reconnectBaseMs: continuity ? 1_000_000_000 : 5,
      reconnectMaxMs: continuity ? 1_000_000_000 : 20,
      pingIntervalMs: continuity ? 1_000_000_000 : 60_000,
      pongMissLimit: 4,
      requestTimeoutMs: 2_000,
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  deviceLinkSettings.value = {
    remoteControlEnabled: true,
    revokedControllers: [],
    remoteControlRevocationVersion: 0,
  };
  __testing.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(['revoked', 'disabled', 'device epoch', 'database', 'attached', 'replaced link', 'unchanged'] as const)(
  'rechecks standalone companion delivery at the actual device send after %s', async transition => {
    vi.useRealTimers();
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'companion-owner');
    const relay = new DispatchTestRelay(true);
    const route = vi.spyOn(relay, 'route');
    const host = makeDispatchTestClient(relay, 'host');
    const phone = makeDispatchTestClient(relay, 'phone');
    const unwire = wireInboundDispatch(host);
    const open = { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
    const read = () => phone.invoke('host', {
      channel: COMPANION_LIVE_CHANNEL, args: [{ version: COMPANION_LIVE_VERSION, kind: 'list' }],
    }, 2000);
    const marker = 'fixture-companion-conversation';
    const serve = createCompanionLiveReadCore({
      async localView(guard) {
        guard();
        return { companions: [], sessions: {}, conversations: { fixture: marker } };
      },
      async localHistory() { throw new Error('Unexpected history'); },
      async localReply() { throw new Error('Unexpected reply'); },
      invalid() { throw new Error('Unexpected request'); },
    });
    invokeRegistry.register(COMPANION_LIVE_CHANNEL, desktopCompanionReceiver(serve)!);
    const original = host.sendInvokeResult.bind(host);
    const ready = deferred<Parameters<typeof original>>();
    const send = vi.spyOn(host, 'sendInvokeResult').mockImplementationOnce((...args) => ready.resolve(args));
    try {
      host.start();
      phone.start();
      await vi.waitFor(() => expect([host.getStatus(), phone.getStatus()]).toEqual(['online', 'online']));
      await phone.openLink('host', open);
      const pending = read().catch(error => ({ ok: false, error }));
      const args = await ready.promise;
      expect(args[2]).toMatchObject({ ok: true, result: { conversations: { fixture: marker } } });
      if (transition === 'revoked') deviceLinkSettings.value.revokedControllers = ['phone'];
      if (transition === 'disabled') deviceLinkSettings.value.remoteControlEnabled = false;
      if (transition === 'device epoch') bumpDeviceAccessGeneration('phone');
      if (transition === 'database') setCurrentDbClient(db, 'other-owner');
      if (transition === 'attached') setHostClientMode(true);
      if (transition === 'replaced link') await phone.openLink('host', open);
      original(...args);
      const reply = await pending;
      const onWire = route.mock.calls.filter(([from]) => from === 'host').some(([, , frame]) => JSON.stringify(frame).includes(marker));
      expect(onWire).toBe(transition === 'unchanged');
      expect(reply.ok).toBe(transition === 'unchanged');
      if (transition !== 'unchanged') expect(args[3]?.isAuthorized()).toBe(false);
      if (transition === 'device epoch' || transition === 'replaced link')
        await expect(read()).resolves.toMatchObject({ ok: true, result: { conversations: { fixture: marker } } });
    } finally {
      send.mockRestore();
      unwire();
      host.stop();
      phone.stop();
      invokeRegistry.reset();
      clearCurrentDbClient(db);
      setHostClientMode(false);
    }
  }, 10000,
);

it.each(['closed', 'replaced', 'revoked', 'disabled', 'owner switch', 'revocation version'] as const)(
  'only requests a fresh companion handshake after the retained direct path is %s', async transition => {
    vi.useRealTimers();
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'companion-owner');
    const relay = new DispatchTestRelay(true);
    const options = { retainDirectPathsOnRelayLoss: true };
    const host = makeDispatchTestClient(relay, 'host', options);
    const controller = makeDispatchTestClient(relay, 'desktop', options);
    const other = makeDispatchTestClient(relay, 'other', options);
    const unwire = wireInboundDispatch(host);
    const offStatus = host.onStatusChange(status => {
      if (status !== 'online') deactivateAllControllers('relay-disconnected', 'same-account',
        peer => host.hasOfflineDirectPath(peer));
    });
    const open = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
    const read = (from = controller) => from.invoke('host', {
      channel: COMPANION_LIVE_CHANNEL, args: [{ version: COMPANION_LIVE_VERSION, kind: 'list' }],
    });
    const localView = vi.fn(async (guard: () => void) => {
      guard();
      return { companions: [{
        id: 'bot', name: 'Bot', description: '', status: 'idle' as const,
        home: { isSelf: true, online: true, deviceName: null }, interactions: [], lastReplyAt: null,
        activity: { phase: 'idle', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
      }], sessions: {}, conversations: {} };
    });
    invokeRegistry.register(COMPANION_LIVE_CHANNEL, desktopCompanionReceiver(createCompanionLiveReadCore({
      localView,
      async localHistory() { throw new Error('Unexpected history'); },
      async localReply() { throw new Error('Unexpected reply'); },
      invalid() { throw new Error('Unexpected request'); },
    }))!);
    try {
      host.start();
      controller.start();
      other.start();
      await vi.waitFor(() => expect([host, controller, other].every(peer => peer.getStatus() === 'online')).toBe(true));
      const reopen = vi.fn(() => controller.openLink('host', open));
      await reopen();
      const attach = () => {
        const incoming = host.attachDirectPath('desktop', {
          send: text => queueMicrotask(() => outgoing.receive(text)),
          close: () => outgoing.closed(),
        });
        const outgoing = controller.attachDirectPath('host', {
          send: text => queueMicrotask(() => incoming.receive(text)),
          close: () => incoming.closed(),
        });
        return incoming;
      };
      const path = attach();
      const token = host.getInboundSessionToken('desktop');
      expect(typeof token).toBe('symbol');
      relay.disconnect('host', 1012, 'service restart');
      expect(host.hasOfflineDirectPath('desktop')).toBe(true);
      relay.offline.delete('host');
      host.connectNow('test relay restored', { overrideCongestionCooldown: true });
      await vi.waitFor(() => expect(host.getStatus()).toBe('online'));
      relay.publishPresence('host', 'desktop');
      await vi.waitFor(() => expect(host.hasOfflineDirectPath('desktop')).toBe(false));
      await expect(read()).resolves.toMatchObject({ ok: true });
      expect(host.getInboundSessionToken('desktop')).toBe(token);
      expect(reopen).toHaveBeenCalledOnce();
      await other.openLink('host', open);
      const otherToken = host.getInboundSessionToken('other');
      const epoch = host.getConnectionEpoch();
      if (transition === 'replaced') attach();
      else path.closed();
      expect(host.hasDetachedInboundSession('desktop', token!)).toBe(true);
      expect(controller.isLinkReady('host')).toBe(true);
      expect(controller.needsLinkRecovery('host')).toBe(false);
      if (transition === 'revoked') deviceLinkSettings.value.revokedControllers = ['desktop'];
      if (transition === 'disabled') deviceLinkSettings.value.remoteControlEnabled = false;
      if (transition === 'owner switch') ownerScopeKey.value = 'cloud:other-owner:1';
      if (transition === 'revocation version') {
        deviceLinkSettings.value.remoteControlRevocationVersion += 1;
        await expect(read()).rejects.toMatchObject({ code: 'NOT_CONNECTED', inFlight: true });
        expect(localView).toHaveBeenCalledOnce();
        return;
      }
      const stale = await read();
      expect(localView).toHaveBeenCalledOnce();
      if (transition !== 'closed' && transition !== 'replaced') {
        expect(stale).toMatchObject({ ok: false, error: { code: transition === 'disabled' ? 'REMOTE_DISABLED' : 'ACCESS_REVOKED' } });
        return;
      }
      expect(stale).toEqual({ ok: false, error: { code: 'LINK_NOT_OPEN', message: COMPANION_LINK_NOT_OPEN_MESSAGE } });
      vi.spyOn(companionHomes, 'snapshot').mockReturnValue({
        enabled: true, selfDeviceId: 'desktop', humanActorId: null, demotedBotIds: [],
        actors: [{ id: 'actor', externalId: 'bot', name: 'Bot', avatar: null, homeDeviceId: 'host' }],
      });
      const companion = createPluginCompanionRemote({
        readPosition: async () => null,
        remote: {
          devices: async () => [{ deviceId: 'host', name: 'Host', online: true, reachable: true }],
          async invoke(deviceId, channel, args) {
            const handshake = {};
            let current = handshake;
            const send = (preSend?: () => void) => controller.invoke(deviceId, { channel, args }, 2000, { preSend });
            const result = await recoverCompanionRead(await send(), handshake, () => current, () => {}, async () => {
              await reopen();
              current = {};
            }, send);
            if (!result.ok) throw new Error(result.error.code);
            return result.result;
          },
        },
      });
      const homes = await companion.homes(new Set(), () => {});
      expect(await companion.companions(homes)).toMatchObject([{ id: 'bot', home: { online: true } }]);
      expect(reopen).toHaveBeenCalledTimes(2);
      expect(localView).toHaveBeenCalledTimes(2);
      expect(host.getInboundSessionToken('desktop')).not.toBe(token);
      expect(host.getInboundSessionToken('other')).toBe(otherToken);
      expect(host.getConnectionEpoch()).toBe(epoch);
      await expect(read(other)).resolves.toMatchObject({ ok: true });
    } finally {
      ownerScopeKey.value = undefined;
      offStatus();
      unwire();
      controller.stop();
      other.stop();
      host.stop();
      invokeRegistry.reset();
      clearCurrentDbClient(db);
    }
  },
);

it.each([1012, 1006])(
  'recovers a companion read after relay %s cleared the host controller table while the direct path stayed alive',
  async () => {
    vi.useRealTimers();
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'companion-recovery-owner');
    const relay = new DispatchTestRelay(true);
    const options = { retainDirectPathsOnRelayLoss: true };
    const host = makeDispatchTestClient(relay, 'host', options);
    const controller = makeDispatchTestClient(relay, 'desktop', options);
    const unwire = wireInboundDispatch(host);
    const open = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
    const list = { version: COMPANION_LIVE_VERSION, kind: 'list' };
    const localView = vi.fn(async (guard: () => void) => {
      guard();
      return { companions: [{
        id: 'bot', name: 'Bot', description: '', status: 'idle' as const,
        home: { isSelf: true, online: true, deviceName: null }, interactions: [], lastReplyAt: null,
        activity: { phase: 'idle', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
      }], sessions: {}, conversations: {} };
    });
    invokeRegistry.register(COMPANION_LIVE_CHANNEL, desktopCompanionReceiver(createCompanionLiveReadCore({
      localView,
      async localHistory() { throw new Error('Unexpected history'); },
      async localReply() { throw new Error('Unexpected reply'); },
      invalid() { throw new Error('Unexpected request'); },
    }))!);
    try {
      host.start();
      controller.start();
      await vi.waitFor(() => expect([host.getStatus(), controller.getStatus()].every(status => status === 'online')).toBe(true));
      const reopen = vi.fn(() => controller.openLink('host', open));
      await reopen();
      const incoming = host.attachDirectPath('desktop', {
        send: text => queueMicrotask(() => outgoing.receive(text)),
        close: () => outgoing.closed(),
      });
      const outgoing = controller.attachDirectPath('host', {
        send: text => queueMicrotask(() => incoming.receive(text)),
        close: () => incoming.closed(),
      });
      await expect(controller.invoke('host', { channel: COMPANION_LIVE_CHANNEL, args: [list] }, 2000))
        .resolves.toMatchObject({ ok: true });
      deactivateAllControllers('relay-disconnected', 'same-account');
      let handshake = {};
      const send = (preSend?: () => void) => controller.invoke('host', {
        channel: COMPANION_LIVE_CHANNEL, args: [list],
      }, 2000, { preSend });
      const result = await recoverCompanionRead(await send(), handshake, () => handshake, () => {}, async () => {
        await reopen();
        handshake = {};
      }, send);
      expect(result).toMatchObject({ ok: true, result: { companions: [{ id: 'bot', home: { online: true } }] } });
      expect(reopen).toHaveBeenCalledTimes(2);
      expect(localView).toHaveBeenCalledTimes(2);
    } finally {
      unwire();
      controller.stop();
      host.stop();
      invokeRegistry.reset();
      clearCurrentDbClient(db);
    }
  },
);

it.each(['direct close', 'inbound replacement', 'revoked', 'disabled', 'revocation version', 'owner switch'] as const)(
  'preserves direct project access across a relay restart and fences an in-flight reply after %s', async (transition) => {
    vi.useRealTimers();
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'direct-project-owner');
    const relay = new DispatchTestRelay(true);
    const route = vi.spyOn(relay, 'route');
    const options = { retainDirectPathsOnRelayLoss: true };
    const host = makeDispatchTestClient(relay, 'host', options);
    const controller = makeDispatchTestClient(relay, 'desktop', options);
    const unwire = wireInboundDispatch(host);
    const sendResult = vi.spyOn(host, 'sendInvokeResult');
    const offStatus = host.onStatusChange(status => {
      if (status !== 'online') deactivateAllControllers('relay-disconnected', 'same-account',
        peer => host.hasOfflineDirectPath(peer));
    });
    const open = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
    const invoke = () => controller.invoke('host', { channel: 'maker:worker:project-context', args: ['lead'] });
    const project = { directory: '/project', exists: true };
    const assertMemberAccess = () => {
      const assertAccess = getDeviceLinkInvokeContext()?.assertOrcaMemberAccess;
      if (!assertAccess) throw new Error('Missing member access guard');
      assertAccess();
    };
    const handler = vi.fn(async () => {
      assertMemberAccess();
      return project;
    });
    invokeRegistry.register('maker:worker:project-context', handler);
    invokeRegistry.register(ORCA_WORKER_PERMISSION_PREFERENCE, () => {
      const assertAccess = getDeviceLinkInvokeContext()?.assertWorkerPreferenceAccess;
      if (!assertAccess) throw new Error('Missing Worker preference access guard');
      assertAccess();
      return 'accepted';
    });
    const pending = deferred<typeof project>();
    try {
      host.start();
      controller.start();
      await vi.waitFor(() => expect([host.getStatus(), controller.getStatus()]).toEqual(['online', 'online']));
      await controller.openLink('host', open);
      const hostPath = host.attachDirectPath('desktop', {
        send: text => queueMicrotask(() => controllerPath.receive(text)),
        close: () => controllerPath.closed(),
    });
      const controllerPath = controller.attachDirectPath('host', {
        send: text => queueMicrotask(() => hostPath.receive(text)),
        close: () => hostPath.closed(),
    });
      const token = host.getInboundSessionToken('desktop');
      expect(typeof token).toBe('symbol');
      const beforeRestart = __testing.captureInboundController('desktop');
      const openCount = () => route.mock.calls.filter(([src, , env]) => src === 'desktop' && env.kind === 'link-open').length;

      for (let round = 0; round < (transition === 'direct close' ? 3 : 1); round++) {
        const epoch = host.getConnectionEpoch();
        relay.disconnect('host', 1012, 'service restart');
        expect(host.hasOfflineDirectPath('desktop')).toBe(true);
        expect(__testing.captureInboundController('desktop')()).toBe(true);

        relay.offline.delete('host');
        host.connectNow('test relay restored', { overrideCongestionCooldown: true });
        await vi.waitFor(() => expect(host.getStatus()).toBe('online'));
        expect(host.getConnectionEpoch()).toBeGreaterThan(epoch);
        relay.publishPresence('host', 'desktop');
        await vi.waitFor(() => expect(host.hasOfflineDirectPath('desktop')).toBe(false));
        expect(host.getPeerPath('desktop')).toBe('direct');
        expect(host.getInboundSessionToken('desktop')).toBe(token);
      }
      expect(beforeRestart()).toBe(false);
      expect(openCount()).toBe(1);
      const afterRestart = __testing.captureInboundController('desktop');
      expect(afterRestart()).toBe(true);
      await expect(invoke()).resolves.toEqual({ ok: true, result: project });
      await expect(controller.invoke('host', { channel: ORCA_WORKER_PERMISSION_PREFERENCE, args: [] }))
        .resolves.toEqual({ ok: true, result: 'accepted' });
      expect(route.mock.calls.some(([src, , env]) => src === 'desktop' && env.kind === 'invoke')).toBe(false);

      sendResult.mockClear();
      handler.mockImplementationOnce(() => {
        assertMemberAccess();
        return pending.promise;
      });
      const inFlight = invoke();
      void inFlight.catch(() => {});
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
      if (transition === 'direct close') hostPath.closed();
      if (transition === 'inbound replacement') await controller.openLink('host', open);
      if (transition === 'revoked') deviceLinkSettings.value.revokedControllers = ['desktop'];
      if (transition === 'disabled') deviceLinkSettings.value.remoteControlEnabled = false;
      if (transition === 'revocation version') deviceLinkSettings.value.remoteControlRevocationVersion += 1;
      if (transition === 'owner switch') ownerScopeKey.value = 'cloud:direct-project-other-owner:1';
      pending.resolve(project);
      await vi.waitFor(() => expect(hasRemoteInvokeWorkForPeer('desktop')).toBe(false));
      expect(sendResult.mock.calls.some(([, , result]) => result.ok)).toBe(false);

      if (transition === 'revoked' || transition === 'disabled') {
        hostPath.closed();
        sendResult.mockClear();
        await __testing.handleInvoke(host, 'desktop', 'new-project-read',
          { channel: 'maker:worker:project-context', args: ['lead'] });
        expect(sendResult).toHaveBeenCalledWith('desktop', 'new-project-read', {
          ok: false, error: {
            code: transition === 'revoked' ? 'ACCESS_REVOKED' : 'REMOTE_DISABLED',
            message: expect.any(String),
          },
        });
        expect(handler).toHaveBeenCalledTimes(2);
      }
      if (transition === 'owner switch') {
        expect(afterRestart()).toBe(false);
        await expect(invoke()).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
        expect(handler).toHaveBeenCalledTimes(2);
      }
      if (transition === 'direct close') {
        expect(afterRestart()).toBe(false);
        expect(host.getInboundSessionToken('desktop')).toBeUndefined();
        const memberWrite = vi.fn();
        invokeRegistry.register('maker:worker:update', memberWrite);
        const stale = await controller.invoke('host', { channel: 'maker:worker:update', args: ['worker'] });
        expect(stale).toEqual({ ok: false, error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE } });
        const reopen = vi.fn(() => controller.openLink('host', open));
        await expect(recoverMemberInboundLink(stale, {}, () => {}, reopen)).resolves.toEqual(stale);
        expect(reopen).toHaveBeenCalledOnce();
        expect(openCount()).toBe(2);
        expect(memberWrite).not.toHaveBeenCalled();
        expect(host.getInboundSessionToken('desktop')).not.toBe(token);
        await expect(invoke()).resolves.toEqual({ ok: true, result: project });
      }
    } finally {
      pending.resolve(project);
      ownerScopeKey.value = undefined;
      offStatus();
      unwire();
      controller.stop();
      host.stop();
      invokeRegistry.reset();
      clearCurrentDbClient(db);
    }
  },
);

it('sends nothing queued under the previous account after the controller signs into another one', async () => {
  vi.useRealTimers();
  const relay = new DispatchTestRelay(true);
  const host = makeDispatchTestClient(relay, 'host');
  const controller = makeDispatchTestClient(relay, 'desktop');
  const unwire = wireInboundDispatch(host);
  const ran: unknown[] = [];
  invokeRegistry.register('maker:input:enqueue', async (_event: unknown, label: unknown) => { ran.push(label); return 'done'; });
  const enqueue = (label: string) => controller.invoke('host', { channel: 'maker:input:enqueue', args: [label] });
  const open = () => controller.openLink('host', { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1' });
  try {
    host.start();
    controller.start();
    await vi.waitFor(() => expect([host.getStatus(), controller.getStatus()]).toEqual(['online', 'online']));
    await open();
    relay.holdNext((src, env) => src === 'host' && env.kind === 'push'
      && (env.payload as { channel?: string }).channel === '__cindy/device-link/transport-ack');
    await expect(enqueue('answered')).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(relay.heldCount()).toBe(1));
    relay.holdNext((src, env) => src === 'desktop' && env.kind === 'invoke');
    const unanswered = enqueue('unanswered').then(() => 'ok', (error: DeviceLinkError) => error.code);
    await vi.waitFor(() => expect(relay.heldCount()).toBe(2));
    expect(ran).toEqual(['answered']);
    controller.stop();
    await expect(unanswered).resolves.toBe('NOT_CONNECTED');
    relay.accounts.set('desktop', 'another-user');
    const route = vi.spyOn(relay, 'route');
    controller.start();
    await vi.waitFor(() => expect(controller.getStatus()).toBe('online'));
    await open();
    await expect(enqueue('current')).resolves.toMatchObject({ ok: true });
    const sent = route.mock.calls.filter(([src, , env]) => src === 'desktop' && env.kind === 'invoke').map(([, , env]) => JSON.stringify(env));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('current');
    expect(ran).toEqual(['answered', 'current']);
  } finally {
    unwire();
    controller.stop();
    host.stop();
    invokeRegistry.reset();
  }
}, 10_000);

it('preserves the request identity of a temporary member rejection under backpressure', async () => {
  const sendInvokeResult = vi.fn().mockImplementationOnce(() => { throw backpressure(); });
  const client = mkClient({ sendInvokeResult });
  __testing.setActiveClient(client as never);
  const request = { channel: 'maker:worker:project-context', args: ['first'] };
  await __testing.handleInvoke(client as never, 'desktop', 'request', request);
  const queued = __testing.remoteInvokeResultOutboxSnapshot('desktop', 'request');
  expect(queued).toMatchObject({ fingerprint: JSON.stringify(request), transientAdmission: true });
  expect(__testing.completedRemoteInvokeResultSnapshot('desktop', 'request')).toBeUndefined();

  await __testing.handleInvoke(client as never, 'desktop', 'request', { ...request, args: ['other'] });
  expect(sendInvokeResult).toHaveBeenLastCalledWith('desktop', 'request',
    { ok: false, error: { code: 'INTERNAL', message: 'request id reused with different payload' } });
  expect(__testing.remoteInvokeResultOutboxSnapshot('desktop', 'request')).toBe(queued);
  expect(__testing.completedRemoteInvokeResultSnapshot('desktop', 'request')).toBeUndefined();

  await __testing.handleInvoke(client as never, 'desktop', 'request', request);
  expect(sendInvokeResult).toHaveBeenLastCalledWith('desktop', 'request',
    expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'ACCESS_REVOKED' }) }));
  expect(__testing.remoteInvokeResultOutboxSnapshot('desktop', 'request')).toBeUndefined();
  expect(__testing.completedRemoteInvokeResultSnapshot('desktop', 'request')).toBeUndefined();
});

it('keeps Worker project access across a reverse Device Link open but invalidates it on inbound replacement and close', async () => {
  vi.useRealTimers();
  const db = {} as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(db, 'project-owner');
  const relay = new DispatchTestRelay();
  const host = makeDispatchTestClient(relay, 'host');
  const controller = makeDispatchTestClient(relay, 'desktop');
  const incoming = new AgentNetSessionLinks({
    session: () => null,
    connectionEpoch: () => 1,
    selfDeviceId: () => 'host',
    log: diagnosticLog,
  });
  const routed = routeSessionPeers(host, incoming);
  const unwire = wireInboundDispatch(routed);
  const offControllerFrames = controller.onFrame(env => {
    if (env.kind === 'link-open' && env.src === 'host' && env.id) {
      controller.sendLinkAccept('host', env.id, { appVersion: '1', allowlistHash: 'test' });
    }
  });
  const open = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1', capabilities: [] };
  const project = { directory: '/project', exists: true };
  invokeRegistry.register('maker:worker:project-context', async () => {
    getDeviceLinkInvokeContext()?.assertOrcaMemberAccess?.();
    return project;
  });
  try {
    host.start();
    controller.start();
    await vi.waitFor(() => expect([host.getStatus(), controller.getStatus()]).toEqual(['online', 'online']));
    await controller.openLink('host', open);
    const current = __testing.captureInboundController('desktop');
    expect(current()).toBe(true);
    routed.closeLink('desktop', 'user', 'outbound');
    expect(routed.isOutboundExplicitlyClosed('desktop')).toBe(true);
    expect(current()).toBe(true);
    const generationBeforeReverse = routed.getPeerLinkGeneration('desktop');
    await routed.openLink('desktop', open);
    expect(routed.getPeerLinkGeneration('desktop')).toBeGreaterThan(generationBeforeReverse);
    expect(current()).toBe(true);
    routed.closeLink('desktop', 'user');
    expect(routed.isOutboundExplicitlyClosed('desktop')).toBe(true);
    expect(current()).toBe(true);
    await expect(routed.invoke('desktop', { channel: 'maker:worker:project-context', args: ['lead'] }, 2000))
      .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    await expect(controller.invoke('host', { channel: 'maker:worker:project-context', args: ['lead'] }, 2000))
      .resolves.toMatchObject({ ok: true, result: project });
    await controller.openLink('host', open);
    expect(current()).toBe(false);
    const replacement = __testing.captureInboundController('desktop');
    expect(replacement()).toBe(true);
    routed.closeLink('desktop', 'user', 'inbound');
    expect(replacement()).toBe(false);
  } finally {
    offControllerFrames();
    unwire();
    incoming.stop();
    controller.stop();
    host.stop();
    invokeRegistry.reset();
    clearCurrentDbClient(db);
  }
});

it('keeps Worker project access across a reverse Agent-Net open but invalidates it on inbound replacement', async () => {
  vi.useRealTimers();
  const db = {} as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(db, 'project-owner');
  const host = makeDispatchTestClient(new DispatchTestRelay(), 'host');
  const sessions = new Map<string, SessionPeer>();
  const createLinks = (self: string) => new AgentNetSessionLinks({
    session: () => sessions.get(self) ?? null,
    connectionEpoch: () => 1,
    selfDeviceId: () => self,
    log: diagnosticLog,
  });
  const incoming = createLinks('host');
  const controller = createLinks('desktop');
  const receivers = new Map<string, (lane: SessionLane, data: Uint8Array) => void>();
  for (const [self, peer, links] of [['host', 'desktop', incoming], ['desktop', 'host', controller]] as const) {
    sessions.set(self, new SessionPeer({
      wire: {
        write: (lane, data) => {
          const copy = data.slice();
          queueMicrotask(() => receivers.get(peer)?.(lane, copy));
        },
        get bufferedAmount() { return 0; },
        onData: cb => { receivers.set(self, cb); },
      },
      laneFor: agentNetSessionLane,
      ...links.handlers(peer),
    }));
  }
  const routed = routeSessionPeers(host, incoming);
  const unwire = wireInboundDispatch(routed);
  controller.onFrame(env => {
    if (env.kind === 'link-open' && env.id) controller.sendLinkAccept('host', env.id, { appVersion: '1', allowlistHash: 'test' });
  });
  const open = { controllerName: 'test', protocolVersion: PROTOCOL_VERSION, appVersion: '1', capabilities: [] };
  const project = { directory: '/project', exists: true };
  invokeRegistry.register('maker:worker:project-context', async () => {
    getDeviceLinkInvokeContext()?.assertOrcaMemberAccess?.();
    return project;
  });
  try {
    host.start();
    await vi.waitFor(() => expect(host.getStatus()).toBe('online'));
    await controller.openLink('host', open);
    const current = __testing.captureInboundController('desktop');
    expect(current()).toBe(true);
    await routed.openLink('desktop', open);
    expect(current()).toBe(true);
    vi.spyOn(host, 'sendLinkAccept').mockImplementationOnce(() => { throw backpressure(); });
    expect(() => routed.sendLinkAccept('desktop', 'fallback', { appVersion: '1', allowlistHash: 'test' }))
      .toThrow('websocket send buffer is full');
    expect(current()).toBe(true);
    await expect(controller.invoke('host', { channel: 'maker:worker:project-context', args: ['lead'] }, 2000))
      .resolves.toMatchObject({ ok: true, result: project });
    routed.closeLink('desktop', 'user');
    expect(routed.isOutboundExplicitlyClosed('desktop')).toBe(true);
    expect(current()).toBe(true);
    await expect(routed.invoke('desktop', { channel: 'maker:worker:project-context', args: ['lead'] }, 2000))
      .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    await expect(controller.invoke('host', { channel: 'maker:worker:project-context', args: ['lead'] }, 2000))
      .resolves.toMatchObject({ ok: true, result: project });
    await controller.openLink('host', open);
    expect(current()).toBe(false);
    const replacement = __testing.captureInboundController('desktop');
    expect(replacement()).toBe(true);
    incoming.closeLink('desktop', 'user', 'inbound');
    expect(replacement()).toBe(false);
  } finally {
    unwire();
    incoming.stop();
    controller.stop();
    host.stop();
    invokeRegistry.reset();
    clearCurrentDbClient(db);
  }
});

it('commits embedded member writes only on the admitted controller and worker transaction', async () => {
  vi.useRealTimers();
  const { runEmbeddedMemberLoopback } = await import('./embeddedMemberLoopback.js');
  await runEmbeddedMemberLoopback();
}, 30000);

it.each(['owner', 'admission'] as const)('orders embedded member %s transitions', async scenario => {
  vi.useRealTimers();
  const { runEmbeddedMemberLoopback } = await import('./embeddedMemberLoopback.js');
  await runEmbeddedMemberLoopback(scenario);
}, 30000);

describe('daemon business dispatch', () => {
  it('routes legacy daemon member writes with the original controller and arguments', async () => {
    vi.useRealTimers();
    const { runEmbeddedMemberLoopback } = await import('./embeddedMemberLoopback.js');
    await runEmbeddedMemberLoopback('bridge-ok');
    deviceLinkSettings.value.revokedControllers = ['phone'];
    await expect(dispatchDaemonBusinessInvoke('phone', 'maker:mark-orca-role', ['member', 'worker'])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
  }, 30000);

  it('returns the bridged companion controller refusal after the inbound control session is lost and keeps real refusals distinct', async () => {
    vi.useRealTimers();
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'daemon-companion-owner');
    attachDaemonInboundBridge({
      isOnline: () => true,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => 1,
      sendPush: () => {},
    });
    const accept = () => noteDaemonInboundLinkAccepted({
      srcDeviceId: 'phone',
      connectionEpoch: 1,
      linkGeneration: 1,
      controllerName: 'phone',
      capabilities: [],
    });
    accept();
    const localView = vi.fn(async (guard: () => void) => {
      guard();
      return { companions: [{
        id: 'bot', name: 'Bot', description: '', status: 'idle' as const,
        home: { isSelf: true, online: true, deviceName: null }, interactions: [], lastReplyAt: null,
        activity: { phase: 'idle', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
      }], sessions: {}, conversations: {} };
    });
    invokeRegistry.register(COMPANION_LIVE_CHANNEL, desktopCompanionReceiver(createCompanionLiveReadCore({
      localView,
      async localHistory() { throw new Error('Unexpected history'); },
      async localReply() { throw new Error('Unexpected reply'); },
      invalid() { throw new Error('Unexpected request'); },
    }))!);
    const list = { version: COMPANION_LIVE_VERSION, kind: 'list' };
    const read = () => dispatchDaemonBusinessInvoke('phone', COMPANION_LIVE_CHANNEL, [list]);
    try {
      await expect(read()).resolves.toMatchObject({ companions: [{ id: 'bot', home: { online: true } }] });
      deactivateAllControllers('relay-disconnected', 'all');
      await expect(read()).rejects.toMatchObject({
        code: 'ACCESS_REVOKED',
        message: '[ACCESS_REVOKED] Companion controller changed',
      });
      accept();
      deviceLinkSettings.value.revokedControllers = ['phone'];
      await expect(read()).rejects.toMatchObject({
        code: 'ACCESS_REVOKED',
        message: '[ACCESS_REVOKED] access revoked by target device',
      });
      deviceLinkSettings.value.revokedControllers = [];
      deviceLinkSettings.value.remoteControlEnabled = false;
      await expect(read()).rejects.toMatchObject({
        code: 'REMOTE_DISABLED',
        message: '[REMOTE_DISABLED] remote control disabled',
      });
      expect(localView).toHaveBeenCalledOnce();
    } finally {
      deviceLinkSettings.value = {
        remoteControlEnabled: true,
        revokedControllers: [],
        remoteControlRevocationVersion: 0,
      };
      attachDaemonInboundBridge(null);
      invokeRegistry.reset();
      clearCurrentDbClient(db);
    }
  });

  it('admits daemon project-context reads without a write fence and enforces read reply guards', async () => {
    const ownerDb = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(ownerDb, 'daemon-read-user');
    attachDaemonInboundBridge({
      isOnline: () => true,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => 1,
      sendPush: () => {},
    });
    noteDaemonInboundLinkAccepted({
      srcDeviceId: 'phone',
      connectionEpoch: 1,
      linkGeneration: 1,
      controllerName: 'phone',
      capabilities: [],
    });
    let replyAllowed = true;
    let replyChecked = 0;
    let revokeMidFlight = false;
    const seenContexts: Array<{ controllerDeviceId: string; channel: string; hasAccess: boolean; hasPrepare: boolean; hasFence: boolean }> = [];
    invokeRegistry.register('maker:worker:project-context', async (_event, leadId, directory) => {
      const context = getDeviceLinkInvokeContext();
      seenContexts.push({
        controllerDeviceId: context?.controllerDeviceId ?? '',
        channel: context?.channel ?? '',
        hasAccess: typeof context?.assertOrcaMemberAccess === 'function',
        hasPrepare: typeof context?.prepareMemberReply === 'function',
        hasFence: memberWriter.getStore() !== undefined,
      });
      context?.assertOrcaMemberAccess?.();
      context?.prepareMemberReply?.(async () => () => {
        replyChecked += 1;
        if (!replyAllowed) throw new Error('[PERMISSION_DENIED] Project registration changed');
      });
      if (revokeMidFlight) bumpDeviceAccessGeneration('phone');
      return { directory: directory ?? '/workspace/demo', leadId, exists: true };
    });
    try {
      await expect(dispatchDaemonBusinessInvoke('phone', 'maker:worker:project-context', ['lead-1', '/workspace/demo']))
        .resolves.toEqual({ directory: '/workspace/demo', leadId: 'lead-1', exists: true });
      expect(seenContexts).toEqual([{
        controllerDeviceId: 'phone',
        channel: 'maker:worker:project-context',
        hasAccess: true,
        hasPrepare: true,
        hasFence: false,
      }]);
      expect(replyChecked).toBeGreaterThanOrEqual(1);

      replyAllowed = false;
      await expect(dispatchDaemonBusinessInvoke('phone', 'maker:worker:project-context', ['lead-1', '/workspace/demo']))
        .rejects.toThrow('Project registration changed');

      replyAllowed = true;
      revokeMidFlight = true;
      await expect(dispatchDaemonBusinessInvoke('phone', 'maker:worker:project-context', ['lead-1', '/workspace/demo']))
        .rejects.toThrow('PERMISSION_DENIED');

      revokeMidFlight = false;
      deviceLinkSettings.value.revokedControllers = ['phone'];
      const callsBeforeRevoked = seenContexts.length;
      await expect(dispatchDaemonBusinessInvoke('phone', 'maker:worker:project-context', ['lead-1']))
        .rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(seenContexts.length).toBe(callsBeforeRevoked);
    } finally {
      attachDaemonInboundBridge(null);
      invokeRegistry.reset();
      clearCurrentDbClient(ownerDb);
    }
  });

  it('rechecks a shared location in an ordinary Worker catalog on first delivery, outbox retry and replay', async () => {
    const db = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, 'catalog-owner');
    const client = mkClient();
    const payload = { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{}] };
    const location = { agentDeviceId: 'share:fixture', name: 'Shared provider' };
    let epoch = 1;
    const read = vi.fn(() => {
      const original = epoch;
      getDeviceLinkInvokeContext()?.prepareMemberReply?.(async () => () => {
        if (original !== epoch) throw Error('Share changed');
      });
      return { locations: [location], codex: [] };
    });
    invokeRegistry.register(payload.channel, read);
    try {
      __testing.setActiveClient(client as never);
      __testing.handleLinkOpen(client as never, 'phone', 'open', {
        controllerName: 'legacy', appVersion: '1', protocolVersion: PROTOCOL_VERSION, capabilities: [],
      });
      let authorized: (() => boolean) | undefined;
      client.sendInvokeResult.mockImplementationOnce((_peer, _id, result, guard) => {
        expect(result.result.locations).toEqual([location]);
        authorized = guard?.isAuthorized;
        throw backpressure();
      });
      await __testing.handleInvoke(client as never, 'phone', 'catalog', payload);
      expect(authorized?.()).toBe(true);
      epoch++;
      expect(authorized?.()).toBe(false);
      flushRemoteInvokeResultOutboxOnReconnect();
      await __testing.handleInvoke(client as never, 'phone', 'catalog', payload);
      expect(read).toHaveBeenCalledOnce();
      const retries = client.sendInvokeResult.mock.calls.slice(1);
      expect(retries.length).toBeGreaterThanOrEqual(2);
      for (const [, , reply] of retries) expect(reply).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    } finally {
      invokeRegistry.reset();
      clearCurrentDbClient(db);
    }
  });

  it('transmits ACCESS_REVOKED and retries via outbox when member reply guard fails under backpressure', async () => {
    vi.useRealTimers();
    const ownerDb = {} as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(ownerDb, 'member-reply-user');
    const relay = new DispatchTestRelay();
    const host = makeDispatchTestClient(relay, 'host');
    const phone = makeDispatchTestClient(relay, 'phone');
    const unwire = wireInboundDispatch(host);
    const sentPayloads: Array<{ dst: string; id: string; payload: unknown }> = [];
    const originalSendInvokeResult = host.sendInvokeResult.bind(host);
    let failFirstRevokedSend = false;
    const sendSpy = vi.spyOn(host, 'sendInvokeResult').mockImplementation((dst, id, payload, guard, allowClosed) => {
      sentPayloads.push({ dst, id, payload });
      if (failFirstRevokedSend) {
        failFirstRevokedSend = false;
        throw new DeviceLinkError('BACKPRESSURE', 'wire busy');
      }
      return originalSendInvokeResult(dst, id, payload, guard, allowClosed);
    });
    let gate = Promise.withResolvers<void>();
    let replyGuardAllows = true;
    invokeRegistry.register('maker:worker:project-context', async () => {
      const context = getDeviceLinkInvokeContext();
      context?.assertOrcaMemberAccess?.();
      context?.prepareMemberReply?.(async () => () => {
        if (!replyGuardAllows) throw new Error('[PERMISSION_DENIED] Project registration changed');
      });
      await gate.promise;
      return { directory: '/secret/project', exists: true };
    });
    try {
      host.start();
      phone.start();
      await vi.waitFor(() => expect([host.getStatus(), phone.getStatus()]).toEqual(['online', 'online']));
      await phone.openLink('host', {
        controllerName: 'phone',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [],
      });

      const revokedMidFlight = phone.invoke('host', { channel: 'maker:worker:project-context', args: ['lead-1'] }, 2_000);
      await vi.waitFor(() => expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true));
      bumpDeviceAccessGeneration('phone');
      gate.resolve();
      await expect(revokedMidFlight).resolves.toMatchObject({
        ok: false,
        error: { code: 'ACCESS_REVOKED' },
      });
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]?.payload).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });

      gate = Promise.withResolvers<void>();
      replyGuardAllows = true;
      failFirstRevokedSend = true;
      const queuedInvoke = phone.invoke('host', { channel: 'maker:worker:project-context', args: ['lead-1'] }, 2_000);
      await vi.waitFor(() => expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true));
      replyGuardAllows = false;
      gate.resolve();
      await vi.waitFor(() => expect(sentPayloads.length).toBeGreaterThanOrEqual(2));
      expect(sentPayloads[1]?.payload).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
      expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true);
      flushRemoteInvokeResultOutboxOnReconnect();
      await expect(queuedInvoke).resolves.toMatchObject({
        ok: false,
        error: { code: 'ACCESS_REVOKED' },
      });
      expect(sentPayloads.some((item, idx) => idx >= 2 && (item.payload as { error?: { code?: string } })?.error?.code === 'ACCESS_REVOKED')).toBe(true);
      expect(hasRemoteInvokeWorkForPeer('phone')).toBe(false);

      gate = Promise.withResolvers<void>();
      replyGuardAllows = true;
      failFirstRevokedSend = true;
      const countBeforeAuthorizedBackpressure = sentPayloads.length;
      const queuedAuthorized = phone.invoke('host', { channel: 'maker:worker:project-context', args: ['lead-1'] }, 2_000);
      await vi.waitFor(() => expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true));
      gate.resolve();
      await vi.waitFor(() => expect(sentPayloads.length).toBeGreaterThan(countBeforeAuthorizedBackpressure));
      expect(sentPayloads[countBeforeAuthorizedBackpressure]?.payload).toMatchObject({
        ok: true,
        result: { directory: '/secret/project', exists: true },
      });
      expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true);
      replyGuardAllows = false;
      flushRemoteInvokeResultOutboxOnReconnect();
      await expect(queuedAuthorized).resolves.toMatchObject({
        ok: false,
        error: { code: 'ACCESS_REVOKED' },
      });
      expect(sentPayloads.slice(countBeforeAuthorizedBackpressure + 1).some(
        item => (item.payload as { error?: { code?: string } })?.error?.code === 'ACCESS_REVOKED',
      )).toBe(true);
      expect(hasRemoteInvokeWorkForPeer('phone')).toBe(false);
    } finally {
      sendSpy.mockRestore();
      unwire();
      host.stop();
      phone.stop();
      invokeRegistry.reset();
      clearCurrentDbClient(ownerDb);
    }
  }, 15000);

  it.each(['authorized', 'revoked-before-backpressure'] as const)(
    'drops %s queued member replies across link reopen without sending old request ids on the new link',
    async scenario => {
      vi.useRealTimers();
      const ownerDb = {} as Parameters<typeof setCurrentDbClient>[0];
      setCurrentDbClient(ownerDb, 'member-reopen-user');
      const relay = new DispatchTestRelay();
      const host = makeDispatchTestClient(relay, 'host');
      const phone = makeDispatchTestClient(relay, 'phone');
      const unwire = wireInboundDispatch(host);
      const sentCalls: Array<{ dst: string; id: string; payload: unknown; gen: number }> = [];
      const routedInvokeResults: Array<{ id: string | undefined; gen: number; payload: unknown }> = [];
      const originalSendInvokeResult = host.sendInvokeResult.bind(host);
      let failNextSend = false;
      const sendSpy = vi.spyOn(host, 'sendInvokeResult').mockImplementation((dst, id, payload, guard, allowClosed) => {
        sentCalls.push({ dst, id, payload, gen: host.getPeerLinkGeneration(dst) });
        if (failNextSend) {
          failNextSend = false;
          throw new DeviceLinkError('BACKPRESSURE', 'wire busy');
        }
        return originalSendInvokeResult(dst, id, payload, guard, allowClosed);
      });
      const originalRoute = relay.route.bind(relay);
      const routeSpy = vi.spyOn(relay, 'route').mockImplementation((senderId, socket, envelope) => {
        if (senderId === 'host' && envelope.kind === 'invoke-result') {
          routedInvokeResults.push({
            id: envelope.id,
            gen: host.getPeerLinkGeneration('phone'),
            payload: envelope.payload,
          });
        }
        return originalRoute(senderId, socket, envelope);
      });
      let gate = Promise.withResolvers<void>();
      let replyGuardAllows = true;
      invokeRegistry.register('maker:worker:project-context', async () => {
        const context = getDeviceLinkInvokeContext();
        context?.assertOrcaMemberAccess?.();
        context?.prepareMemberReply?.(async () => () => {
          if (!replyGuardAllows) throw new Error('[PERMISSION_DENIED] Project registration changed');
        });
        await gate.promise;
        return { directory: '/secret/project', exists: true };
      });
      try {
        host.start();
        phone.start();
        await vi.waitFor(() => expect([host.getStatus(), phone.getStatus()]).toEqual(['online', 'online']));
        await phone.openLink('host', {
          controllerName: 'phone',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [],
        });
        expect(host.getPeerLinkGeneration('phone')).toBe(1);

        const abandonedInvoke = phone.invoke('host', { channel: 'maker:worker:project-context', args: ['lead-1'] }, 2_000);
        abandonedInvoke.catch(() => {});
        await vi.waitFor(() => expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true));
        if (scenario === 'revoked-before-backpressure') replyGuardAllows = false;
        failNextSend = true;
        gate.resolve();
        await vi.waitFor(() => expect(sentCalls).toHaveLength(1));
        const oldRequestId = sentCalls[0]!.id;
        expect(sentCalls[0]!.gen).toBe(1);
        expect(sentCalls[0]!.payload).toMatchObject(
          scenario === 'revoked-before-backpressure'
            ? { ok: false, error: { code: 'ACCESS_REVOKED' } }
            : { ok: true, result: { directory: '/secret/project', exists: true } },
        );
        expect(hasRemoteInvokeWorkForPeer('phone')).toBe(true);
        expect(routedInvokeResults.filter(frame => frame.id === oldRequestId)).toEqual([]);

        failNextSend = false;
        replyGuardAllows = true;
        const sentCountBeforeReopen = sentCalls.length;
        const routedCountBeforeReopen = routedInvokeResults.length;
        await phone.openLink('host', {
          controllerName: 'phone',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
          capabilities: [],
        });
        expect(host.getPeerLinkGeneration('phone')).toBe(2);
        flushRemoteInvokeResultOutboxOnReconnect();
        expect(hasRemoteInvokeWorkForPeer('phone')).toBe(false);
        expect(sentCalls.slice(sentCountBeforeReopen).filter(call => call.id === oldRequestId)).toEqual([]);
        expect(routedInvokeResults.slice(routedCountBeforeReopen).filter(frame => frame.id === oldRequestId)).toEqual([]);
        expect(routedInvokeResults.filter(frame => frame.id === oldRequestId)).toEqual([]);

        gate = Promise.withResolvers<void>();
        gate.resolve();
        const freshInvoke = phone.invoke('host', { channel: 'maker:worker:project-context', args: ['lead-1'] }, 2_000);
        await expect(freshInvoke).resolves.toMatchObject({
          ok: true,
          result: { directory: '/secret/project', exists: true },
        });
        expect(routedInvokeResults.filter(frame => frame.id === oldRequestId)).toEqual([]);
        expect(hasRemoteInvokeWorkForPeer('phone')).toBe(false);
      } finally {
        routeSpy.mockRestore();
        sendSpy.mockRestore();
        unwire();
        host.stop();
        phone.stop();
        invokeRegistry.reset();
        clearCurrentDbClient(ownerDb);
      }
    },
    15000,
  );

  it('preserves the verified controller for remote resources and blocks revoked controllers (#15119)', async () => {
    const request = { client: { protocolVersion: 1, primitives: ['session-link'] }, collectionId: 'teammates' };
    const listing = { collectionId: 'teammates', revision: '1', items: [] };
    const list = vi.spyOn(remoteResourceRegistry, 'list').mockResolvedValue(listing);
    registerRemoteResourceHandlers({ handle: invokeRegistry.register }, remoteResourceRegistry);
    try {
      await expect(dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request])).resolves.toEqual(listing);
      expect(list).toHaveBeenCalledWith({ controllerDeviceId: 'phone' }, request);
      deviceLinkSettings.value.revokedControllers = ['phone'];
      await expect(dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request])).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      invokeRegistry.reset();
    }
  });

  it('holds the remote-invoke busy lease for the whole daemon-forwarded business call (#15119)', async () => {
    const busy = vi.fn();
    setRemoteInvokeBusyChangedListener(busy);
    let finish!: () => void;
    const list = vi.spyOn(remoteResourceRegistry, 'list')
      .mockImplementation(() => new Promise((resolve) => {
        finish = () => resolve({ collectionId: 'teammates', revision: '1', items: [] });
      }));
    registerRemoteResourceHandlers({ handle: invokeRegistry.register }, remoteResourceRegistry);
    const request = { client: { protocolVersion: 1, primitives: ['session-link'] }, collectionId: 'teammates' };
    try {
      const pending = dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request]);
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledOnce();
      expect(busy.mock.calls).toEqual([[true]]);
      finish();
      await expect(pending).resolves.toEqual({ collectionId: 'teammates', revision: '1', items: [] });
      expect(busy.mock.calls).toEqual([[true], [false]]);
    } finally {
      invokeRegistry.reset();
      setRemoteInvokeBusyChangedListener(null);
    }
  });

  it('does not count update progress checks as using this computer', async () => {
    const busy = vi.fn();
    setRemoteInvokeBusyChangedListener(busy);
    setPeerAppUpdateRemoteHandler({ handle: async () => ({ version: 1, state: 'up-to-date', currentVersion: '0.1.145' }) });
    const client = mkClient();
    try {
      await __testing.handleInvoke(client as never, 'ctrl-a', 'abcdef12-0000-0000-0000-000000000001', {
        channel: PEER_APP_UPDATE_CHANNEL,
        args: [{ action: 'status' }],
      });
      expect(client.sendInvokeResult.mock.calls[0]?.[2]).toMatchObject({ ok: true });
      expect(busy).not.toHaveBeenCalled();
    } finally {
      setPeerAppUpdateRemoteHandler(null);
      setRemoteInvokeBusyChangedListener(null);
    }
  });

  it('shares the per-controller execution budget with daemon-forwarded business calls (#15119)', async () => {
    const resolvers: Array<() => void> = [];
    const list = vi.spyOn(remoteResourceRegistry, 'list')
      .mockImplementation(() => new Promise((resolve) => {
        resolvers.push(() => resolve({ collectionId: 'teammates', revision: '1', items: [] }));
      }));
    registerRemoteResourceHandlers({ handle: invokeRegistry.register }, remoteResourceRegistry);
    const request = { client: { protocolVersion: 1, primitives: ['session-link'] }, collectionId: 'teammates' };
    try {
      const pending = Array.from({ length: 16 }, () =>
        dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request]));
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledTimes(16);
      await expect(dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request]))
        .rejects.toMatchObject({ code: 'BACKPRESSURE' });
      expect(list).toHaveBeenCalledTimes(16);
      for (const resolve of resolvers) resolve();
      await expect(Promise.all(pending)).resolves.toHaveLength(16);
      const recovered = dispatchDaemonBusinessInvoke('phone', REMOTE_RESOURCE_LIST_CHANNEL, [request]);
      await vi.advanceTimersByTimeAsync(0);
      resolvers[16]();
      await expect(recovered).resolves.toEqual({ collectionId: 'teammates', revision: '1', items: [] });
    } finally {
      invokeRegistry.reset();
    }
  });

  it.each([REMOTE_DESKTOP_CHANNEL, 'unlisted:channel'])('refuses to dispatch %s through the business bridge', async (channel) => {
    await expect(dispatchDaemonBusinessInvoke('phone', channel, [])).rejects.toThrow('REMOTE_INVOKE_CHANNEL_FORBIDDEN');
  });

  it('offers remote desktop to devices of the same account only, even when a guest check lets the channel through', async () => {
    const requestRemoteDesktop = vi.fn(async () => ({ version: 1 }));
    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true, remoteDesktopEnabled: true, keepAwake: false,
        revokedControllers: [], disabledControlDeviceIds: [], lastKnownDeviceNames: {},
      }),
      noteControllerAccessAllowed: () => undefined, noteControllerAccessDenied: () => undefined,
      syncRemoteControlAccessGeneration: () => undefined,
      captureSharedTaskPeer: () => ({ isCurrent: () => true }), assertSharedTaskInvoke: () => undefined,
      requestRemoteDesktop,
    } as never);
    const request = { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'capabilities' }] };
    expect(await dispatch.runInvoke(sharedTaskGuestPeer('task-1', 'member-1', 'guest-device'), request))
      .toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(requestRemoteDesktop).not.toHaveBeenCalled();
    expect(await dispatch.runInvoke('phone', request)).toEqual({ ok: true, result: { version: 1 } });
  });

  it('refuses duplicate Electron-local REMOTE_DESKTOP_CHANNEL invokes when delegated to independent daemon (#15119)', async () => {
    const relay = new DispatchTestRelay(false);
    const target = makeDispatchTestClient(relay, 'target-pc');
    const controller = makeDispatchTestClient(relay, 'controller-phone');
    const unwire = wireInboundDispatch(target);
    setRemoteDesktopDelegatedCheck(() => true);
    try {
      target.start();
      controller.start();
      await vi.advanceTimersByTimeAsync(1);
      await controller.openLink('target-pc', {
        controllerName: 'Phone',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: [],
      });
      const res = await controller.invoke('target-pc', {
        channel: REMOTE_DESKTOP_CHANNEL,
        args: [{ op: 'list-displays' }],
      });
      expect(res).toEqual({
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: 'DESKTOP_DELEGATED_TO_DAEMON',
        },
      });
    } finally {
      setRemoteDesktopDelegatedCheck(null);
      target.stop();
      controller.stop();
      unwire();
    }
  });

  it('installs and removes subscriptions only for a current push link (#15119)', async () => {
    const client = mkClient();
    const topics = [{ topics: ['sessions'] }];
    __testing.setActiveClient(client as never);
    await expect(dispatchDaemonBusinessInvoke('phone', DL_SUBSCRIBE_CHANNEL, topics)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(subscriptions.getControllersForTopic('sessions')).toEqual([]);

    __testing.handleLinkOpen(client as never, 'phone', 'open', {
      controllerName: 'Phone', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0',
      capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
    });
    await expect(dispatchDaemonBusinessInvoke('phone', DL_SUBSCRIBE_CHANNEL, topics)).resolves.toEqual({ ok: true });
    expect(subscriptions.getControllersForTopic('sessions')).toEqual(['phone']);
    await expect(dispatchDaemonBusinessInvoke('phone', DL_UNSUBSCRIBE_CHANNEL, topics)).resolves.toEqual({ ok: true });
    expect(subscriptions.getControllersForTopic('sessions')).toEqual([]);

    client.getPeerLinkGeneration.mockReturnValue(2);
    await expect(dispatchDaemonBusinessInvoke('phone', DL_SUBSCRIBE_CHANNEL, topics)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(subscriptions.getControllersForTopic('sessions')).toEqual([]);
  });
});

describe('[1] link-accept 发送失败的有限重试', () => {
  const backgroundOpen = {
    controllerName: 'background catalog reader', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0',
    capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  };
  it('forwards only a path-free project directory invalidation for the current owner', () => {
    const stamp = { dataOwnerId: 'test-project-owner', ownerGeneration: 1 };
    projectOwner.current = stamp;
    try {
      const client = mkClient();
      const guest = sharedTaskGuestPeer('task', 'guest', 'guest-device');
      __testing.setActiveClient(client as never);
      __testing.handleLinkOpen(client as never, 'desktop', 'open-desktop', backgroundOpen);
      subscriptions.subscribe('desktop', ['sessions'], 'Desktop', []);
      subscriptions.subscribe(guest, ['sessions'], 'Guest', []);
      const channel = RECENT_WORKDIRS_CHANGED_CHANNEL;
      tapWindowBroadcast(channel, { path: '/private-project' }, { ...stamp, ownerGeneration: stamp.ownerGeneration - 1 });
      tapWindowBroadcast(channel, { path: '/private-project' }, stamp);
      expect(client.sendPush.mock.calls).toEqual([['desktop', channel, {}, stamp]]);
    } finally {
      projectOwner.current = undefined;
    }
  });
  it('sends a publish confirmation only to capable same-account viewers of the task', async () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const stamp = { dataOwnerId: 'publish-owner', ownerGeneration: 4 };
    projectOwner.current = stamp;
    try {
      const guest = sharedTaskGuestPeer('task', 'guest', 'guest-device');
      sharedTask.capture.mockReturnValue({ author: { displayName: 'Guest' } });
      sharedTask.refresh.mockResolvedValue(undefined);
      for (const peer of ['phone', 'legacy', 'elsewhere', guest]) {
        const capabilities = peer === 'legacy' ? [] : [PLUGIN_PUBLISH_CONFIRM_CAPABILITY];
        if (peer === guest) capabilities.push(SHARED_TASK_CAPABILITY);
        __testing.handleLinkOpen(client as never, peer, 'open-' + peer, { ...backgroundOpen, capabilities });
        await Promise.resolve();
        subscriptions.subscribe(peer, [peer === 'elsewhere' ? 'session:other' : 'session:task'], peer, capabilities);
      }
      client.sendPush.mockClear();
      const event = { sessionId: 'task', request: { kind: 'plugin_publish_confirm', requestId: 'publish' } };
      const payload = { ...event, publisherConfirmation: true };
      expect(tapWindowBroadcast('maker:interaction-request', payload, { ...stamp, ownerGeneration: 3 })).toBe(false);
      expect(tapWindowBroadcast('maker:interaction-request', { ...payload, sessionId: 'unwatched' }, stamp)).toBe(false);
      expect(tapWindowBroadcast('maker:interaction-request', payload, stamp)).toBe(true);
      expect(client.sendPush.mock.calls).toEqual([['phone', 'maker:interaction-request', event, stamp]]);
    } finally {
      projectOwner.current = undefined;
    }
  });

  it.each(['maker:interaction-request', 'maker:interaction-dismissed'])('repairs the publish confirmation after %s hits backpressure', async channel => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const stamp = { dataOwnerId: 'publish-owner', ownerGeneration: 4 };
    const capabilities = [PLUGIN_PUBLISH_CONFIRM_CAPABILITY, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1];
    projectOwner.current = stamp;
    try {
      __testing.handleLinkOpen(client as never, 'phone', 'open', { ...backgroundOpen, capabilities });
      subscriptions.subscribe('phone', ['session:task'], 'Phone', capabilities);
      client.sendPush.mockImplementationOnce(() => { throw backpressure(); });
      const event = channel === 'maker:interaction-request'
        ? { request: { kind: 'plugin_publish_confirm', requestId: 'publish' } }
        : { requestId: 'publish', reason: 'resolved' };
      tapWindowBroadcast(channel, { ...event, sessionId: 'task', publisherConfirmation: true }, stamp);
      await vi.advanceTimersByTimeAsync(500);
      expect(client.sendPush.mock.calls).toContainEqual(['phone', SESSION_SYNC_CHANNEL,
        expect.objectContaining({ sessionId: 'task', resyncRequired: true }), stamp]);
    } finally {
      projectOwner.current = undefined;
    }
  });

  it('opens a plugin preview only on the capable live computer and reports whether it was sent', () => {
    const status = vi.fn(() => 'online');
    const client = mkClient({ getStatus: status });
    __testing.setActiveClient(client as never);
    for (const peer of ['laptop', 'other', 'legacy']) {
      const capabilities = peer === 'legacy' ? [] : [PLUGIN_PREVIEW_OPEN_CAPABILITY];
      __testing.handleLinkOpen(client as never, peer, 'open-' + peer, {
        controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0', capabilities,
      });
      subscriptions.subscribe(peer, ['sessions'], peer, capabilities);
    }
    const event = { sessionId: 's1', pluginId: 'p', name: 'P', preview: { url: 'http://localhost:8792/' } };
    const send = (target: unknown) => tapWindowBroadcast(PLUGIN_PREVIEW_OPEN_CHANNEL, { target, ...event });
    expect(send('laptop')).toBe(true);
    expect(client.sendPush.mock.calls).toEqual([['laptop', PLUGIN_PREVIEW_OPEN_CHANNEL, event, undefined]]);
    client.sendPush.mockClear();
    for (const target of ['legacy', 'unknown', undefined]) expect(send(target)).toBe(false);
    status.mockReturnValue('offline');
    expect(send('laptop')).toBe(false);
    expect(client.sendPush).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor('laptop')).toEqual([]);
  });

  it('sends diagnostic cards only to the capable live target without offline replay', () => {
    const status = vi.fn(() => 'online');
    const client = mkClient({ getStatus: status });
    __testing.setActiveClient(client as never);
    const capability = CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1;
    for (const peer of ['phone', 'other', 'legacy']) {
      const capabilities = peer === 'legacy' ? [] : [capability];
      __testing.handleLinkOpen(client as never, peer, 'open-' + peer, {
        controllerName: peer, protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0', capabilities,
      });
      subscriptions.subscribe(peer, ['session:s1'], peer, capabilities);
    }
    const snapshot = { sessionId: 's1', request: { kind: 'phone_diagnostics', requestId: 'card', revision: 1 } };
    tapWindowBroadcast('maker:interaction-request', { ...snapshot, phoneDiagnosticTarget: 'phone' });
    expect(client.sendPush.mock.calls).toEqual([['phone', 'maker:interaction-request', snapshot, undefined]]);
    client.sendPush.mockClear();
    tapWindowBroadcast('maker:interaction-request', { ...snapshot, phoneDiagnosticTarget: 'legacy' });
    expect(client.sendPush).not.toHaveBeenCalled();
    status.mockReturnValue('offline');
    tapWindowBroadcast('maker:interaction-request', { ...snapshot, phoneDiagnosticTarget: 'phone' });
    expect(__testing.queuedPushesFor('phone')).toEqual([]);
    status.mockReturnValue('online');
    vi.runOnlyPendingTimers();
    expect(client.sendPush).not.toHaveBeenCalled();
  });

  it.each(['maker:provider:changed', 'maker:agents:changed', PLUGIN_ENGINES_CHANGED_CHANNEL])('notifies background catalog readers of %s without controlling C', async channel => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'host-b', 'open-b', backgroundOpen);
    __testing.handleLinkOpen(client as never, 'host-d', 'open-d', backgroundOpen);
    expect(__testing.getActiveControllers()).toEqual([]);
    expect(subscriptions.getControllersForTopic('sessions')).toEqual([]);
    tapWindowBroadcast(channel, { privateSourceDetails: 'must not leave C' });
    expect(client.sendPush.mock.calls).toEqual([
      ['host-b', channel, {}], ['host-d', channel, {}],
    ]);
    client.sendPush.mockClear();
    deviceLinkSettings.value.revokedControllers = ['host-b'];
    tapWindowBroadcast(channel, {});
    expect(client.sendPush.mock.calls).toEqual([['host-d', channel, {}]]);
    client.sendPush.mockClear();
    handleControllerOffline('host-d');
    tapWindowBroadcast(channel, {});
    expect(client.sendPush).not.toHaveBeenCalled();
  });

  it('retires Orca catalog facts over accepted links without subscriptions or duplicate pushes', async () => {
    const capability = CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1;
    const relay = new DispatchTestRelay(true);
    const routed = vi.spyOn(relay, 'route');
    const target = makeDispatchTestClient(relay, 'execution');
    const lead = makeDispatchTestClient(relay, 'lead');
    const desktop = makeDispatchTestClient(relay, 'desktop');
    const older = makeDispatchTestClient(relay, 'older');
    const clients = [target, lead, desktop, older];
    const unwire = wireInboundDispatch(target);
    const authority = createOrcaCatalogAuthority({ readClient: () => lead, targetAllowed: () => true });
    const watch = (client: DeviceLinkClient) => {
      const received: Array<{ channel: string; payload: unknown }> = [];
      client.onFrame(frame => {
        if (frame.kind === 'push') {
          const { channel, payload } = frame.payload as typeof received[number];
          received.push({ channel, payload });
        }
      });
      return received;
    };
    const pushes = watch(lead), subscribedPushes = watch(desktop), legacyPushes = watch(older);
    const pump = () => vi.advanceTimersByTimeAsync(1);
    try {
      clients.forEach(client => client.start());
      await pump();
      const opens = Promise.all([lead, desktop, older].map(client => client.openLink('execution', {
        ...backgroundOpen,
        capabilities: client === older ? [] : [...backgroundOpen.capabilities, capability],
      })));
      await pump();
      await opens;
      const subscribe = desktop.invoke('execution', { channel: DL_SUBSCRIBE_CHANNEL, args: [
        { topics: ['sessions'], capabilities: [capability] },
      ] });
      await pump();
      await expect(subscribe).resolves.toMatchObject({ ok: true });
      expect(subscriptions.getControllersForTopic('sessions')).not.toContain('lead');
      expect(subscriptions.getControlControllers().map(value => value.deviceId)).toEqual(['older']);
      const before = routed.mock.calls.length;
      const channels = ['maker:provider:changed', 'maker:agents:changed', 'maker:model-catalog:changed', PROVIDER_GROUP_CHANGED_CHANNEL];
      for (const channel of channels) {
        pushes.length = subscribedPushes.length = legacyPushes.length = 0;
        const bindBeforeReply = authority.capture();
        const observed = bindBeforeReply('execution');
        expect(observed?.()).toBe(true);
        tapWindowBroadcast(channel, channel === PROVIDER_GROUP_CHANGED_CHANNEL
          ? { refreshProviders: true, providerId: 'local-only' } : {});
        await pump();
        expect(pushes).toEqual([{ channel, payload: {} }]);
        expect(subscribedPushes).toEqual([{ channel, payload: {} }]);
        expect(legacyPushes).toEqual([{ channel: channel === PROVIDER_GROUP_CHANGED_CHANNEL ? 'maker:provider:changed' : channel, payload: {} }]);
        expect(observed?.()).toBe(false);
        expect(bindBeforeReply('execution')).toBeNull();
      }
      pushes.length = subscribedPushes.length = legacyPushes.length = 0;
      const bindForPluginPush = authority.capture();
      const builtInProof = bindForPluginPush('execution');
      expect(builtInProof?.()).toBe(true);
      tapWindowBroadcast(PLUGIN_ENGINES_CHANGED_CHANNEL, {});
      await pump();
      expect(pushes).toEqual([{ channel: PLUGIN_ENGINES_CHANGED_CHANNEL, payload: {} }]);
      expect(subscribedPushes).toEqual([{ channel: PLUGIN_ENGINES_CHANGED_CHANNEL, payload: {} }]);
      expect(legacyPushes).toEqual([{ channel: PLUGIN_ENGINES_CHANGED_CHANNEL, payload: {} }]);
      expect(builtInProof?.()).toBe(true);
      expect(routed.mock.calls.slice(before).filter(([, , frame]) => ['invoke', 'link-open'].includes(frame.kind))).toEqual([]);

      const modelResult = { agentDeviceId: null, modelCatalogInvalidations: true, codex: [] };
      invokeRegistry.register(ORCA_REMOTE_WORKER_MODELS_CHANNEL, () => modelResult);
      const replies = Promise.all([lead, desktop, older].map(client =>
        client.invoke('execution', { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{}] })));
      await pump();
      await expect(replies).resolves.toEqual([
        { ok: true, result: { ...modelResult, backgroundCatalogInvalidations: true } },
        { ok: true, result: { ...modelResult, backgroundCatalogInvalidations: true } },
        { ok: true, result: modelResult },
      ]);

      const fillWindow = async (peer: string, depth: number) => {
        relay.holdNext((src, frame) => src === 'execution' && frame.dst === peer && frame.kind === 'push');
        for (let i = 0; i < depth; i++) target.sendPush(peer, 'maker:status-changed', {});
        await pump();
        expect(target.getReliableSendQueueDepth(peer)).toBe(depth);
        expect(relay.heldCount()).toBe(1);
      };
      for (const [stalled, received, healthy, otherReceived] of [
        [lead, pushes, desktop, subscribedPushes], [desktop, subscribedPushes, lead, pushes],
      ] as const) {
        const peer = stalled.getSelfDeviceId()!;
        const healthyGeneration = healthy.getPeerLinkGeneration('execution');
        const stalledAuthority = stalled === lead ? authority
          : createOrcaCatalogAuthority({ readClient: () => stalled, targetAllowed: () => true });
        const fact = stalledAuthority.capture()('execution');
        expect(fact?.()).toBe(true);
        received.length = otherReceived.length = 0;
        const depth = stalled === lead ? MAX_TRANSPORT_PENDING_MESSAGES : __testing.sessionActivityWindowSoftCap;
        await fillWindow(peer, depth);
        const readModels = (client: DeviceLinkClient) =>
          client.invoke('execution', { channel: ORCA_REMOTE_WORKER_MODELS_CHANNEL, args: [{}] });
        for (const channel of [...channels, PROVIDER_GROUP_CHANGED_CHANNEL]) tapWindowBroadcast(channel, {});
        const liveRead = readModels(healthy);
        const stagedRead = stalled === desktop ? readModels(stalled) : undefined;
        await pump();
        await expect(liveRead).resolves.toMatchObject({ ok: true, result: { backgroundCatalogInvalidations: true } });
        expect(otherReceived.map(push => push.channel)).toEqual([...channels, PROVIDER_GROUP_CHANGED_CHANNEL]);
        expect(healthy.getPeerLinkGeneration('execution')).toBe(healthyGeneration);
        relay.releaseHeld();
        await vi.advanceTimersByTimeAsync(500);
        if (stagedRead) await expect(stagedRead).resolves.toEqual({ ok: true, result: modelResult });
        expect(received.filter(push => push.channel !== 'maker:status-changed')).toEqual(channels.map(channel => ({ channel, payload: {} })));
        expect(fact?.()).toBe(false);
      }

      pushes.length = subscribedPushes.length = 0;
      await fillWindow('lead', __testing.sessionActivityWindowSoftCap);
      tapWindowBroadcast(PROVIDER_GROUP_CHANGED_CHANNEL, { providerId: 'local-only' });
      deviceLinkSettings.value.revokedControllers = ['lead'];
      relay.releaseHeld();
      await vi.advanceTimersByTimeAsync(500);
      expect(pushes.filter(push => push.channel !== 'maker:status-changed')).toEqual([]);
      expect(subscribedPushes).toEqual([{ channel: 'provider-group:changed', payload: {} }]);
      subscribedPushes.length = 0;
      const finishBoundary = beginAppSessionBoundary();
      try {
        tapWindowBroadcast('provider-group:changed', {});
        tapWindowBroadcast('maker:model-catalog:changed', {});
        await pump();
        expect(subscribedPushes).toEqual([]);
      } finally { finishBoundary(); }
    } finally {
      clients.forEach(client => client.stop());
      unwire();
      invokeRegistry.reset();
    }
  });

  it('forwards a routed catalog invalidation without echoing it to its source', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'controller-a', 'open-a', undefined);
    __testing.handleLinkOpen(client as never, 'source-c', 'open-c', backgroundOpen);
    client.sendPush.mockClear();
    tapRemoteModelCatalogChange('source-c', 'maker:provider:changed', false);
    expect(client.sendPush.mock.calls).toEqual([['controller-a', 'maker:model-catalog:changed', {}]]);
    expect(__testing.getActiveControllers().map(controller => controller.deviceId)).toEqual(['controller-a']);
    client.sendPush.mockClear();
    tapRemoteModelCatalogChange('source-c', PLUGIN_ENGINES_CHANGED_CHANNEL, false);
    expect(client.sendPush.mock.calls).toEqual([
      ['controller-a', CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL, { sourceDeviceId: 'source-c' }],
    ]);
    client.sendPush.mockClear();
    tapRemoteModelCatalogChange('source-c', CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL, false);
    expect(client.sendPush).not.toHaveBeenCalled();
    tapRemoteModelCatalogChange('source-c', 'maker:model-catalog:changed', false);
    tapRemoteModelCatalogChange('source-c', 'maker:agents:changed', true);
    tapRemoteModelCatalogChange(sharedTaskGuestPeer('task', 'guest', 'pc'), 'maker:agents:changed', false);
    expect(client.sendPush).not.toHaveBeenCalled();
    const shareHost = providerShareHostPeer('share-1', 'owner-pc');
    tapRemoteModelCatalogChange(shareHost, 'maker:provider:changed', false);
    expect(client.sendPush).not.toHaveBeenCalled();
    tapRemoteModelCatalogChange(shareHost, PROVIDER_GROUP_CHANGED_CHANNEL, false, true);
    expect(client.sendPush.mock.calls).toEqual([
      ['source-c', 'maker:model-catalog:changed', {}],
      ['controller-a', 'maker:model-catalog:changed', {}],
    ]);
  });

  it('starts a fresh host catalog read after an invalidation arrives during an in-flight read', async () => {
    const client = mkClient();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const read = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    invokeRegistry.register('maker:model-catalog:read', read);
    __testing.setActiveClient(client as never);
    setBroadcastTapListener(__testing.forwardPush);
    try {
      const payload = { channel: 'maker:model-catalog:read', args: [{ op: 'locations' }] };
      const firstInvoke = __testing.handleInvoke(client as never, 'controller-a', 'catalog-1', payload);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledOnce();

      tapWindowBroadcast('maker:model-catalog:changed', {});
      const secondInvoke = __testing.handleInvoke(client as never, 'controller-a', 'catalog-2', payload);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);

      first.resolve({ version: 1 });
      second.resolve({ version: 2 });
      await Promise.all([firstInvoke, secondInvoke]);
    } finally {
      setBroadcastTapListener(null);
      invokeRegistry.reset();
    }
  });

  it('notifies only the successfully accepted ordinary peer after a failed inbound open', () => {
    const accepted = vi.fn();
    setOrdinaryPeerLinkAcceptedListener(accepted);
    const sendLinkAccept = vi.fn().mockImplementationOnce(() => { throw backpressure(); });
    const client = mkClient({ sendLinkAccept });
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-a', undefined);
    expect(accepted).not.toHaveBeenCalled();
    __testing.handleLinkOpen(client as never, 'ctrl-b', 'open-b', undefined);
    expect(accepted.mock.calls).toEqual([['ctrl-b']]);
    accepted.mockClear();
    vi.advanceTimersByTime(500);
    expect(accepted.mock.calls).toEqual([['ctrl-a']]);
    expect(__testing.getActiveControllers().map(c => c.deviceId).sort()).toEqual(['ctrl-a', 'ctrl-b']);
  });

  it('refreshes first-join authority and ignores an older failed open after a newer success', async () => {
    const accepted = vi.fn();
    setOrdinaryPeerLinkAcceptedListener(accepted);
    const client = mkClient();
    __testing.setActiveClient(client as never);
    const peer = sharedTaskGuestPeer('m', 'g', 'd');
    const payload = { controllerName: 'Guest', protocolVersion: PROTOCOL_VERSION, appVersion: '0.0.0-test', capabilities: [SHARED_TASK_CAPABILITY] };
    let rejectOld!: (error: Error) => void;
    sharedTask.capture.mockReturnValue({ author: { displayName: 'Guest' } });
    sharedTask.refresh.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOld = reject; })).mockResolvedValue(undefined);
    __testing.handleLinkOpen(client as never, peer, 'old', payload);
    expect(client.sendLinkAccept).not.toHaveBeenCalled();
    __testing.handleLinkOpen(client as never, peer, 'new', payload);
    await Promise.resolve();
    expect(client.sendLinkAccept).toHaveBeenCalledWith(peer, 'new', expect.objectContaining({
      capabilities: expect.arrayContaining([
        DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
        SHARED_TASK_CAPABILITY,
        DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
      ]),
    }));
    rejectOld(new Error('old network failure'));
    await Promise.resolve(); await Promise.resolve();
    expect(client.closeLink).not.toHaveBeenCalled();
    expect(client.sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(accepted).not.toHaveBeenCalled();
  });
  it('declares history projection and Worker activity support in the host accept, including for legacy controllers', () => {
    const client = mkClient();
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    expect(client.sendLinkAccept).toHaveBeenCalledWith('ctrl-a', 'open-1', expect.objectContaining({
      capabilities: expect.arrayContaining([
        DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
        DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
        CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
      ]),
    }));
  });

  it('背压首发失败 → 不提交订阅;500ms 重试成功后才提交', () => {
    const sendLinkAccept = vi.fn().mockImplementationOnce(() => {
      throw backpressure();
    });
    const client = mkClient({ sendLinkAccept });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    expect(sendLinkAccept).toHaveBeenCalledTimes(1);
    expect(__testing.getActiveControllers()).toHaveLength(0);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(1);

    vi.advanceTimersByTime(500);
    expect(sendLinkAccept).toHaveBeenCalledTimes(2);
    expect(sendLinkAccept).toHaveBeenLastCalledWith('ctrl-a', 'open-1', expect.anything());
    expect(__testing.getActiveControllers().map((c) => c.deviceId)).toEqual(['ctrl-a']);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(0);
  });

  it('持续背压:按 500ms/1s/2s 重试三次后放弃,回到「等控制端重开」', () => {
    const sendLinkAccept = vi.fn(() => {
      throw backpressure();
    });
    const client = mkClient({ sendLinkAccept });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    expect(sendLinkAccept).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(sendLinkAccept).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(sendLinkAccept).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(2_000);
    expect(sendLinkAccept).toHaveBeenCalledTimes(4);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(sendLinkAccept).toHaveBeenCalledTimes(4);
    expect(__testing.getActiveControllers()).toHaveLength(0);
  });

  it('重试等待期间新 link-open 到达:旧重试被顶掉,只按新 requestId 回 accept', () => {
    const sendLinkAccept = vi
      .fn()
      .mockImplementationOnce(() => {
        throw backpressure();
      });
    const client = mkClient({ sendLinkAccept });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-old', undefined);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(1);
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-new', undefined);
    expect(sendLinkAccept).toHaveBeenLastCalledWith('ctrl-a', 'open-new', expect.anything());
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(sendLinkAccept).toHaveBeenCalledTimes(2);
  });

  it('重试触发时 relay 已断线 / 开关已关闭:放弃,不发 accept', () => {
    const getStatus = vi.fn(() => 'connecting');
    const sendLinkAccept = vi.fn(() => {
      throw backpressure();
    });
    const client = mkClient({ sendLinkAccept, getStatus: getStatus as never });
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    expect(sendLinkAccept).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(sendLinkAccept).toHaveBeenCalledTimes(1);

    __testing.reset();
    const sendLinkAccept2 = vi.fn(() => {
      throw backpressure();
    });
    const client2 = mkClient({ sendLinkAccept: sendLinkAccept2 });
    __testing.setActiveClient(client2 as never);
    __testing.handleLinkOpen(client2 as never, 'ctrl-b', 'open-2', undefined);
    deviceLinkSettings.value = { remoteControlEnabled: false, revokedControllers: [], remoteControlRevocationVersion: 0 };
    vi.advanceTimersByTime(500);
    expect(sendLinkAccept2).toHaveBeenCalledTimes(1);
  });
});

describe('[4] 多控制端隔离:两个控制端共享同一被控端,一个静默不波及另一个', () => {
  it('ctrl-a 停止收 accept(持续背压重试→耗尽)期间与之后,ctrl-b 建链/订阅/回包全程零感知', () => {
    const sendLinkAccept = vi.fn((dst: string) => {
      if (dst === 'ctrl-a') throw backpressure();
    });
    const sendInvokeResult = vi.fn();
    const client = mkClient({ sendLinkAccept, sendInvokeResult });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-a', undefined);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(1);

    __testing.handleLinkOpen(client as never, 'ctrl-b', 'open-b', undefined);
    expect(sendLinkAccept).toHaveBeenLastCalledWith('ctrl-b', 'open-b', expect.anything());
    expect(__testing.getActiveControllers().map((c) => c.deviceId)).toEqual(['ctrl-b']);

    expect(
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-b',
        'req-b',
        { ok: true, result: 1 },
        'local-db:sessions:list',
      ),
    ).toBe(true);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);

    vi.advanceTimersByTime(4_000);
    expect(__testing.pendingLinkAcceptRetryCount()).toBe(0);
    expect(__testing.getActiveControllers().map((c) => c.deviceId)).toEqual(['ctrl-b']);
    expect(client.closeLink).not.toHaveBeenCalled();
  });
});

describe('[2] outbox 离线不自旋,上线事件驱动投递', () => {
  it('flushes the retained group path while another offline controller stays queued', () => {
    const sendInvokeResult = vi.fn().mockImplementation(() => { throw notConnected(); });
    const client = mkClient({ getStatus: vi.fn(() => 'connecting'), sendInvokeResult,
      hasOfflineDirectPath: vi.fn((id: string) => id === 'group-owner') });
    __testing.setActiveClient(client as never);
    for (const src of ['group-owner', 'offline-controller']) {
      __testing.sendInvokeResultSafe(client as never, src, 'req-' + src,
        { ok: true, result: 'group result' }, 'maker:remote-agent:v1');
    }
    sendInvokeResult.mockImplementation(() => {});
    sendInvokeResult.mockClear();
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult.mock.calls.map(call => call[0])).toEqual(['group-owner']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
  });

  it('relay 离线期间 flush 不 trySend;ws-online 触发立即投递', () => {
    let status = 'connecting';
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw notConnected();
    });
    const client = mkClient({
      sendInvokeResult,
      getStatus: vi.fn(() => status) as never,
    });
    __testing.setActiveClient(client as never);

    expect(
      __testing.sendInvokeResultSafe(
        client as never,
        'ctrl-a',
        'req-1',
        { ok: true, result: 'PRIVATE_RESPONSE_BODY' },
        'local-db:sessions:list',
      ),
    ).toBe(true);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    expect(sendInvokeResult).toHaveBeenCalledTimes(1);
    expect(hasRemoteInvokeWorkForPeer('ctrl-a')).toBe(true);
    expect(hasRemoteInvokeWorkForPeer('ctrl-other')).toBe(false);

    vi.advanceTimersByTime(20_000);
    expect(sendInvokeResult).toHaveBeenCalledTimes(1);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    status = 'online';
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult).toHaveBeenCalledTimes(2);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
    expect(diagnosticLog.warn).toHaveBeenCalledWith(expect.stringContaining('request=req-1 queueMessages=1'));
    expect(hasRemoteInvokeWorkForPeer('ctrl-a')).toBe(false);
    expect(diagnosticLog.info).toHaveBeenCalledWith(expect.stringContaining('request=req-1 queuedMs=20000'));
    expect(JSON.stringify(diagnosticLog.warn.mock.calls)).not.toContain('PRIVATE_RESPONSE_BODY');
    expect(JSON.stringify(diagnosticLog.info.mock.calls)).not.toContain('PRIVATE_RESPONSE_BODY');
  });
});

describe('[2b] outbox 重试只在状态转换时记日志', () => {
  const sendFailureLogs = () => diagnosticLog.warn.mock.calls
    .filter(([message]) => String(message).startsWith('invoke-result send failed for fs:stat-path'));
  const logsContaining = (calls: unknown[][], text: string) =>
    calls.filter(([message]) => String(message).includes(text));
  const peerWindowFull = () =>
    new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full for peer ctrl-phone');
  const statInvoke = { v: PROTOCOL_VERSION, kind: 'invoke', src: 'ctrl-phone', id: 'stat-1',
    payload: { channel: 'fs:stat-path', args: ['/workspace/a.txt'] } };

  function wireBackpressuredHost() {
    let full = true;
    const sendInvokeResult = vi.fn(() => { if (full) throw peerWindowFull(); });
    const client = mkClient({ sendInvokeResult });
    invokeRegistry.register('fs:stat-path', () => ({ exists: true, isDirectory: false }));
    wireInboundDispatch(client as never);
    const frame = client.onFrame.mock.calls[0][0] as (env: unknown) => void;
    return { sendInvokeResult, frame, drain: () => { full = false; } };
  }

  afterEach(() => {
    setRemoteBotSessionLookup(null);
    invokeRegistry.reset();
  });

  it.each([
    ['接了 Bot 会话边界（授权复核后重发）', true],
    ['未接 Bot 会话边界（outbox 直接重发）', false],
  ])('%s：持续背压只记一次发送失败，重试节奏不变，解除后记一次 flushed', async (_label, botBoundary) => {
    if (botBoundary) setRemoteBotSessionLookup(async () => 'ordinary');
    const host = wireBackpressuredHost();
    host.frame(statInvoke);
    await vi.advanceTimersByTimeAsync(0);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    expect(sendFailureLogs()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(host.sendInvokeResult).toHaveBeenCalledTimes(41);
    expect(sendFailureLogs()).toHaveLength(1);
    expect(logsContaining(diagnosticLog.warn.mock.calls, 'queued invoke-result after local send backpressure'))
      .toHaveLength(1);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    host.drain();
    await vi.advanceTimersByTimeAsync(500);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
    expect(host.sendInvokeResult).toHaveBeenLastCalledWith(
      'ctrl-phone', 'stat-1', expect.objectContaining({ ok: true }),
    );
    expect(logsContaining(diagnosticLog.info.mock.calls, 'flushed queued invoke-result for fs:stat-path'))
      .toHaveLength(1);
    expect(sendFailureLogs()).toHaveLength(1);
  });

  it('控制端重传仍在排队的同一请求：照常补发，不再逐次记发送失败', async () => {
    setRemoteBotSessionLookup(async () => 'ordinary');
    const host = wireBackpressuredHost();
    host.frame(statInvoke);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 3; i += 1) host.frame(statInvoke);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.sendInvokeResult).toHaveBeenCalledTimes(4);
    expect(sendFailureLogs()).toHaveLength(1);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    host.drain();
    host.frame(statInvoke);
    await vi.advanceTimersByTimeAsync(0);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
    expect(logsContaining(diagnosticLog.info.mock.calls, 'flushed queued invoke-result for fs:stat-path'))
      .toHaveLength(1);
  });
});

describe('[5] outbox flush 的 presence 显式离线门禁', () => {
  it('presence 明确离线的控制端本轮跳过(条目保留),在线控制端照常投递;设备回归后可投', () => {
    const offline = new Set(['ctrl-offline']);
    setDispatchPresenceOfflineCheck((id) => offline.has(id));
    const sendInvokeResult = vi.fn().mockImplementation(() => {
      throw notConnected();
    });
    const client = mkClient({ sendInvokeResult });
    __testing.setActiveClient(client as never);

    for (const src of ['ctrl-offline', 'ctrl-online']) {
      __testing.sendInvokeResultSafe(
        client as never,
        src,
        `req-${src}`,
        { ok: true, result: 1 },
        'local-db:sessions:list',
      );
    }
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);

    sendInvokeResult.mockImplementation(() => {});
    const callsBefore = sendInvokeResult.mock.calls.length;
    flushRemoteInvokeResultOutboxOnReconnect();
    const flushed = sendInvokeResult.mock.calls.slice(callsBefore);
    expect(flushed.map((c) => c[0])).toEqual(['ctrl-online']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    offline.clear();
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult).toHaveBeenLastCalledWith(
      'ctrl-offline',
      'req-ctrl-offline',
      expect.anything(),
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });

  it('定向 flush(link-open 触发)不受门禁约束:对端已主动建链是更强的在线证据', () => {
    setDispatchPresenceOfflineCheck(() => true);
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw notConnected();
    });
    const client = mkClient({ sendInvokeResult });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-1',
      { ok: true, result: 1 },
      'local-db:sessions:list',
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    flushRemoteInvokeResultOutboxOnReconnect();
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    __testing.flushRemoteInvokeResultOutbox('ctrl-a');
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });

  it('presence 滞后为 offline 但控制端已 link-open 回归:全量轮不再拦它(定向轮失败后的无参重试照样投递)', () => {
    setDispatchPresenceOfflineCheck(() => true);
    const sendInvokeResult = vi.fn().mockImplementation(() => {
      throw backpressure();
    });
    const client = mkClient({ sendInvokeResult });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-1',
      { ok: true, result: 1 },
      'local-db:sessions:list',
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    let calls = sendInvokeResult.mock.calls.length;
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult.mock.calls.length).toBe(calls);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    expect(__testing.getActiveControllers().map((c) => c.deviceId)).toEqual(['ctrl-a']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    sendInvokeResult.mockImplementation(() => {});
    calls = sendInvokeResult.mock.calls.length;
    vi.advanceTimersByTime(500);
    expect(sendInvokeResult.mock.calls.length).toBeGreaterThan(calls);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });

  it('presence 宣告离线拆掉 accepted link 后:全量轮重新受门禁约束', () => {
    setDispatchPresenceOfflineCheck(() => true);
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw notConnected();
    });
    const client = mkClient({ sendInvokeResult });
    __testing.setActiveClient(client as never);
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-1', undefined);
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-1',
      { ok: true, result: 1 },
      'local-db:sessions:list',
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    sendInvokeResult.mockImplementation(() => {
      throw notConnected();
    });
    let calls = sendInvokeResult.mock.calls.length;
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult.mock.calls.length).toBeGreaterThan(calls);

    handleControllerOffline('ctrl-a');
    calls = sendInvokeResult.mock.calls.length;
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(sendInvokeResult.mock.calls.length).toBe(calls);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
  });

  it('presence 判据未接线(null)时 fail-open:行为与门禁不存在时一致', () => {
    const sendInvokeResult = vi.fn().mockImplementationOnce(() => {
      throw notConnected();
    });
    const client = mkClient({ sendInvokeResult });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-1',
      { ok: true, result: 1 },
      'local-db:sessions:list',
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    flushRemoteInvokeResultOutboxOnReconnect();
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });
});

describe('[3] outbox 保留时长按 channel 收窄', () => {
  it('锁「预算 ×2」联动:表内 channel 跟随共享表,缺省 30s→60s', () => {
    const listingBudget = INVOKE_TIMEOUT_OVERRIDES_MS['local-db:sessions:list'];
    const worktreeBudget = INVOKE_TIMEOUT_OVERRIDES_MS['worktree:create'];
    expect(listingBudget).toBe(12_000);
    expect(worktreeBudget).toBe(300_000);
    expect(__testing.outboxEntryMaxAgeMs('local-db:sessions:list')).toBe(
      Math.min(listingBudget * 2, 120_000),
    );
    expect(__testing.outboxEntryMaxAgeMs(undefined)).toBe(60_000);
    expect(__testing.outboxEntryMaxAgeMs('worktree:create')).toBe(worktreeBudget * 2);
  });

  it('离线慢扫描按逐条 TTL 出清:listing(24s 档)先被丢,长任务 channel 保留到自己的 TTL', () => {
    const sendInvokeResult = vi.fn(() => {
      throw notConnected();
    });
    const client = mkClient({
      sendInvokeResult,
      getStatus: vi.fn(() => 'connecting') as never,
    });
    __testing.setActiveClient(client as never);
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-listing',
      { ok: true, result: 1 },
      'local-db:sessions:list',
    );
    __testing.sendInvokeResultSafe(
      client as never,
      'ctrl-a',
      'req-worktree',
      { ok: true, result: 2 },
      'worktree:create',
    );
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);

    vi.advanceTimersByTime(61_000);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    const worktreeTtl = __testing.outboxEntryMaxAgeMs('worktree:create');
    vi.advanceTimersByTime(worktreeTtl - 61_000 - 1_000);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
    vi.advanceTimersByTime(11_000);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
  });
});

describe('[5] orphan 截止时间按 channel 收窄', () => {
  it('distinguishes recent directory queries from a stalled filesystem probe without logging paths', async () => {
    const client = mkClient();
    const channel = 'local-db:recent-workdirs:list';
    const directories = deferred<unknown[][]>();
    const sessions = deferred<unknown[][]>();
    const probe = deferred<Awaited<ReturnType<typeof stat>>>();
    vi.mocked(stat).mockReturnValueOnce(probe.promise);
    const send = vi.fn().mockReturnValueOnce(directories.promise).mockReturnValueOnce(sessions.promise);
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected database operation'); };
    const db = {
      drizzle: createDrizzleProxy({ send }), vecAvailable: false,
      query: unexpected, queryOne: unexpected, exec: unexpected, tx: unexpected, dispose: unexpected,
    };
    invokeRegistry.register(channel, () => listRecentWorkdirs(db, []));
    const handling = __testing.handleInvoke(client as never, 'ctrl-a', 'fedcba98-1234', { channel, args: [] });
    const path = '/private/project-name';
    try {
      await vi.advanceTimersByTimeAsync(125);
      directories.resolve([[path, 1000]]);
      await vi.advanceTimersByTimeAsync(250);
      sessions.resolve([[path, null, 'pi']]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(stat).toHaveBeenCalledWith(path);
      expect(client.sendInvokeResult).not.toHaveBeenCalled();
      probe.resolve({ isDirectory: () => true } as Awaited<ReturnType<typeof stat>>);
      await handling;
      expect(send).toHaveBeenCalledTimes(2);
      expect(client.sendInvokeResult.mock.calls[0][2]).toEqual({ ok: true, result: [
        { path, lastUsedAt: new Date(1000).toISOString(), exists: true, knownAgentKinds: ['pi'] },
      ] });
      const events = diagnosticLog.info.mock.calls
        .filter(([message]) => typeof message === 'string' && message.startsWith('device-link diagnostic '))
        .map(([message]) => JSON.parse(message.slice('device-link diagnostic '.length)))
        .filter(event => event.stage === 'execution' && event.request === 'fedcba98');
      expect(JSON.stringify(events)).not.toContain(path);
      expect(events).toMatchObject([
        { outcome: 'waiting', activeStage: 'workdirStat', stagesMs: { workdirRows: 125, workdirSessions: 250 } },
        { outcome: 'settled', activeStage: null, stagesMs: {
          workdirRows: 125, workdirSessions: 250, workdirStat: 31_000, handler: 31_375,
        } },
      ]);
    } finally {
      directories.resolve([]);
      sessions.resolve([]);
      probe.resolve({ isDirectory: () => false } as Awaited<ReturnType<typeof stat>>);
      vi.mocked(stat).mockReset();
      await handling;
    }
  });

  it('records execution completion only when the handler settles after the orphan deadline', async () => {
    const client = mkClient();
    const busy = vi.fn();
    setRemoteInvokeBusyChangedListener(busy);
    let finish!: (value: unknown) => void;
    const handler = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    invokeRegistry.register('maker:compact-session', handler);
    const requestId = 'abcdef12-0000-0000-0000-000000000000';
    const handling = __testing.handleInvoke(client as never, 'ctrl-a', requestId,
      { channel: 'maker:compact-session', args: ['s1'] });
    const executionLogs = () => diagnosticLog.info.mock.calls
      .filter(([message]) => typeof message === 'string' && message.startsWith('device-link diagnostic '))
      .map(([message]) => JSON.parse(message.slice('device-link diagnostic '.length)))
      .filter(record => record.stage === 'execution' && record.request === 'abcdef12');
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledOnce();
      expect(busy).toHaveBeenLastCalledWith(true);
      const deadline = __testing.remoteInvokeOrphanTimeoutForChannelMs('maker:compact-session');
      await vi.advanceTimersByTimeAsync(deadline);
      await handling;
      expect(client.sendInvokeResult).toHaveBeenCalledOnce();
      expect(client.sendInvokeResult.mock.calls[0][2]).toMatchObject({ ok: false,
        error: { code: 'IPC_ERROR', message: expect.stringContaining('[TIMEOUT]') } });
      expect(busy).toHaveBeenLastCalledWith(false);
      expect(executionLogs()).toContainEqual(expect.objectContaining({ outcome: 'waiting', activeStage: 'handler' }));
      expect(executionLogs().some(record => record.outcome === 'settled')).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      finish({});
      await vi.advanceTimersByTimeAsync(0);
      expect(executionLogs()).toContainEqual(expect.objectContaining({ outcome: 'settled',
        executionMs: deadline + 1_000, activeStage: null,
        stagesMs: expect.objectContaining({ handler: deadline + 1_000 }) }));
      expect(client.sendInvokeResult).toHaveBeenCalledOnce();
      expect(busy.mock.calls).toEqual([[true], [false]]);
    } finally {
      finish?.({});
      await vi.advanceTimersByTimeAsync(0);
      setRemoteInvokeBusyChangedListener(null);
    }
  });

  it('默认 invoke 保持 60s，只有 compact 使用 22min 长预算', () => {
    const compactBudget = INVOKE_TIMEOUT_OVERRIDES_MS['maker:compact-session'];
    expect(compactBudget).toBe(11 * 60_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(undefined)).toBe(60_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs('maker:list-active')).toBe(60_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs('maker:compact-session')).toBe(
      compactBudget * 2,
    );
  });

  it('按与控制端相同的动作级预算给任务复制统计留足时间', () => {
    const orphan = (action: string) =>
      __testing.remoteInvokeOrphanTimeoutForChannelMs(TASK_MIGRATION_CHANNEL, [
        { action, sessionId: 's' },
      ]);
    expect(orphan('estimate')).toBe(TASK_MIGRATION_ESTIMATE_TIMEOUT_MS * 2);
    expect(orphan('status')).toBe(60_000);
    const outbox = (action: string) =>
      __testing.outboxEntryMaxAgeMs(TASK_MIGRATION_CHANNEL, [{ action, sessionId: 's' }]);
    expect(outbox('estimate')).toBe(TASK_MIGRATION_ESTIMATE_TIMEOUT_MS * 2);
    expect(outbox('status')).toBe(60_000);
  });

  it('被控端从不早于控制端放弃：orphan 与 outbox 覆盖每个通道与动作的等待预算', () => {
    const calls: Array<[string | undefined, unknown[] | undefined]> = [
      [undefined, undefined],
      ...Object.keys(INVOKE_TIMEOUT_OVERRIDES_MS).map(
        (channel) => [channel, undefined] as [string, undefined],
      ),
      ...['estimate', 'receive', 'status', 'start', 'caps'].map(
        (action) => [TASK_MIGRATION_CHANNEL, [{ action, sessionId: 's' }]] as [string, unknown[]],
      ),
      ...['execute', 'prepare', 'describe', 'cancel'].map(
        (op) => [DEVICE_SHARE_CHANNEL, [{ op }]] as [string, unknown[]],
      ),
    ];
    for (const [channel, args] of calls) {
      const budget =
        (channel && resolveRemoteInvokeTimeoutMs(channel, args, 'desktop')) || 30_000;
      expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(channel, args)).toBeGreaterThanOrEqual(budget);
      expect(__testing.outboxEntryMaxAgeMs(channel, args)).toBeGreaterThanOrEqual(budget);
    }
  });

  it('keeps device-share execute alive past 60s on the host and preserves default channel deadlines', async () => {
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(DEVICE_SHARE_CHANNEL, [{ op: 'execute' }])).toBeGreaterThan(16 * 60_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(DEVICE_SHARE_CHANNEL, [{ op: 'execute' }])).toBe(32 * 60_000);
    expect(__testing.outboxEntryMaxAgeMs(DEVICE_SHARE_CHANNEL, [{ op: 'execute' }])).toBe(32 * 60_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(DEVICE_SHARE_CHANNEL, [{ op: 'prepare' }])).toBe(240_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs(DEVICE_SHARE_CHANNEL, [{ op: 'describe' }])).toBe(240_000);
    expect(__testing.remoteInvokeOrphanTimeoutForChannelMs('maker:list-active')).toBe(60_000);

    const client = mkClient();
    const peer = deviceShareGuestPeer('share-1', 'member-1', 'guest-1');
    const pending = deferred<{ text: string; exitCode: number }>();
    const handle = vi.fn(() => pending.promise);
    const guest = {
      shareId: 'share-1',
      memberId: 'member-1',
      guestSubject: 'guest:account',
      memberVersion: 1,
      isCurrent: () => true,
    };
    setDeviceShareDispatchHost({
      capture: (src) => (src === peer ? guest : null),
      host: () => ({
        policy: (shareId: string) => (shareId === 'share-1'
          ? { directories: ['/project'], worktree: 'optional' as const, maxPermissionMode: 'ask' as const }
          : undefined),
        handle,
      }) as unknown as DeviceShareHost,
    });
    try {
      __testing.handleLinkOpen(client as never, peer, 'open-share', {
        controllerName: 'guest',
        appVersion: '1.0.0',
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [DEVICE_SHARE_RELAY_CAPABILITY],
      });
      const handling = __testing.handleInvoke(client as never, peer, 'req-share-exec', {
        channel: DEVICE_SHARE_CHANNEL,
        args: [{ op: 'execute' }],
      });
      await vi.advanceTimersByTimeAsync(65_000);
      expect(handle).toHaveBeenCalledOnce();
      expect(client.sendInvokeResult).not.toHaveBeenCalled();

      pending.resolve({ text: 'completed after 65s', exitCode: 0 });
      await handling;
      expect(client.sendInvokeResult).toHaveBeenCalledOnce();
      expect(client.sendInvokeResult.mock.calls[0][2]).toEqual({
        ok: true,
        result: { text: 'completed after 65s', exitCode: 0 },
      });
    } finally {
      pending.resolve({ text: 'cancelled', exitCode: 0 });
      setDeviceShareDispatchHost(null);
    }
  });
});

describe('[6] active controller 生命周期与故障半径', () => {
  it('protects a long-running inbound dispatch while reclaiming an idle neighbor for a waiter', async () => {
    const pairs = new Map<string, Array<{ events: DirectRuntimeEvents; closed: boolean }>>();
    const runtime = (maxPeers = 16): DirectRuntime => {
      const bridge = createDirectRuntimeBridge({ maxPeers });
      const native: DirectRuntime = { create(id, events) {
        const row = { events, closed: false }, pair = pairs.get(id) ?? [];
        pairs.set(id, pair); pair.push(row);
        return { offer: async () => id, accept: async () => id,
          answer: async () => { queueMicrotask(() => pair.forEach(p => { if (!p.closed) p.events.open(); })); },
          send: text => { queueMicrotask(() => { const other = pair.find(p => p !== row && !p.closed); other?.events.message(text); }); },
          bufferedAmount: 0,
          close: () => pair.forEach(p => { if (!p.closed) { p.closed = true; p.events.closed(); } }),
        };
      } };
      const host = createDirectRuntimeHost(native, event => bridge.receive(event));
      const detach = bridge.attach(command => { void host.command(command); });
      return { ...bridge.runtime, suspend() { detach(); host.dispose(); } };
    };
    const relay = new DispatchTestRelay(true), routed = vi.spyOn(relay, 'route');
    const target = makeDispatchTestClient(relay, 'a-target', { directRuntime: runtime(2), isPeerBusy: hasRemoteInvokeWorkForPeer });
    const busy = makeDispatchTestClient(relay, 'b-busy', { directRuntime: runtime() });
    const idle = makeDispatchTestClient(relay, 'c-idle', { directRuntime: runtime() });
    const waiting = makeDispatchTestClient(relay, 'd-waiting', { directRuntime: runtime() });
    const clients = [target, busy, idle, waiting];
    let finish!: (value: unknown) => void;
    const compact = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    invokeRegistry.register('maker:compact-session', compact);
    const unbind = wireInboundDispatch(target);
    const pump = () => vi.advanceTimersByTimeAsync(1);
    const open = async (client: DeviceLinkClient) => {
      const opening = client.openLink('a-target', { controllerName: 'fixture', protocolVersion: 1, appVersion: '1' });
      void opening.catch(() => {});
      await vi.waitFor(() => expect(client.isLinkReady('a-target')).toBe(true));
      await opening; await pump();
    };
    try {
      clients.forEach(client => client.start()); await pump();
      for (const client of [busy, idle]) {
        await open(client);
        await vi.waitFor(() => expect(target.getPeerPath(client.getSelfDeviceId()!)).toBe('direct'));
      }
      expect(target.getPeerPath('b-busy')).toBe('direct');
      expect(target.getPeerPath('c-idle')).toBe('direct');
      const originalBusySessions = [...pairs.values()][0];
      const result = busy.invoke('a-target', { channel: 'maker:compact-session', args: ['fixture-session'] },
        INVOKE_TIMEOUT_OVERRIDES_MS['maker:compact-session']);
      void result.catch(() => {});
      await pump(); expect(compact).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await open(waiting);
      expect(target.getPeerPath('d-waiting')).toBe('relay');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(originalBusySessions.every(session => !session.closed)).toBe(true);
      expect(target.getPeerPath('b-busy')).toBe('direct');
      expect(target.getPeerPath('c-idle')).toBe('relay');
      expect(target.getPeerPath('d-waiting')).toBe('direct');
      const before = routed.mock.calls.length;
      finish({ compacted: true }); await pump();
      await expect(result).resolves.toMatchObject({ ok: true, result: { compacted: true } });
      expect(routed.mock.calls.slice(before).filter(([src, , env]) => src === 'a-target' && env.dst === 'b-busy' && env.kind === 'invoke-result')).toEqual([]);
      expect(compact).toHaveBeenCalledOnce();
      expect(target.getPeerPath('d-waiting')).toBe('direct');
    } finally { finish?.({ compacted: true }); await pump(); clients.forEach(client => client.stop()); unbind(); invokeRegistry.reset(); }
  });
  it.each(['activity', 'patch', 'text', 'snapshot'] as const)(
    'delivers retained group %s through real push admission while relay is offline', async (kind) => {
      const relay = new DispatchTestRelay(true);
      const target = makeDispatchTestClient(relay, 'executor', { retainDirectPathsOnRelayLoss: true });
      const controller = makeDispatchTestClient(relay, 'group-owner', { retainDirectPathsOnRelayLoss: true });
      const other = makeDispatchTestClient(relay, 'other-owner', { retainDirectPathsOnRelayLoss: true });
      const delivered: Array<{ channel: string; payload: unknown }> = [];
      controller.onFrame(env => {
        if (env.kind === 'push') delivered.push(env.payload as { channel: string; payload: unknown });
      });
      const unwire = wireInboundDispatch(target);
      __testing.setActiveClient(target);
      const offStatus = target.onStatusChange(status => {
        if (status !== 'online') deactivateAllControllers('relay-disconnected', 'same-account',
          id => target.hasOfflineDirectPath(id));
      });
      const pump = () => vi.advanceTimersByTimeAsync(1);
      const handles: Array<ReturnType<DeviceLinkClient['attachDirectPath']>> = [];
      let hold = false;
      const held: string[] = [];
      const capabilities = [CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1];
      try {
        target.start(); controller.start(); other.start(); await pump();
        const openings = Promise.all([controller, other].map(c => c.openLink('executor', {
          controllerName: 'Group', protocolVersion: 1, appVersion: '1',
        })));
        await pump(); await openings;
        const subscribing = Promise.all([controller, other].map(c => c.invoke('executor', {
          channel: DL_SUBSCRIBE_CHANNEL,
          args: [{ topics: ['sessions', 'session:s1'], controllerName: 'Group', capabilities }],
        })));
        await pump(); await subscribing;
        handles[0] = target.attachDirectPath('group-owner', {
          send: text => { if (hold) held.push(text); else queueMicrotask(() => handles[1].receive(text)); },
          close: () => { handles[0]?.closed(); handles[1]?.closed(); },
        });
        handles[1] = controller.attachDirectPath('executor', {
          send: text => queueMicrotask(() => handles[0].receive(text)),
          close: () => { handles[0]?.closed(); handles[1]?.closed(); },
        });
        pushSessionActivityToController('group-owner', { sessionId: 's1', isTurnRunning: true });
        await pump();
        expect(delivered).toContainEqual({ channel: 'local-db:sessions:activity', payload: { sessionId: 's1', isTurnRunning: true } });
        delivered.length = 0;
        relay.disconnect('executor');
        expect(target.hasOfflineDirectPath('group-owner')).toBe(true);
        expect(subscriptions.getControllersForTopic('sessions')).toEqual(['group-owner']);
        const delta = { sessionId: 's1', persistId: 'p1', event: {
          type: 'text', source: 'codex', data: { text: 'retained suffix', isFinal: false },
        } };
        const snapshot = { ...delta, event: { ...delta.event, data: {
          text: 'whole retained prefix', isFinal: false, isFullText: true,
        } } };
        setSessionTextSnapshotReader(() => snapshot);
        if (kind === 'activity') pushSessionActivityToController('group-owner', { sessionId: 's1', isTurnRunning: false });
        else if (kind === 'patch') tapWindowBroadcast('local-db:sessions:patched', { sessionId: 's1', patch: { title: 'Retained task' } });
        else {
          if (kind === 'snapshot') {
            hold = true;
            for (let i = 0; i < 2 * __testing.sessionActivityWindowSoftCap; i++) target.sendPush('group-owner', 'test:occupy', { i });
          }
          tapWindowBroadcast('maker:event', delta);
          await vi.advanceTimersByTimeAsync(120);
          if (kind === 'snapshot') expect(delivered.some(p => p.channel === MAKER_EVENT_BATCH_CHANNEL)).toBe(false);
          hold = false;
          for (const text of held.splice(0)) handles[1].receive(text);
        }
        await vi.advanceTimersByTimeAsync(500);
        const expected = kind === 'activity'
          ? { channel: 'local-db:sessions:activity', payload: { sessionId: 's1', isTurnRunning: false } }
          : kind === 'patch' ? { channel: 'local-db:sessions:patched', payload: { sessionId: 's1', patch: { title: 'Retained task' } } }
            : kind === 'text' ? { channel: MAKER_EVENT_BATCH_CHANNEL, payload: { sessionId: 's1', events: [delta] } }
              : { channel: SESSION_SYNC_CHANNEL, payload: { ...snapshot, resyncRequired: false } };
        expect(delivered.filter(p => p.channel === expected.channel)).toEqual([expected]);
        expect(__testing.sessionActivityStageSize('group-owner')).toBe(0);
        expect(target.getStatus()).not.toBe('online');
        expect(target.getReliableSendQueueDepth('group-owner')).toBe(0);
      } finally {
        offStatus(); unwire(); target.stop(); controller.stop(); other.stop();
      }
    },
  );

  it('重连后的首个有效订阅只替换本设备记住的旧通配，保留正在查看的任务', async () => {
    vi.useRealTimers();
    const relay = new DispatchTestRelay();
    const target = makeDispatchTestClient(relay, 'target');
    const phone = makeDispatchTestClient(relay, 'phone');
    const legacy = makeDispatchTestClient(relay, 'legacy');
    const unwire = wireInboundDispatch(target);
    const offRoute = target.onPeerRouteStateChanged(change => {
      if (change.state === 'offline') handleControllerOffline(change.deviceId, change);
    });
    const relaxed = vi.fn(subscriptions.getRemoteArchiveProtection);
    const offRelaxed = subscriptions.onRemoteArchiveProtectionRelaxed(relaxed);
    const subscribe = (topics: string[]) => phone.invoke('target', {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics }],
    });
    try {
      const clients = [target, phone, legacy];
      for (const client of clients) client.start();
      await vi.waitFor(() => expect(clients.every(client => client.getStatus() === 'online')).toBe(true));
      const open = { controllerName: 'controller', protocolVersion: PROTOCOL_VERSION, appVersion: '1' };
      await phone.openLink('target', open);
      await legacy.openLink('target', open);
      relay.offline.add('phone');
      target.sendInvokeResult('phone', 'offline-probe', { ok: true, result: null });
      expect(subscriptions.controllerHasTopic('phone', '*')).toBe(false);
      expect(subscriptions.getControllerTopics('phone')).toEqual(['*']);

      relay.offline.delete('phone');
      await phone.openLink('target', { ...open, capabilities: [CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1] });
      expect(subscriptions.controllerHasTopic('phone', '*')).toBe(false);
      await subscribe([]);
      await subscribe(['*', 'session:', 'invalid']);
      expect(subscriptions.getControllerTopics('phone')).toEqual(['*']);
      await expect(subscribe(['sessions', 'session:a'])).resolves.toMatchObject({ ok: true });
      expect(subscriptions.getKnownControllersForTopic('session:b')).toEqual(['legacy']);
      expect(subscriptions.getRemoteArchiveProtection().remoteUnknown).toBe(true);
      expect(relaxed).not.toHaveBeenCalled();

      legacy.closeLink('target', 'user');
      expect(relaxed).toHaveReturnedWith({ viewed: new Set(['a']), remoteUnknown: false });
      await subscribe(['sessions', 'session:a']);
      expect(relaxed).toHaveBeenCalledTimes(1);
      phone.closeLink('target', 'user');
      expect(subscriptions.getRemoteArchiveProtection()).toEqual({ viewed: new Set(), remoteUnknown: false });
    } finally {
      offRelaxed();
      offRoute();
      unwire();
      target.stop();
      phone.stop();
      legacy.stop();
    }
  });

  it('真实双 peer 链路中 A 的 DEVICE_OFFLINE 不清 B，B 的在途请求仍能完成', async () => {
    const lost = vi.spyOn(remoteDesktop, 'signalingLost');
    const stop = vi.spyOn(remoteDesktop, 'stop');
    vi.useRealTimers();
    const relay = new DispatchTestRelay();
    const target = makeDispatchTestClient(relay, 'target');
    const controllerA = makeDispatchTestClient(relay, 'ctrl-a');
    const controllerB = makeDispatchTestClient(relay, 'ctrl-b');

    wireInboundDispatch(target);
    __testing.setActiveClient(target);
    const routeChanges: string[] = [];
    target.onPeerRouteStateChanged((change) => {
      routeChanges.push(`${change.deviceId}:${change.state}`);
      if (change.state === 'offline') handleControllerOffline(change.deviceId, change);
    });
    target.start();
    controllerA.start();
    controllerB.start();
    await vi.waitFor(() => {
      expect(target.getStatus()).toBe('online');
      expect(controllerA.getStatus()).toBe('online');
      expect(controllerB.getStatus()).toBe('online');
    });

    const openPayload = {
      controllerName: 'controller',
      protocolVersion: 1,
      appVersion: '1.0.0',
    };
    await Promise.all([
      controllerA.openLink('target', openPayload),
      controllerB.openLink('target', openPayload),
    ]);
    await expect(controllerA.invoke('target', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['session:a'], controllerName: 'A', capabilities: ['cap-a'] }],
    })).resolves.toMatchObject({ ok: true });

    relay.holdNext((senderId, envelope) => (
      senderId === 'target' && envelope.dst === 'ctrl-b' && envelope.kind === 'invoke-result'
    ));
    const pendingFromB = controllerB.invoke('target', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['session:b'], controllerName: 'B', capabilities: ['cap-b'] }],
    });
    await vi.waitFor(() => expect(relay.heldCount()).toBe(1));

    relay.offline.add('ctrl-a');
    lost.mockClear();
    stop.mockClear();
    target.sendInvokeResult('ctrl-a', 'offline-probe', { ok: true, result: null });

    expect(routeChanges).toContain('ctrl-a:offline');
    expect(lost).toHaveBeenCalledWith('ctrl-a');
    expect(lost).not.toHaveBeenCalledWith('ctrl-b');
    expect(stop).not.toHaveBeenCalledWith('ctrl-b');
    expect(__testing.getActiveControllers().map((controller) => controller.deviceId).sort()).toEqual([
      'ctrl-b',
    ]);
    expect(subscriptions.getKnownControllersForTopic('session:a')).toEqual(['ctrl-a']);
    expect(subscriptions.getKnownControllersForTopic('session:b')).toEqual(['ctrl-b']);
    expect(__testing.controllerSupports('ctrl-a', 'cap-a')).toBe(true);

    relay.releaseHeld();
    await expect(pendingFromB).resolves.toMatchObject({ ok: true });

    target.stop();
    controllerA.stop();
    controllerB.stop();
  });

  it('retains the group subscription and background catalog pushes without retaining unrelated controllers', () => {
    let status = 'online';
    const keep = (id: string) => id === 'group-owner';
    const client = mkClient({ getStatus: vi.fn(() => status), hasOfflineDirectPath: vi.fn(keep) });
    __testing.setActiveClient(client as never);
    const payload = { controllerName: 'group', protocolVersion: PROTOCOL_VERSION, appVersion: '1',
      capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] };
    __testing.handleLinkOpen(client as never, 'group-owner', 'group-open', payload);
    __testing.handleLinkOpen(client as never, 'other', 'other-open', payload);
    subscriptions.subscribe('group-owner', ['session:a'], 'Group', ['cap-a', DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1]);
    subscriptions.subscribe('other', ['session:b'], 'Other', ['cap-b', DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1]);
    status = 'connecting';
    deactivateAllControllers('relay-disconnected', 'same-account', keep);
    expect(__testing.getActiveControllers().map(c => c.deviceId)).toEqual(['group-owner']);
    expect(subscriptions.getControllersForTopic('session:a')).toEqual(['group-owner']);
    expect(subscriptions.getControllersForTopic('session:b')).toEqual([]);
    tapWindowBroadcast('maker:provider:changed', {});
    expect(client.sendPush).toHaveBeenCalledWith('group-owner', 'maker:provider:changed', {});
    expect(client.sendPush.mock.calls.some(call => call[0] === 'other')).toBe(false);
    handleControllerOffline('group-owner');
    expect(__testing.getActiveControllers()).toEqual([]);
  });

  it('relay 断开清空所有 active projection，但保留 remembered topics/capabilities', () => {
    subscriptions.subscribe('ctrl-a', ['session:a'], 'A', ['cap-a']);
    subscriptions.subscribe('ctrl-b', ['fs-watch:/repo'], 'B', ['cap-b']);
    const changes: Array<{ active: string[]; updateRelaunch: string[] }> = [];
    setControllersChangedListener((active, updateRelaunch) => {
      changes.push({
        active: active.map((controller) => controller.deviceId),
        updateRelaunch: updateRelaunch.map((controller) => controller.deviceId),
      });
    });

    deactivateAllControllers('relay-disconnected');

    expect(__testing.getActiveControllers()).toEqual([]);
    expect(__testing.getUpdateRelaunchControllers()).toEqual([]);
    expect(subscriptions.getKnownControllersForTopic('session:a')).toEqual(['ctrl-a']);
    expect(subscriptions.getKnownControllersForTopic('fs-watch:/repo')).toEqual(['ctrl-b']);
    expect(__testing.controllerSupports('ctrl-a', 'cap-a')).toBe(true);
    expect(__testing.controllerSupports('ctrl-b', 'cap-b')).toBe(true);
    expect(changes.at(-1)).toEqual({ active: [], updateRelaunch: [] });
  });

  it('跨账号控制端在独立连接上时,一条连接断开只清这条连接上的控制端', () => {
    const guest = sharedTaskGuestPeer('task-a', 'member-a', 'guest-device');
    const activeIds = () => __testing.getActiveControllers().map((controller) => controller.deviceId);
    subscriptions.subscribe('ctrl-a', ['session:a'], 'A', []);
    subscriptions.subscribe(guest, ['session:b'], 'Guest', []);

    deactivateAllControllers('relay-disconnected', 'same-account');
    expect(activeIds()).toEqual([guest]);

    subscriptions.subscribe('ctrl-a', ['session:a'], 'A', []);
    deactivateAllControllers('cross-account-relay-disconnected', 'cross-account');
    expect(activeIds()).toEqual(['ctrl-a']);
  });

  it('旧 connection epoch 的 offline 事件不能清掉新 link-open 的 active controller', () => {
    let connectionEpoch = 1;
    const client = mkClient({ getConnectionEpoch: vi.fn(() => connectionEpoch) });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-old', undefined);
    connectionEpoch = 2;
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-new', undefined);

    handleControllerOffline('ctrl-a', {
      deviceId: 'ctrl-a',
      state: 'offline',
      connectionEpoch: 1,
      linkGeneration: 1,
    });
    expect(__testing.getActiveControllers().map((controller) => controller.deviceId)).toEqual([
      'ctrl-a',
    ]);

    handleControllerOffline('ctrl-a', {
      deviceId: 'ctrl-a',
      state: 'offline',
      connectionEpoch: 2,
      linkGeneration: 1,
    });
    expect(__testing.getActiveControllers()).toEqual([]);
  });

  it('同一 connection 内旧 link 的 offline 事件不能清掉重新打开后的 controller', () => {
    let linkGeneration = 1;
    const client = mkClient({
      getConnectionEpoch: vi.fn(() => 1),
      getPeerLinkGeneration: vi.fn(() => linkGeneration),
    });
    __testing.setActiveClient(client as never);

    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-old', undefined);
    linkGeneration = 2;
    __testing.handleLinkOpen(client as never, 'ctrl-a', 'open-new', undefined);

    handleControllerOffline('ctrl-a', {
      deviceId: 'ctrl-a',
      state: 'offline',
      connectionEpoch: 1,
      linkGeneration: 1,
    });
    expect(__testing.getActiveControllers().map((controller) => controller.deviceId)).toEqual([
      'ctrl-a',
    ]);

    handleControllerOffline('ctrl-a', {
      deviceId: 'ctrl-a',
      state: 'offline',
      connectionEpoch: 1,
      linkGeneration: 2,
    });
    expect(__testing.getActiveControllers()).toEqual([]);
  });
});

describe('被控浮窗读取控制端展示名', () => {
  afterEach(() => clearControllerDisplayNames());

  it('旧 presence 主机名作为最后一级回退，权威展示名优先', () => {
    setControllerFallbackDisplayName('ctrl-legacy', 'Legacy Mac');
    expect(getControllerDisplayName('ctrl-legacy')).toBe('Legacy Mac');
    setControllerDisplayName('ctrl-legacy', 'Dash 的 MacBook');
    expect(getControllerDisplayName('ctrl-legacy')).toBe('Dash 的 MacBook');
    clearControllerDisplayNames();
    expect(getControllerDisplayName('ctrl-legacy')).toBeUndefined();
  });

  it('权威名被显式清空时同时清掉旧 presence 主机名', () => {
    setControllerFallbackDisplayName('ctrl-legacy', 'Legacy Mac');
    setControllerDisplayName('ctrl-legacy', '');
    expect(getControllerDisplayName('ctrl-legacy')).toBeUndefined();
  });
});

describe('[7] 账号级状态快照不占满卡住对端的可靠窗口', () => {
  it('stages runtime-state and usage snapshots latest-wins for the busy peer only', async () => {
    let phoneDepth = 40;
    const sent: Array<{ dst: string; channel: string; payload: unknown }> = [];
    const client = {
      ...mkClient(),
      getReliableSendQueueDepth: vi.fn((dst: string) => (dst === 'phone' ? phoneDepth : 0)),
      sendPush: vi.fn((dst: string, channel: string, payload: unknown) => { sent.push({ dst, channel, payload }); }),
    };
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('phone', ['sessions'], 'phone');
    subscriptions.subscribe('desk', ['sessions'], 'desk');
    const to = (dst: string) => sent.filter((push) => push.dst === dst).map(({ channel, payload }) => ({ channel, payload }));

    for (let i = 0; i < 40; i++) {
      __testing.forwardPush('maker:schedule:event', { type: 'runtime-state', snapshot: { slotsInUse: i } });
    }
    for (let i = 0; i < 13; i++) {
      __testing.forwardPush('usage:codex-provider-account-changed', { providerId: 'p1', snapshot: { used: i } });
    }
    __testing.forwardPush('usage:codex-provider-account-changed', { providerId: 'p2', snapshot: null });
    __testing.forwardPush('maker:schedule:event', { type: 'fired', scheduleId: 's1', runId: 'r1' });

    const fired = { channel: 'maker:schedule:event', payload: { type: 'fired', scheduleId: 's1', runId: 'r1' } };
    const latest = [
      { channel: 'maker:schedule:event', payload: { type: 'runtime-state', snapshot: { slotsInUse: 39 } } },
      { channel: 'usage:codex-provider-account-changed', payload: { providerId: 'p1', snapshot: { used: 12 } } },
      { channel: 'usage:codex-provider-account-changed', payload: { providerId: 'p2', snapshot: null } },
    ];
    expect(to('desk')).toEqual([fired]);
    expect(to('phone')).toEqual([]);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(to('desk')).toEqual([fired, ...latest]);
    expect(to('phone')).toEqual([]);
    expect(__testing.latestStatePushStageSize('phone')).toBe(3);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(1);

    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(to('phone')).toEqual([fired, ...latest]);
    expect(__testing.latestStatePushStageSize('phone')).toBe(0);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(0);
  });

  it('causally folds 38 congested schedule cycles without losing unread completion and retires only own read outbox entries', async () => {
    let phoneDepth = 12;
    const sent: Array<{ dst: string; channel: string; payload: unknown }> = [];
    const failBackpressure = (): void => {
      throw new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full');
    };
    const client = {
      ...mkClient(),
      getReliableSendQueueDepth: vi.fn((dst: string) => (dst === 'phone' ? phoneDepth : 0)),
      sendPush: vi.fn((dst: string, channel: string, payload: unknown) => {
        sent.push({ dst, channel, payload });
      }),
      sendInvokeResult: vi.fn(failBackpressure),
    };
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('phone', ['sessions'], 'phone');

    for (let round = 1; round <= 38; round++) {
      __testing.forwardPush('maker:schedule:event', { type: 'fired', scheduleId: 'hb-1', runId: `r-${round}` });
      __testing.forwardPush('maker:schedule:event', { type: 'session-bound', scheduleId: 'hb-1', runId: `r-${round}`, sessionId: 's-hb' });
      __testing.forwardPush('maker:schedule:event', { type: 'silenced', scheduleId: 'hb-1', runId: `r-${round}` });
      if (round < 38) {
        __testing.forwardPush('maker:schedule:event', {
          type: 'completed',
          scheduleId: 'hb-1',
          runId: `r-${round}`,
          sessionId: 's-hb',
        });
      }
    }

    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
    expect(__testing.latestStatePushStageSize('phone')).toBe(1);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(2);

    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.map((item) => item.payload)).toEqual([
      { type: 'completed', scheduleId: 'hb-1', runId: 'r-37', sessionId: 's-hb' },
      { type: 'session-bound', scheduleId: 'hb-1', runId: 'r-38', sessionId: 's-hb' },
      { type: 'silenced', scheduleId: 'hb-1', runId: 'r-38' },
    ]);

    expect(__testing.sendInvokeResultSafe(client as never, 'phone', 'stale-read', { ok: true, result: ['big'] }, 'local-db:sessions:list', [], 'fp-1')).toBe(true);
    expect(__testing.sendInvokeResultSafe(client as never, 'phone', 'keep-write', { ok: true, result: { ok: 1 } }, 'maker:send', ['s1', 'hi'], 'fp-2')).toBe(true);
    expect(__testing.sendInvokeResultSafe(client as never, 'other', 'other-read', { ok: true, result: ['other'] }, 'local-db:sessions:list', [], 'fp-3')).toBe(true);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(3);

    client.sendInvokeResult.mockImplementation(() => undefined);
    await __testing.handleInvoke(client as never, 'phone', 'fresh-read', {
      channel: 'device-link:unsubscribe',
      args: [{ topics: ['sessions'] }],
      transfer: { retired: ['stale-read', 'keep-write', 'other-read'] },
    } as never);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);
  });

  it('drops staged snapshots once the controller unsubscribes from sessions', async () => {
    const client = { ...mkClient(), getReliableSendQueueDepth: vi.fn(() => 0) };
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('phone', ['sessions'], 'phone');
    __testing.forwardPush('usage:claude-account-changed', { daily: 1 });
    expect(__testing.latestStatePushStageSize('phone')).toBe(1);
    subscriptions.unsubscribe('phone', ['sessions']);
    await vi.advanceTimersByTimeAsync(250);
    expect(client.sendPush).not.toHaveBeenCalled();
    expect(__testing.latestStatePushStageSize('phone')).toBe(0);
  });

  it('preserves read/all-read causal order, multi-round session-bound/failed bindings, and >256 distinct schedule terminal states', async () => {
    const applyReceiverOracle = (events: readonly unknown[]) => {
      const unreadSchedules = new Set<string>();
      const boundSessionIds = new Set<string>();
      const lastEventBySchedule = new Map<string, NormalizedSchedulerEvent>();
      let sessionIndexRefreshes = 0;
      for (const raw of events) {
        const proj = projectScheduleEvent(raw);
        const ev = proj.event;
        if (ev.type === 'ready') {
          boundSessionIds.clear();
        }
        if (proj.runPatch.sessionId) {
          boundSessionIds.add(proj.runPatch.sessionId);
        }
        if (proj.refresh.sessionIndex) {
          sessionIndexRefreshes += 1;
        }
        if (proj.unreadImpact === 'may-increase' && 'scheduleId' in ev) {
          unreadSchedules.add(ev.scheduleId);
        } else if (ev.type === 'read') {
          unreadSchedules.delete(ev.scheduleId);
        } else if (ev.type === 'all-read') {
          unreadSchedules.clear();
        }
        if ('scheduleId' in ev) {
          lastEventBySchedule.set(ev.scheduleId, ev);
        }
      }
      return {
        unreadSchedules: [...unreadSchedules].sort(),
        boundSessionIds: [...boundSessionIds].sort(),
        lastEventBySchedule,
        hasSessionIndexRefresh: sessionIndexRefreshes > 0,
      };
    };

    let phoneDepth = 12;
    const sent: unknown[] = [];
    const client = {
      ...mkClient(),
      getReliableSendQueueDepth: vi.fn((dst: string) => (dst === 'phone' ? phoneDepth : 0)),
      sendPush: vi.fn((_dst: string, channel: string, payload: unknown) => {
        if (channel === 'maker:schedule:event') sent.push(payload);
      }),
    };
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('phone', ['sessions'], 'phone');

    const seqRead = [
      { type: 'completed', scheduleId: 's-order-1', runId: 'run-A', sessionId: 'sess-order-1' },
      { type: 'read', scheduleId: 's-order-1' },
      { type: 'fired', scheduleId: 's-order-1', runId: 'run-B' },
    ];
    expect(applyReceiverOracle([seqRead[0]!]).unreadSchedules).toEqual(['s-order-1']);
    for (const ev of seqRead) __testing.forwardPush('maker:schedule:event', ev);
    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(sent).toEqual(seqRead);
    expect(applyReceiverOracle(sent)).toEqual(applyReceiverOracle(seqRead));
    expect(applyReceiverOracle(sent).unreadSchedules).toEqual([]);

    sent.length = 0;
    phoneDepth = 12;
    const projectChange = { type: 'changed', scheduleId: 's-project', projectTeammateIds: ['buddy-a'] };
    __testing.forwardPush('maker:schedule:event', projectChange);
    __testing.forwardPush('maker:schedule:event', { type: 'changed', scheduleId: 's-project' });
    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(sent).toEqual([projectChange]);

    sent.length = 0;
    phoneDepth = 12;
    const seqAllRead = [
      { type: 'completed', scheduleId: 's-order-2', runId: 'run-A', sessionId: 'sess-order-2' },
      { type: 'all-read' },
      { type: 'fired', scheduleId: 's-order-2', runId: 'run-B' },
    ];
    expect(applyReceiverOracle([seqAllRead[0]!]).unreadSchedules).toEqual(['s-order-2']);
    for (const ev of seqAllRead) __testing.forwardPush('maker:schedule:event', ev);
    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(sent).toEqual(seqAllRead);
    expect(applyReceiverOracle(sent)).toEqual(applyReceiverOracle(seqAllRead));
    expect(applyReceiverOracle(sent).unreadSchedules).toEqual([]);

    sent.length = 0;
    phoneDepth = 12;
    const seqCrossRound = [
      { type: 'fired', scheduleId: 's-fail', runId: 'r-1' },
      { type: 'session-bound', scheduleId: 's-fail', runId: 'r-1', sessionId: 'sess-A' },
      { type: 'failed', scheduleId: 's-fail', runId: 'r-1', error: 'boom-1' },
      { type: 'fired', scheduleId: 's-fail', runId: 'r-2' },
      { type: 'session-bound', scheduleId: 's-fail', runId: 'r-2', sessionId: 'sess-B' },
      { type: 'failed', scheduleId: 's-fail', runId: 'r-2', error: 'boom-2' },
    ];
    for (const ev of seqCrossRound) __testing.forwardPush('maker:schedule:event', ev);
    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(applyReceiverOracle(sent)).toEqual(applyReceiverOracle(seqCrossRound));
    expect(applyReceiverOracle(sent).boundSessionIds).toEqual(['sess-A', 'sess-B']);
    expect(applyReceiverOracle(sent).unreadSchedules).toEqual(['s-fail']);

    sent.length = 0;
    phoneDepth = 12;
    const withinCapTerminals = Array.from({ length: 50 }, (_, idx) => ({
      type: 'completed',
      scheduleId: `sched-${idx + 1}`,
      runId: `run-${idx + 1}`,
      sessionId: `sess-${idx + 1}`,
    }));
    for (const ev of withinCapTerminals) __testing.forwardPush('maker:schedule:event', ev);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(50);
    phoneDepth = 0;
    await vi.advanceTimersByTimeAsync(10 * 125);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(0);
    expect(sent).toEqual(withinCapTerminals);

    sent.length = 0;
    phoneDepth = 12;
    let writableChecks = 0;
    client.getReliableSendQueueDepth.mockImplementation((dst: string) => {
      if (dst === 'phone') writableChecks += 1;
      return dst === 'phone' ? phoneDepth : 0;
    });
    const countsAt200400600: number[] = [];
    const bytesAt200400600: number[] = [];
    for (let round = 1; round <= 600; round++) {
      __testing.forwardPush('maker:schedule:event', {
        type: 'completed',
        scheduleId: 'sched-loop',
        runId: `r-${round}`,
        sessionId: `sess-loop-${round}`,
      });
      __testing.forwardPush('maker:schedule:event', {
        type: 'changed',
        scheduleId: 'sched-loop',
      });
      if (round === 200 || round === 400 || round === 600) {
        countsAt200400600.push(__testing.scheduleEventPushStageSize('phone'));
        bytesAt200400600.push(__testing.scheduleEventPushStageBytes('phone'));
      }
    }
    expect(countsAt200400600).toEqual([3, 3, 3]);
    expect(Math.max(...bytesAt200400600)).toBeLessThan(1_024);

    __testing.forwardPush('maker:schedule:event', {
      type: 'failed',
      scheduleId: 'sched-loop',
      runId: 'r-601',
      error: 'E'.repeat(12_000),
      sessionId: 'sess-loop-601',
    });
    expect(__testing.scheduleEventPushStageSize('phone')).toBeLessThanOrEqual(4);
    expect(__testing.scheduleEventPushStageBytes('phone')).toBeLessThanOrEqual(2_048);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(__testing.scheduleEventPushStageHasActiveTimer('phone')).toBe(false);
    const checksBeforeHour = writableChecks;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(writableChecks).toBe(checksBeforeHour);

    __testing.forwardPush('maker:schedule:event', {
      type: 'completed',
      scheduleId: 'sched-loop',
      runId: 'r-602',
      sessionId: 'sess-loop-602',
    });
    __testing.forwardPush('maker:schedule:event', {
      type: 'changed',
      scheduleId: 'sched-loop',
    });
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(3);
    expect(__testing.scheduleEventPushStageHasActiveTimer('phone')).toBe(false);

    phoneDepth = 0;
    __testing.wakePeerPushStages('phone');
    await vi.advanceTimersByTimeAsync(250);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(0);
    expect(sent).toEqual([
      { type: 'resync' },
      { type: 'completed', scheduleId: 'sched-loop', runId: 'r-602', sessionId: 'sess-loop-602' },
      { type: 'changed', scheduleId: 'sched-loop' },
    ]);
    const resyncProj = projectScheduleEvent(sent[0]);
    expect(resyncProj.refresh).toEqual({
      runRefresh: { mode: 'all' },
      scheduleList: true,
      sessionIndex: true,
      unreadSummary: true,
    });
    expect(projectScheduleEvent(sent[1]).runPatch.sessionId).toBe('sess-loop-602');
  });

  it('keeps the previously staged item when a newer one for the same key exceeds the byte cap', () => {
    const stage = new LatestStatePushStage(
      undefined,
      () => false,
      async () => {},
      () => {},
      () => true,
      { maxBytes: 100 },
    );
    try {
      stage.enqueue('k', { channel: 'c', payload: 'old', bytes: 40 });
      stage.enqueue('k', { channel: 'c', payload: 'too-big', bytes: 101 });
      expect(stage.size).toBe(1);
      expect(stage.byteSize).toBe(40);
      expect(stage.peek('k')?.payload).toBe('old');
      stage.enqueue('k', { channel: 'c', payload: 'new', bytes: 60 });
      expect(stage.peek('k')?.payload).toBe('new');
      expect(stage.byteSize).toBe(60);
    } finally {
      stage.dispose();
    }
  });

  it('delivers staged schedule events and latest-state snapshots on time during continuous 40ms ACK nudges without starvation', async () => {
    const directScheduleSent: unknown[] = [];
    const directLatestSent: unknown[] = [];
    const scheduleStage = new ScheduleEventPushStage(
      undefined,
      () => true,
      async (payload) => { directScheduleSent.push(payload); },
      () => {},
    );
    const latestStage = new LatestStatePushStage(
      undefined,
      () => true,
      async (item) => { directLatestSent.push(item); },
      () => {},
    );
    try {
      scheduleStage.enqueue({ type: 'changed', scheduleId: 's-direct' });
      latestStage.enqueue('usage:claude-account-changed', {
        channel: 'usage:claude-account-changed',
        payload: { daily: 7 },
      });

      let scheduleDeliveredByMs: number | null = null;
      let latestDeliveredByMs: number | null = null;
      for (let elapsed = 40; elapsed <= 520; elapsed += 40) {
        await vi.advanceTimersByTimeAsync(40);
        scheduleStage.nudge();
        latestStage.nudge();
        if (scheduleDeliveredByMs === null && directScheduleSent.length > 0) {
          scheduleDeliveredByMs = elapsed;
        }
        if (latestDeliveredByMs === null && directLatestSent.length > 0) {
          latestDeliveredByMs = elapsed;
        }
      }

      expect(directScheduleSent).toEqual([{ type: 'changed', scheduleId: 's-direct' }]);
      expect(directLatestSent).toEqual([
        { channel: 'usage:claude-account-changed', payload: { daily: 7 } },
      ]);
      expect(scheduleDeliveredByMs).toBe(160);
      expect(latestDeliveredByMs).toBe(280);
    } finally {
      scheduleStage.dispose();
      latestStage.dispose();
    }

    let phoneDepth = 12;
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const client = {
      ...mkClient(),
      getReliableSendQueueDepth: vi.fn((dst: string) => (dst === 'phone' ? phoneDepth : 0)),
      sendPush: vi.fn((_dst: string, channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
    };
    __testing.setActiveClient(client as never);
    subscriptions.subscribe('phone', ['sessions'], 'phone');

    __testing.forwardPush('maker:schedule:event', { type: 'changed', scheduleId: 's-backoff' });
    __testing.forwardPush('maker:schedule:event', { type: 'runtime-state', snapshot: { slotsInUse: 2 } });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(sent).toEqual([]);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(1);
    expect(__testing.latestStatePushStageSize('phone')).toBe(1);

    phoneDepth = 0;
    __testing.wakePeerPushStages('phone');
    let prodScheduleDeliveredAt: number | null = null;
    let prodLatestDeliveredAt: number | null = null;
    for (let elapsed = 40; elapsed <= 520; elapsed += 40) {
      await vi.advanceTimersByTimeAsync(40);
      __testing.wakePeerPushStages('phone');
      if (prodScheduleDeliveredAt === null && sent.some((x) => (x.payload as { type?: string })?.type === 'changed')) {
        prodScheduleDeliveredAt = elapsed;
      }
      if (prodLatestDeliveredAt === null && sent.some((x) => (x.payload as { type?: string })?.type === 'runtime-state')) {
        prodLatestDeliveredAt = elapsed;
      }
    }
    expect(prodScheduleDeliveredAt).toBe(160);
    expect(prodLatestDeliveredAt).toBe(280);
    expect(__testing.scheduleEventPushStageSize('phone')).toBe(0);
    expect(__testing.latestStatePushStageSize('phone')).toBe(0);
  });

  it('delivers final schedule-event and latest-state items across real routeSessionPeers when Agent-Net bufferedAmount drains silently or via onDrain', async () => {
    const quietLog = { debug() {}, info() {}, warn() {}, error() {} };
    const relay = new DispatchTestRelay();
    const hostDl = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws',
      getToken: async () => 'jwt-token',
      getHello: () => ({
        deviceName: 'host-node',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => relay.makeWebSocket('host-node') as never,
      timing: {
        reconnectBaseMs: 5,
        reconnectMaxMs: 20,
        pingIntervalMs: 60_000,
        pongMissLimit: 4,
        requestTimeoutMs: 2_000,
        transportRetryIntervalMs: 60_000,
      },
    });
    const dlController = makeDispatchTestClient(relay, 'dl-peer');

    type PeerId = 'an-silent' | 'an-drain';
    const bufferedBytes: Record<PeerId, number> = { 'an-silent': 0, 'an-drain': 0 };
    const drainHooks: Partial<Record<PeerId, () => void>> = {};
    const hostSessions: Partial<Record<PeerId, SessionPeer>> = {};
    const ctrlSessions: Partial<Record<PeerId, SessionPeer>> = {};

    const hostLinks = new AgentNetSessionLinks({
      session: (id) => (id === 'an-silent' || id === 'an-drain' ? hostSessions[id] ?? null : null),
      connectionEpoch: () => 1,
      selfDeviceId: () => 'host-node',
      log: quietLog,
    });

    const makeControllerLinks = (peerId: PeerId, withDrainHook: boolean) => {
      const ctrlLinks = new AgentNetSessionLinks({
        session: (id) => (id === 'host-node' ? ctrlSessions[peerId] ?? null : null),
        connectionEpoch: () => 1,
        selfDeviceId: () => peerId,
        log: quietLog,
      });
      let toHost: ((lane: SessionLane, data: Uint8Array) => void) | null = null;
      let toCtrl: ((lane: SessionLane, data: Uint8Array) => void) | null = null;
      hostSessions[peerId] = new SessionPeer({
        wire: {
          write: (lane, data) => {
            const copy = data.slice();
            queueMicrotask(() => toCtrl?.(lane, copy));
          },
          get bufferedAmount() { return bufferedBytes[peerId]; },
          onData: (cb) => { toHost = cb; },
          ...(withDrainHook ? { onDrain: (cb: () => void) => { drainHooks[peerId] = cb; } } : {}),
        },
        laneFor: agentNetSessionLane,
        ...hostLinks.handlers(peerId),
      });
      ctrlSessions[peerId] = new SessionPeer({
        wire: {
          write: (lane, data) => {
            const copy = data.slice();
            queueMicrotask(() => toHost?.(lane, copy));
          },
          get bufferedAmount() { return 0; },
          onData: (cb) => { toCtrl = cb; },
        },
        laneFor: agentNetSessionLane,
        ...ctrlLinks.handlers('host-node'),
      });
      return ctrlLinks;
    };

    const anSilentCtrl = makeControllerLinks('an-silent', false);
    const anDrainCtrl = makeControllerLinks('an-drain', true);
    const routedHost = routeSessionPeers(hostDl, hostLinks);
    const unbindDispatch = wireInboundDispatch(routedHost);

    const received: Record<'an-silent' | 'an-drain' | 'dl-peer', Array<{ channel: string; payload: unknown }>> = {
      'an-silent': [],
      'an-drain': [],
      'dl-peer': [],
    };
    const recordPush = (peer: 'an-silent' | 'an-drain' | 'dl-peer') => (env: Envelope) => {
      if (env.kind !== 'push') return;
      const p = env.payload as { channel: string; payload: unknown };
      if (p.channel === 'maker:event') return;
      received[peer].push({ channel: p.channel, payload: p.payload });
    };
    anSilentCtrl.onFrame(recordPush('an-silent'));
    anDrainCtrl.onFrame(recordPush('an-drain'));
    dlController.onFrame(recordPush('dl-peer'));

    try {
      hostDl.start();
      dlController.start();
      await vi.advanceTimersByTimeAsync(20);

      const openPayload = {
        controllerName: 'test-ctrl',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
        capabilities: ['explicit-subscribe-v1'],
      };
      await Promise.all([
        anSilentCtrl.openLink('host-node', openPayload),
        anDrainCtrl.openLink('host-node', openPayload),
        dlController.openLink('host-node', openPayload),
      ]);
      await Promise.all([
        anSilentCtrl.invoke('host-node', { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'] }] }),
        anDrainCtrl.invoke('host-node', { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'] }] }),
        dlController.invoke('host-node', { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'] }] }),
      ]);
      for (const peer of ['an-silent', 'an-drain', 'dl-peer'] as const) received[peer].length = 0;

      expect(hostLinks.ownsInbound('an-silent')).toBe(true);
      expect(hostLinks.ownsInbound('an-drain')).toBe(true);
      expect(hostLinks.ownsInbound('dl-peer')).toBe(false);
      expect(routedHost.hasReliableSendProgress('an-silent')).toBe(false);
      expect(routedHost.hasReliableSendProgress('an-drain')).toBe(false);
      expect(routedHost.hasReliableSendProgress('dl-peer')).toBe(true);

      bufferedBytes['an-silent'] = 512 * 1024;
      bufferedBytes['an-drain'] = 512 * 1024;
      const heldDlAcks: Envelope[] = [];
      const origRoute = relay.route.bind(relay);
      vi.spyOn(relay, 'route').mockImplementation((senderId, socket, envelope) => {
        if (senderId === 'dl-peer' && envelope.dst === 'host-node') {
          heldDlAcks.push(envelope);
          return;
        }
        origRoute(senderId, socket, envelope);
      });
      for (let i = 0; i < 10; i++) {
        hostDl.sendPush('dl-peer', 'maker:event', { sessionId: 's-fill', idx: i });
      }
      expect(routedHost.getReliableSendQueueDepth('dl-peer')).toBeGreaterThanOrEqual(8);
      expect(routedHost.getReliableSendQueueDepth('an-silent')).toBe(16);
      expect(routedHost.getReliableSendQueueDepth('an-drain')).toBe(16);
      received['dl-peer'].length = 0;

      __testing.forwardPush('maker:schedule:event', {
        type: 'completed',
        scheduleId: 's-routed',
        runId: 'r-1',
        sessionId: 'sess-routed-1',
      });
      __testing.forwardPush('maker:schedule:event', { type: 'changed', scheduleId: 's-routed' });
      __testing.forwardPush('usage:claude-account-changed', { daily: 1 });
      __testing.forwardPush('usage:claude-account-changed', { daily: 99 });
      __testing.forwardPush('maker:schedule:event', { type: 'runtime-state', snapshot: { slotsInUse: 4 } });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(received['an-silent']).toEqual([]);
      expect(received['an-drain']).toEqual([]);
      expect(received['dl-peer']).toEqual([]);

      expect(__testing.scheduleEventPushStageHasActiveTimer('dl-peer')).toBe(false);
      expect(__testing.latestStatePushStageHasActiveTimer('dl-peer')).toBe(false);
      expect(__testing.scheduleEventPushStageHasActiveTimer('an-silent')).toBe(true);
      expect(__testing.latestStatePushStageHasActiveTimer('an-silent')).toBe(true);

      const expectedDelivered = [
        {
          channel: 'maker:schedule:event',
          payload: { type: 'completed', scheduleId: 's-routed', runId: 'r-1', sessionId: 'sess-routed-1' },
        },
        { channel: 'maker:schedule:event', payload: { type: 'changed', scheduleId: 's-routed' } },
        { channel: 'usage:claude-account-changed', payload: { daily: 99 } },
        { channel: 'maker:schedule:event', payload: { type: 'runtime-state', snapshot: { slotsInUse: 4 } } },
      ];

      bufferedBytes['an-drain'] = 0;
      drainHooks['an-drain']?.();
      await vi.advanceTimersByTimeAsync(300);
      expect(received['an-drain']).toEqual(expectedDelivered);
      expect(__testing.scheduleEventPushStageHasActiveTimer('an-drain')).toBe(false);
      expect(__testing.latestStatePushStageHasActiveTimer('an-drain')).toBe(false);
      expect(received['an-silent']).toEqual([]);

      bufferedBytes['an-silent'] = 0;
      await vi.advanceTimersByTimeAsync(5_500);
      expect(received['an-silent']).toEqual(expectedDelivered);
      expect(__testing.scheduleEventPushStageSize('an-silent')).toBe(0);
      expect(__testing.latestStatePushStageSize('an-silent')).toBe(0);
      expect(__testing.scheduleEventPushStageHasActiveTimer('an-silent')).toBe(false);
      expect(__testing.latestStatePushStageHasActiveTimer('an-silent')).toBe(false);

      expect(received['dl-peer']).toEqual([]);
      vi.mocked(relay.route).mockRestore();
      const lastAck = heldDlAcks.at(-1)!;
      relay.route('dl-peer', { push() {} } as never, lastAck);
      await vi.advanceTimersByTimeAsync(300);
      expect(received['dl-peer']).toEqual(expectedDelivered);
      expect(__testing.scheduleEventPushStageHasActiveTimer('dl-peer')).toBe(false);
      expect(__testing.latestStatePushStageHasActiveTimer('dl-peer')).toBe(false);
    } finally {
      unbindDispatch();
      anSilentCtrl.stop();
      anDrainCtrl.stop();
      hostLinks.stop();
      dlController.stop();
      hostDl.stop();
    }
  });

  it.each([
    [{ type: 'fired', lastFiredAt: 20 }, 'session-bound'],
    [{ type: 'fired', lastFiredAt: 20 }, 'completed'],
    [{ type: 'deferred', revertedFire: { firedAt: 20 } }, 'session-bound'],
  ] as const)('preserves the list refresh from %o before %s', async (timing, type) => {
    vi.useFakeTimers();
    let writable = false;
    const sent: unknown[] = [];
    const stage = new ScheduleEventPushStage(
      undefined,
      () => writable,
      async payload => { sent.push(payload); },
      () => {},
    );
    try {
      const first = { ...timing, scheduleId: 's1', runId: 'r1' };
      const next = { type, scheduleId: 's1', runId: timing.type === 'deferred' ? 'r2' : 'r1', sessionId: 'sess' };
      stage.enqueue(first);
      stage.enqueue(next);
      writable = true;
      stage.nudge();
      await vi.advanceTimersByTimeAsync(200);
      expect(sent).toEqual([first, next]);
      expect(projectScheduleEvent(sent[0]).refresh.scheduleList).toBe(true);
    } finally {
      stage.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves unconditional changed across skippedRunId follow-ups and keeps patchable skipped terminal state intact', async () => {
    vi.useFakeTimers();
    try {
      let writable = false;
      const sent: unknown[] = [];
      const stage = new ScheduleEventPushStage(
        undefined,
        () => writable,
        async (payload) => {
          sent.push(payload);
        },
        () => {},
      );

      stage.enqueue({ type: 'changed', scheduleId: 'sched-edit' });
      stage.enqueue({
        type: 'skipped',
        scheduleId: 'sched-edit',
        runId: 'r2',
        sessionId: '',
        lastFiredAt: 1_000,
        lastFinishedAt: 1_100,
        nextFireAt: 61_100,
      });
      stage.enqueue({ type: 'changed', scheduleId: 'sched-edit', skippedRunId: 'r2' });

      writable = true;
      stage.nudge();
      await vi.advanceTimersByTimeAsync(200);
      expect(sent).toEqual([
        {
          type: 'skipped',
          scheduleId: 'sched-edit',
          runId: 'r2',
          sessionId: '',
          lastFiredAt: 1_000,
          lastFinishedAt: 1_100,
          nextFireAt: 61_100,
        },
        { type: 'changed', scheduleId: 'sched-edit' },
      ]);

      sent.length = 0;
      writable = false;
      stage.enqueue({
        type: 'skipped',
        scheduleId: 'sched-hb',
        runId: 'hb-1',
        sessionId: '',
        lastFinishedAt: 2_000,
        nextFireAt: 12_000,
        preRunCheckSucceeded: true,
      });
      stage.enqueue({
        type: 'skipped',
        scheduleId: 'sched-hb',
        runId: 'hb-2',
        sessionId: '',
        lastFinishedAt: 12_000,
        nextFireAt: 22_000,
      });
      stage.enqueue({
        type: 'skipped',
        scheduleId: 'sched-hb',
        runId: 'hb-3',
        sessionId: '',
        lastFinishedAt: 22_000,
        nextFireAt: 32_000,
      });

      stage.enqueue({ type: 'fired', scheduleId: 'sched-guard', runId: 'g-1' });
      stage.enqueue({
        type: 'skipped',
        scheduleId: 'sched-guard',
        runId: 'g-1',
        sessionId: '',
        lastFinishedAt: 5_000,
        nextFireAt: 65_000,
      });
      stage.enqueue({
        type: 'deferred',
        scheduleId: 'sched-guard',
        runId: 'g-2',
      });

      writable = true;
      stage.nudge();
      await vi.advanceTimersByTimeAsync(200);
      expect(sent).toEqual([
        {
          type: 'skipped',
          scheduleId: 'sched-hb',
          runId: 'hb-1',
          sessionId: '',
          lastFinishedAt: 2_000,
          nextFireAt: 12_000,
          preRunCheckSucceeded: true,
        },
        {
          type: 'skipped',
          scheduleId: 'sched-hb',
          runId: 'hb-3',
          sessionId: '',
          lastFinishedAt: 22_000,
          nextFireAt: 32_000,
        },
        { type: 'fired', scheduleId: 'sched-guard', runId: 'g-1' },
        {
          type: 'skipped',
          scheduleId: 'sched-guard',
          runId: 'g-1',
          sessionId: '',
          lastFinishedAt: 5_000,
          nextFireAt: 65_000,
        },
        {
          type: 'deferred',
          scheduleId: 'sched-guard',
          runId: 'g-2',
        },
      ]);
      stage.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes inbound subscriptions and guarded pushes through the attached daemon bridge without an embedded client (#15119)', async () => {
    const sendPush = vi.fn();
    let online = true;
    let epoch = 3;
    const generations = new Map<string, number>();

    attachDaemonInboundBridge({
      isOnline: () => online,
      getConnectionEpoch: () => epoch,
      getPeerLinkGeneration: (peer) => generations.get(peer) ?? 0,
      sendPush,
    });

    await expect(
      dispatchDaemonBusinessInvoke('iphone-daemon', DL_SUBSCRIBE_CHANNEL, [
        { topics: ['sessions'], controllerName: 'Dash iPhone' },
      ]),
    ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    generations.set('iphone-daemon', 7);
    noteDaemonInboundLinkAccepted({
      srcDeviceId: 'iphone-daemon',
      connectionEpoch: 3,
      linkGeneration: 7,
      controllerName: 'Dash iPhone',
      capabilities: [CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1],
    });

    await expect(
      dispatchDaemonBusinessInvoke('iphone-daemon', DL_SUBSCRIBE_CHANNEL, [
        { topics: ['sessions', 'session:sess-42'], controllerName: 'Dash iPhone' },
      ]),
    ).resolves.toEqual({ ok: true });

    pushToTopicSubscribers('maker:schedule:event', { type: 'changed', scheduleId: 'sched-42' });
    expect(sendPush).toHaveBeenCalledWith(
      'iphone-daemon',
      'maker:schedule:event',
      { type: 'changed', scheduleId: 'sched-42' },
      { connectionEpoch: 3, linkGeneration: 7 },
    );

    sendPush.mockClear();
    noteDaemonInboundLinkClosed('iphone-daemon', 3, 6);
    pushToTopicSubscribers('maker:schedule:event', { type: 'changed', scheduleId: 'sched-43' });
    expect(sendPush).toHaveBeenCalledTimes(1);

    sendPush.mockClear();
    generations.delete('iphone-daemon');
    noteDaemonInboundLinkClosed('iphone-daemon', 3, 7);
    pushToTopicSubscribers('maker:schedule:event', { type: 'changed', scheduleId: 'sched-44' });
    expect(sendPush).not.toHaveBeenCalled();
    await expect(
      dispatchDaemonBusinessInvoke('iphone-daemon', DL_SUBSCRIBE_CHANNEL, [
        { topics: ['sessions'], controllerName: 'Dash iPhone' },
      ]),
    ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    generations.set('iphone-daemon', 8);
    noteDaemonInboundLinkAccepted({
      srcDeviceId: 'iphone-daemon',
      connectionEpoch: 3,
      linkGeneration: 8,
      controllerName: 'Dash iPhone',
      capabilities: [CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1],
    });
    await dispatchDaemonBusinessInvoke('iphone-daemon', DL_SUBSCRIBE_CHANNEL, [
      { topics: ['sessions'], controllerName: 'Dash iPhone' },
    ]);
    online = false;
    noteDaemonEdgeOffline();
    pushToTopicSubscribers('maker:schedule:event', { type: 'changed', scheduleId: 'sched-45' });
    expect(sendPush).not.toHaveBeenCalled();

    epoch = 4;
    attachDaemonInboundBridge(null);
  });

  it('flushes backpressured outbox results on peer ACK progress without 500ms blind spinning, keeps 3s fallback/TTL and cleans up listeners', async () => {
    const relay = new DispatchTestRelay(true);
    const target = makeDispatchTestClient(relay, 'desktop-target');
    const controller = makeDispatchTestClient(relay, 'phone-ctrl');
    const healthy = makeDispatchTestClient(relay, 'mac-healthy');
    const unbind = wireInboundDispatch(target);
    const sendSpy = vi.spyOn(target, 'sendInvokeResult');
    try {
      target.start();
      controller.start();
      healthy.start();
      await vi.advanceTimersByTimeAsync(1);

      await Promise.all([
        controller.openLink('desktop-target', {
          controllerName: 'Phone',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '0.0.0-test',
          capabilities: [],
        }),
        healthy.openLink('desktop-target', {
          controllerName: 'Healthy Mac',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '0.0.0-test',
          capabilities: [],
        }),
      ]);
      await vi.advanceTimersByTimeAsync(1);

      const heldAcks: Array<{ senderId: string; envelope: Envelope }> = [];
      const origRoute = relay.route.bind(relay);
      relay.route = (senderId, socket, envelope) => {
        if (
          senderId === 'phone-ctrl'
          && envelope.kind === 'push'
          && (envelope.payload as { channel?: string } | undefined)?.channel === '__cindy/device-link/transport-ack'
        ) {
          heldAcks.push({ senderId, envelope });
          return;
        }
        origRoute(senderId, socket, envelope);
      };

      for (let i = 0; i < 64; i += 1) {
        target.sendInvokeResult('phone-ctrl', `fill-${i}`, { ok: true, result: i });
      }
      expect(target.getReliableSendQueueDepth('phone-ctrl')).toBe(64);

      sendSpy.mockClear();
      expect(__testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'outbox-1',
        { ok: true, result: { order: 1 } },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'outbox-2',
        { ok: true, result: { order: 2 } },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);
      expect(sendSpy).toHaveBeenCalledTimes(2);

      expect(__testing.sendInvokeResultSafe(
        target,
        'mac-healthy',
        'healthy-1',
        { ok: true, result: 'ok' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);
      const callsBeforeWait = sendSpy.mock.calls.length;

      await vi.advanceTimersByTimeAsync(2_500);
      expect(sendSpy.mock.calls.length).toBe(callsBeforeWait);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(2);

      relay.route = origRoute;
      const latestAck = heldAcks.at(-1)!;
      expect(latestAck).toBeDefined();
      const ackBody = (latestAck.envelope.payload as { payload?: { ackSeq?: number; a?: number } }).payload;
      expect((ackBody?.ackSeq ?? ackBody?.a ?? 0)).toBeGreaterThanOrEqual(1);
      origRoute(latestAck.senderId, undefined as never, latestAck.envelope);
      await vi.advanceTimersByTimeAsync(0);

      expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
      expect(target.getReliableSendQueueDepth('phone-ctrl')).toBe(0);
      const flushedPhoneIds = sendSpy.mock.calls
        .slice(callsBeforeWait)
        .filter(([dst]) => dst === 'phone-ctrl')
        .map(([, reqId]) => reqId);
      expect(flushedPhoneIds).toEqual(['outbox-1', 'outbox-2']);

      relay.route = (senderId, socket, envelope) => {
        if (
          senderId === 'phone-ctrl'
          && envelope.kind === 'push'
          && (envelope.payload as { channel?: string } | undefined)?.channel === '__cindy/device-link/transport-ack'
        ) {
          return;
        }
        origRoute(senderId, socket, envelope);
      };
      target.sendInvokeResult('phone-ctrl', 'stalled-inflight', { ok: true, result: 'in-flight' });
      expect(target.getReliableSendQueueDepth('phone-ctrl')).toBe(1);

      let failOnce = true;
      sendSpy.mockImplementation((...args) => {
        if (failOnce) {
          failOnce = false;
          throw new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full');
        }
        return DeviceLinkClient.prototype.sendInvokeResult.apply(target, args);
      });
      const fallbackStartCalls = sendSpy.mock.calls.length;
      expect(__testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'fallback-1',
        { ok: true, result: 'fallback' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
      await vi.advanceTimersByTimeAsync(__testing.remoteInvokeResultOutboxFallbackSweepMs - 1);
      expect(sendSpy.mock.calls.length).toBe(fallbackStartCalls + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);

      sendSpy.mockImplementation(() => {
        throw new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full');
      });
      const ttlStartCalls = sendSpy.mock.calls.length;
      expect(__testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'ttl-expire-1',
        { ok: true, result: 'stale' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
      await vi.advanceTimersByTimeAsync(24_000);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);
      expect(sendSpy.mock.calls.length - ttlStartCalls).toBe(8);

      relay.route = (senderId, socket, envelope) => {
        if (
          senderId === 'mac-healthy'
          && envelope.kind === 'push'
          && (envelope.payload as { channel?: string } | undefined)?.channel === '__cindy/device-link/transport-ack'
        ) return;
        origRoute(senderId, socket, envelope);
      };
      sendSpy.mockRestore();
      expect(target.getReliableSendQueueDepth('mac-healthy')).toBe(0);
      let fastSocketBlocked = true;
      const wsBackpressureSpy = vi.spyOn(target, 'sendInvokeResult').mockImplementation((...args) => {
        if (args[1] === 'fallback-isolated') {
          throw new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full');
        }
        if (args[0] === 'mac-healthy' && fastSocketBlocked) {
          throw new DeviceLinkError('BACKPRESSURE', 'websocket send buffer is full');
        }
        return DeviceLinkClient.prototype.sendInvokeResult.apply(target, args);
      });
      expect(target.getReliableSendQueueDepth('phone-ctrl')).toBeGreaterThan(0);
      expect(__testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'fallback-isolated',
        { ok: true, result: 'slow' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.sendInvokeResultSafe(
        target,
        'mac-healthy',
        'ws-backpressure-1',
        { ok: true, result: 'fast' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.sendInvokeResultSafe(
        target,
        'mac-healthy',
        'ws-backpressure-2',
        { ok: true, result: 'fast too' },
        'local-db:sessions:list',
      )).toBe(true);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(3);
      await vi.advanceTimersByTimeAsync(500);
      expect(wsBackpressureSpy.mock.calls.map(([, id]) => id)).toEqual([
        'fallback-isolated', 'ws-backpressure-1', 'ws-backpressure-2', 'ws-backpressure-1',
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(target.getReliableSendQueueDepth('mac-healthy')).toBe(0);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(3);
      fastSocketBlocked = false;
      const beforeDrain = wsBackpressureSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(wsBackpressureSpy.mock.calls.slice(beforeDrain).filter(([dst]) => dst === 'mac-healthy')
        .map(([, id]) => id)).toEqual(['ws-backpressure-1', 'ws-backpressure-2']);
      expect(target.getReliableSendQueueDepth('mac-healthy')).toBe(2);
      expect(wsBackpressureSpy.mock.calls.filter(([, id]) => id === 'fallback-isolated')).toHaveLength(2);
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);
      relay.route = origRoute;
      wsBackpressureSpy.mockRestore();
      __testing.flushRemoteInvokeResultOutbox('phone-ctrl');
      expect(__testing.remoteInvokeResultOutboxSize()).toBe(0);

      unbind();
      const postUnbindSpy = vi.spyOn(target, 'sendInvokeResult').mockImplementation(() => {
        throw new DeviceLinkError('BACKPRESSURE', 'reliable transport buffer is full');
      });
      __testing.sendInvokeResultSafe(
        target,
        'phone-ctrl',
        'after-unbind',
        { ok: true, result: 'x' },
        'local-db:sessions:list',
      );
      const callsAfterEnqueue = postUnbindSpy.mock.calls.length;
      (target as unknown as { emitPeerSendProgress(peer: string): void }).emitPeerSendProgress('phone-ctrl');
      await vi.advanceTimersByTimeAsync(0);
      expect(postUnbindSpy.mock.calls.length).toBe(callsAfterEnqueue);
    } finally {
      unbind();
      target.stop();
      controller.stop();
      healthy.stop();
    }
  });
});

it('fences a delayed code package reply and never keeps its bytes in the completed cache', () => {
  const channel = 'maker:mcp-apps:v1';
  const args = ['task', { op: 'package-read', viewId: 'view', ticket: 'ticket', offset: 0 }];
  const sendInvokeResult = vi.fn<DeviceLinkClient['sendInvokeResult']>();
  const client = { sendInvokeResult, hasReliableSendProgress: () => true, hasPendingInvokeResult: () => false } as unknown as DeviceLinkClient;
  let active = true;
  const result = { ok: true as const, result: guardViewPackageReply({ offset: 0, data: 'YWJj' }, () => active) };
  expect(__testing.sendInvokeResultSafe(client, 'phone', 'read', result, channel, args, 'read-fingerprint')).toBe(true);
  const guard = sendInvokeResult.mock.calls[0]?.[3];
  expect(sendInvokeResult.mock.calls[0]?.[2]).toBe(result);
  expect(guard?.isAuthorized()).toBe(true);
  expect(__testing.completedRemoteInvokeResultSnapshot('phone', 'read')).toBeUndefined();
  active = false;
  expect(guard?.isAuthorized()).toBe(false);
  expect(guard?.revokedPayload).toMatchObject({ ok: false, error: { message: 'MCP_APP_VIEW_UNAVAILABLE' } });
  expect(__testing.sendInvokeResultSafe(client, 'phone', 'retry', result, channel, args)).toBe(true);
  expect(sendInvokeResult.mock.calls[1]?.[2]).toMatchObject({ ok: false, error: { message: 'MCP_APP_VIEW_UNAVAILABLE' } });
});

it('returns the local-only hint for reads and mount checks on a route that cannot acknowledge blocks', async () => {
  const channel = 'maker:mcp-apps:v1';
  const client = Object.assign(mkClient(), {
    onFrame: vi.fn((_frame: (env: Envelope) => void) => () => {}),
    hasPendingInvokeResult: () => false,
    hasReliableSendProgress: () => false,
  });
  const packageOperation = vi.fn();
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  invokeRegistry.register(channel, packageOperation);
  const unwire = wireInboundDispatch(client as never);
  try {
    const frame = client.onFrame.mock.calls[0][0];
    for (const op of ['package-read', 'package-ready']) {
      const args = ['task', { op, viewId: 'view', ticket: 'ticket', offset: 0 }];
      frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone', id: op, payload: { channel, args } });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(packageOperation).not.toHaveBeenCalled();
    const rejected = { ok: false, error: { code: 'IPC_ERROR', message: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' } };
    expect(client.sendInvokeResult.mock.calls).toEqual([
      ['phone', 'package-read', rejected],
      ['phone', 'package-ready', rejected],
    ]);
  } finally {
    unwire();
    invokeRegistry.reset();
    vi.unstubAllEnvs();
  }
});

it('holds the next device’s package read until the current reply is acknowledged while serving foreground calls', async () => {
  const channel = 'maker:mcp-apps:v1';
  let awaitingAck = true;
  const client = Object.assign(mkClient(), {
    onFrame: vi.fn((_frame: (env: Envelope) => void) => () => {}),
    hasPendingInvokeResult: (_peer: string, id: string) => id === 'block-one' && awaitingAck,
    hasReliableSendProgress: () => true,
    hasBackgroundTransferPressure: () => false,
  });
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  invokeRegistry.register(channel, () => guardViewPackageReply({ offset: 0, data: 'YWJj' }, () => true));
  invokeRegistry.register('fs:stat-path', () => ({ exists: true, isDirectory: false }));
  const unwire = wireInboundDispatch(client as never);
  try {
    const frame = client.onFrame.mock.calls[0][0];
    const args = ['task', { op: 'package-read', viewId: 'view', ticket: 'ticket', offset: 0 }];
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-one', id: 'block-one', payload: { channel, args } });
    await vi.advanceTimersByTimeAsync(0);
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-two', id: 'block-two', payload: { channel, args } });
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-two', id: 'stat',
      payload: { channel: 'fs:stat-path', args: ['/workspace/a.txt'] } });
    await vi.advanceTimersByTimeAsync(32);
    expect(client.sendInvokeResult.mock.calls.map(([, id]) => id)).toEqual(['block-one', 'stat']);
    expect(client.sendInvokeResult.mock.calls[0][2]).toMatchObject({ ok: true, result: { data: 'YWJj' } });
    awaitingAck = false;
    await vi.advanceTimersByTimeAsync(32);
    expect(client.sendInvokeResult.mock.calls.map(([, id]) => id)).toEqual(['block-one', 'stat', 'block-two']);
  } finally {
    awaitingAck = false;
    await vi.advanceTimersByTimeAsync(2_000);
    unwire();
    invokeRegistry.reset();
    vi.unstubAllEnvs();
  }
});

it.each(['abort', 'send'])('holds the next package block while a remote agent %s is executing', async (method) => {
  const channel = 'maker:mcp-apps:v1';
  const client = Object.assign(mkClient(), {
    onFrame: vi.fn((_frame: (env: Envelope) => void) => () => {}),
    hasPendingInvokeResult: () => false,
    hasReliableSendProgress: () => true,
    hasBackgroundTransferPressure: () => false,
  });
  const pending = Promise.withResolvers<{ acknowledged: true }>();
  const handle = vi.fn(() => pending.promise);
  const readBlock = vi.fn(() => guardViewPackageReply({ offset: 0, data: 'YWJj' }, () => true));
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  invokeRegistry.register(channel, readBlock);
  setRemoteAgentHandler({ handle, abortAll: vi.fn() });
  const unwire = wireInboundDispatch(client as never);
  try {
    const frame = client.onFrame.mock.calls[0][0];
    const operation = { op: 'call', method };
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-one', id: 'interactive',
      payload: { channel: REMOTE_AGENT_CHANNEL, args: [operation] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(handle).toHaveBeenCalledWith('phone-one', operation);

    const args = ['task', { op: 'package-read', viewId: 'view', ticket: 'ticket', offset: 0 }];
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-two', id: 'block', payload: { channel, args } });
    await vi.advanceTimersByTimeAsync(32);
    expect(readBlock).not.toHaveBeenCalled();
    expect(client.sendInvokeResult).not.toHaveBeenCalled();

    pending.resolve({ acknowledged: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(readBlock).toHaveBeenCalledOnce();
    expect(client.sendInvokeResult.mock.calls.map(([, id, result]) => [id, result])).toEqual([
      ['interactive', { ok: true, result: { acknowledged: true } }],
      ['block', { ok: true, result: { offset: 0, data: 'YWJj' } }],
    ]);
  } finally {
    pending.resolve({ acknowledged: true });
    await vi.advanceTimersByTimeAsync(2_000);
    unwire();
    setRemoteAgentHandler(null);
    invokeRegistry.reset();
    vi.unstubAllEnvs();
  }
});

it('shares socket pressure across devices but waits only for the target device’s foreground reply', async () => {
  const channel = 'maker:mcp-apps:v1';
  let firstDeviceBlocked = true;
  let socketPressured = true;
  const sendInvokeResult = vi.fn((_peer: string, id: string) => {
    if (id === 'foreground' && firstDeviceBlocked) throw notConnected();
  });
  const client = Object.assign(mkClient({ sendInvokeResult }), {
    onFrame: vi.fn((_frame: (env: Envelope) => void) => () => {}),
    hasPendingInvokeResult: () => false,
    hasReliableSendProgress: () => true,
    hasBackgroundTransferPressure: () => socketPressured,
  });
  const readBlock = vi.fn(() => guardViewPackageReply({ offset: 0, data: 'YWJj' }, () => true));
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  invokeRegistry.register(channel, readBlock);
  invokeRegistry.register('fs:stat-path', () => ({ exists: true, isDirectory: false }));
  const unwire = wireInboundDispatch(client as never);
  try {
    await vi.advanceTimersByTimeAsync(500);
    const frame = client.onFrame.mock.calls[0][0];
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-one', id: 'foreground',
      payload: { channel: 'fs:stat-path', args: ['/workspace/a.txt'] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    const args = ['task', { op: 'package-read', viewId: 'view', ticket: 'ticket', offset: 0 }];
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-one', id: 'block-one', payload: { channel, args } });
    frame({ v: PROTOCOL_VERSION, kind: 'invoke', src: 'phone-two', id: 'block-two', payload: { channel, args } });
    await vi.advanceTimersByTimeAsync(32);
    expect(readBlock).not.toHaveBeenCalled();

    socketPressured = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(readBlock).toHaveBeenCalledOnce();
    expect(sendInvokeResult.mock.calls.map(([, id]) => id)).toEqual(['foreground', 'block-two']);
    expect(__testing.remoteInvokeResultOutboxSize()).toBe(1);

    firstDeviceBlocked = false;
    flushRemoteInvokeResultOutboxOnReconnect();
    await vi.advanceTimersByTimeAsync(150);
    expect(readBlock).toHaveBeenCalledTimes(2);
    expect(sendInvokeResult.mock.calls.map(([, id]) => id)).toEqual([
      'foreground', 'block-two', 'foreground', 'block-one',
    ]);
  } finally {
    firstDeviceBlocked = false;
    socketPressured = false;
    await vi.advanceTimersByTimeAsync(2_000);
    unwire();
    invokeRegistry.reset();
    vi.unstubAllEnvs();
  }
});


it('negotiates installed enterprise plugin models only with a current same-account phone and rechecks creation', async () => {
  const providerId = 'byok-enterprise-fixture';
  const engineKey = 'demo-plugin:demo-engine';
  const model: CatalogModel = { id: 'enterprise-instruct', name: 'Enterprise Instruct', contextWindow: 100_000, efforts: ['low', 'high'], defaultEffort: 'high',
    byokPluginEngine: { wireProtocol: 'anthropic-messages' as const } };
  const provider = {
    id: providerId, name: 'Organization Provider', source: 'organization', access: { kind: 'managed' },
    agents: [], auth: { method: 'apiKey' }, routing: {}, models: {}, byokPluginModels: [model],
  } satisfies Provider;
  let bound = true;
  const catalog = activeCatalog.getActiveCatalog();
  vi.spyOn(activeCatalog, 'getActiveCatalog').mockImplementation(() => ({
    ...catalog, providers: [provider],
  }));
  vi.spyOn(byokCredentials, 'readReadyByokOrganization').mockReturnValue('test-organization');
  vi.spyOn(pluginEngines, 'listPluginEngineViews').mockImplementation(() => [{
    key: engineKey, providerId: `acp-plugin:${engineKey}`, name: 'Demo Engine', ghostId: 'demo-plugin', harnessId: 'demo-engine',
    availability: { state: 'available' }, models: [], byokModelRelay: true,
    hostModelRouting: { providers: ['byok'], protocols: ['anthropic-messages'] },
    boundByokModels: { [providerId]: bound ? [model.id] : [] },
    permissionModes: [{ id: 'default', displayName: 'Default' }], defaultPermissionMode: 'default',
  }]);
  const capabilities = [MOBILE_BOUND_BYOK_PICKER_CAPABILITY];
  const client = mkClient();
  const create = vi.fn((_event: unknown, payload: unknown) => payload);
  invokeRegistry.register('maker:provider:list', () => ({ providers: [provider] }));
  invokeRegistry.register('maker:session:create-and-enqueue', create);
  __testing.setActiveClient(client as never);
  let seq = 0;
  const invoke = async (peer: string, channel: string, ...args: unknown[]) => {
    await __testing.handleInvoke(client as never, peer, `byok-${++seq}`, { channel, args });
    return client.sendInvokeResult.mock.lastCall?.[2];
  };
  const connect = (peer: string, platform: string, supported: string[]) => {
    setControllerPlatform(peer, platform);
    __testing.handleLinkOpen(client as never, peer, `open-${peer}`, {
      controllerName: peer, appVersion: '1', protocolVersion: PROTOCOL_VERSION, capabilities: supported,
    });
  };
  try {
    connect('new-phone', 'ios', capabilities);
    connect('old-phone', 'ios', []);
    connect('desktop', 'darwin', capabilities);
    const scoped = sharedTaskGuestPeer('task', 'fixture', 'guest-mobile');
    sharedTask.refresh.mockResolvedValue(undefined);
    sharedTask.capture.mockReturnValue({ author: { displayName: 'Guest' }, isCurrent: () => true });
    connect(scoped, 'ios', [SHARED_TASK_CAPABILITY, ...capabilities]);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.sendLinkAccept).toHaveBeenCalledWith(scoped, `open-${scoped}`, expect.anything());
    const routeProviderId = `acp-plugin:${engineKey}@${providerId}`;
    await expect(invoke('new-phone', 'maker:provider:list', { capabilities })).resolves.toMatchObject({
      ok: true, result: { mobileBoundByok: { version: 1, routes: [{
        providerId, modelId: model.id, modelName: model.name, routeProviderId, engineName: 'Demo Engine',
        efforts: ['low', 'high'], defaultEffort: 'high', pluginOwnLogin: true,
      }] } },
    });
    expect((await invoke('old-phone', 'maker:provider:list', { capabilities: [] })).result).not.toHaveProperty('mobileBoundByok');
    expect((await invoke('desktop', 'maker:provider:list', { capabilities })).result).not.toHaveProperty('mobileBoundByok');
    expect(await invoke(scoped, 'maker:provider:list', { capabilities })).not.toHaveProperty('result.mobileBoundByok');

    const request = { agentKind: 'acp', model: model.id, providerId: routeProviderId };
    const createChannel = 'maker:session:create-and-enqueue';
    await expect(invoke('old-phone', createChannel, request)).resolves.toMatchObject({ ok: false });
    await expect(invoke(scoped, createChannel, request)).resolves.toMatchObject({ ok: false });
    await expect(invoke('new-phone', createChannel, { ...request, agentDeviceId: 'other-computer' }))
      .resolves.toMatchObject({ ok: false });
    await expect(invoke('new-phone', createChannel, { ...request, effort: 'max' })).resolves.toMatchObject({ ok: false });
    expect(create).not.toHaveBeenCalled();

    await expect(invoke('new-phone', createChannel, request)).resolves.toMatchObject({
      ok: true, result: { providerId: routeProviderId, model: model.id, effort: 'high' },
    });
    model.availability = 'requires_payment';
    model.upstreamAccess = { state: 'requires_application', reason: 'revoked', applyUrl: 'https://apply.example.test/private' };
    model.upstreamGuide = { description: 'Local application instructions' };
    const lockedCatalog = await invoke('new-phone', 'maker:provider:list', { capabilities });
    expect(lockedCatalog.result.providers[0].byokPluginModels).toEqual([]);
    expect(lockedCatalog.result.mobileBoundByok.routes).toEqual([]);
    expect(JSON.stringify(lockedCatalog)).not.toMatch(/applyUrl|upstreamGuide|Local application instructions/);
    await expect(invoke('new-phone', createChannel, request)).resolves.toMatchObject({
      ok: false, error: { message: expect.stringContaining('MODEL_SELECTION_UNAVAILABLE') },
    });
    delete model.availability;
    delete model.upstreamAccess;
    delete model.upstreamGuide;
    bound = false;
    await expect(invoke('new-phone', createChannel, request)).resolves.toMatchObject({
      ok: false, error: { message: expect.stringContaining('MODEL_SELECTION_UNAVAILABLE') },
    });
    expect(create).toHaveBeenCalledOnce();
  } finally {
    invokeRegistry.reset();
  }
});

it('strips browserComments when forwarding maker:composer-draft:changed pushes from broadcast tap to remote controllers', () => {
  const client = mkClient();
  __testing.setActiveClient(client as never);
  __testing.handleLinkOpen(client as never, 'ctrl-draft', 'open-draft', undefined);
  subscriptions.subscribe('ctrl-draft', ['sessions'], 'Phone', []);
  setBroadcastTapListener(__testing.forwardPush);
  const comment = {
    id: 'bc-push-1',
    markerNumber: 1,
    pageUrl: 'https://private.example/secret',
    target: {
      kind: 'element',
      point: { x: 1, y: 2 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: 'secret text',
      immediate: false,
      targetTag: 'p',
      targetLabel: 'Paragraph',
      targetRole: null,
      targetSelector: '#p',
      targetPath: 'html > body > p',
      nearbyText: null,
      themeVariant: 'light',
      designBaseline: null,
      markerNumber: 1,
    },
    comment: 'do not leak this comment',
    screenshot: {
      id: 'shot-1',
      name: 'shot.png',
      mimeType: 'image/png',
      size: 128,
      ext: '.png',
      category: 'image',
      addedAt: 1000,
    },
  };
  try {
    tapWindowBroadcast('maker:composer-draft:changed', {
      sessionKey: 'sess-shared',
      op: 'setText',
      revision: 1,
      updatedAt: 1000,
      draft: {
        sessionKey: 'sess-shared',
        text: 'hello remote',
        attachments: [],
        browserComments: [comment],
        revision: 1,
        updatedAt: 1000,
      },
    });
    tapWindowBroadcast('maker:composer-draft:changed', {
      sessionKey: 'sess-only-bc',
      op: 'addAttachment',
      revision: 2,
      updatedAt: 2000,
      draft: {
        sessionKey: 'sess-only-bc',
        text: '',
        attachments: [],
        browserComments: [comment],
        revision: 2,
        updatedAt: 2000,
      },
    });
    tapWindowBroadcast('maker:composer-draft:changed', {
      sessionKey: 'sess-shared',
      op: 'clear',
      revision: 3,
      updatedAt: 3000,
      clearedAt: 3000,
      draft: {
        sessionKey: 'sess-shared',
        text: '',
        attachments: [],
        browserComments: [comment],
        revision: 3,
        updatedAt: 3000,
      },
    });
  } finally {
    setBroadcastTapListener(null);
  }

  const draftPushes = client.sendPush.mock.calls.filter(([, ch]) => ch === 'maker:composer-draft:changed');
  expect(draftPushes).toHaveLength(3);
  expect(draftPushes[0]?.[2]).toMatchObject({
    sessionKey: 'sess-shared',
    draft: { sessionKey: 'sess-shared', text: 'hello remote' },
  });
  expect(draftPushes[1]?.[2]).toMatchObject({
    sessionKey: 'sess-only-bc',
    draft: null,
  });
  expect(draftPushes[2]?.[2]).toMatchObject({
    sessionKey: 'sess-shared',
    op: 'clear',
    draft: null,
    clearedAt: 3000,
  });
  expect(JSON.stringify(draftPushes)).not.toContain('browserComments');
  expect(JSON.stringify(draftPushes)).not.toContain('do not leak this comment');
});
