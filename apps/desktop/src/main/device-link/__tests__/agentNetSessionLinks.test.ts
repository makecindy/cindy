/** 测试价值
 * - 生产入口与可观察结果：AgentNetSessionLinks（Agent-Net 会话层上的控制链路）和 routeSessionPeers（按对端选路）。
 *   两台电脑之间不经 Device Link：建链、调用、推送、断线，业务拿到的帧形状、结果与错误码和走 Device Link 时一样；
 *   结果压缩与增量、推送压缩真的在线上起作用（线上字节明显少于原文）。
 * - Bug／规则依据：docs/agent-net-session-plan.md 第 10.1 节（独立上层，业务不改）；2026-11-14 用户要求完整版，
 *   Device Link 的结果压缩、增量与推送压缩都要有。
 * - 现有覆盖缺口：新模块。会话协议本身由 packages/agent-net 的测试覆盖，这里覆盖 Device Link 接口的翻译与选路。
 * - 最小失败输入：一次建链；同一列表读两次（第二次只差一行，走增量）；一条带归属标记的大推送；业务失败结果；
 *   会话断掉时在途的读与写（读报 PEER_RESET 让业务重开后重读一次，写报 DEVICE_OFFLINE 不重试，都标为已发出）与离线事件；
 *   Device Link 上的链路等着恢复时建链与调用都不改走会话；Device Link 空闲时连建链前的调用也走会话，一个对端只走一条路
 *   （2026-11-15 隔离验收：列表与探测先经 Device Link 发出，对端把结果放进本机已不存在的旧链路，59 秒后超时）；原客户端返回它自己时（connectionFor、crossAccountConnection），
 *   拿到的是分路这一层（入口里有「connectionFor(peer) === client」这类身份比较，2026-11-15 隔离验收时发现）；
 *   对端刚连上、会话还在路上时建链与调用先等会话（不等就落到 Device Link 并一直用到断链），宽限期过了或对端没连着就不等；
 *   对端此刻在 Agent-Net 上在线、还没有连接（本机刚启动，2026-11-17 真机）时先连上再等，不在线的不拨、当场交给 Device Link，
 *   拨不了的不等满；对端在中转上签名说开着 Agent-Net、Device Link 要改到主连接重开时，等它的会话再在会话上开；
 *   跨账号（供应商分享）的受邀者第一次建链：分享连接用到时才拨，先连上再等会话，线上编码和 Device Link 给跨账号的一样不压缩、
 *   不做增量，按对端取连接拿到的是那条分享连接，离线事件带它的代次（业务按这个代次丢弃过期事件）；
 *   请求超时而对端走中转时报给连接判断中转 UDP（2026-11-22：VPN 代理下中转 UDP 只通登记，几个小时不退回 WebSocket），直连的不报。
 * - tier：unit，两个真实的 SessionPeer 在内存里相连，真实的 Node 压缩编码器。 */
import { describe, expect, it, vi } from 'vitest';
import { AgentNetSessionLinks, SESSION_INVOKE_REPLAY, SessionPeer, agentNetSessionLane, routeSessionPeers, type AgentNetSessionLinksOptions, type SessionLane } from '@cindy/agent-net';
import { DeviceLinkError, DeviceLinkUnsentInvokeError, DL_REMOTE_TERMINAL_CHANNEL, DL_REMOTE_TERMINAL_EVENT_CHANNEL, DL_VOICE_CALL_CHANNEL, DL_VOICE_CALL_EVENT_CHANNEL, REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL, providerShareGuestPeer, providerShareHostPeer, DeviceLinkClient, type DeviceLinkPeerRouteStateChanged, type Envelope,
  type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import WebSocket from 'ws';
import { createRelayFixture } from '../../../../../../scripts/device-link/relayFixture';
import { desktopTransferCodec } from '../transferCodec';
import { createInboundDispatch, type InboundDispatchPorts } from '../dispatch';
import { createRemoteDesktopThumbnailHandler, type ThumbnailImageLike } from '../../remote-desktop/thumbnail';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const openPayload = { controllerName: 'test', protocolVersion: 1, appVersion: 'test' };

/**
 * 控制端与被控端各自一个 AgentNetSessionLinks，会话在内存里按通道依序送达。默认是同账号的 b-controller 与 a-host；
 * 跨账号时两端各用对方的逻辑对端键（受邀者看分享资源的电脑、分享资源一端看受邀者成员）。
 */
function pair(options: { connected?: boolean; connectedAt?(id: string): number | null; hostKey?: string; controllerKey?: string;
  connect?(id: string): Promise<boolean>; agentNetPeer?(id: string): 'online' | 'offline' | null; controllerEpoch?(id: string): number;
  reopenLink?(id: string): void; hostInvokeEpoch?(id: string): string | null; controllerLog?: AgentNetSessionLinksOptions['log'];
  controllerPath?(id: string): 'direct' | 'relay' | null; onRelayStall?(id: string): void; requestTimeoutMs?: number; holdBodies?: boolean } = {}) {
  const hostKey = options.hostKey ?? 'a-host', controllerKey = options.controllerKey ?? 'b-controller';
  const sessions: Record<'host' | 'controller', SessionPeer | null> = { host: null, controller: null };
  const bytes = { toHost: 0, toController: 0 };
  /** 控制端写出的每一段数据所在的通道。 */
  const controllerLanes: SessionLane[] = [];
  const links = {
    host: new AgentNetSessionLinks({ session: (id) => (id === controllerKey ? sessions.host : null), connectionEpoch: () => 7,
      selfDeviceId: () => 'a-host', transferCodec: desktopTransferCodec, invokeEpoch: options.hostInvokeEpoch, log: quiet }),
    controller: new AgentNetSessionLinks({ session: (id) => (id === hostKey ? sessions.controller : null), connectionEpoch: options.controllerEpoch ?? (() => 3),
      selfDeviceId: () => 'b-controller', transferCodec: desktopTransferCodec, connectedAt: options.connectedAt, connect: options.connect,
      agentNetPeer: options.agentNetPeer, reopenLink: options.reopenLink, log: options.controllerLog ?? quiet,
      path: options.controllerPath, onRelayStall: options.onRelayStall, requestTimeoutMs: options.requestTimeoutMs }),
  };
  const receivers: Record<'host' | 'controller', ((lane: SessionLane, data: Uint8Array) => void) | null> = { host: null, controller: null };
  const bodyReceivers: Record<'host' | 'controller', ((key: number, data: Uint8Array | null) => void) | undefined> = {
    host: undefined, controller: undefined,
  };
  const bodies: Array<{ key: number; data: Uint8Array; deliver(data: Uint8Array | null): void }> = [];
  const wire = (side: 'host' | 'controller') => ({
    ...(options.holdBodies ? {
      onBody(handler: (key: number, data: Uint8Array | null) => void) { bodyReceivers[side] = handler; },
      openBody(_lane: SessionLane, key: number) {
        const to = side === 'host' ? 'controller' : 'host';
        const chunks: Uint8Array[] = [];
        const deliver = (data: Uint8Array | null) => bodyReceivers[to]?.(key, data);
        return {
          write: (data: Uint8Array) => chunks.push(data.slice()),
          finish: () => bodies.push({ key, data: Buffer.concat(chunks), deliver }),
          abandon: () => deliver(null),
        };
      },
    } : {}),
    write: (lane: SessionLane, data: Uint8Array) => {
      const to = side === 'host' ? 'controller' : 'host';
      bytes[to === 'host' ? 'toHost' : 'toController'] += data.length;
      if (side === 'controller') controllerLanes.push(lane);
      const copy = data.slice();
      queueMicrotask(() => receivers[to]?.(lane, copy));
    },
    get bufferedAmount() { return 0; },
    onData: (handler: (lane: SessionLane, data: Uint8Array) => void) => { receivers[side] = handler; },
  });
  const scoped = options.hostKey !== undefined;
  const connect = () => {
    sessions.host = new SessionPeer({ wire: wire('host'), laneFor: agentNetSessionLane, bodies: options.holdBodies, ...(scoped ? { role: 'serve' as const } : {}),
      ...links.host.handlers(controllerKey) });
    sessions.controller = new SessionPeer({ wire: wire('controller'), laneFor: agentNetSessionLane, bodies: options.holdBodies, ...(scoped ? { role: 'call' as const } : {}),
      ...links.controller.handlers(hostKey) });
  };
  if (options.connected !== false) connect();
  return { links, sessions, bytes, connect, controllerLanes, bodies };
}

/** 一个空闲的 Device Link 客户端（没有链路、不等恢复、没有待发）：走到它的建链与调用记进 calls。 */
function idleDeviceLink(calls: string[], deviceLinkGeneration = 0): DeviceLinkClient {
  return {
    onPresenceChanged: () => () => {},
    onPeerStreamAccepted: () => () => {},
    onPeerRouteStateChanged: () => () => {},
    getPeerLinkGeneration: () => deviceLinkGeneration,
    isLinkReady: () => false,
    needsLinkRecovery: () => false,
    hasPendingRequestsTo: () => false,
    getReliableSendQueueDepth: () => 0,
    openLink: async (dst: string) => { calls.push(`device-link:openLink:${dst}`); return { appVersion: 'dl', allowlistHash: 'dl' }; },
    invoke: async (dst: string) => { calls.push(`device-link:invoke:${dst}`); return { ok: true, result: 'device-link' }; },
  } as unknown as DeviceLinkClient;
}

/** 被控端接受建链、调用都回 'session'。 */
function answerOnSession(host: AgentNetSessionLinks): void {
  host.onFrame((env) => {
    if (env.kind === 'link-open') host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
    if (env.kind === 'invoke') host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
  });
}

function listResult(rows: number, changed = -1) {
  return { items: Array.from({ length: rows }, (_, index) => ({ id: `session-${index}`, title: `Task number ${index}`,
    updatedAt: index === changed ? 2_000_000 : 1_000_000 + index, preview: 'x'.repeat(120) })) };
}

// #15631: an already owned session cannot honour a guarded retry's
// local cancellation. Do not enqueue there or switch back to Device Link.
it('keeps a guarded retry on a ready Device Link and refuses an Agent-Net handoff', async () => {
  const calls: string[] = [];
  const fallback = idleDeviceLink(calls, 7);
  fallback.isLinkReady = () => true;
  const { links } = pair();
  const owns = vi.spyOn(links.controller, 'ownsOutbound');
  owns.mockReturnValue(false);
  const wait = vi.spyOn(links.controller, 'sessionWait');
  const agentNetInvoke = vi.spyOn(links.controller, 'invoke');
  const routed = routeSessionPeers(fallback, links.controller);
  const signal = new AbortController().signal;
  const invoke = () => routed.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{op: 'call', method: 'setModel'}] },
    1_000, { cancelBeforeWrite: signal });
  await expect(invoke()).resolves.toMatchObject({ result: 'device-link' });
  owns.mockReturnValue(true);
  await expect(invoke()).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
  expect(calls).toEqual(['device-link:invoke:a-host']);
  expect(agentNetInvoke).not.toHaveBeenCalled();
  expect(wait).not.toHaveBeenCalled();
});

