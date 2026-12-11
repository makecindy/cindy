import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentNetSessionLinks,
  SessionPeer,
  agentNetSessionLane,
  routeSessionPeers,
  type SessionLane,
} from '@cindy/agent-net';
import {
  DeviceLinkClient,
  readWolPeerLinkIdentity,
  WOL_PEER_VERDICT_TTL_MS,
  WOL_WAKE_CHANNEL,
  type InvokePayload,
  type WolRequest,
} from '@cindy/device-link';
import { createWolService, type WolAccountDevice } from '../wolServiceCore.js';
import { desktopTransferCodec } from '../transferCodec';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const openPayload = { controllerName: 'test', protocolVersion: 1, appVersion: 'test' };
const LEGACY_REJECTION = { code: 'CHANNEL_NOT_ALLOWED' as const, message: `channel '${WOL_WAKE_CHANNEL}' not allowed remotely` };

function sessionPair(options: { deviceLink?: DeviceLinkClient; connected?: boolean } = {}) {
  const sessions: Record<'host' | 'controller', SessionPeer | null> = { host: null, controller: null };
  const receivers: Record<'host' | 'controller', ((lane: SessionLane, data: Uint8Array) => void) | null> = {
    host: null,
    controller: null,
  };
  const wire = (side: 'host' | 'controller') => ({
    write: (lane: SessionLane, data: Uint8Array) => {
      const to = side === 'host' ? 'controller' : 'host';
      const copy = data.slice();
      queueMicrotask(() => receivers[to]?.(lane, copy));
    },
    get bufferedAmount() { return 0; },
    onData: (handler: (lane: SessionLane, data: Uint8Array) => void) => { receivers[side] = handler; },
  });
  const controllerLinks: AgentNetSessionLinks = new AgentNetSessionLinks({
    session: (id) => (id === 'a-host' ? sessions.controller : null),
    connectionEpoch: () => router.connectionFor('a-host').getConnectionEpoch(),
    selfDeviceId: () => 'b-controller',
    transferCodec: desktopTransferCodec,
    reopenLink: (id) => { void controllerLinks.openLink(id, openPayload).catch(() => undefined); },
    log: quiet,
  });
  const hostLinks = new AgentNetSessionLinks({
    session: (id) => (id === 'b-controller' ? sessions.host : null),
    connectionEpoch: () => 1,
    selfDeviceId: () => 'a-host',
    transferCodec: desktopTransferCodec,
    log: quiet,
  });
  const connect = () => {
    sessions.host = new SessionPeer({ wire: wire('host'), laneFor: agentNetSessionLane, ...hostLinks.handlers('b-controller') });
    sessions.controller = new SessionPeer({
      wire: wire('controller'),
      laneFor: agentNetSessionLane,
      ...controllerLinks.handlers('a-host'),
    });
  };
  const relayClient = new DeviceLinkClient({
    getWsUrl: () => 'wss://relay.test',
    getToken: async () => 'tok',
    getHello: () => ({
      deviceId: 'b-controller',
      deviceName: 'Controller',
      platform: 'darwin',
      appVersion: '0.1.161',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: () => ({ send() {}, close() {}, on() {}, readyState: 0 }) as never,
  });
  const router = routeSessionPeers(options.deviceLink ?? relayClient, controllerLinks, quiet);

  const host = { supportsWol: false, rejected: [] as string[], accepted: [] as string[] };
  hostLinks.onFrame((env) => {
    if (env.kind === 'link-open') {
      hostLinks.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
      return;
    }
    if (env.kind !== 'invoke') return;
    const payload = env.payload as InvokePayload;
    if (payload.channel !== WOL_WAKE_CHANNEL) return;
    const request = payload.args?.[0] as WolRequest;
    if (!host.supportsWol) {
      host.rejected.push(request.op);
      hostLinks.sendInvokeResult(env.src!, env.id!, { ok: false, error: LEGACY_REJECTION });
      return;
    }
    host.accepted.push(request.op);
    hostLinks.sendInvokeResult(env.src!, env.id!, {
      ok: true,
      result: request.op === 'profile'
        ? {
            version: 1,
            interfaces: [{ mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' }],
            remotePowerEnabled: false,
          }
        : { version: 1, selfSubnets: ['192.168.1.0/24'], wakeableTargets: [], remotePowerEnabled: false },
    });
  });
  if (options.connected !== false) connect();
  return { router, controllerLinks, sessions, connect, host };
}

interface DeviceLinkPeer {
  supportsWol: boolean;
  generation: number;
  rejected: string[];
  accepted: string[];
  beforeReply?: () => Promise<void> | void;
}

function deviceLinkPeer(): DeviceLinkPeer {
  return { supportsWol: false, generation: 1, rejected: [], accepted: [] };
}

function legacyDeviceLink(peer: DeviceLinkPeer): DeviceLinkClient {
  const client = {
    onPresenceChanged: () => () => {},
    onPeerStreamAccepted: () => () => {},
    onPeerRouteStateChanged: () => () => {},
    getConnectionEpoch: () => 3,
    connectionFor: () => client,
    getPeerLinkGeneration: () => peer.generation,
    isLinkReady: () => false,
    needsLinkRecovery: () => false,
    hasPendingRequestsTo: () => false,
    getReliableSendQueueDepth: () => 0,
    invoke: async (_dst: string, payload: InvokePayload) => {
      const op = (payload.args?.[0] as WolRequest).op;
      await peer.beforeReply?.();
      if (!peer.supportsWol) {
        peer.rejected.push(op);
        return { ok: false, error: LEGACY_REJECTION };
      }
      peer.accepted.push(op);
      return {
        ok: true,
        result: op === 'profile'
          ? { version: 1, interfaces: [], remotePowerEnabled: false }
          : { version: 1, selfSubnets: [], wakeableTargets: [], remotePowerEnabled: false },
      };
    },
    start: () => {},
    stop: () => {},
  };
  return client as unknown as DeviceLinkClient;
}

function wolServiceOver(
  router: ReturnType<typeof sessionPair>['router'],
  tempDir: string,
  devices: () => WolAccountDevice[],
  options: { readPeerLinkIdentity?: (deviceId: string) => ReturnType<typeof readWolPeerLinkIdentity> } = {},
) {
  const clock = { now: 1_700_000_000_000 };
  const service = createWolService({
    getUserDataDir: () => tempDir,
    getAccountScope: () => 'global:user-1',
    getSelfDeviceId: () => 'b-controller',
    listAccountDevices: async () => devices(),
    isRemotePowerControlEnabled: () => false,
    readNetworkInterfaces: () => ({}),
    now: () => clock.now,
    invokePeerWol: async (deviceId, request) => {
      const result = await router.invoke(deviceId, { channel: WOL_WAKE_CHANNEL, args: [request] }, 10_000, { background: true });
      if (result.ok) return result.result;
      throw Object.assign(new Error(result.error.message || result.error.code), { code: result.error.code });
    },
    readPeerLinkIdentity: options.readPeerLinkIdentity ?? ((deviceId) => readWolPeerLinkIdentity(router, deviceId)),
  });
  const settle = async <T,>(work: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(0);
    return work;
  };
  const syncRounds = async (rounds: number) => {
    for (let round = 0; round < rounds; round += 1) {
      await settle(service.syncOnlinePeers());
      clock.now += 60_000;
    }
  };
  return { service, clock, settle, syncRounds };
}

const legacyHostRow = (overrides: Partial<WolAccountDevice> = {}): WolAccountDevice => ({
  deviceId: 'a-host', online: true, platform: 'darwin', appVersion: '0.1.157', remoteControlEnabled: true, controlEnabled: true, isSelf: false,
  ...overrides,
});

describe('WOL unsupported-peer verdict bound to the real peer link identity', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wol-verdict-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('asks an older peer once per link, re-asks once after SESSION_REPLACED grace recovery and after stop/start re-login', async () => {
    const { router, controllerLinks, sessions, connect, host } = sessionPair();
    const offline: number[] = [];
    controllerLinks.onPeerRouteStateChanged((change) => {
      if (change.state === 'offline') offline.push(change.linkGeneration);
    });
    let clock = 1_700_000_000_000;
    const devices: WolAccountDevice[] = [
      { deviceId: 'b-controller', online: true, platform: 'darwin', appVersion: '0.1.161', remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'a-host', online: true, platform: 'darwin', appVersion: '0.1.157', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      { deviceId: 'sleeping-pc', online: false, platform: 'win32', remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    const service = createWolService({
      getUserDataDir: () => tempDir,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'b-controller',
      listAccountDevices: async () => devices,
      isRemotePowerControlEnabled: () => false,
      readNetworkInterfaces: () => ({}),
      now: () => clock,
      invokePeerWol: async (deviceId, request) => {
        const result = await router.invoke(deviceId, { channel: WOL_WAKE_CHANNEL, args: [request] }, 10_000, { background: true });
        if (result.ok) return result.result;
        throw Object.assign(new Error(result.error.message || result.error.code), { code: result.error.code });
      },
      readPeerLinkIdentity: (deviceId) => readWolPeerLinkIdentity(router, deviceId),
    });
    const settle = async <T,>(work: Promise<T>): Promise<T> => {
      await vi.advanceTimersByTimeAsync(0);
      return work;
    };
    const syncRounds = async (rounds: number) => {
      for (let round = 0; round < rounds; round += 1) {
        await settle(service.syncOnlinePeers());
        clock += 60_000;
      }
    };

    try {
      const opened = controllerLinks.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      await syncRounds(10);
      for (let i = 0; i < 3; i += 1) {
        const snapshot = await settle(service.getControllerStatusSnapshot());
        expect(snapshot.outdatedProxyDeviceIds).toEqual(['a-host']);
        expect(snapshot.offlineTargets['sleeping-pc']).toMatchObject({ canWake: false, proxyUpdateRequired: true });
      }
      expect(host.rejected).toEqual(['profile']);

      const beforeReplace = readWolPeerLinkIdentity(router, 'a-host')!;
      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      await vi.advanceTimersByTimeAsync(50);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      const afterReplace = readWolPeerLinkIdentity(router, 'a-host')!;
      expect(offline).toEqual([]);
      expect(afterReplace.connectionEpoch).toBe(beforeReplace.connectionEpoch);
      expect(afterReplace.sessionGeneration).toBe(beforeReplace.sessionGeneration + 1);
      await syncRounds(5);
      expect(host.rejected).toEqual(['profile', 'profile']);

      const beforeRelogin = readWolPeerLinkIdentity(router, 'a-host')!;
      router.stop();
      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      host.supportsWol = true;
      router.start();
      connect();
      const reopened = controllerLinks.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened;
      expect(readWolPeerLinkIdentity(router, 'a-host')!.connectionEpoch).not.toBe(beforeRelogin.connectionEpoch);
      await syncRounds(1);
      expect(host.accepted).toEqual(['profile']);
      const snapshot = await settle(service.getControllerStatusSnapshot());
      expect(snapshot.outdatedProxyDeviceIds).toEqual([]);
      expect(host.rejected).toEqual(['profile', 'profile']);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('re-asks once when a fresh directory row reports a new peer version on the same link', async () => {
    const { router, controllerLinks, host } = sessionPair();
    let clock = 1_700_000_000_000;
    const legacyRow: WolAccountDevice = {
      deviceId: 'a-host', online: true, platform: 'darwin', appVersion: '0.1.157', remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    };
    let devices: WolAccountDevice[] = [legacyRow];
    const service = createWolService({
      getUserDataDir: () => tempDir,
      getAccountScope: () => 'global:user-1',
      getSelfDeviceId: () => 'b-controller',
      listAccountDevices: async () => devices,
      isRemotePowerControlEnabled: () => false,
      readNetworkInterfaces: () => ({}),
      now: () => clock,
      invokePeerWol: async (deviceId, request) => {
        const result = await router.invoke(deviceId, { channel: WOL_WAKE_CHANNEL, args: [request] }, 10_000, { background: true });
        if (result.ok) return result.result;
        throw Object.assign(new Error(result.error.message || result.error.code), { code: result.error.code });
      },
      readPeerLinkIdentity: (deviceId) => readWolPeerLinkIdentity(router, deviceId),
    });
    const settle = async <T,>(work: Promise<T>): Promise<T> => {
      await vi.advanceTimersByTimeAsync(0);
      return work;
    };
    try {
      const opened = controllerLinks.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      const link = readWolPeerLinkIdentity(router, 'a-host')!;

      for (let round = 0; round < 3; round += 1) {
        await settle(service.getControllerStatusSnapshot());
        clock += 60_000;
      }
      expect(host.rejected).toEqual(['probe']);

      devices = [{ ...legacyRow, appVersion: null }];
      await settle(service.getControllerStatusSnapshot());
      expect(host.rejected).toEqual(['probe']);
      devices = [{ ...legacyRow, appVersion: '0.1.161' }];
      host.supportsWol = true;
      const upgraded = await settle(service.getControllerStatusSnapshot());
      expect(upgraded.outdatedProxyDeviceIds).toEqual([]);
      expect(host.accepted).toEqual(['probe']);
      expect(readWolPeerLinkIdentity(router, 'a-host')).toEqual(link);
    } finally {
      router.stop();
      service.dispose();
    }
  });
  it('re-asks once when the link moves from Device Link to an Agent-Net session with the same generation number', async () => {
    const peer = deviceLinkPeer();
    const { router, controllerLinks, connect, host } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    host.supportsWol = true;
    const { service, settle, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow({ appVersion: null })]);
    try {
      await syncRounds(3);
      expect(peer.rejected).toEqual(['profile']);
      const generationOnDeviceLink = router.getPeerLinkGeneration('a-host');

      connect();
      const opened = controllerLinks.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      expect(router.getPeerLinkGeneration('a-host')).toBe(generationOnDeviceLink);

      await syncRounds(1);
      expect(host.accepted).toEqual(['profile']);
      const snapshot = await settle(service.getControllerStatusSnapshot());
      expect(snapshot.outdatedProxyDeviceIds).toEqual([]);
      expect(peer.rejected).toEqual(['profile']);
      expect(host.rejected).toEqual([]);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('asks again once the verdict expires when a peer restarts upgraded without a new link or version', async () => {
    const peer = deviceLinkPeer();
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    const { service, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow()]);
    try {
      await syncRounds(5);
      expect(peer.rejected).toEqual(['profile']);
      peer.supportsWol = true;
      await syncRounds(10);
      expect(WOL_PEER_VERDICT_TTL_MS).toBe(15 * 60_000);
      expect(peer.accepted).toEqual([]);
      await syncRounds(1);
      expect(peer.accepted).toEqual(['profile']);
      expect(peer.rejected).toEqual(['profile']);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it.each([
    ['the routed link identity', false],
    ['no link identity (delegated daemon)', true],
  ])('asks a never-upgraded peer at most once per verdict lifetime with %s', async (_label, withoutLink) => {
    const peer = deviceLinkPeer();
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    const { service, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow()], withoutLink ? { readPeerLinkIdentity: () => null } : {});
    try {
      await syncRounds(60);
      expect(peer.rejected).toHaveLength(4);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('remembers nothing when a new link is accepted while the rejection is in flight', async () => {
    const peer = deviceLinkPeer();
    let relinkDuringReply = true;
    peer.beforeReply = () => {
      if (relinkDuringReply) peer.generation += 1;
      relinkDuringReply = false;
    };
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    const { service, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow()]);
    try {
      await syncRounds(1);
      expect(peer.rejected).toEqual(['profile']);
      await syncRounds(4);
      expect(peer.rejected).toEqual(['profile', 'profile']);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('keeps the verdict of the current link when a rejection from an older link arrives late', async () => {
    const peer = deviceLinkPeer();
    const held: { release?: () => void } = {};
    let holdNextReply = false;
    peer.beforeReply = () => {
      if (!holdNextReply) return undefined;
      holdNextReply = false;
      return new Promise<void>((resolve) => { held.release = resolve; });
    };
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    const { service, settle, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow()]);
    try {
      holdNextReply = true;
      const late = service.getControllerStatusSnapshot();
      await vi.advanceTimersByTimeAsync(0);
      expect(held.release).toBeDefined();
      peer.generation += 1;
      await syncRounds(1);
      expect(peer.rejected).toEqual(['profile']);
      held.release!();
      await settle(late);
      expect(peer.rejected).toEqual(['profile', 'probe']);
      await syncRounds(5);
      await settle(service.getControllerStatusSnapshot());
      expect(peer.rejected).toEqual(['profile', 'probe']);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('keeps the verdict of the current link when a success from an older link arrives late', async () => {
    const peer = deviceLinkPeer();
    peer.supportsWol = true;
    const held: { release?: () => void } = {};
    let holdNextReply = false;
    peer.beforeReply = () => {
      if (!holdNextReply) return undefined;
      holdNextReply = false;
      return new Promise<void>((resolve) => { held.release = resolve; });
    };
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    const { service, settle, syncRounds } = wolServiceOver(router, tempDir, () => [legacyHostRow()]);
    try {
      holdNextReply = true;
      const late = service.getControllerStatusSnapshot();
      await vi.advanceTimersByTimeAsync(0);
      expect(held.release).toBeDefined();
      peer.supportsWol = false;
      peer.generation += 1;
      await syncRounds(1);
      expect(peer.rejected).toEqual(['profile']);
      peer.supportsWol = true;
      held.release!();
      await settle(late);
      expect(peer.accepted).toEqual(['probe']);
      peer.supportsWol = false;
      await syncRounds(5);
      expect(peer.rejected).toEqual(['profile']);
    } finally {
      router.stop();
      service.dispose();
    }
  });

  it('does not write back a rejection for a peer forgotten, removed from the directory or gone offline in flight', async () => {
    const peer = deviceLinkPeer();
    let release: (() => void) | null = null;
    let holdNextReply = false;
    peer.beforeReply = () => {
      if (!holdNextReply) return undefined;
      holdNextReply = false;
      return new Promise<void>((resolve) => { release = resolve; });
    };
    const { router } = sessionPair({ deviceLink: legacyDeviceLink(peer), connected: false });
    let listed = [legacyHostRow()];
    const { service, settle, syncRounds } = wolServiceOver(router, tempDir, () => listed);
    const inFlight = async (during: () => Promise<void> | void) => {
      holdNextReply = true;
      const work = service.getControllerStatusSnapshot();
      await vi.advanceTimersByTimeAsync(0);
      expect(release).not.toBeNull();
      await during();
      release!();
      release = null;
      await settle(work);
    };
    try {
      await inFlight(() => service.forgetDevice('a-host'));
      await syncRounds(1);
      expect(peer.rejected).toEqual(['probe', 'profile']);
      await syncRounds(1);
      expect(peer.rejected).toHaveLength(2);

      service.handlePeerPresenceChange({ deviceId: 'a-host', online: false });
      await inFlight(() => { service.handlePeerPresenceChange({ deviceId: 'a-host', online: false }); });
      await syncRounds(1);
      expect(peer.rejected).toEqual(['probe', 'profile', 'probe', 'profile']);

      service.handlePeerPresenceChange({ deviceId: 'a-host', online: false });
      await inFlight(async () => {
        listed = [];
        await settle(service.syncOnlinePeers());
      });
      listed = [legacyHostRow()];
      await syncRounds(1);
      expect(peer.rejected).toEqual(['probe', 'profile', 'probe', 'profile', 'probe', 'profile']);
    } finally {
      router.stop();
      service.dispose();
    }
  });
});
