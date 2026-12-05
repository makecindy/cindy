/** 测试价值
 * - 生产入口与可观察结果：Desktop 与 Node Host 共用的 `createWolService`（`syncOnlinePeers`、`getControllerStatusSnapshot`），
 *   链路身份端口与生产一致，用 `readWolPeerLinkIdentity` 读真实的会话分路层（`routeSessionPeers` + `AgentNetSessionLinks`
 *   + 未连中转的 `DeviceLinkClient`）。断言旧版对端实际收到的 `device-link:wol:wake:v1` 请求数，也就是它日志里
 *   `blocked non-allowlisted channel` 的条数。
 * - Bug／规则依据：巡检指纹 274c40d37fb1bb0f、c18882f9c428b471：已升级的控制端约每 60 秒向旧端发一次注定被拒的 WOL
 *   请求。#15747 终审两项 P1：退出再登录后失效观察器不再挂载；Agent-Net `SESSION_REPLACED` 宽限期内出站恢复时不发 offline，
 *   缓存跨代保留。
 * - 现有覆盖缺口：wolService.test.ts 的端口都是替身，没有真实链路代次；旧实现每轮同步、每次状态快照都向旧端发请求。
 * - 最小失败输入：旧端对 WOL 通道回 `CHANNEL_NOT_ALLOWED`（not allowed remotely）。依次跑 10 轮间隔 60 秒的目录同步和
 *   3 次状态快照；`SESSION_REPLACED` 后在宽限期内恢复出站链路；`stop()`/`start()`（退出再登录）期间对端升级，目录版本未变；
 *   链路从 Device Link 换到代次同为 1 的会话；没有新链路、版本也不变时对端重启升级（#15747 终审：只能靠时间上限）；
 *   拒绝回包在途时新链路被接受；旧链路的拒绝晚于新链路已记下的结论到达；拒绝回包在途时设备被遗忘、移出目录或离线。
 * - tier：unit。两个真实 SessionPeer 在内存里相连，假定时器，临时目录在 afterEach 删除。 */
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

/** b-controller（本机）与 a-host（被探测的另一台电脑）之间的一对内存会话，被控端按 `supportsWol` 回答 WOL 请求。
 * 默认主连接是不连中转的真实 DeviceLinkClient；`deviceLink` 换成别的主连接，`connected: false` 时会话先不建。 */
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
  // 主连接：真实的 DeviceLinkClient，不连中转（socket 永不 open）；stop()/start() 按生产代码推进连接代次。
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

/** 经 Device Link 主连接（不走会话）回答 WOL 的另一台电脑：没有常驻链路，代次由 `generation` 给出。 */
interface DeviceLinkPeer {
  supportsWol: boolean;
  generation: number;
  rejected: string[];
  accepted: string[];
  /** 每个请求在回答前先经过这里（模拟回包在途时发生的事）。 */
  beforeReply?: () => Promise<void> | void;
}

function deviceLinkPeer(): DeviceLinkPeer {
  return { supportsWol: false, generation: 1, rejected: [], accepted: [] };
}

/** 本机的 Device Link 主连接（不连中转）：对 a-host 的 WOL 请求交给 `peer` 回答。 */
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

/** 生产端口装配的 WOL 服务（与 Desktop ipc.ts 和 Node Host 一致），时钟由用例推进。 */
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
      // 目录里的版本在整个用例中不变：只靠链路身份让结论失效。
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
      // 与 Desktop（ipc.ts configureDesktopWolTransport）和 Node Host 的端口一致。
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

      // 1. 同一条链路：10 分钟的目录同步加 3 次状态快照，只向旧端发 1 次请求，快照照旧标出需要更新的代理。
      await syncRounds(10);
      for (let i = 0; i < 3; i += 1) {
        const snapshot = await settle(service.getControllerStatusSnapshot());
        expect(snapshot.outdatedProxyDeviceIds).toEqual(['a-host']);
        expect(snapshot.offlineTargets['sleeping-pc']).toMatchObject({ canWake: false, proxyUpdateRequired: true });
      }
      expect(host.rejected).toEqual(['profile']);

      // 2. SESSION_REPLACED：宽限期内新会话到来，出站链路在新会话上恢复，不发 offline，只推进链路代次。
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

      // 3. 退出再登录（teardownActiveLink 的 client.stop()、onAcquire 的 client.start()），其间对端升级，目录版本还没变。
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

      // 目录行没有版本（如缓存行被省略）时不改变结论；版本变化时在同一条链路上也重新问一次。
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
  // Codex 异构审查 P1：会话层与 Device Link 各数各的链路代次。旧端在 Device Link 上（代次 1）拒绝后升级，控制链路第一次
  // 改在 Agent-Net 会话上建立，会话代次也是 1、连接代次不变、目录还没有版本：只比 getPeerLinkGeneration 会一直沿用旧结论。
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

  // #15747 终审 P1：WOL 走后台请求，平时没有常驻链路。对端重启升级后没有新链路，个人版/开发版构建的版本号也可能不变，
  // 链路身份与版本都分不出来，只能靠结论的时间上限（WOL_PEER_VERDICT_TTL_MS）。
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

  // 量化：一直不升级的旧端，每 60 秒一轮同步、持续 1 小时。main 每轮都问（60 条拒绝告警），这里每 15 分钟最多 1 条。
  // 委托独立 daemon 时读不到链路身份（null），只按时间与版本，结果相同。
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

  // #15747 终审 P1：拒绝回包在途时对端的新链路被接受，回包可能属于旧链路，不能把它记到新链路上。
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

  // #15747 异构审查 P2：旧链路上的回包晚于新链路上已记下的拒绝到达，不能把新链路的结论删掉。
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
      // 回包在途时对端重新建链，新链路上的同步被拒并记下结论。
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

  // Cursor Bugbot（#15747）：旧链路上迟到的成功回包同样不能删掉新链路上已记下的结论。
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
      // 回包在途时对端换成不支持 WOL 的版本重新建链，新链路上的同步被拒并记下结论。
      peer.supportsWol = false;
      peer.generation += 1;
      await syncRounds(1);
      expect(peer.rejected).toEqual(['profile']);
      // 旧链路的回包按当时的版本作答（成功），晚于新结论到达。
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

  // #15747 终审 P2：请求在途时设备被遗忘、移出目录或离线，迟到的拒绝不能再写回结论。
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
      // 遗忘（例如对端在线但关了远程控制）。
      await inFlight(() => service.forgetDevice('a-host'));
      await syncRounds(1);
      expect(peer.rejected).toEqual(['probe', 'profile']);
      await syncRounds(1);
      expect(peer.rejected).toHaveLength(2);

      // 离线：结论立即作废，在途的拒绝也不写回。
      service.handlePeerPresenceChange({ deviceId: 'a-host', online: false });
      await inFlight(() => { service.handlePeerPresenceChange({ deviceId: 'a-host', online: false }); });
      await syncRounds(1);
      expect(peer.rejected).toEqual(['probe', 'profile', 'probe', 'profile']);

      // 移出目录：没有存过 WOL 资料（第一次就被拒）也照样清掉，回到目录后重新问。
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