describe('AgentNetSessionLinks', () => {
  it.each([['relay', ['a-host']], ['direct', []]] as const)(
    'reports a timed-out request to a peer on the %s path to its connection only when relayed', async (path, stalled) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const reported: string[] = [];
        const { links } = pair({ controllerPath: () => path, onRelayStall: (id) => reported.push(id), requestTimeoutMs: 1_000 });
        // The host accepts the link but never answers the call (its replies are lost on the way back).
        links.host.onFrame((env) => {
          if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        });
        const opened = links.controller.openLink('a-host', openPayload);
        await vi.advanceTimersByTimeAsync(0);
        await opened;
        const call = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(1_500);
        expect(await call).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(reported).toEqual(stalled);
      } finally { vi.useRealTimers(); }
    });

  // Unit #11345: sharing uses the session adapter too. Earlier saturation tests
  // reserved only control slots; 12 held metadata reads still blocked ordinary
  // model/context calls. Exercise both actual admission and SessionPeer lanes
  // with the existing scoped pair, without importing the renderer or real I/O.
  it('keeps shared catalog preloads inside background capacity while model calls proceed', async () => {
    const hostKey = providerShareHostPeer('share', 'host'), controllerKey = providerShareGuestPeer('share', 'member', 'controller');
    const { links, controllerLanes } = pair({ hostKey, controllerKey });
    const metadata = ['maker:provider:list', 'maker:get-capabilities', 'maker:list-available-agents', 'maker:agent:status'];
    const held: Envelope[] = [], visible: string[] = [];
    const pending: Promise<unknown>[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const channel = (env.payload as { channel: string }).channel;
      if (metadata.includes(channel)) held.push(env);
      else {
        visible.push(((env.payload as { args: [{ method: string }] }).args[0]).method);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'visible' });
      }
    });
    await links.controller.openLink(hostKey, openPayload);
    controllerLanes.length = 0;
    for (let n = 0; n < 12; n++) pending.push(links.controller.invoke(hostKey, { channel: metadata[n % metadata.length], args: [] }).catch(error => error));
    const reads = ['setModel', 'getContextUsage'].map(method => links.controller.invoke(hostKey, {
      channel: 'maker:remote-agent:v1', args: [{ op: 'call', method }],
    }));
    pending.push(...reads.map(request => request.catch(error => error)));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    try {
      expect(held).toHaveLength(4);
      expect(visible).toEqual(['setModel', 'getContextUsage']);
      expect(controllerLanes.slice(0, 4)).toEqual(['background', 'background', 'background', 'background']);
      await expect(Promise.all(reads)).resolves.toEqual([{ ok: true, result: 'visible' }, { ok: true, result: 'visible' }]);
    } finally {
      links.controller.closeLink(hostKey, 'user');
      for (const env of held) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: null });
      await Promise.allSettled(pending);
      links.controller.stop(); links.host.stop();
    }
    expect(held).toHaveLength(4);
  });

  // Unit #11345: the session route must execute the dispatch-only guard after
  // admission, never after a result. Twelve polls + one cancelled queued poll
  // cover the boundary without changing admission constants or real-time waits.
  it('drops a cancelled queued invoke and preserves an already dispatched result', async () => {
    const { links } = pair();
    const sent: Envelope[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') sent.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    const payload = { channel: 'maker:remote-agent:v1', args: [{ op: 'poll' }] };
    let cancelled = false;
    const guard = () => { if (cancelled) throw new DOMException('cancelled', 'AbortError'); };
    const active = Array.from({ length: 12 }, () => links.controller.invoke('a-host', payload, undefined, { beforeDispatch: guard }));
    await vi.waitFor(() => expect(sent).toHaveLength(12));
    const queued = links.controller.invoke('a-host', payload, undefined, { beforeDispatch: guard }).catch(error => error);
    cancelled = true;
    try {
      for (const env of sent) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'accepted' });
      expect(await queued).toMatchObject({ name: 'AbortError' });
      expect(await Promise.all(active)).toEqual(Array.from({ length: 12 }, () => ({ ok: true, result: 'accepted' })));
      expect(sent).toHaveLength(12);
    } finally { links.controller.stop(); links.host.stop(); await Promise.allSettled([...active, queued]); }
  });

  // Unit regression #11345: DeviceLinkClient admission coverage did not exercise
  // the Agent-Net route or its wire lane. With 12 polls pending + a full bounded
  // queue, two controls must reach the host on control, the third must fail, and
  // closing must cancel queued uploads without dispatching them on a later link.
  it('admits remote agent controls on their wire lane under bounded saturation', async () => {
    const { links, controllerLanes } = pair();
    const held: Envelope[] = [];
    const controls: Envelope[] = [];
    links.host.onFrame(env => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const request = (env.payload as { args: [{ op: string }] }).args[0];
      if (request.op === 'call') controls.push(env);
      else held.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    const channel = 'maker:remote-agent:v1';
    const active = Array.from({ length: 12 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'poll' }] }));
    await vi.waitFor(() => expect(held).toHaveLength(12));
    const queued = Array.from({ length: 128 }, () => links.controller.invoke('a-host', { channel, args: [{ op: 'upload' }] }).catch(error => error));
    controllerLanes.length = 0;
    const control = () => links.controller.invoke('a-host', { channel, args: [{ op: 'call', method: 'abort' }] });
    const admitted = [control(), control()];
    // Flush only microtasks; failing classification must not turn into a real 30s wait.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    try {
      expect(controls).toHaveLength(2);
      expect(controllerLanes).toEqual(['control', 'control']);
      await expect(control()).rejects.toMatchObject({ code: 'BACKPRESSURE' });
    } finally {
      links.controller.closeLink('a-host', 'user');
      for (const env of [...held, ...controls]) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: null });
      await Promise.allSettled([...active, ...admitted, ...queued]);
      links.controller.stop(); links.host.stop();
    }
    expect(held).toHaveLength(12);
    expect(await Promise.all(queued)).toEqual(Array.from({ length: 128 }, () => expect.objectContaining({ code: 'LINK_NOT_OPEN' })));
  });

  it('opens a control link and reads a list through the same result compression and delta as Device Link', async () => {
    const { links, bytes } = pair();
    let result: unknown = listResult(200);
    const hostFrames: Envelope[] = [];
    links.host.onFrame((env) => {
      hostFrames.push(env);
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash', capabilities: ['github-read-v1'] });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result });
    });
    await expect(links.controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(hostFrames[0]).toMatchObject({ kind: 'link-open', src: 'b-controller', payload: { controllerName: 'test' } });
    expect(links.controller.isLinkReady('a-host')).toBe(true);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(1);
    expect(links.host.getPeerLinkGeneration('b-controller')).toBe(1);

    const raw = JSON.stringify(result).length;
    let before = bytes.toController;
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves
      .toEqual({ ok: true, result: listResult(200) });
    expect(bytes.toController - before).toBeLessThan(raw / 4);
    expect(hostFrames[1]).toMatchObject({ kind: 'invoke', src: 'b-controller', payload: { channel: 'local-db:sessions:list', transfer: { gzip: 1, delta: 1 } } });

    result = listResult(200, 5);
    before = bytes.toController;
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves
      .toEqual({ ok: true, result: listResult(200, 5) });
    // 第二次带着上次的版本号去，只差一行：回来的只有增量。
    expect(bytes.toController - before).toBeLessThan(2_000);
  });

  it('delivers a compressed push with its owner stamp and returns business failures as results', async () => {
    const { links, bytes } = pair();
    const controllerFrames: Envelope[] = [];
    links.controller.onFrame((env) => { controllerFrames.push(env); });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } });
    });
    await links.controller.openLink('a-host', openPayload);
    const payload = { sessionId: 's1', events: Array.from({ length: 80 }, (_, index) => ({ type: 'text', text: `streamed text chunk ${index} `.repeat(4) })) };
    const ownerStamp = { ownerUserId: 'user-1', ownerEpoch: 4 } as never;
    const before = bytes.toController;
    links.host.sendPush('b-controller', 'maker:event-batch', payload, ownerStamp);
    await expect.poll(() => controllerFrames.length).toBe(1);
    expect(controllerFrames[0]).toMatchObject({ kind: 'push', src: 'a-host', payload: { channel: 'maker:event-batch', payload, ownerStamp } });
    expect(bytes.toController - before).toBeLessThan(JSON.stringify(payload).length / 3);

    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: ['s1'] })).resolves
      .toEqual({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } } satisfies InvokeResultPayload);
  });

  it('fails calls in flight when the session breaks and reports the peer offline at its link generation', async () => {
    const lines: string[] = [];
    const { links, sessions } = pair({ controllerLog: { ...quiet, debug: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } } });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
    });
    const offline: unknown[] = [];
    links.controller.onPeerRouteStateChanged((change) => offline.push(change));
    await links.controller.openLink('a-host', openPayload);
    const read = links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: ['never-answered'] });
    // 写在途时会话断了：在自己的时限内等链路重开（见下一个用例）；这里没人重开，时限到了才报「可能已执行」。
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 40);
    await expect.poll(() => links.controller.hasPendingRequestsTo('a-host')).toBe(true);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await expect(read).rejects.toMatchObject({ code: 'PEER_RESET', inFlight: true });
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    // 会话上的请求日志和 Device Link 的一样能查（2026-11-17）：通道（不在远程调用名单里的写 unknown，这里的测试通道就是）、设备、错误码与耗时，
    // 不写参数（消息正文）。
    const logged = lines.find((line) => line.startsWith('agent-net session request failed channel=unknown'));
    expect(logged).toMatch(/code=DEVICE_OFFLINE elapsed=\d+ms$/);
    expect(lines.join('\n')).not.toContain('hello');
    expect(offline).toEqual([{ deviceId: 'a-host', state: 'offline', connectionEpoch: 3, linkGeneration: 1 }]);
    expect(links.controller.isLinkReady('a-host')).toBe(false);
    expect(links.controller.needsLinkRecovery('a-host')).toBe(true);
    // 会话没了以后的调用没写出去：LINK_NOT_OPEN、不算已发出，业务可以放心重开再发。
    await expect(links.controller.invoke('a-host', { channel: 'local-db:sessions:get', args: [] })).rejects
      .toSatisfy((error) => error instanceof DeviceLinkError && error.code === 'LINK_NOT_OPEN' && error.inFlight !== true);
  });

  // #12684（维护者 09:30 复审）：手机插件管理靠本次调用自己的「已写出」回执区分「确定没发出」和「发出了、结果不明」。会话路径和
  // Device Link 一样：会话收下请求才算写出，回执在调用结束前调用一次；本端检查拦下的、会话已经没了（NOT_SENT → LINK_NOT_OPEN）的都不调用。
  // 最小失败输入：会话上的调用没有回执，或没写出的调用也有回执。覆盖缺口：此前会话路径只有 inFlight 标记。tier：unit。
  it('runs the write receipt only for a request the session took, once, before the call settles', async () => {
    const { links, sessions } = pair();
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke' && (env.payload as InvokePayload).args?.[0] === 'answered') {
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'done' });
      }
    });
    await links.controller.openLink('a-host', openPayload);
    const refused = vi.fn();
    const stop = new Error('stopped before the write');
    await expect(links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['refused'] }, 1_000,
      { preSend: () => { throw stop; }, onRequestWritten: refused })).rejects.toBe(stop);
    expect(refused).not.toHaveBeenCalled();
    const order: string[] = [];
    await links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['answered'] }, 1_000,
      { onRequestWritten: () => order.push('written') }).then(() => order.push('result'));
    expect(order).toEqual(['written', 'result']);
    const lost = vi.fn();
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['lost'] }, 40, { onRequestWritten: lost });
    await expect.poll(() => links.controller.hasPendingRequestsTo('a-host')).toBe(true);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    expect(lost).toHaveBeenCalledTimes(1);
    const gone = vi.fn();
    await expect(links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['gone'] }, 1_000, { onRequestWritten: gone }))
      .rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    expect(gone).not.toHaveBeenCalled();
  });

  // 2026-11-17 审查：写在途时连接断了（换网、对方重建节点），Device Link 重连后按原序号续传、结果照样回来；会话上原来直接报
  // 「可能已执行」，界面显示发送失败。现在会话回来时请业务重开链路，重开后用原请求号再发，对方按请求号去重，只执行一次。
  it('sends a write that was in flight when the session broke again on the re-opened link, with its request id, so it runs once', async () => {
    let controller: AgentNetSessionLinks | null = null;
    const { links, sessions, connect } = pair({ reopenLink: (id) => { void controller?.openLink(id, openPayload); }, hostInvokeEpoch: () => 'run-1' });
    controller = links.controller;
    const seen: string[] = [];
    const replay: Array<true | undefined> = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const payload = env.payload as { [SESSION_INVOKE_REPLAY]?: true };
      replay.push(payload[SESSION_INVOKE_REPLAY]);
      if (seen.push(env.id!) === 2) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'sent once' });
    });
    await links.controller.openLink('a-host', openPayload);
    // #12684 的写出回执是调用方的结果不明边界；真实会话恢复重发仍只确认一次（unit，复用本例断链输入）。
    const onRequestWritten = vi.fn();
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000, { onRequestWritten });
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    connect();
    await expect(write).resolves.toEqual({ ok: true, result: 'sent once' });
    expect(seen).toEqual([seen[0], seen[0]]);
    expect(replay).toEqual([undefined, true]);
    expect(onRequestWritten).toHaveBeenCalledTimes(1);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(2);
  });

  // 跨账号（供应商分享）同样续：分享连接是用到时才拨的，会话断时马上请业务重开（重开循环先拨通对方电脑），重开后用原请求号再发。
  it('sends a guest write again on the re-dialed share connection after its session broke, and it runs once', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    let controller: AgentNetSessionLinks | null = null;
    let reopening = false;
    const { links, sessions, connect } = pair({ hostKey, controllerKey: guestKey, hostInvokeEpoch: () => 'run-1',
      reopenLink: (id) => {
        if (reopening) return;
        reopening = true;
        connect();
        void controller?.openLink(id, openPayload).finally(() => { reopening = false; });
      } });
    controller = links.controller;
    const seen: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke' && seen.push(env.id!) === 2) links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'sent once' });
    });
    await links.controller.openLink(hostKey, openPayload);
    const onRequestWritten = vi.fn();
    const write = links.controller.invoke(hostKey, { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000, { onRequestWritten });
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    await expect(write).resolves.toEqual({ ok: true, result: 'sent once' });
    expect(seen).toEqual([seen[0], seen[0]]);
    expect(onRequestWritten).toHaveBeenCalledTimes(1);
  });

  // 对方中途重启（或清空了去重记忆：登出、关远程控制）：它已经不记得那次请求，再发会重复执行；和原来一样报「可能已执行」，不再发。
  it('does not send a write again once the re-opened link says the peer no longer remembers it', async () => {
    let controller: AgentNetSessionLinks | null = null;
    let run = 'run-1';
    const { links, sessions, connect } = pair({ reopenLink: (id) => { void controller?.openLink(id, openPayload); }, hostInvokeEpoch: () => run });
    controller = links.controller;
    const seen: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') seen.push(env.id!);
    });
    await links.controller.openLink('a-host', openPayload);
    const write = links.controller.invoke('a-host', { channel: 'maker:send-message', args: ['s1', 'hello'] }, 5_000);
    await expect.poll(() => seen.length).toBe(1);
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    run = 'run-2';
    connect();
    await expect(write).rejects.toMatchObject({ code: 'DEVICE_OFFLINE', inFlight: true });
    expect(seen).toHaveLength(1);
    await expect.poll(() => links.controller.getPeerLinkGeneration('a-host')).toBe(2);
  });

  // 2026-11-17 审查：对方撤了本机的权限、或关了远程控制，Device Link 当场报错；会话上原来要等满建链超时，界面一直在连接中。
  it('ends a control link the target refuses at once, as Device Link does, instead of waiting for the timeout', async () => {
    const { links } = pair();
    links.host.onFrame((env) => { if (env.kind === 'link-open') links.host.closeLink(env.src!, 'revoked', 'inbound'); });
    const startedAt = performance.now();
    await expect(links.controller.openLink('a-host', openPayload, 20_000)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(links.controller.ownsOutbound('a-host')).toBe(false);
    // 对方的 presence 说关了远程控制：不发出去，当场报 REMOTE_DISABLED。
    links.controller.noteRemoteControlDisabled('a-host');
    await expect(links.controller.openLink('a-host', openPayload)).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
  });

  // Integration tier: both facades use real Device Link sockets and SessionPeers.
  // Lose one direction's reliable pushes. After the window drains the old transport must
  // deliver its 27 messages and never deliver the desktop start a second time.
  it('opens a desktop once over the peer session while a ready loopback Device Link has 27 unacknowledged frames', async () => {
    const relay = await createRelayFixture();
    const client = (id: string) => new DeviceLinkClient({
      getWsUrl: () => relay.url, getToken: async () => 'fixture-' + id,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
      timing: { transportRetryIntervalMs: 100 }, logger: quiet,
    });
    const host = client('a-host');
    const viewer = client('b-controller');
    const { links } = pair();
    const receiver = routeSessionPeers(host, links.host);
    const sender = routeSessionPeers(viewer, links.controller);
    const received: string[] = [];
    const pushes: number[] = [];
    receiver.onFrame(env => {
      if (env.kind === 'link-open') receiver.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'push') {
        const push = env.payload as { channel: string; payload: number };
        if (push.channel === 'maker:event') pushes.push(push.payload);
      }
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = channel === REMOTE_DESKTOP_CHANNEL ? (args[0] as { op: string }).op : channel;
      received.push((links.host.ownsRequest(env.src!, env.id!) ? 'session:' : 'device-link:') + op);
      receiver.sendInvokeResult(env.src!, env.id!, { ok: true, result: op === 'start' ? { lease: 'test-lease' } : op });
    });
    try {
      host.start();
      viewer.start();
      await vi.waitFor(() => expect(host.getStatus() === 'online' && viewer.getStatus() === 'online').toBe(true));
      await viewer.openLink('a-host', openPayload);
      relay.dropFrames(env => env.src === 'b-controller' && env.dst === 'a-host' && env.kind === 'push');
      for (let i = 0; i < 27; i++) viewer.sendPush('a-host', 'maker:event', i);
      expect(viewer.isLinkReady('a-host')).toBe(true);
      expect(viewer.getReliableSendQueueDepth('a-host')).toBe(27);
      await sender.invoke('a-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] });
      await sender.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start', displayId: '1' }] });
      relay.dropFrames(() => false);
      await vi.waitFor(() => {
        expect(pushes).toHaveLength(27);
        expect(viewer.getReliableSendQueueDepth('a-host')).toBe(0);
      }, { timeout: 4000 });
      await sender.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'heartbeat', lease: 'test-lease' }] });
      expect(received).toEqual(['session:' + REMOTE_RESOURCE_LIST_CHANNEL, 'session:start', 'session:heartbeat']);
      expect(pushes).toEqual(Array.from({ length: 27 }, (_, i) => i));
    } finally {
      viewer.stop();
      host.stop();
      await relay.close();
    }
  });

  /** 测试价值
   * - 生产入口与可观察结果：routeSessionPeers + 真实 DeviceLinkClient（含 RemoteListingReadCoalescer）+ AgentNetSessionLinks。
   *   验证单发与并发合并的列表读在发送前拥塞让路、无备用会话背压、无备用转有备用过渡，以及已写出（inFlight=true）超时
   *   四条路径下的选路结果与按调用方错误实例隔离。
   * - Bug／规则依据：PR #12658 discussion_r4691756694（合并层克隆错误时剥离 DeviceLinkUnsentInvokeError，导致未写出的列表读无法切到备用会话）
   *   与 docs/dev-rules/remote-and-mobile-adaptation.md「控制端列表读单飞与每位调用者剩余预算续读」。
   * - 现有覆盖缺口：上方回环测试仅验证不进列表合并器的 REMOTE_RESOURCE_LIST_CHANNEL，未覆盖经 RemoteListingReadCoalescer 的列表通道。
   * - 最小失败输入：① Device Link 积压 27 帧未确认推送且备用会话在线时发起单笔与并发 local-db:sessions:list；② 会话断开且积压满 64 帧时并发列表读；
   *   ③ 无备用入队的未写出读取等待期间备用会话上线后的新列表读；④ 积压排空后丢弃 invoke-result 触发已写出超时（inFlight=true）。
   * - tier：integration（本机内存 relay + 真实 WebSocket DeviceLinkClient + 内存 SessionPeer，<500ms）。 */
  it('reroutes unsent coalesced listing reads to a standby session while preserving error isolation, no-standby backpressure, and in-flight boundaries', async () => {
    const relay = await createRelayFixture();
    const client = (id: string) => new DeviceLinkClient({
      getWsUrl: () => relay.url, getToken: async () => 'fixture-' + id,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
      timing: { transportRetryIntervalMs: 120 }, logger: quiet,
    });
    const host = client('a-host');
    const viewer = client('b-controller');
    const { links, sessions, connect } = pair();
    const receiver = routeSessionPeers(host, links.host);
    const sender = routeSessionPeers(viewer, links.controller);
    const received: string[] = [];
    receiver.onFrame((env) => {
      if (env.kind === 'link-open') receiver.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const via = links.host.ownsRequest(env.src!, env.id!) ? 'session' : 'device-link';
      const tag = typeof args?.[0] === 'number' ? `${channel}:${args[0]}` : channel;
      received.push(`${via}:${tag}`);
      receiver.sendInvokeResult(env.src!, env.id!, { ok: true, result: `${via}:${tag}` });
    });
    try {
      host.start();
      viewer.start();
      await vi.waitFor(() => expect(host.getStatus() === 'online' && viewer.getStatus() === 'online').toBe(true));
      await viewer.openLink('a-host', openPayload);

      // 1) Available standby session + 27 unacknowledged pushes on ready Device Link:
      // both single and concurrent coalesced listing reads yield before write and coalesce onto the standby session.
      relay.dropFrames((env) => env.src === 'b-controller' && env.dst === 'a-host' && env.kind === 'push');
      for (let i = 0; i < 27; i++) viewer.sendPush('a-host', 'maker:event', i);
      expect(viewer.isLinkReady('a-host')).toBe(true);
      expect(viewer.getReliableSendQueueDepth('a-host')).toBe(27);

      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [10, 'active'] }),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:10' });

      const [coalescedA, coalescedB] = await Promise.all([
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }),
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [20, 'all'] }),
      ]);
      expect(coalescedA).toEqual({ ok: true, result: 'session:local-db:sessions:list' });
      expect(coalescedB).toEqual({ ok: true, result: 'session:local-db:sessions:list' });
      expect(received).toEqual([
        'session:local-db:sessions:list:10',
        'session:local-db:sessions:list',
      ]);

      // Direct pre-write yield on both coalescible channels preserves DeviceLinkUnsentInvokeError subclass AND per-caller identity isolation.
      const [unsentA, unsentB] = await Promise.all([
        viewer.invoke('a-host', { channel: 'maker:schedule:list-sidebar-index-runs', args: [] }, 500, { canRerouteBeforeWrite: () => true }).catch((e) => e),
        viewer.invoke('a-host', { channel: 'maker:schedule:list-sidebar-index-runs', args: [] }, 500, { canRerouteBeforeWrite: () => true }).catch((e) => e),
      ]);
      expect(unsentA).toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(unsentB).toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(unsentA).not.toBe(unsentB);
      expect((unsentA as DeviceLinkError).inFlight).toBe(false);

      // 2) No standby session: while a no-standby listing read is queued unwritten at depth 27, bringing the session
      // back up lets a new routed listing read with identical args bypass the stuck direct slot immediately; and at
      // full 64-frame capacity with no standby session, callers get isolated plain BACKPRESSURE errors.
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      const queuedWithoutStandby = sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [25] }, 2_000);
      connect();
      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [25] }, 500),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:25' });

      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      while (viewer.getReliableSendQueueDepth('a-host') < 64) {
        viewer.sendPush('a-host', 'maker:event', 999);
      }
      const [backpressureA, backpressureB] = await Promise.all([
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [40] }, 500).catch((e) => e),
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [40] }, 500).catch((e) => e),
      ]);
      expect(backpressureA).toBeInstanceOf(DeviceLinkError);
      expect(backpressureB).toBeInstanceOf(DeviceLinkError);
      expect(backpressureA).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(backpressureB).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(backpressureA).not.toBe(backpressureB);
      expect((backpressureA as DeviceLinkError).code).toBe('BACKPRESSURE');
      expect((backpressureA as DeviceLinkError).inFlight).not.toBe(true);

      // Drain backlog and restore the standby session so Device Link becomes writable again.
      relay.dropFrames(() => false);
      await expect(queuedWithoutStandby).resolves.toEqual({ ok: true, result: 'device-link:local-db:sessions:list:25' });
      await vi.waitFor(() => expect(viewer.getReliableSendQueueDepth('a-host')).toBe(0), { timeout: 4_000 });
      connect();

      // 3) Already-sent (inFlight=true) failure on writable Device Link: must NOT reroute/replay that call on session,
      // must preserve isolated inFlight=true errors, and subsequent reads escape via targetReturnStalled onto session.
      received.length = 0;
      relay.dropFrames((env) => env.kind === 'invoke-result');
      const [inFlightErrA, inFlightErrB] = await Promise.all([
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [99] }, 120).catch((e) => e),
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [99] }, 120).catch((e) => e),
      ]);
      expect(inFlightErrA).toBeInstanceOf(DeviceLinkError);
      expect(inFlightErrB).toBeInstanceOf(DeviceLinkError);
      expect(inFlightErrA).not.toBeInstanceOf(DeviceLinkUnsentInvokeError);
      expect(inFlightErrA).not.toBe(inFlightErrB);
      expect((inFlightErrA as DeviceLinkError).code).toBe('INVOKE_TIMEOUT');
      expect((inFlightErrA as DeviceLinkError).inFlight).toBe(true);
      expect(received).toEqual(['device-link:local-db:sessions:list:99']);

      await expect(
        sender.invoke('a-host', { channel: 'local-db:sessions:list', args: [99] }, 500),
      ).resolves.toEqual({ ok: true, result: 'session:local-db:sessions:list:99' });
      expect(received).toEqual([
        'device-link:local-db:sessions:list:99',
        'session:local-db:sessions:list:99',
      ]);
    } finally {
      viewer.stop();
      host.stop();
      await relay.close();
    }
  });

  // Mac Studio -> MacBook: the old link stays ready with 27 queued frames. Follow a fresh
  // desktop lease through start, input and stop, and distinguish a local withdrawal from errors on the wire.
  it('moves an unwritten negotiation and keeps only the granted desktop lease on its session', async () => {
    const { links, connect } = pair();
    const seen: string[] = [];
    links.host.onFrame(env => {
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = channel === REMOTE_DESKTOP_CHANNEL ? (args?.[0] as { op: string }).op : channel;
      seen.push(op);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: op === 'start' ? { lease: 'new' } : 'session' });
    });
    const old = idleDeviceLink([]);
    old.isLinkReady = () => true;
    old.isOutboundExplicitlyClosed = () => false;
    old.getReliableSendQueueDepth = () => 27;
    let failure: DeviceLinkError | undefined;
    old.invoke = vi.fn(async (_dst, _payload, _timeout, options) => {
      if (failure) throw failure;
      if (options?.canRerouteBeforeWrite?.()) throw new DeviceLinkUnsentInvokeError();
      return { ok: true as const, result: 'device-link' };
    });
    const router = routeSessionPeers(old, links.controller);
    const desktop = (op: string, lease?: string) => router.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL,
      args: [{ op, ...(lease ? { lease } : { displayId: '1' }) }] });
    await expect(router.invoke('a-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] })).resolves.toMatchObject({ result: 'session' });
    await expect(desktop('capabilities')).resolves.toMatchObject({ result: 'session' });
    const cancelled = () => { throw new Error('viewer closed'); };
    await expect(router.invoke('a-host', { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'start' }] },
      1_000, { beforeDispatch: cancelled })).rejects.toThrow('viewer closed');
    await expect(desktop('start')).resolves.toMatchObject({ result: { lease: 'new' } });
    await expect(desktop('input', 'old')).resolves.toMatchObject({ result: 'device-link' });
    const calls = vi.mocked(old.invoke).mock.calls.length;
    await expect(desktop('input', 'new')).resolves.toMatchObject({ result: 'session' });
    await expect(desktop('stop', 'new')).resolves.toMatchObject({ result: 'session' });
    expect(old.invoke).toHaveBeenCalledTimes(calls);
    await expect(desktop('input', 'new')).resolves.toMatchObject({ result: 'device-link' });
    await expect(router.invoke('other-host', { channel: REMOTE_RESOURCE_LIST_CHANNEL, args: [] })).resolves.toMatchObject({ result: 'device-link' });
    failure = new DeviceLinkError('BACKPRESSURE', 'peer reported backpressure');
    await expect(desktop('start')).rejects.toBe(failure);
    failure = new DeviceLinkError('INVOKE_TIMEOUT', 'already written');
    failure.inFlight = true;
    await expect(desktop('start')).rejects.toBe(failure);
    failure = undefined;
    await desktop('start');
    connect();
    await expect(desktop('input', 'new')).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
    old.invoke = async (_dst, _payload, _timeout, options) => {
      expect(options?.canRerouteBeforeWrite?.()).toBe(true);
      connect(); // New authenticated session before the async rejection reaches the router.
      throw new DeviceLinkUnsentInvokeError();
    };
    await expect(desktop('start')).rejects.toBeInstanceOf(DeviceLinkUnsentInvokeError);
    expect(seen).toEqual([REMOTE_RESOURCE_LIST_CHANNEL, 'capabilities', 'start', 'input', 'stop', 'start']);
  });

  it('routes a peer to the session unless a Device Link link is up or waiting to recover, and replies on the path a request came by', async () => {
    const { links } = pair();
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
    });
    const calls: string[] = [];
    let deviceLinkRecovering = true;
    let queued = 64;
    let pending = true;
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: () => false,
      needsLinkRecovery: () => deviceLinkRecovering,
      // 列表这类不需要链路的请求还在途：不挡会话。
      hasPendingRequestsTo: () => pending,
      getReliableSendQueueDepth: () => queued,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      sendInvokeResult: () => { calls.push('device-link:sendInvokeResult'); },
      connectionFor() { return deviceLink; },
      crossAccountConnection() { return deviceLink; },
    } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    expect(controller.connectionFor('peer-on-device-link')).toBe(controller);
    expect(controller.crossAccountConnection()).toBe(controller);
    await expect(controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    // A fresh read bypasses the 64-frame backlog. New writes stay on the old transport.
    await expect(controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    queued = 0;
    pending = false;
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    await expect(controller.invoke('a-host', { channel: 'device-link:subscribe', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    deviceLinkRecovering = false;
    // 还没建链的调用也走会话。
    await expect(controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(calls).toEqual(['device-link:invoke', 'device-link:openLink']);
    expect(controller.isLinkReady('a-host')).toBe(true);
    expect(controller.connectionFor('a-host')).toBe(controller);
    // 不是从会话来的请求，结果交回 Device Link。
    controller.sendInvokeResult('a-host', 'request-from-device-link', { ok: true, result: 1 });
    expect(calls).toEqual(['device-link:invoke', 'device-link:openLink', 'device-link:sendInvokeResult']);
  });

  // 2026-11-24 远程 Agent 断链回归：① 经中转的 Agent-Net 连接握手后会话宣告常在 2.8～3.4 秒到达，原 1.5 秒上限提前落回 Device Link；
  // ② 控制端发包小（willSendNow=true）、被控端回程堵着大包时，首个只读超时后后续远程 Agent poll/caps 与列表探测立即改走会话，
  // 写操作仍走原链路保序，待旧流排空后重开链路切换到会话，不影响相邻对端。
  it('waits past 1.5s for a relayed session, escapes return-path timeouts for remote-agent polls, and upgrades an idle Device Link on reopen', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => { vi.useRealTimers(); });

    const relayedConnectedAt = new Map<string, number>([['a-host', performance.now()]]);
    const relayedPair = pair({
      connected: false,
      connectedAt: (id) => relayedConnectedAt.get(id) ?? null,
      controllerPath: (id) => (id === 'a-host' ? 'relay' : 'direct'),
    });
    answerOnSession(relayedPair.links.host);
    const relayedCalls: string[] = [];
    const relayedRouter = routeSessionPeers(idleDeviceLink(relayedCalls), relayedPair.links.controller);
    const relayedOpen = relayedRouter.openLink('a-host', openPayload);
    setTimeout(relayedPair.connect, 2_800);
    await vi.advanceTimersByTimeAsync(2_800);
    await expect(relayedOpen).resolves.toMatchObject({ appVersion: 'host' });
    expect(relayedCalls).toEqual([]);

    const { links } = pair();
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      const { channel, args } = env.payload as InvokePayload;
      const op = (args?.[0] as { op?: string } | undefined)?.op;
      sessionCalls.push(op ? `${channel}:${op}` : channel);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'session' });
    });
    const dlCalls: string[] = [];
    let hostReturnStalled = true;
    let hostPending = true;
    let releasePreStallCall!: () => void;
    const preStallGate = new Promise<void>((resolve) => { releasePreStallCall = resolve; });
    const old = idleDeviceLink(dlCalls, 4);
    old.isLinkReady = (dst) => dst === 'a-host' || dst === 'other-host';
    old.isOutboundExplicitlyClosed = () => false;
    old.hasPendingRequestsTo = (dst) => dst === 'a-host' && hostPending;
    old.closeLink = (dst, reason) => { dlCalls.push(`device-link:closeLink:${dst}:${reason}`); };
    old.invoke = async (dst, payload) => {
      const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
      dlCalls.push(`device-link:invoke:${dst}:${op ? `${payload.channel}:${op}` : payload.channel}`);
      if (dst === 'a-host' && op === 'pre-stall') {
        await preStallGate;
        return { ok: true, result: 'pre-stall-device-link' };
      }
      if (dst === 'a-host' && hostReturnStalled) {
        const timeout = new DeviceLinkError('INVOKE_TIMEOUT', 'return path blocked behind large response');
        timeout.inFlight = true;
        throw timeout;
      }
      return { ok: true, result: 'device-link' };
    };
    const router = routeSessionPeers(old, links.controller);
    // An older slow request is already in flight on Device Link when a concurrent read times out
    // and triggers the guardInvoke -> recoverLink -> openLink callback.
    const preStallInFlight = router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'pre-stall' }] });
    await vi.advanceTimersByTimeAsync(10);
    await expect(
      router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch(async (err) => {
        // Recovery openLink while hasPendingRequestsTo('a-host') === true stays on Device Link
        // and must NOT erase targetReturnStalled.
        await expect(router.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
        throw err;
      }),
    ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    expect(links.controller.ownsOutbound('a-host')).toBe(false);
    // Subsequent eligible reads (including remote-agent poll/caps and list probes) still bypass the stalled Device Link return path.
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'session' });
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'session' });
    // Even if the older pre-stall request finishes while newer responses remain backed up, reads keep bypassing Device Link.
    releasePreStallCall();
    await expect(preStallInFlight).resolves.toEqual({ ok: true, result: 'pre-stall-device-link' });
    await expect(router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    // Non-idempotent remote-agent commands stay ordered on the existing stream; once a post-stall call succeeds, the stall mark clears.
    await vi.advanceTimersByTimeAsync(10);
    hostReturnStalled = false;
    await expect(router.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(router.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    await expect(router.invoke('other-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'device-link' });
    // Once in-flight work drains, re-opening upgrades the ready Device Link to the live session and closes both cleanly on user disconnect.
    hostPending = false;
    await expect(router.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(links.controller.ownsOutbound('a-host')).toBe(true);
    router.closeLink('a-host', 'user');
    expect(sessionCalls).toEqual(['maker:remote-agent:v1:poll', 'maker:remote-agent:v1:caps', 'local-db:sessions:list']);
    expect(dlCalls).toContain('device-link:closeLink:a-host:user');
  });

  it('waits for the session of a peer that just connected instead of settling on Device Link, and only within the grace period', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const connectedAt = new Map<string, number>([['a-host', performance.now()]]);
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null });
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls), links.controller);
    // 连接刚建好、会话还没到：建链与之前的调用都等它，到了就走会话。
    const probe = controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [] });
    const opened = controller.openLink('a-host', openPayload);
    setTimeout(connect, 20);
    await vi.advanceTimersByTimeAsync(20);
    await expect(probe).resolves.toEqual({ ok: true, result: 'session' });
    await expect(opened).resolves.toMatchObject({ appVersion: 'host' });
    expect(calls).toEqual([]);
    // 没连着的对端不等，照常交给 Device Link（离线时立即失败，不拖慢）。
    void controller.invoke('offline-peer', { channel: 'device-link:remote-desktop:v1', args: [] });
    expect(calls).toEqual(['device-link:invoke:offline-peer']);
    // 连上快满宽限期还没有会话（对端没启用会话）：等到宽限期结束改走 Device Link，之后不再等。
    connectedAt.set('c-old', performance.now() - 1450.25);
    const late = controller.openLink('c-old', openPayload);
    await vi.advanceTimersByTimeAsync(49);
    expect(calls).toEqual(['device-link:invoke:offline-peer']);
    // Only 49.75 ms remained when the timer was scheduled.
    await vi.advanceTimersByTimeAsync(1);
    await expect(late).resolves.toMatchObject({ appVersion: 'dl' });
    void controller.invoke('c-old', { channel: 'device-link:remote-desktop:v1', args: [] });
    expect(calls).toEqual(['device-link:invoke:offline-peer', 'device-link:openLink:c-old', 'device-link:invoke:c-old']);
  });

  // 2026-11-17 真机：本机刚启动 22 毫秒就向同账号的 Host 建链，和它的 Agent-Net 连接 0.3 秒后才建好；这一次按「没连着」交给了
  // Device Link，第一条消息成了 Device Link 的帧，这条链路之后一直不换路。对方此刻在 Agent-Net 上在线时先连上再等会话。
  it('connects first to an online peer it has no connection to yet, so the first link starts on the session', async () => {
    const connectedAt = new Map<string, number>([['c-old', performance.now() - 5000]]);
    const online = new Set(['a-host', 'c-old', 'd-gone']);
    const dialed: string[] = [];
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (online.has(id) ? 'online' : null),
      connect: async (id) => {
        dialed.push(id);
        if (id !== 'a-host') return false;
        connectedAt.set(id, performance.now()); setTimeout(connect, 20); return true;
      } });
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls), links.controller);
    const opens = await Promise.all(Array.from({ length: 4 }, () => controller.openLink('a-host', { ...openPayload })));
    expect(opens.map(accepted => accepted.appVersion)).toEqual(['host', 'host', 'host', 'host']);
    expect(links.controller.getPeerLinkGeneration('a-host')).toBe(1);
    await expect(controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] })).resolves.toEqual({ ok: true, result: 'session' });
    expect(dialed).toEqual(['a-host']);
    expect(calls).toEqual([]);
    // 不在 Agent-Net 上在线（或本机关着 Agent-Net）：不拨，当场交给 Device Link，和原来一样同步。
    void controller.openLink('offline-peer', openPayload);
    expect(calls).toEqual(['device-link:openLink:offline-peer']);
    // 早就连着却没有会话的旧版对端：不拨也不等。
    void controller.openLink('c-old', openPayload);
    expect(calls).toEqual(['device-link:openLink:offline-peer', 'device-link:openLink:c-old']);
    // 拨不了（目录还说在线，其实刚下线）：不等满宽限期，马上交给 Device Link（真机上曾先等 3 秒再走 Device Link 又等 3 秒）。
    const goneAt = performance.now();
    await expect(controller.openLink('d-gone', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(performance.now() - goneAt).toBeLessThan(500);
    expect(dialed).toEqual(['a-host', 'd-gone']);
  });

  // Unit: an expired dial finishing during the next foreground attempt must
  // not send that attempt down the older carrier before the session arrives.
  it('keeps the next wait alive when a previous dial fails late', async () => {
    vi.useFakeTimers();
    try {
      const dials: ((connected: boolean) => void)[] = [];
      const { links, connect } = pair({ connected: false, agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>(resolve => dials.push(resolve)) });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);
      const first = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(first).resolves.toMatchObject({ appVersion: 'dl' });
      const second = client.openLink('a-host', openPayload);
      expect(dials).toHaveLength(2);
      dials[0](false);
      await vi.advanceTimersByTimeAsync(0);
      connect();
      dials[1](true);
      await expect(second).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual(['device-link:openLink:a-host']);
    } finally { vi.useRealTimers(); }
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：已建立过 Agent-Net 会话的对端在手机休眠/Wi-Fi 切 5G 后重连，
   *   即使经中转拨号 + 会话宣告需要 2.2 秒（超过直连 1.5 秒宽限），`routeSessionPeers.openLink` 仍等待至中转宽限（4 秒）
   *   并继续走三通道 Agent-Net 会话，不误回退到旧单流 Device Link；而真正拨号失败时仍立即释放。
   * - Bug／规则依据：2026-12-01 真机 5G 日志 `connected -> session ready` 耗时 2.155s，`connectFirst` 1.5s 提前超时触发旧单流粘滞。
   * - 现有覆盖缺口：已有测试只覆盖首次冷启动（1.5s 超时），未覆盖曾建过会话的对端在 1.5s–4s 区间重连。
   * - 最小失败输入：先建立一次会话并断开，再在 2.2s 后完成重连与会话就绪。
   * - tier：unit，假计时器与内存会话桩。
   */
  it('gives previously session-capable peers the full relay grace window on reconnect instead of falling back at 1.5s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const connectedAt = new Map<string, number>();
      let resolveDial!: (connected: boolean) => void;
      const { links, sessions, connect } = pair({
        connected: true,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        controllerPath: () => 'relay',
        agentNetPeer: () => 'online',
        connect: () => new Promise<boolean>((resolve) => { resolveDial = resolve; }),
      });
      answerOnSession(links.host);
      const calls: string[] = [];
      const client = routeSessionPeers(idleDeviceLink(calls), links.controller);

      // First link establishes that 'a-host' supports Agent-Net sessions.
      await expect(client.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'host' });
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      connectedAt.delete('a-host');

      // Reconnect over cellular relay takes 2.2s (> 1.5s default dial grace, < 4.0s relay grace).
      const reopening = client.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toEqual([]);
      connectedAt.set('a-host', performance.now());
      resolveDial(true);
      await vi.advanceTimersByTimeAsync(200);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      await expect(reopening).resolves.toMatchObject({ appVersion: 'host' });
      expect(calls).toEqual([]);

      // If the dial actually fails (peer truly offline), it still releases immediately without waiting out 4s.
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      connectedAt.delete('a-host');
      const failedReconnect = client.openLink('a-host', openPayload);
      resolveDial(false);
      await vi.advanceTimersByTimeAsync(0);
      await expect(failedReconnect).resolves.toMatchObject({ appVersion: 'dl' });
      expect(calls).toEqual(['device-link:openLink:a-host']);
    } finally {
      vi.useRealTimers();
    }
  });

  // 同日真机：Host 重启时先连上 Device Link 中转，0.7 秒后才上 Agent-Net；控制端在这段时间里重试建链，中转上的探测拿到它
  // 「开着 Agent-Net」的签名回答，Device Link 改到主连接上重开，link-open 在会话出现之前作为 Device Link 的帧排进连接。
  it('opens the re-open of a peer that attested Agent-Net on its session once it arrives, and on the main connection otherwise', async () => {
    const connectedAt = new Map<string, number>([['c-old', performance.now() - 5000]]);
    const { links, connect } = pair({ connected: false, connectedAt: (id) => connectedAt.get(id) ?? null });
    answerOnSession(links.host);
    let primaryOpens = 0;
    const primary = async () => { primaryOpens++; return { appVersion: 'dl', allowlistHash: 'dl' }; };
    const opening = links.controller.openAttested('a-host', openPayload, undefined, primary);
    setTimeout(connect, 20); // 它上了 Agent-Net，两端自己连上
    await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
    expect(primaryOpens).toBe(0);
    expect(links.controller.ownsOutbound('a-host')).toBe(true);
    // 连着却过了宽限期仍没有会话（没有会话层的 Agent-Net 旧版）：当场按原来在主连接上开，不等满。
    const oldAt = performance.now();
    await expect(links.controller.openAttested('c-old', openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(performance.now() - oldAt).toBeLessThan(500);
    expect(primaryOpens).toBe(1);
  });

  // 2026-11-17 排查：① 会话上什么推送都收，同账号的一台电脑没建链也能往业务里推任意通道（Device Link 只收链路上的和三个无链路通道）；
  // ② 允许被控请求等无链路推送仍走 Device Link；③ 远程桌面续租心跳排在普通通道里，和任务列表、历史页抢。
  it('takes pushes only on a control link except the unlinked ones, sends those on the session, and renews remote desktop on control', async () => {
    const { links, sessions, controllerLanes } = pair();
    answerOnSession(links.host);
    const received: string[] = [];
    links.controller.onFrame((env) => { if (env.kind === 'push') received.push((env.payload as { channel: string }).channel); });
    const hostPushes: string[] = [];
    links.host.onFrame((env) => { if (env.kind === 'push') hostPushes.push((env.payload as { channel: string }).channel); });
    // No control link yet: an ordinary push is dropped, the consent request is not.
    links.host.sendPush('b-controller', 'maker:event', { text: 'x' });
    // The outer topic and the wrapped topic must describe the same push.
    sessions.host!.push('device-link:remote-control-consent', { channel: 'device-link:voice:dictionary:sync-state', payload: { v: 1 } });
    links.host.sendPush('b-controller', 'device-link:remote-control-consent', { op: 'request' });
    // 自己电脑之间的词典同步也不需要链路（2026-11-17 审查：原来成了连接上的 Device Link 帧）。
    links.host.sendPush('b-controller', 'device-link:voice:dictionary:sync-state', { v: 1 });
    await vi.waitFor(() => expect(received).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state']));
    // The controller's own unlinked push goes on the session, not the idle Device Link.
    const calls: string[] = [];
    const deviceLink = { ...idleDeviceLink(calls), sendPush: (dst: string) => calls.push(`device-link:sendPush:${dst}`) } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    controller.sendPush('a-host', 'device-link:remote-control-consent', { op: 'request' });
    controller.sendPush('a-host', 'device-link:voice:dictionary:sync-state', { v: 1 });
    controller.sendPush('a-host', 'maker:event', { text: 'y' });
    await vi.waitFor(() => expect(hostPushes).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state']));
    expect(calls).toEqual(['device-link:sendPush:a-host']);
    // Remote desktop: the lease heartbeat on the control lane, a screenshot on the normal one.
    await controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    await controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [{ op: 'heartbeat', lease: 'l' }] });
    expect(controllerLanes).toEqual(['control']);
    controllerLanes.length = 0;
    await controller.invoke('a-host', { channel: 'device-link:remote-desktop:v1', args: [{ op: 'frame', lease: 'l' }] });
    expect(controllerLanes).toEqual(['normal']);
    // On the link, an ordinary push arrives again.
    links.host.sendPush('b-controller', 'maker:event', { text: 'z' });
    await vi.waitFor(() => expect(received).toEqual(['device-link:remote-control-consent', 'device-link:voice:dictionary:sync-state', 'maker:event']));
  });

  // 2026-11-17 真机复验：对方经会话推回文件夹的包时，1 MiB 的块按大小走后台通道，最后一小块走普通通道、越过前面还在路上的大块先到，
  // 按顺序追加的接收端拒收（FILE_PEER_BLOCK），整包改走云端中转。同一次上传的块都走后台通道，按发出顺序到。
  it('keeps the blocks of one upload in send order on the background lane, the small last one too', async () => {
    const { links, controllerLanes } = pair();
    const order: number[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind !== 'invoke') return;
      order.push((env.payload as { args: [{ block: number }] }).args[0].block);
      links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: '{}' });
    });
    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    const write = (block: number, bytes: number) => links.controller.invoke('a-host', { channel: 'device-link:file-peer',
      args: [{ action: 'stream-rpc', connection: '00000000-0000-4000-8000-000000000000', block, payload: '{}', body: 'A'.repeat(bytes) }] });
    await Promise.all([write(0, 1_398_104), write(1, 1_398_104), write(2, 4_096)]);
    expect(order).toEqual([0, 1, 2]);
    expect([...new Set(controllerLanes)]).toEqual(['background']);
  });

  // 2026-11-19 公网对照（xdt-server 中转，250 KB/s、往返 220 ms）：远程任务启动时上传块一次 2～4 块在途，走普通通道时停止要排在它们后面，
  // 往返从 0.4 秒涨到 1.3 秒，64 KB/s 时到 5.5 秒。上传块走后台通道，同一任务的其他远程任务调用照旧走普通通道。
  it('sends remote-agent upload chunks on the background lane and the other remote-agent calls on the normal lane', async () => {
    const { links, controllerLanes } = pair();
    answerOnSession(links.host);
    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;
    await links.controller.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'upload', uploadId: 'u1', index: 0, data: 'AAAA' }] });
    expect(controllerLanes).toEqual(['background']);
    controllerLanes.length = 0;
    await links.controller.invoke('a-host', { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [], waitMs: 0 }] });
    expect(controllerLanes).toEqual(['normal']);
  });

  // 2026-11-17 排查：会话上的建链总报同一个流标识，共享任务发起人电脑重启后来源代次不前进，界面把新推送当旧的丢掉；会话断开时先清链路
  // 状态再发离线事件，按对端取的代次落回 Device Link 的，它在 Device Link 上建过更多次链路时离线事件被当成过期丢掉（index.ts 比代次）。
  it('reports a new stream per session and keeps the session generation for its offline event', async () => {
    const { links, sessions, connect } = pair();
    answerOnSession(links.host);
    const calls: string[] = [];
    const controller = routeSessionPeers(idleDeviceLink(calls, 5), links.controller);
    const streams: string[] = [];
    controller.onPeerStreamAccepted((_peer, streamId) => streams.push(streamId));
    const offline: Array<{ event: number; current: number }> = [];
    controller.onPeerRouteStateChanged((change) => {
      if (change.state === 'offline') offline.push({ event: change.linkGeneration, current: controller.getPeerLinkGeneration(change.deviceId) });
    });
    await controller.openLink('a-host', openPayload);
    controller.closeLink('a-host', 'user');
    await controller.openLink('a-host', openPayload); // same session: same stream
    sessions.controller!.dispose('DEVICE_OFFLINE'); sessions.host!.dispose('DEVICE_OFFLINE');
    // The offline event's generation is the one the business reads back for this peer, not Device Link's 5.
    expect(offline).toEqual([{ event: 2, current: 2 }]);
    connect(); // the host restarted: a new session
    await controller.openLink('a-host', openPayload);
    expect(streams).toHaveLength(3);
    expect(streams[1]).toBe(streams[0]);
    expect(streams[2]).not.toBe(streams[0]);
    expect(calls).toEqual([]);
  });

  // 2026-11-17 review：会话断了、重开落到 Device Link（会话没及时回来）以后，控制方向的状态要改由 Device Link 报。原来会话上那条
  // 「断了待恢复」「被本机关过」一直留着：这个对端永远「待恢复」，每次调用都先再建一次链、接受后的补订阅又触发重建；断开发不到
  // Device Link 那条；用户关过一次，之后 Device Link 上的链路断了也不自动重建。对端经会话控制本机、会话断了时，按对端取连接还是这一层，
  // 离线事件按会话的代次比（换成原连接会拿 Device Link 的代次去比，事件被当成过期丢掉）。
  it('hands the control direction back to Device Link once a re-open lands there, and keeps the session generation for a dropped inbound link', async () => {
    const { links, sessions, connect } = pair();
    answerOnSession(links.host);
    const calls: string[] = [];
    let deviceLinkReady = false;
    const legacy = { getPeerLinkGeneration: () => 9 };
    const deviceLink = {
      ...idleDeviceLink(calls, 9),
      isLinkReady: () => deviceLinkReady,
      isOutboundExplicitlyClosed: () => false,
      closeLink: (dst: string, reason: string) => { calls.push(`device-link:closeLink:${dst}:${reason}`); },
      sendLinkAccept: () => {},
      connectionFor: () => legacy,
    } as unknown as DeviceLinkClient;
    const controller = routeSessionPeers(deviceLink, links.controller);
    const dropSession = () => { sessions.controller!.dispose('DEVICE_OFFLINE'); sessions.host!.dispose('DEVICE_OFFLINE'); };
    const reopenOnDeviceLink = async () => {
      await expect(controller.openLink('a-host', openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
      deviceLinkReady = true;
    };

    // 用户关过会话上的链路，会话又断了，重开落到 Device Link：不再算「本机显式关过」。
    await controller.openLink('a-host', openPayload);
    controller.closeLink('a-host', 'user');
    expect(controller.isOutboundExplicitlyClosed('a-host')).toBe(true);
    dropSession();
    await reopenOnDeviceLink();
    expect(controller.isOutboundExplicitlyClosed('a-host')).toBe(false);

    // Device Link 那条断了，会话回来了：在会话上开；会话又断，重开落到 Device Link：不再「待恢复」，断开交给 Device Link。
    deviceLinkReady = false;
    connect();
    await controller.openLink('a-host', openPayload);
    dropSession();
    expect(controller.needsLinkRecovery('a-host')).toBe(true);
    await reopenOnDeviceLink();
    expect(controller.needsLinkRecovery('a-host')).toBe(false);
    controller.closeLink('a-host', 'user');
    expect(calls).toEqual(['device-link:openLink:a-host', 'device-link:openLink:a-host', 'device-link:closeLink:a-host:user']);

    // 被控端：对端经会话控制本机，会话断了。离线事件发出时，按对端取到的连接报的是会话的代次。
    const host = routeSessionPeers(deviceLink, links.host);
    const seen: Array<{ event: number; current: number }> = [];
    host.onPeerRouteStateChanged((change) => {
      seen.push({ event: change.linkGeneration, current: host.connectionFor(change.deviceId).getPeerLinkGeneration(change.deviceId) });
    });
    connect();
    await links.controller.openLink('a-host', openPayload);
    dropSession();
    expect(seen).toEqual([{ event: 3, current: 3 }]);
  });

  // 跨账号（2026-11-16，第三步）：受邀者的分享连接是用到时才拨的，第一次建链先连上再等会话；线上编码和 Device Link 给跨账号的一样
  // （不用结果缓存、列表与历史增量、推送压缩）；按对端取连接拿到的仍是那条分享连接（状态、代次看它），链路状态是会话上的。
  it('carries a guest link to a shared provider over its session with the cross-account encoding of Device Link', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const connectedAt = new Map<string, number>();
    let dialed = 0;
    const { links, bytes, connect, sessions } = pair({ connected: false, hostKey, controllerKey: guestKey, connectedAt: (id) => connectedAt.get(id) ?? null,
      controllerEpoch: (id) => (id === hostKey ? 11 : 3),
      // 只有 share-1 有能开会话的分享连接（Agent-Net 开着）。
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      // 拨号成功、连接建好；对方宣告会话要再过一会儿。
      connect: async (id) => { dialed++; connectedAt.set(id, performance.now()); setTimeout(connect, 20); return true; } });
    const hostFrames: Envelope[] = [];
    const big = 'event text '.repeat(20_000);
    links.host.onFrame((env) => {
      hostFrames.push(env);
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        links.host.sendPush(env.src!, 'maker:event', { text: big });
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: listResult(200) });
      }
    });
    const pushes: Envelope[] = [];
    links.controller.onFrame((env) => { if (env.kind === 'push') pushes.push(env); });
    const calls: string[] = [];
    const shareConnection = { getStatus: () => 'online', getConnectionEpoch: () => 11,
      isLinkReady: () => false, needsLinkRecovery: () => false, getReliableSendQueueDepth: () => 0 } as unknown as DeviceLinkClient;
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: () => false, needsLinkRecovery: () => false, hasPendingRequestsTo: () => false, getReliableSendQueueDepth: () => 0,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      connectionFor: (id: string) => (id === hostKey ? shareConnection : deviceLink),
    } as unknown as DeviceLinkClient;
    const guest = routeSessionPeers(deviceLink, links.controller);
    expect(guest.connectionFor(hostKey)).toBe(shareConnection);
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'host' });
    expect(dialed).toBe(1);
    expect(calls).toEqual([]);
    expect(hostFrames[0]).toMatchObject({ kind: 'link-open', src: guestKey });
    expect((hostFrames[0].payload as { capabilities?: string[] }).capabilities ?? []).toEqual([]);
    for (let read = 0; read < 2; read++) {
      await expect(guest.invoke(hostKey, { channel: 'local-db:sessions:list', args: [{ limit: 200 }] })).resolves.toEqual({ ok: true, result: listResult(200) });
    }
    expect(hostFrames.filter((env) => env.kind === 'invoke').map((env) => (env.payload as { transfer?: unknown }).transfer)).toEqual([undefined, undefined]);
    await vi.waitFor(() => expect(pushes).toHaveLength(2));
    expect(pushes[0]).toMatchObject({ src: hostKey, payload: { channel: 'maker:event', payload: { text: big } } });
    expect(bytes.toController).toBeGreaterThan(2 * (big.length + JSON.stringify(listResult(200)).length));
    // 业务看这条分享连接的状态与代次，链路状态看会话；离线事件的代次也是这条连接的。
    const view = guest.connectionFor(hostKey);
    expect(view).not.toBe(guest);
    expect(view.getStatus()).toBe('online');
    expect(view.getConnectionEpoch()).toBe(11);
    expect(view.isLinkReady(hostKey)).toBe(true);
    expect(view.getPeerLinkGeneration(hostKey)).toBe(1);
    const offline: DeviceLinkPeerRouteStateChanged[] = [];
    links.controller.onPeerRouteStateChanged((change) => offline.push(change));
    sessions.controller!.dispose('DEVICE_OFFLINE');
    expect(offline).toEqual([{ deviceId: hostKey, state: 'offline', connectionEpoch: 11, linkGeneration: 1 }]);
    // 没有能开会话的连接（Agent-Net 关着，或这个资源只在 Device Link 上）：不拨，当场交给 Device Link，和原来一样同步。
    void guest.openLink(providerShareHostPeer('share-2', 'a-host'), openPayload);
    expect(calls).toEqual(['device-link:openLink']);
    expect(dialed).toBe(1);
  });

  // 迁移接管（2026-11-27）：旧 V1 分享登记迁移时已在 Device Link 上建了可靠链路（isLinkReady=true）；在途任务未结束时不中途换路，
  // 空闲后下一次 openLink 先按需拨通分享连接并切到 Agent-Net 会话，后续调用不再粘在旧 Device Link 上。
  it('upgrades an already-open Device Link provider share onto its Agent-Net session once pending requests drain', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host'), guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const connectedAt = new Map<string, number>();
    let dialed = 0, pending = true;
    const { links, connect } = pair({
      connected: false, hostKey, controllerKey: guestKey,
      connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      connect: async (id) => { dialed++; connectedAt.set(id, performance.now()); queueMicrotask(connect); return true; },
    });
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
    });
    const calls: string[] = [];
    const deviceLink = {
      onPresenceChanged: () => () => {},
      isLinkReady: (id: string) => id === hostKey,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: (id: string) => id === hostKey && pending,
      getReliableSendQueueDepth: () => 0,
      openLink: async () => { calls.push('device-link:openLink'); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async () => { calls.push('device-link:invoke'); return { ok: true, result: 'device-link' }; },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;
    const guest = routeSessionPeers(deviceLink, links.controller);
    // 旧链路上仍有在途 poll/请求时不拨号、不换路。
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'dl' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    expect(dialed).toBe(0);
    expect(calls).toEqual(['device-link:openLink', 'device-link:invoke']);
    // 在途请求排空后，下一次建链自动拨通并切到 Agent-Net 会话。
    pending = false;
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'session-host' });
    expect(dialed).toBe(1);
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    expect(calls).toEqual(['device-link:openLink', 'device-link:invoke']);
  });

  it('bypasses a recovering or return-stalled Device Link for scoped peer reads when a live session exists, retires old DL on handoff, and suppresses superseded host link-close', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host');
    const guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const pureV1Key = providerShareHostPeer('share-v1-only', 'v1-host');
    const { links } = pair({ hostKey, controllerKey: guestKey });
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'hash' });
      if (env.kind === 'invoke') {
        const payload = env.payload as InvokePayload;
        const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
        sessionCalls.push(op ? `${payload.channel}:${op}` : payload.channel);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
      }
    });

    const dlCalls: string[] = [];
    let pending = true;
    let ready = true;
    let needsRecovery = false;
    let stallReturn = true;
    const targetFrameHandlers = new Set<(env: Envelope) => unknown>();
    const deviceLink = {
      onPresenceChanged: () => () => {},
      onFrame: (cb: (env: Envelope) => unknown) => { targetFrameHandlers.add(cb); return () => targetFrameHandlers.delete(cb); },
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      getPeerLinkGeneration: () => 1,
      isLinkReady: (id: string) => id === hostKey ? ready : id === pureV1Key,
      needsLinkRecovery: (id: string) => id === hostKey && needsRecovery,
      hasPendingRequestsTo: (id: string) => id === hostKey && pending,
      isOutboundExplicitlyClosed: () => false,
      getReliableSendQueueDepth: () => 0,
      closeLink: (dst: string, reason: string) => {
        dlCalls.push(`device-link:closeLink:${dst}:${reason}`);
        if (dst === hostKey) { ready = false; needsRecovery = false; }
      },
      openLink: async (dst: string) => { dlCalls.push(`device-link:openLink:${dst}`); return { appVersion: 'dl', allowlistHash: 'dl' }; },
      invoke: async (dst: string, payload: InvokePayload) => {
        dlCalls.push(`device-link:invoke:${dst}:${payload.channel}`);
        if (dst === hostKey && stallReturn) {
          throw new DeviceLinkError('INVOKE_TIMEOUT', 'stalled old DL return path');
        }
        return { ok: true, result: 'device-link' };
      },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;

    const handoffs: string[] = [];
    const guest = routeSessionPeers(deviceLink, links.controller, undefined, {
      onSessionHandoff: (dst) => handoffs.push(dst),
    });

    // 1. Return-path timeout on ready old DL marks scoped peer stalled -> subsequent idempotent reads bypass to live session.
    await expect(guest.invoke(hostKey, { channel: 'local-db:sessions:list', args: [] })).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    // Non-idempotent write stays on old DL until drained handoff.
    stallReturn = false;
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] })).resolves.toEqual({ ok: true, result: 'device-link' });
    // Pure V1 peer (no live session) never routes onto session.
    await expect(guest.invoke(pureV1Key, { channel: 'maker:remote-agent:v1', args: [{ op: 'caps' }] })).resolves.toEqual({ ok: true, result: 'device-link' });

    // 2. Recovery-period read bypass for scoped peer with live session.
    ready = false; needsRecovery = true;
    await expect(guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'poll', runs: [] }] })).resolves.toEqual({ ok: true, result: 'agent-net-session' });

    // 3. Drained handoff opens on Agent-Net session, retires old DL with 'transport-timeout', and fires onSessionHandoff.
    ready = true; needsRecovery = false; pending = false;
    await expect(guest.openLink(hostKey, openPayload)).resolves.toMatchObject({ appVersion: 'session-host' });
    expect(links.controller.ownsOutbound(hostKey)).toBe(true);
    expect(ready).toBe(false);
    expect(handoffs).toEqual([hostKey]);
    expect(dlCalls).toContain(`device-link:closeLink:${hostKey}:transport-timeout`);
    expect(sessionCalls).toEqual(['maker:remote-agent:v1:poll', 'maker:remote-agent:v1:caps', 'maker:remote-agent:v1:poll']);

    // 4. Host side: stale link-close arriving on superseded old DL while links.ownsInbound(guestKey) is true is suppressed;
    // real user close on the Agent-Net session still delivers cleanly.
    const hostTargetFrames = new Set<(env: Envelope) => unknown>();
    const hostTarget = {
      onPresenceChanged: () => () => {},
      onFrame: (cb: (env: Envelope) => unknown) => { hostTargetFrames.add(cb); return () => hostTargetFrames.delete(cb); },
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
    } as unknown as DeviceLinkClient;
    const hostRouter = routeSessionPeers(hostTarget, links.host);
    const hostSeenCloses: string[] = [];
    hostRouter.onFrame((env) => {
      if (env.kind === 'link-close') hostSeenCloses.push(`${env.src}:${(env.payload as { reason?: string })?.reason}`);
    });
    expect(links.host.ownsInbound(guestKey)).toBe(true);
    for (const cb of hostTargetFrames) cb({ v: 1, kind: 'link-close', src: guestKey, payload: { reason: 'user' } } as Envelope);
    expect(hostSeenCloses).toEqual([]);
    guest.closeLink(hostKey, 'user');
    await vi.waitFor(() => expect(hostSeenCloses).toEqual([`${guestKey}:user`]));
  });

  it('opens attested scoped peers on their Agent-Net session when available or connecting, and falls back immediately for pure V1 scoped peers', async () => {
    const hostKey = providerShareHostPeer('share-1', 'a-host');
    const guestKey = providerShareGuestPeer('share-1', 'member-1', 'g-guest');
    const pureV1Key = providerShareHostPeer('share-v1', 'v1-host');
    const connectedAt = new Map<string, number>();
    const { links, connect } = pair({
      connected: false, hostKey, controllerKey: guestKey,
      connectedAt: (id) => connectedAt.get(id) ?? null,
      agentNetPeer: (id) => (id === hostKey ? 'online' : null),
      connect: async (id) => {
        if (id !== hostKey) return false;
        connectedAt.set(id, performance.now());
        queueMicrotask(connect);
        return true;
      },
    });
    answerOnSession(links.host);
    let primaryOpens = 0;
    const primary = async () => { primaryOpens += 1; return { appVersion: 'dl', allowlistHash: 'dl' }; };
    // Pure V1 scoped peer falls back to primary immediately.
    await expect(links.controller.openAttested(pureV1Key, openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'dl' });
    expect(primaryOpens).toBe(1);
    // Migrated scoped peer connects and opens directly on its Agent-Net session.
    await expect(links.controller.openAttested(hostKey, openPayload, undefined, primary)).resolves.toMatchObject({ appVersion: 'host' });
    expect(primaryOpens).toBe(1);
    expect(links.controller.ownsOutbound(hostKey)).toBe(true);
  });

  // Unit: openAttested bounds dial + post-dial session wait to one shared deadline before falling back to primary().
  it('caps scoped openAttested total wait across dial and post-dial session wait to a single deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const hostKey = providerShareHostPeer('share-budget', 'a-host');
      const guestKey = providerShareGuestPeer('share-budget', 'member-1', 'g-guest');
      const connectedAt = new Map<string, number>();
      const { links } = pair({
        connected: false, hostKey, controllerKey: guestKey,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        agentNetPeer: (id) => (id === hostKey ? 'online' : null),
        connect: async (id) => {
          // Dial succeeds right before the 3s ATTESTED_SESSION_WAIT_MS deadline, but no session ever arrives.
          await new Promise<void>((resolve) => setTimeout(resolve, 2_800));
          connectedAt.set(id, performance.now());
          return true;
        },
      });
      const startedAt = performance.now();
      let primaryOpens = 0;
      const openPromise = links.controller.openAttested(hostKey, openPayload, undefined, async () => {
        primaryOpens += 1;
        return { appVersion: 'dl-fallback', allowlistHash: 'dl' };
      });
      // Advance just past the 3s deadline (must NOT wait an extra 1.5s–4s sessionPendingMs on top).
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(openPromise).resolves.toMatchObject({ appVersion: 'dl-fallback' });
      expect(primaryOpens).toBe(1);
      expect(performance.now() - startedAt).toBeLessThanOrEqual(3_100);
    } finally {
      vi.useRealTimers();
    }
  });

  // Unit: atomically blocks new writes from old DL during handoff and defers old DL retirement until send queue drains.
  it('routes new writes to session atomically during handoff and defers retiring old DL until its send queue drains', async () => {
    const hostKey = providerShareHostPeer('share-race', 'a-host');
    const guestKey = providerShareGuestPeer('share-race', 'member-1', 'g-guest');
    const { links } = pair({ hostKey, controllerKey: guestKey });
    let releaseAccept: (() => void) | null = null;
    const sessionCalls: string[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        releaseAccept = () => links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'session-host', allowlistHash: 'h' });
      }
      if (env.kind === 'invoke') {
        const p = env.payload as InvokePayload;
        sessionCalls.push(p.channel);
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'agent-net-session' });
      }
    });

    let ready = true;
    let queueDepth = 0;
    const sendProgressListeners = new Set<(peer: string) => void>();
    const dlInvokes: string[] = [];
    const dlCloses: string[] = [];
    const deviceLink = {
      onPresenceChanged: () => () => {},
      onFrame: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: (cb: (peer: string) => void) => { sendProgressListeners.add(cb); return () => sendProgressListeners.delete(cb); },
      getPeerLinkGeneration: () => 1,
      isLinkReady: (id: string) => id === hostKey && ready,
      needsLinkRecovery: () => false,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getReliableSendQueueDepth: (id: string) => (id === hostKey ? queueDepth : 0),
      closeLink: (dst: string, reason: string) => {
        dlCloses.push(`${dst}:${reason}`);
        if (dst === hostKey) ready = false;
      },
      openLink: async () => ({ appVersion: 'dl', allowlistHash: 'dl' }),
      invoke: async (_dst: string, payload: InvokePayload) => {
        dlInvokes.push(payload.channel);
        return { ok: true, result: 'device-link' };
      },
      connectionFor: () => deviceLink,
    } as unknown as DeviceLinkClient;

    const guest = routeSessionPeers(deviceLink, links.controller);
    const handoffOpen = guest.openLink(hostKey, openPayload);
    await vi.waitFor(() => expect(releaseAccept).not.toBeNull());

    // 1. Atomic write-stop barrier: links.ownsOutbound flipped synchronously at openLink entry, so a
    // non-idempotent write started during await links.openLink never enters old DL.
    const duringHandoffWrite = guest.invoke(hostKey, { channel: 'maker:remote-agent:v1', args: [{ op: 'call', method: 'send' }] });
    expect(dlInvokes).toEqual([]);

    // 2. If old DL still has unsent bytes in its send queue when openLink completes, retirement is deferred.
    queueDepth = 1;
    releaseAccept!();
    await expect(handoffOpen).resolves.toMatchObject({ appVersion: 'session-host' });
    await expect(duringHandoffWrite).resolves.toEqual({ ok: true, result: 'agent-net-session' });
    expect(sessionCalls).toEqual(['maker:remote-agent:v1']);
    expect(dlInvokes).toEqual([]);
    expect(dlCloses).toEqual([]);

    // 3. Once old DL's send queue drains, transport-timeout retirement fires cleanly.
    queueDepth = 0;
    for (const cb of sendProgressListeners) cb(hostKey);
    expect(dlCloses).toEqual([`${hostKey}:transport-timeout`]);
  });

  // Unit: one body starts before the timeout, completes after it, and serves both listing callers.
  it('lets coalesced Agent-Net listing callers receive a slowly arriving body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links, sessions, bodies } = pair({ holdBodies: true });
      const payload = { channel: 'local-db:sessions:list', args: [] };
      const response = { ok: true, result: { preview: 'x'.repeat(140_000) } };
      const invokes = vi.fn();
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        if (env.kind === 'invoke') {
          invokes();
          // Bypass the business compression in the fixture so the session sends a v2 body.
          sessions.host!.respond(env.id!, { ok: true, result: response });
        }
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;
      const first = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      await vi.advanceTimersByTimeAsync(20);
      const joined = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      expect(invokes).toHaveBeenCalledTimes(1);
      expect(bodies).toHaveLength(1);
      const body = bodies[0]!;
      body.deliver(body.data.subarray(0, 4096));
      await vi.advanceTimersByTimeAsync(150);
      const lateJoin = links.controller.invoke('a-host', payload, 100).catch((error) => error);
      expect(invokes).toHaveBeenCalledTimes(1);
      body.deliver(body.data.subarray(4096));
      body.deliver(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(await first).toEqual(response);
      expect(await joined).toEqual(response);
      expect(await lateJoin).toEqual(response);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent session listing reads and piggybacks retired read request ids after timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links } = pair({ requestTimeoutMs: 500 });
      const seenInvokes: Array<{ id: string; payload: InvokePayload }> = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        if (env.kind === 'invoke') seenInvokes.push({ id: env.id!, payload: env.payload as InvokePayload });
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      const timedOutA = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }).catch((e) => e);
      const timedOutB = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [20, 'all', { includePinned: false }] }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(1);
      const firstId = seenInvokes[0]!.id;

      await vi.advanceTimersByTimeAsync(600);
      expect(await timedOutA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(await timedOutB).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      const retry = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.payload.transfer?.retired).toEqual([firstId]);
      links.host.sendInvokeResult('b-controller', seenInvokes[1]!.id, { ok: true, result: listResult(5) });
      await vi.advanceTimersByTimeAsync(0);
      await expect(retry).resolves.toEqual({ ok: true, result: listResult(5) });
    } finally {
      vi.useRealTimers();
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：AgentNetSessionLinks.invoke 经 RemoteListingReadCoalescer 处理不同超时同参请求（350ms 与 1500ms 间隔 5ms，被控端耗时 600ms）。
  //   短预算调用者在 350ms 准时 INVOKE_TIMEOUT，长预算调用者按精确剩余预算自动续读并在 ~950ms 拿到结果；剩余预算不足 100ms（35ms）时按精确剩余预算截止，不被 100ms 下限延长。
  // - Bug／规则依据：审阅实测回归 ②（350ms + 1500ms 间隔 5ms 在 353ms 双双超时，及 100ms 下限延长调用期限）。
  // - 现有覆盖缺口：前序用例只测两笔相同 500ms 超时同时失败，未覆盖长短超时相差 5ms 同乘时的精确剩余预算续读与 <100ms 边界。
  // - 最小失败输入：t=0 发起 350ms、t=5ms 发起 1500ms（每笔响应需 600ms）；以及 t=0 发起 350ms、t=5ms 发起 380ms（响应需 90ms）。
  // - tier：unit（fake timers + 内存 SessionPeer，<20ms）。
  it('continues a 1500ms co-waiter hatched 5ms after a 350ms timeout without extending sub-100ms deadlines', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links } = pair({ requestTimeoutMs: 5_000 });
      let nextDelay: () => number = () => 600;
      const seenInvokes: Array<{ id: string; payload: InvokePayload }> = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
        }
        if (env.kind === 'invoke') {
          const id = env.id!;
          seenInvokes.push({ id, payload: env.payload as InvokePayload });
          const delay = nextDelay();
          setTimeout(() => {
            links.host.sendInvokeResult('b-controller', id, { ok: true, result: listResult(3) });
          }, delay);
        }
      });
      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      let shortSettledAt: number | null = null;
      let longSettledAt: number | null = null;
      const startedAt = performance.now();
      const shortCall = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 350)
        .then(
          (v) => ({ ok: true as const, v }),
          (e) => {
            shortSettledAt = Math.round(performance.now() - startedAt);
            return { ok: false as const, e };
          },
        );
      await vi.advanceTimersByTimeAsync(5);
      const longCall = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 1_500)
        .then(
          (v) => {
            longSettledAt = Math.round(performance.now() - startedAt);
            return { ok: true as const, v };
          },
          (e) => ({ ok: false as const, e }),
        );

      await vi.advanceTimersByTimeAsync(350);
      expect(await shortCall).toMatchObject({ ok: false, e: { code: 'INVOKE_TIMEOUT' } });
      expect(shortSettledAt).toBeGreaterThanOrEqual(350);
      expect(shortSettledAt).toBeLessThan(370);
      expect(longSettledAt).toBeNull();

      await vi.advanceTimersByTimeAsync(620);
      const longRes = await longCall;
      expect(longRes).toEqual({ ok: true, v: { ok: true, result: listResult(3) } });
      expect(longSettledAt).toBeLessThanOrEqual(1_000);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.payload.transfer?.retired).toEqual([seenInvokes[0]!.id]);

      // Sub-100ms remaining budget (380ms joined 5ms after 350ms -> 35ms left at t=350ms; first attempt takes 400ms, continuation takes 90ms):
      // must expire around 385ms, never stretched to 450ms by a 100ms floor!
      const subDelays = [400, 90];
      nextDelay = () => subDelays.shift() ?? 90;
      const subStart = performance.now();
      let subBSettledAt: number | null = null;
      const subA = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [50] }, 350)
        .catch((e) => e);
      await vi.advanceTimersByTimeAsync(5);
      const subB = links.controller
        .invoke('a-host', { channel: 'local-db:sessions:list', args: [50] }, 380)
        .catch((e) => {
          subBSettledAt = Math.round(performance.now() - subStart);
          return e;
        });
      await vi.advanceTimersByTimeAsync(390);
      expect(await subA).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(await subB).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(subBSettledAt).not.toBeNull();
      expect(subBSettledAt!).toBeLessThanOrEqual(395);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes mobile companion voice call live ops on the control lane, delivers audio pushes, and skips replay for ephemeral frames on break', async () => {
    const { links, sessions, controllerLanes } = pair();
    const receivedPushes: Envelope[] = [];
    links.controller.onFrame((env) => {
      if (env.kind === 'push') receivedPushes.push(env);
    });

    let holdAudioInvoke = false;
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'hash' });
      }
      if (env.kind === 'invoke') {
        const payload = env.payload as InvokePayload;
        const req = payload.args?.[0] as { op?: string } | undefined;
        if (payload.channel === DL_VOICE_CALL_CHANNEL && req?.op === 'audio' && holdAudioInvoke) {
          return; // Keep in flight so we can break the session and test non-replay.
        }
        links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: { op: req?.op ?? null } });
      }
    });

    await links.controller.openLink('a-host', openPayload);
    controllerLanes.length = 0;

    // Live ops (`start`, `audio`, `interrupt`, `ping`, `end`) must route on Agent-Net's highest-priority `control` lane.
    for (const req of [
      { op: 'start', callId: 'call-1', botId: 'bot-1', sessionId: 'sess-1' },
      { op: 'audio', callId: 'call-1', inputGeneration: 1, pcmBase64: 'AAAA' },
      { op: 'interrupt', callId: 'call-1', position: { itemId: 'item-1', playedMs: 250 } },
      { op: 'ping', callId: 'call-1' },
    ]) {
      const res = await links.controller.invoke('a-host', {
        channel: DL_VOICE_CALL_CHANNEL,
        args: [req],
      });
      expect(res.ok).toBe(true);
    }
    expect(controllerLanes.length).toBeGreaterThanOrEqual(4);
    expect(controllerLanes.every((lane) => lane === 'control')).toBe(true);

    // Downlink realtime-audio-chunk push arrives cleanly over Agent-Net without push compression corruption.
    const pcmBase64 = Buffer.alloc(4800, 0x2a).toString('base64');
    links.host.sendPush('b-controller', DL_VOICE_CALL_EVENT_CHANNEL, {
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        pcmBase64,
        sampleRate: 24_000,
        done: false,
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(receivedPushes).toHaveLength(1);
    expect(receivedPushes[0]!.payload).toMatchObject({
      channel: DL_VOICE_CALL_EVENT_CHANNEL,
      payload: {
        callId: 'call-1',
        event: { type: 'realtime-audio-chunk', itemId: 'item-1', pcmBase64, sampleRate: 24_000, done: false },
      },
    });

    // When the session breaks while an ephemeral `audio` frame is in flight, it must fail as DEVICE_OFFLINE
    // rather than being replayed across a reconnected session (never replaying stale PCM frames).
    holdAudioInvoke = true;
    const inFlightAudio = links.controller
      .invoke('a-host', {
        channel: DL_VOICE_CALL_CHANNEL,
        args: [{ op: 'audio', callId: 'call-1', inputGeneration: 1, pcmBase64: 'BBBB' }],
      }, 2_000)
      .catch((err) => err);
    await new Promise((r) => setTimeout(r, 10));
    sessions.controller!.dispose('DEVICE_OFFLINE');
    sessions.host!.dispose('DEVICE_OFFLINE');
    const audioErr = await inFlightAudio;
    expect(audioErr).toBeInstanceOf(DeviceLinkError);
    expect((audioErr as DeviceLinkError).code).toBe('DEVICE_OFFLINE');
    expect((audioErr as Record<symbol, unknown>)[SESSION_INVOKE_REPLAY]).not.toBe(true);
  });

  /** 测试价值
   * - 生产入口与可观察结果：`AgentNetSessionLinks.openLink` / `sendLinkAccept` 处理并发建链与重叠入站 `link-open`：
   *   ① 同 `(session, offer)` 上不同超时（300ms vs 2000ms）并发 `openLink()` 合并到同一条线上握手；短超时调用者本地超时，
   *      不中断共享握手、不把控制链路 `generation` 重复递增；
   *   ② 被控端收到两条重叠 `link-open` 时按 `requestId` 各自保留 `resumeOnly` 与能力表，应答第一条时仍携带 `agentNetInvokeEpoch`
   *      和 `agentNetResumeOnly: true`，不会出现 `hostInvokeEpoch = null` 进而引发 `the peer no longer remembers it`。
   * - Bug／规则依据：生产 SLS `generation=1..16` 高频翻滚与 `the peer no longer remembers it` 根因（G5）。
   * - 现有覆盖缺口：已有测试未覆盖不同超时并发 `openLink` 合并，也未覆盖两条重叠入站 `link-open` 的按 ID 匹配。
   * - 最小失败输入：1) 同会话并发 `openLink(300)` 与 `openLink(2000)`，500ms 后应答；2) 先发两条 `link-open` 再应答第一条。
   * - tier：unit（假时钟 + 内存 `SessionPeer`）。
   */
  it('coalesces concurrent openLink calls across differing timeouts and keeps overlapping inbound link-open offers keyed by requestId', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { links, sessions } = pair({ hostInvokeEpoch: () => 'epoch-1' });
      const inboundOpens: Array<{ src: string; id: string }> = [];
      const hostAccepts: unknown[] = [];
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') inboundOpens.push({ src: env.src!, id: env.id! });
      });

      // 1. Concurrent openLink with 2000ms and 300ms timeouts share a single wire `open`:
      // shorter caller times out locally at 300ms without cancelling the shared handshake or bumping generation twice.
      const longOpen = links.controller.openLink('a-host', openPayload, 2_000);
      const shortOpen = links.controller.openLink('a-host', openPayload, 300).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(inboundOpens).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(300);
      expect(await shortOpen).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      // Host accepts the single shared handshake at t=500ms -> longOpen succeeds without re-opening.
      await vi.advanceTimersByTimeAsync(200);
      links.host.sendLinkAccept(inboundOpens[0]!.src, inboundOpens[0]!.id, { appVersion: 'host', allowlistHash: 'h1' });
      await vi.advanceTimersByTimeAsync(0);
      const accepted = await longOpen;
      hostAccepts.push(accepted);
      expect(accepted).toMatchObject({ appVersion: 'host', allowlistHash: 'h1', agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      expect(inboundOpens).toHaveLength(1);

      // 2. Two overlapping inbound `link-open`s on host: second must not clobber first's offer/capabilities.
      // Send directly on the wire SessionPeer so both offers remain pending simultaneously on the host.
      const wireOpen1 = sessions.controller!.open({ ...openPayload, capabilities: ['push-dict'], agentNetResumeOnly: true }, 5_000);
      const wireOpen2 = sessions.controller!.open({ ...openPayload, capabilities: [], agentNetResumeOnly: true }, 5_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(inboundOpens).toHaveLength(3);
      // Accept the earlier overlapping open (`inboundOpens[1]`) while `inboundOpens[2]` is already queued:
      // host must still include `agentNetInvokeEpoch` and `agentNetResumeOnly: true` for it.
      links.host.sendLinkAccept(inboundOpens[1]!.src, inboundOpens[1]!.id, { appVersion: 'host', allowlistHash: 'h2' });
      links.host.sendLinkAccept(inboundOpens[2]!.src, inboundOpens[2]!.id, { appVersion: 'host', allowlistHash: 'h2' });
      await vi.advanceTimersByTimeAsync(0);
      await expect(wireOpen1).resolves.toMatchObject({ agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      await expect(wireOpen2).resolves.toMatchObject({ agentNetInvokeEpoch: 'epoch-1', agentNetResumeOnly: true });
      expect(hostAccepts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** 测试价值
   * - 生产入口与可观察结果：`AgentNetSessionLinks` 面对底层通道无缝换代（`SESSION_REPLACED`）与真实断线（`DEVICE_OFFLINE`）的分治：
   *   ① `SESSION_REPLACED` 触发有界宽限抑制误报 `state: 'offline'`，新会话在宽限内到来时取消离线事件；
   *   ② 在途幂等读（`local-db:sessions:list`）遇到 `SESSION_REPLACED` 时退役旧请求号，等新会话就绪后自动以新请求号重试一次并成功，
   *      不向外抛 `PEER_RESET` 引发重开风暴；而真实 `DEVICE_OFFLINE` 仍立即报 `state: 'offline'` 且让幂等读快败为 `PEER_RESET`；
   *   ③ 若 `SESSION_REPLACED` 宽限期满仍无新会话到来，仍按原语义补发 `state: 'offline'`，不悬空。
   * - Bug／规则依据：生产 SLS `code=DEVICE_OFFLINE hadLink=true` + `generation=1..16` + 60+ `request timeout` 根因（G5）。
   * - 现有覆盖缺口：已有测试只测 `DEVICE_OFFLINE` 立即离线与快败，未覆盖 `SESSION_REPLACED` 的宽限抑制、自动单次重读与宽限兜底离线。
   * - 最小失败输入：1) 在途 `local-db:sessions:list` 时以 `SESSION_REPLACED` 销毁旧会话并在 50ms 后接入新会话；
   *   2) 再以 `SESSION_REPLACED` 销毁且不接入新会话推进 5s；3) 真实 `DEVICE_OFFLINE` 断言立即离线与 `PEER_RESET`。
   * - tier：unit（假时钟 + 内存 `SessionPeer`）。
   */
  it('suppresses spurious offline flicker and retries an in-flight idempotent read once on SESSION_REPLACED while keeping DEVICE_OFFLINE fail-fast', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const states: Array<{ state: string; linkGeneration: number }> = [];
      const seenInvokes: Array<{ id: string; channel: string }> = [];
      let respondImmediately = false;
      let reopenCount = 0;
      const ctx = pair({
        hostInvokeEpoch: () => 'epoch-r',
        reopenLink: (peerId) => {
          reopenCount += 1;
          void links.controller.openLink(peerId, openPayload).catch(() => undefined);
        },
      });
      const { links, sessions, connect } = ctx;
      links.controller.onPeerRouteStateChanged((e) => states.push({ state: e.state, linkGeneration: e.linkGeneration }));
      links.host.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
        }
        if (env.kind === 'invoke') {
          seenInvokes.push({ id: env.id!, channel: (env.payload as InvokePayload).channel });
          if (respondImmediately) {
            links.host.sendInvokeResult(env.src!, env.id!, { ok: true, result: listResult(2) });
          }
        }
      });

      const opened = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await opened;

      // 1. In-flight idempotent read interrupted by SESSION_REPLACED: no immediate offline, retries once on new session.
      // 与 #12684 写出回执组合：恢复请求可换 ID，调用方的回执仍只触发一次，不能因重试重复推进不确定性状态。
      const onRequestWritten = vi.fn();
      const readPromise = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [] }, 10_000, { onRequestWritten });
      await vi.advanceTimersByTimeAsync(0);
      expect(seenInvokes).toHaveLength(1);
      const firstReadId = seenInvokes[0]!.id;

      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      await vi.advanceTimersByTimeAsync(50);
      expect(states.filter((s) => s.state === 'offline')).toEqual([]);

      // Replacement session comes up within grace window; handlers() invokes reopenLink automatically.
      respondImmediately = true;
      connect();
      await vi.advanceTimersByTimeAsync(0);

      await expect(readPromise).resolves.toEqual({ ok: true, result: listResult(2) });
      expect(onRequestWritten).toHaveBeenCalledTimes(1);
      expect(seenInvokes).toHaveLength(2);
      expect(seenInvokes[1]!.id).not.toBe(firstReadId);
      expect(states.filter((s) => s.state === 'offline')).toEqual([]);
      expect(reopenCount).toBeGreaterThanOrEqual(1);

      // 2. Genuine DEVICE_OFFLINE still emits immediate offline and fails in-flight idempotent read fast with PEER_RESET.
      respondImmediately = false;
      const offlineRead = links.controller.invoke('a-host', { channel: 'local-db:sessions:list', args: [10] }, 10_000).catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      await vi.advanceTimersByTimeAsync(0);
      expect(await offlineRead).toMatchObject({ code: 'PEER_RESET' });
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(1);

      // 3. If SESSION_REPLACED is NOT followed by a replacement session within grace (5s), offline is still emitted.
      connect();
      const reopened2 = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened2;
      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(states.filter((s) => s.state === 'offline')).toHaveLength(2);

      // 4. Inbound-only link: SESSION_REPLACED -> new session attaches (handlers()) WITHOUT restoring the control link
      // -> new session then dies with DEVICE_OFFLINE -> host MUST immediately emit offline with the pre-replacement generation!
      const hostStates: Array<{ state: string; linkGeneration: number }> = [];
      links.host.onPeerRouteStateChanged((e) => hostStates.push({ state: e.state, linkGeneration: e.linkGeneration }));
      connect();
      const reopened3 = links.controller.openLink('a-host', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await reopened3;
      const hostGenBefore = links.host.getPeerLinkGeneration('b-controller');
      // Old session replaced on host (inbound-only side): no immediate offline yet.
      sessions.host!.dispose('SESSION_REPLACED');
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([]);
      // New transport session arrives on host (`handlers()`), but controller has NOT sent `link-open` yet.
      connect();
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([]);
      // Replacement session dies with genuine DEVICE_OFFLINE before control link is restored -> offline MUST fire immediately!
      sessions.host!.dispose('DEVICE_OFFLINE');
      expect(hostStates.filter((s) => s.state === 'offline')).toEqual([
        { state: 'offline', linkGeneration: hostGenBefore },
      ]);
      // Advancing past 5s grace must not emit a duplicate offline.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(hostStates.filter((s) => s.state === 'offline')).toHaveLength(1);

      // 5. Bidirectional link partial recovery after SESSION_REPLACED:
      // controller has both outbound AND inbound open (gen = G) -> SESSION_REPLACED -> ONLY outbound reopens (gen = G + 1)
      // -> new session dies with DEVICE_OFFLINE -> offline MUST use the new generation (G + 1), NOT stale G!
      links.controller.onFrame((env) => {
        if (env.kind === 'link-open') {
          links.controller.sendLinkAccept(env.src!, env.id!, { appVersion: 'controller', allowlistHash: 'hc' });
        }
      });
      connect();
      const bidirOut = links.controller.openLink('a-host', openPayload);
      const bidirIn = links.host.openLink('b-controller', openPayload);
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([bidirOut, bidirIn]);
      const genBeforeReplace = links.controller.getPeerLinkGeneration('a-host');
      const offlineBeforeBidir = states.filter((s) => s.state === 'offline').length;

      // Replace session; only controller's outbound reopens (via reopenLink), host does NOT reopen its outbound.
      sessions.controller!.dispose('SESSION_REPLACED');
      sessions.host!.dispose('SESSION_REPLACED');
      connect();
      await vi.advanceTimersByTimeAsync(0);
      const genAfterPartialRecover = links.controller.getPeerLinkGeneration('a-host');
      expect(genAfterPartialRecover).toBe(genBeforeReplace + 1);

      // New session now dies with genuine DEVICE_OFFLINE: offline MUST carry genAfterPartialRecover (not stale genBeforeReplace).
      sessions.controller!.dispose('DEVICE_OFFLINE');
      sessions.host!.dispose('DEVICE_OFFLINE');
      const offlineAfterBidir = states.filter((s) => s.state === 'offline');
      expect(offlineAfterBidir).toHaveLength(offlineBeforeBidir + 1);
      expect(offlineAfterBidir.at(-1)!.linkGeneration).toBe(genAfterPartialRecover);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes desktop thumbnails via Device Link when Agent-Net owns the control link and fails closed on direct Agent-Net thumbnail invokes', async () => {
    const relay = await createRelayFixture();
    const { links, connect } = pair();
    connect();

    const makeClient = (id: string, deviceName: string) => new DeviceLinkClient({
      getWsUrl: () => relay.url,
      getToken: async () => `fixture-${id}`,
      getHello: () => ({
        deviceName,
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
      logger: quiet,
    });

    const hostDl = makeClient('a-host', 'Host Mac');
    const ctrlDl = makeClient('b-controller', 'Controller Mac');
    const hostPeerLinks = routeSessionPeers(hostDl, links.host, quiet);
    const ctrlPeerLinks = routeSessionPeers(ctrlDl, links.controller, quiet);

    let privacyCovered = false;
    const fakeImage = (): ThumbnailImageLike => ({
      isEmpty: () => false,
      getSize: () => ({ width: 640, height: 360 }),
      resize: () => fakeImage(),
      toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    const hostThumbnail = createRemoteDesktopThumbnailHandler({
      readSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
      isPrivacyCovered: () => privacyCovered,
      readLockState: async () => 'unlocked',
      readScreenPermission: async () => 'granted',
      captureDisplay: async () => ({
        image: fakeImage(),
        displayId: '1',
        displayCount: 1,
      }),
      now: () => Date.UTC(2026, 11, 4, 6, 0, 0),
    });

    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      readDeviceLinkSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        keepAwake: false,
        revokedControllers: [],
      }),
      noteControllerAccessAllowed: vi.fn(),
      noteControllerAccessDenied: vi.fn(),
      syncRemoteControlAccessGeneration: vi.fn(),
      dispatchLocalInvoke: vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: vi.fn(),
      projectRemoteSessionResult: (_ch: string, _args: unknown, value: unknown) => value,
      projectRemoteBotPush: (_ch: string, payload: unknown) => payload,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      MAX_SHARED_TASK_TOPICS: 32,
      refreshSharedTaskPeer: vi.fn(),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } }),
      readTelegramRemoteStatus: vi.fn(async () => ({ online: false })),
      setTelegramRemoteOnline: vi.fn(async () => ({ online: false })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        setBroadcastTapListener: vi.fn(),
        tapBroadcast: vi.fn(),
        isTapActive: () => false,
      },
      RECOVERY_CHECKPOINT_MARKER: '__checkpoint__',
      sanitizeBotAuthorizationMetaForRemote: (m: unknown) => m,
      projectInteractionDismissedForRemote: (p: unknown) => p,
      projectInteractionRequestForRemote: (p: unknown) => p,
      remoteWorkingDirRejectionToIpcError: () => new Error('denied'),
      executeTaskTags: vi.fn(async () => ({ ok: false })),
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestRemoteDesktopThumbnail: (peer: string, value: unknown) => hostThumbnail(peer, value),
    } as unknown as InboundDispatchPorts);

    const unwireHost = dispatch.wireInboundDispatch(hostPeerLinks);
    try {
      hostDl.start();
      ctrlDl.start();
      await Promise.all([hostDl.waitUntilOnline(5_000), ctrlDl.waitUntilOnline(5_000)]);

      // Control link opens over Agent-Net (Device Link has no control link open).
      await ctrlPeerLinks.openLink('a-host', openPayload, 5_000);
      expect(links.controller.ownsOutbound('a-host')).toBe(true);
      expect(ctrlDl.isLinkReady('a-host')).toBe(false);

      // 1) Authorized thumbnail invoke via routeSessionPeers travels over Device Link and returns pixels.
      const okRes = await ctrlPeerLinks.invoke(
        'a-host',
        { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
        5_000,
      );
      expect(okRes).toMatchObject({
        ok: true,
        result: { version: 1, status: 'ok', format: 'jpeg', dataBase64: expect.any(String) },
      });

      // 2) After privacy cover activates, thumbnail invoke stops returning pixels immediately.
      privacyCovered = true;
      const blockedRes = await ctrlPeerLinks.invoke(
        'a-host',
        { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
        5_000,
      );
      expect(blockedRes).toMatchObject({
        ok: true,
        result: { version: 1, status: 'privacy-covered' },
      });
      expect('dataBase64' in ((blockedRes as { result?: Record<string, unknown> }).result ?? {})).toBe(false);

      // 3) Direct Agent-Net thumbnail invoke (e.g. from an older peer) fails closed with pixel-free unavailable.
      privacyCovered = false;
      const directAgentNetRes = await links.controller.invoke(
        'a-host',
        { channel: REMOTE_DESKTOP_THUMBNAIL_CHANNEL, args: [{ version: 1, maxWidth: 640 }] },
        5_000,
      );
      expect(directAgentNetRes).toMatchObject({
        ok: true,
        result: { version: 1, status: 'unavailable' },
      });
      expect('dataBase64' in ((directAgentNetRes as { result?: Record<string, unknown> }).result ?? {})).toBe(false);
    } finally {
      unwireHost();
      ctrlDl.stop();
      hostDl.stop();
      await relay.close();
    }
  });


  it('pins remote terminal requests and pushes strictly to Device Link even when an Agent-Net session is active, and rejects remote terminal over Agent-Net sessions', async () => {
    const { links } = pair();
    const hostFrames: Envelope[] = [];
    const controllerSessionPushes: Envelope[] = [];
    links.host.onFrame((env) => {
      if (env.kind === 'link-open') {
        links.host.sendLinkAccept(env.src!, env.id!, { appVersion: 'host', allowlistHash: 'h' });
        return;
      }
      hostFrames.push(env);
    });
    links.controller.onFrame((env) => {
      if (env.kind === 'push') controllerSessionPushes.push(env);
    });
    await links.controller.openLink('a-host', openPayload);
    expect(links.host.ownsInbound('b-controller')).toBe(true);

    // Direct invoke over Agent-Net session for DL_REMOTE_TERMINAL_CHANNEL is rejected at the session boundary.
    await expect(
      links.controller.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      }),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: 'CHANNEL_NOT_ALLOWED',
        message: 'remote terminal requires Device Link transport',
      },
    });
    expect(hostFrames).toHaveLength(0);
    expect(links.host.ownsRequest('b-controller', 'any-terminal-req')).toBe(false);

    // routeSessionPeers routes both outbound terminal invoke and host terminal pushes (including guarded
    // data pushes and unguarded closed(disabled) pushes) strictly to Device Link, never Agent-Net.
    const targetInvokes: Array<{ dst: string; payload: InvokePayload }> = [];
    const targetPushes: Array<{ dst: string; channel: string; payload: unknown; hasGuard: boolean }> = [];
    const scrubSpy = vi.fn();
    const fakeTarget = {
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      hasReliableSendProgress: () => true,
      canSendPush: () => true,
      hasPendingRequestsTo: () => false,
      isOutboundExplicitlyClosed: () => false,
      getPeerLinkGeneration: () => 1,
      invoke: vi.fn(async (dst: string, payload: InvokePayload) => {
        targetInvokes.push({ dst, payload });
        return { ok: true, result: { version: 1, enabled: true } };
      }),
      sendInvokeResult: vi.fn(),
      sendPush: vi.fn((dst: string, channel: string, payload: unknown, _ownerStamp?: unknown, guard?: unknown) => {
        targetPushes.push({ dst, channel, payload, hasGuard: guard !== undefined });
      }),
      scrubUnauthorizedPending: scrubSpy,
      onFrame: () => () => {},
      onPresenceChanged: () => () => {},
      onPeerRouteStateChanged: () => () => {},
      onPeerStreamAccepted: () => () => {},
      onInboundPeerReleased: () => () => {},
      onPeerSendProgress: () => () => {},
      noteRemoteControlDisabled: () => {},
      noteRemoteControlEnabled: () => {},
      getPeerLinkSnapshots: () => [],
      start: () => {},
      stop: () => {},
      connectionFor: () => fakeTarget,
      crossAccountConnection: () => fakeTarget,
    };

    const controllerRouted = routeSessionPeers(fakeTarget as unknown as DeviceLinkClient, links.controller);
    const hostRouted = routeSessionPeers(fakeTarget as unknown as DeviceLinkClient, links.host);

    await controllerRouted.invoke('a-host', {
      channel: DL_REMOTE_TERMINAL_CHANNEL,
      args: [{ op: 'status' }],
    });
    expect(targetInvokes).toHaveLength(1);
    expect(targetInvokes[0]!.payload.channel).toBe(DL_REMOTE_TERMINAL_CHANNEL);

    const guard = { isAuthorized: () => true };
    hostRouted.sendPush(
      'b-controller',
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term_12345678', generation: 'g1', event: { type: 'data', seq: 1, chunk: 'LIVE' } },
      undefined,
      guard,
    );
    hostRouted.sendPush(
      'b-controller',
      DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      { sessionId: 'term_12345678', generation: 'g1', event: { type: 'closed', reason: 'disabled' } },
    );
    hostRouted.scrubUnauthorizedPending();

    expect(targetPushes).toHaveLength(2);
    expect(targetPushes[0]).toMatchObject({ dst: 'b-controller', channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, hasGuard: true });
    expect(targetPushes[1]).toMatchObject({ dst: 'b-controller', channel: DL_REMOTE_TERMINAL_EVENT_CHANNEL, hasGuard: false });
    expect(controllerSessionPushes).toHaveLength(0);
    expect(scrubSpy).toHaveBeenCalledTimes(1);
  });

  it('delivers remote-terminal invokes and pushes over a real explicitlyClosed DeviceLinkClient once normal control reopens on Agent-Net, without reopening on close cleanup', async () => {
    const { links, connect } = pair({ connected: false });
    const observedLinkOpens: Envelope[] = [];
    const sockets = new Map<string, { emit(event: string, ...args: unknown[]): void }>();
    const makeSocket = (selfId: string) => {
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const emit = (event: string, ...args: unknown[]) => {
        for (const cb of handlers.get(event) ?? []) cb(...args);
      };
      sockets.set(selfId, { emit });
      return {
        send(text: string) {
          const env = JSON.parse(text) as Envelope;
          if (env.kind === 'hello') {
            queueMicrotask(() => {
              emit('message', JSON.stringify({
                v: 1,
                kind: 'hello-ack',
                payload: { serverProtocolVersion: 1, userId: 'u1', deviceId: selfId, serverTime: Date.now() },
              }));
            });
            return;
          }
          if (env.kind === 'link-open') observedLinkOpens.push(env);
          if (env.dst) {
            const peer = sockets.get(env.dst);
            if (peer) {
              queueMicrotask(() => {
                peer.emit('message', JSON.stringify({ ...env, src: selfId }));
              });
            }
          }
        },
        close() {},
        on(event: string, cb: (...args: any[]) => void) {
          const list = handlers.get(event) ?? [];
          list.push(cb);
          handlers.set(event, list);
        },
      };
    };

    const controllerTarget = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-c',
      getHello: () => ({
        deviceId: 'b-controller',
        deviceName: 'Controller',
        platform: 'ios',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = makeSocket('b-controller');
        setTimeout(() => sockets.get('b-controller')?.emit('open'), 0);
        return ws;
      },
    });
    const hostTarget = new DeviceLinkClient({
      getWsUrl: () => 'wss://relay.test',
      getToken: async () => 'tok-h',
      getHello: () => ({
        deviceId: 'a-host',
        deviceName: 'Host',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => {
        const ws = makeSocket('a-host');
        setTimeout(() => sockets.get('a-host')?.emit('open'), 0);
        return ws;
      },
    });

    const controllerRouted = routeSessionPeers(controllerTarget, links.controller);
    const hostRouted = routeSessionPeers(hostTarget, links.host);

    const receivedTerminalPushes: Envelope[] = [];
    controllerRouted.onFrame((env) => {
      if (env.kind === 'push' && (env.payload as { channel?: string })?.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) {
        receivedTerminalPushes.push(env);
      }
    });
    hostRouted.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        hostRouted.sendLinkAccept(env.src, env.id, { appVersion: 'host', allowlistHash: 'h' });
      }
      if (env.kind === 'invoke' && env.src && env.id) {
        const payload = env.payload as InvokePayload;
        const op = (payload.args?.[0] as { op?: string } | undefined)?.op;
        if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && op === 'status') {
          hostRouted.sendInvokeResult(env.src, env.id, { ok: true, result: { version: 1, enabled: true } });
        } else if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && op === 'open') {
          hostRouted.sendInvokeResult(env.src, env.id, { ok: true, result: { version: 1, sessionId: 'term-1' } });
          hostRouted.sendPush(env.src, DL_REMOTE_TERMINAL_EVENT_CHANNEL, {
            sessionId: 'term-1',
            generation: 'g1',
            event: { type: 'data', seq: 1, chunk: 'READY' },
          });
        }
      }
    });

    try {
      controllerTarget.start();
      hostTarget.start();
      await vi.waitFor(() => {
        expect(controllerTarget.getStatus()).toBe('online');
        expect(hostTarget.getStatus()).toBe('online');
      });

      // 1. Previously open and then explicitly close Device Link on BOTH sides (`explicitlyClosed === true`).
      await controllerTarget.openLink('a-host', openPayload);
      controllerTarget.closeLink('a-host', 'user');
      hostTarget.closeLink('b-controller', 'user');
      expect(controllerTarget.isOutboundExplicitlyClosed('a-host')).toBe(true);
      expect(hostTarget.isOutboundExplicitlyClosed('b-controller')).toBe(true);

      // 2. Normal control reopens over Agent-Net while underlying Device Link targets stay `explicitlyClosed`.
      connect();
      await controllerRouted.openLink('a-host', openPayload);
      expect(controllerRouted.isLinkReady('a-host')).toBe(true);
      expect(controllerTarget.isOutboundExplicitlyClosed('a-host')).toBe(true);

      // 3. Terminal status, open, host reply, and host data push all succeed via Device Link without LINK_NOT_OPEN.
      observedLinkOpens.length = 0;
      const statusRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      });
      expect(statusRes).toEqual({ ok: true, result: { version: 1, enabled: true } });

      const openRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'open', cols: 80, rows: 24 }],
      });
      expect(openRes).toEqual({ ok: true, result: { version: 1, sessionId: 'term-1' } });
      await vi.waitFor(() => {
        expect(receivedTerminalPushes).toHaveLength(1);
      });
      expect(observedLinkOpens).toHaveLength(0);

      // 4. After closing the control link completely, terminal `close` cleanup fails with LINK_NOT_OPEN
      // and NEVER sends a link-open; read-only `status` probe still works unlinked without reopening.
      controllerRouted.closeLink('a-host', 'user');
      observedLinkOpens.length = 0;
      await expect(
        controllerRouted.invoke('a-host', {
          channel: DL_REMOTE_TERMINAL_CHANNEL,
          args: [{ op: 'close', sessionId: 'term-1' }],
        }),
      ).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(observedLinkOpens).toHaveLength(0);

      const closedStatusRes = await controllerRouted.invoke('a-host', {
        channel: DL_REMOTE_TERMINAL_CHANNEL,
        args: [{ op: 'status' }],
      });
      expect(closedStatusRes).toEqual({ ok: true, result: { version: 1, enabled: true } });
      expect(observedLinkOpens).toHaveLength(0);
    } finally {
      controllerTarget.stop();
      hostTarget.stop();
    }
  });

  // 测试价值（弱网优化 PR-5：同账号 openAttested 主动唤醒 Agent-Net 拨号并严守统一超时预算）
  // - 生产入口与可观察结果：`AgentNetSessionLinks.openAttested` 在同账号对端于 Legacy V1 签名声明开着 Agent-Net、
  //   但本机尚未连上该对端时，主动触发一次 `options.connect(dst)` 唤醒退避中的中转重连/拨号，并严格共享 3s deadline。
  // - Bug／规则依据：2026-12-07 航班弱网下同账号 `openAttested` 仅被动轮询 `awaitSession` 而不调用 `connect`，
  //   处于退避期的手机或高 deviceId 控制端永远等不到会话落地。
  // - 现有覆盖缺口：已有同账号 `openAttested` 测试只靠外部 `setTimeout(connect, 20)` 被动送达，未验证主动 `connect` 触发。
  // - 最小失败输入：1) 同账号 `connectedAt = null` 时 `openAttested` 触发 `connect` 后在会话建链；2) `connect` 永不完成时在 3s deadline 内回落 `primary`。
  // - tier：unit（假时钟）。
  it('triggers options.connect once for unconnected same-account peers in openAttested while keeping the shared deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const connectedAt = new Map<string, number>();
      const connectCalls: string[] = [];
      const { links, connect } = pair({
        connected: false,
        connectedAt: (id) => connectedAt.get(id) ?? null,
        connect: async (id) => {
          connectCalls.push(id);
          if (id === 'a-host') {
            connectedAt.set(id, performance.now());
            queueMicrotask(connect);
            return true;
          }
          // Hang forever for unreachable peer to verify openAttested never exceeds the shared 3s deadline.
          await new Promise<void>(() => {});
          return false;
        },
      });
      answerOnSession(links.host);
      let primaryOpens = 0;
      const primary = async () => { primaryOpens += 1; return { appVersion: 'dl-fallback', allowlistHash: 'dl' }; };

      // 1. Same-account peer connects because openAttested actively triggered options.connect -> opens on Session v2.
      const opening = links.controller.openAttested('a-host', openPayload, undefined, primary);
      await vi.advanceTimersByTimeAsync(100);
      await expect(opening).resolves.toMatchObject({ appVersion: 'host' });
      expect(connectCalls).toEqual(['a-host']);
      expect(primaryOpens).toBe(0);
      expect(links.controller.ownsOutbound('a-host')).toBe(true);

      // 2. Hanging connect must still respect the single 3s ATTESTED_SESSION_WAIT_MS budget and fall back to primary().
      const startedAt = performance.now();
      const hanging = links.controller.openAttested('b-unreachable', openPayload, undefined, primary);
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(hanging).resolves.toMatchObject({ appVersion: 'dl-fallback' });
      expect(connectCalls).toEqual(['a-host', 'b-unreachable']);
      expect(primaryOpens).toBe(1);
      expect(performance.now() - startedAt).toBeLessThanOrEqual(3_100);
    } finally {
      vi.useRealTimers();
    }
  });
});
